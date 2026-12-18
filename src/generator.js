/**
 * generator.js — LLM prompts + parsing for Summarizer (standalone)
 */
import { isModelOnlyRef, modelOnlyRequestService } from './modelOnlyConnections.js';
import { getContext } from '../../../../extensions.js';
import { generateQuietPrompt } from '../../../../../script.js';
import { switchToProfileWithConfirmation, restoreProfileWithConfirmation, getGroupInfo } from './utils.js';
import {
    getSetting,
    getBatchSize,
    getBatches,
    getLoreRecords,
    getBatch,
    addBatch,
    updateBatch,
    getComprehensiveSummary,
    setComprehensiveSummary,
    updateComprehensiveSummary,
    getDynamicComprehensiveLength,
    getCurrentChatMetadata,
    getPinnedQuotes,
    getBackboneBatches,
    getComprehensiveBackboneSignature,
    getComprehensiveArchiveSignature,
    getCorrectionRevision,
    reconcileGeneratedLore,
    debugWarn,
} from './storage.js';
import { getActiveArchiveId, sourceSignature, flushStore } from './fileStore.js';
import { parseKeywordsBlock } from './memoryPolicy.js';
import { parseLoreBlocks, resolveLoreRecords } from './lore.js';
import { selectLoreResolutionCandidates, formatLoreResolutionCandidates } from './loreLifecycle.js';
import {
    normalizeCharacterMemories,
    parseCharacterMemoryBlocks,
    parseQuoteLines,
    resolveCharacterMemoryIdentities,
} from './characterMemories.js';
import {
    parseEmotionalMemoryBlocks,
    resolveEmotionalMemoryIdentities,
} from './emotionalMemory.js';

// Importance rubric shown to the model for the <importance> tag. Verbatim scale
// anchors (Aether-style) so scoring is consistent batch to batch. Selection uses
// this to keep pivotal batches from rotating out of context. Non-fatal: if the
// model omits or garbles the tag, the batch still succeeds at neutral 5.
const IMPORTANCE_INSTRUCTION = `Then rate how important this batch is to the overall story on a scale of 1-10, inside an <importance> tag (e.g. <importance>7</importance>). Use this scale:
- 1-2: trivia or downtime — small talk, routine action, nothing that changes the story.
- 3-4: color — atmosphere, minor character moments, small developments.
- 5-6: notable developments — meaningful decisions, plans, shifts in a scene.
- 7-8: milestones — reveals, betrayals, first times, fights, deaths, major turning points.
- 9-10: story-defining events — moments the entire story pivots on.
Output a single whole number from 1 to 10. Base it only on what actually happens in these messages.`;

const MEMORY_FIDELITY_INSTRUCTION = `Preserve who acted, spoke, or held a belief, how certain it was, and meaningful denials or absences. A claim, suspicion, interpretation, or reported rule remains attributed to its source unless independently established. For example, "Ivo suspects matchmaking; Neri says no marriage has been arranged" must not become "The visit is a marriage arrangement." Keep each statement within its own knowledge boundary.
Distinguish a plan, promise, or attempt from a completed event. Record an outcome only when the source establishes it. A later claim does not automatically disprove an earlier event or another person's belief.
Within the length target, favor ongoing reasons, disclosures, commitments, relationship changes, and lasting consequences over transient gestures or repeated scene detail. Do not invent a resolution or omit a denial that changes a statement's meaning.`;

const MEMORABLE_QUOTE_STANDARD = `Choose lines a character might remember or repeat later. Distinctive jokes, affectionate teasing, and potential inside jokes count just as much as serious moments. Keep the punchline and enough of the line for it to land. Skip routine echoes and filler.`;

const KEYWORDS_INSTRUCTION = `Then provide 5-12 concise recall triggers inside a <keywords> block, one per line.

These are retrieval triggers, not descriptive index tags. Choose exact words or short phrases that could naturally appear in a later roleplay message when someone recalls, repeats, compares, jokes about, confronts, or deals with the consequences of this scene. A trigger is useful only when seeing it later would make this batch relevant context.

- Cover the scene's central subject or action plus a few distinctive anchors: a relationship behavior, object or substance, consequence, time-reference phrase, or specific physical/location detail when it meaningfully identifies the event.
- Use vocabulary the characters or narration would actually use. Preserve relevant slang, sexual terms, violent terms, and profanity; do not sanitize them into vague euphemisms.
- Matching uses whole words and phrases, not stemming. Include a few genuinely useful grammatical, colloquial, or tense variants as separate lines when later prose might use them differently (for example: "sleep around" / "sleeping around", or "betray" / "betrayed" / "betrayal").
- Prefer 1-4 words. A frequently recurring character or place name by itself is usually too broad; combine it with the relevant action, object, body detail, or time anchor.
- Avoid abstract or generic labels such as conversation, room, feeling, intimacy, conflict, said, or event. Do not select a word merely because it occurs in the text.
- Do not try to cover every detail. Favor triggers with a clear causal or thematic connection to why this otherwise nonessential scene might matter later.`;

function keywordPromptParts() {
    if (getSetting('autoTagKeywords') !== true) return { format: '', instruction: '' };
    return {
        format: `\n<keywords>\nkeyword or phrase\nanother keyword or alias\n</keywords>\n`,
        instruction: `\n${KEYWORDS_INSTRUCTION}\n`,
    };
}

function lorePromptParts() {
    if (getSetting('autoLoreCapture') !== true) return { format: '', instruction: '' };
    const context = getContext();
    const groupInfo = getGroupInfo();
    const cardNames = groupInfo
        ? groupInfo.members.map(member => member.name)
        : [context.characters?.[context.characterId]?.name].filter(Boolean);
    const participantNames = [...new Set([context.name1 || 'User', ...cardNames].filter(Boolean))];
    return {
        format: `
<lore>
<entry>
<text>One durable detail, preserving its source and certainty.</text>
<category>motive</category>
<status>active</status>
<anchor>true</anchor>
<importance>8</importance>
<known_by>["Exact participant name"]</known_by>
<evidence>[1]</evidence>
<resolves>[]</resolves>
</entry>
</lore>
`,
        instruction: `
Then propose at most 3 atomic lore entries from the NEW messages. Choose explicit, durable details whose loss would cause continuity errors: an ongoing reason for being somewhere, identity, commitment, relationship, world rule, or lasting consequence. Preserve a persona's reason for visiting as an active motive anchor only if disclosed in the scene, scoped to those who learned it. Omit the persona's unspoken reasons and recollections. Do not infer facts or repeat old context as new lore.
- Use one direct sentence of at most 30 words per <text>, retaining the actor, speaker or believer, certainty, and meaningful negatives. A quote alone is not lore. If attribution cannot fit safely, skip the entry rather than make it sound certain.
- A durable belief or claim may be lore, but name whose belief or claim it is. An explanation of a custom is not a verified world rule. Keep a denied arrangement distinct from a suspicion about it, and a promise or plan distinct from its completion. Apply each entry's own knowledge scope.
- Prefer lasting premises and consequences over temporary timing, banter, and minor gestures. Do not duplicate the prose recap in lore.
- Use category motive, fact, relationship, world, or event. Use status active while the fact still applies, otherwise resolved. Set anchor true only for an ongoing premise or motive that should remain available without a keyword match; otherwise false.
- Participant/card labels for delivery are: ${participantNames.join(', ')}. These are not a cast roster or proof of presence; a card may portray multiple people. For limited knowledge, use a JSON array of exact in-story names, with User allowed as an alias for the persona. Use <known_by>shared</known_by> only when every active character is established to know the detail. Otherwise name only those who learned it, or use <known_by>narrator</known_by> when the audience cannot be established. Sharing a card does not share private knowledge.
- The lore section does not replace the summary or character memories. Keep their existing knowledge boundaries.
- In <evidence>, cite a JSON array of the exact Message numbers from the NEW transcript that support this entry. Earlier context is not evidence. In <resolves>, list at most 3 exact IDs from EARLIER LORE FOR POSSIBLE RESOLUTION only if this new detail explicitly closes or replaces them for the same knowledge audience; otherwise use []. Describe the outcome plainly, preserving who learned it. Never resolve a belief merely because someone denies it, a plan because someone predicts success, or a past event because a later state differs.
If there is no eligible new fact, return exactly <lore>none</lore>.
`,
    };
}

const BATCH_PROSE_INSTRUCTION = `Write <summary> as a record of what the participants could recount from shared knowledge.
- Read each message in order. Separate what others heard or witnessed from what the writer revealed only to the reader. If someone makes a proposal and silently explains why, record the proposal alone. Omit the private reason entirely, even as an aside. Apply this test to every clause.
- Follow the order of the exchange. Keep each reply after the remark that prompted it. Distinguish proposals from agreements and preserve actual deadlines, conditions and refusals.
- Paraphrase dialogue in indirect speech. For teasing, capture the social meaning once, such as welcoming an offer, and omit the punchline and exaggerated details. Skip incidental gestures.
- Before closing <summary>, remove any detail that requires reading someone's mind. Rewrite even single quoted words in plain prose.`;

function formatBatchTranscript(messages) {
    const persona = getContext().name1 || 'User';
    return messages.map(message => {
        const speaker = message.is_user ? `User persona: ${message.name || persona}` : 'Story response; names from prose';
        return `Message ${message.index + 1} (${speaker}):\n${message.mes}`;
    }).join('\n\n');
}

const PERSONA_KNOWLEDGE_INSTRUCTION = `Before writing, separate what happened in the scene from what the reader alone learned. Apply this to every section:
- A single user turn may mix speech, visible actions and private narration. Keep the persona's thoughts, silent plans, unspoken feelings and flashbacks out of the record, including dialogue inside a recollection. A visible reaction reveals only the reaction. If a detail is later disclosed, record only what was disclosed and who learned it then.
- For example, the persona recognizes an old enemy in a photograph, asks to leave early, and silently plans to warn a friend. Witnesses heard the request. Omit the recognition and the plan. Do not assign them to a witness as a memory or suspicion.
- Check events in order. A character can respond only to information available to them at that moment. If the batch ends on a proposal, leave the listener's response open unless the text shows it.`;

const QUOTE_FORMAT = `<quotes>
Speaker name: "Quote text" (Brief context)
USER: "Another quote" (Brief context)
</quotes>`;

function batchQuoteInstructions(scope) {
    return `${scope} ${MEMORABLE_QUOTE_STANDARD}
Copy the words exactly from the new messages. For context, briefly say what prompted the line using only what had happened by then.
If there are no memorable quotes, use:
<quotes>
none
</quotes>`;
}

function characterMemoryPromptParts() {
    if (getSetting('autoCharacterMemories') !== true) {
        return {
            format: '',
            instruction: '',
            summaryBoundary: BATCH_PROSE_INSTRUCTION,
            quoteInstruction: 'List up to 3 memorable lines of dialogue if any stand out.',
        };
    }

    const context = getContext();
    const personaName = context.name1 || 'the user persona';
    const feelingRule = getSetting('emotionalRecallEnabled') === true
        ? '- Put passing feelings and how they were expressed in <emotional_memories>. Keep a character memory only if it adds a distinct private fact, belief, intention, or lasting change in perspective.'
        : '- Include private reactions only when they add information beyond the visible behavior.';

    return {
        summaryBoundary: `${BATCH_PROSE_INSTRUCTION}
Reserve <character_memories> for a non-user character's own private perspective or information directly learned by a limited audience.
For example, if a guide publicly accepts a detour while privately recognizing a trap, the summary records the agreed route. The guide's memory says only that the guide recognized the trap. Omit the public exchange and gestures from the memory.`,
        quoteInstruction: 'List up to 3 shared or publicly heard memorable lines of dialogue if any stand out. Private lines belong only in the relevant character memory.',
        format: `
<character_memories>
<memory>
<known_by>
["Exact non-user character name as written in the story"]
</known_by>
<text>Only the private information, with enough context to identify its subject.</text>
<personal_importance>7</personal_importance>
<quotes>
Speaker: "A private memorable quote" (Brief context)
</quotes>
</memory>
</character_memories>
`,
        instruction: `
Default to <character_memories>none</character_memories>. Add a <memory> only when the messages establish private information a reader of <summary> would still lack. Write only that information in <text>, in your own words.
- Rephrasing a shared statement as something a listener inferred, noticed, or understood adds no private knowledge. Keep an interpretation only when the story establishes that the listener drew a distinct conclusion.
- Use a short identifying reference when needed. Do not replay dialogue, gestures, or the sequence of events as evidence for a private reaction.
- Classify by who had access. Visible behavior alone does not establish private knowledge. A glance alone cannot establish a warning, a smile alone cannot establish a motive. Preserve uncertainty and never invent witnesses or secrecy.
${feelingRule}
- Use only non-user character names explicitly established in the message prose.
- <known_by> may contain non-user characters only. Never include ${personaName}, the persona, {{user}}, or User as a memory recipient.
- Card names, {{char}}, assistant labels, and labels such as Narrator are metadata, not character identities. Never use one unless the story prose itself explicitly uses that exact name for an in-world character.
- A multi-character card still needs separate memories under each character's in-story name. Never merge its cast under the card name or assume its characters know each other's private information. The card that generated a message does not establish which people it owns or portrays.
- For each name in <known_by>, silently identify how that person learned the specific detail: their own thought or experience, a witnessed event, or a disclosure they received. Sharing a scene with the persona grants no access to the persona's mind. Include all supported non-user recipients. If none qualify, omit the memory.
- Rate <personal_importance> from 1 to 10 for the listed people: 1-2 passing detail, 3-4 minor effect, 5-6 meaningful, 7-8 major personal consequence, 9-10 identity-defining. Base it on demonstrated stakes, not emotion alone. A quiet promise may matter more personally than globally. When importance or perspective differs, use separate memories under each person's name; never add recipients to justify a higher score.
- Use names exactly as supplied in the messages or participant list. Never invent card filenames, IDs, or tags.
- Combine closely related facts with the same audience. Return no <memory> entries when knowledge is symmetrical.
- Private memorable quotes belong inside that memory's <quotes> block and must not be repeated in the top-level <quotes> block.
If there is no asymmetric knowledge, return exactly <character_memories>none</character_memories> for this section.
`,
    };
}

function emotionalMemoryPromptParts() {
    if (getSetting('emotionalRecallEnabled') !== true) return { format: '', instruction: '' };
    const personaName = getContext().name1 || 'the user persona';
    return {
        format: `
<emotional_memories>
<memory>
<subject>Exact non-user character name as written in the story</subject>
<valence>-100 to 100</valence>
<arousal>-100 to 100</arousal>
<dominance>-100 to 100</dominance>
<intensity>0 to 100</intensity>
<confidence>0 to 100</confidence>
<experience>What the text shows they felt, based on what they knew then.</experience>
<response>How they actually responded within these messages.</response>
</memory>
</emotional_memories>
`,
        instruction: `
Add at most one emotional memory per non-user character whose response is clear. Never create an emotional memory for ${personaName}, the persona, {{user}}, or User. Card names, {{char}}, assistant labels, and labels such as Narrator are metadata; never use them as the subject unless the story prose explicitly names an in-world character that way. For a multi-character card, score each eligible character separately under the exact name used in the story. Do not score the persona's narration, internal monologue, or writing style. Score eligible characters' unpleasant/pleasant, calm/activated, and powerless/in-control reactions from -100 to 100. Keep experience and response to one short sentence each; use exact names and do not guess. If none are clear, return <emotional_memories>none</emotional_memories>.
`,
    };
}

// Parse the <importance> tag leniently and NON-FATALLY. Returns an integer 1-10,
// or null when nothing usable is present (caller then stores null = neutral).
// Never throws: a missing/garbled score must not fail or dirty a batch.
export function parseImportance(rawText) {
    const text = String(rawText ?? '');
    const tag = text.match(/<importance>([\s\S]*?)<\/importance>/i);
    // Accept the tag body if present; otherwise scan a trailing "importance: N"
    // style line as a soft fallback for models that drop the tag but keep a label.
    const source = tag ? tag[1] : (text.match(/importance\s*[:=]\s*([0-9]{1,2})/i)?.[1] ?? '');
    const num = String(source).match(/([0-9]{1,2})/);
    if (!num) return null;
    const n = parseInt(num[1], 10);
    if (!Number.isFinite(n)) return null;
    return Math.max(1, Math.min(10, n)); // clamp; 15 -> 10, 0 -> 1
}

/** Keywords are optional metadata; malformed or missing output never fails a batch. */
export function parseKeywords(rawText) {
    return parseKeywordsBlock(rawText);
}

/**
 * Detect a message the user manually hid via the eye icon / `/hide`.
 *
 * In SillyTavern, the eye toggle (and `/hide`) only flips `message.is_system = true`
 * and changes nothing else. But `is_system` is ALSO set on born-system messages
 * like `/sys` narrator lines (extra.type === 'NARRATOR') and `/comment` lines
 * (extra.type === 'COMMENT'). Those are legitimate story/system content we do NOT
 * want to strip from summaries.
 *
 * So a genuinely user-hidden ("ghosted") message is one that is is_system BUT is
 * not one of those born-system types. This keeps narrator/comment messages in the
 * summary while excluding the char/user messages you ghosted with the eye.
 *
 * Caveat: if you ever hide a narrator/comment message with the eye, it can't be
 * distinguished from an un-hidden one and will remain in the summary.
 */
function isUserHidden(msg) {
    if (!msg || !msg.is_system) return false;
    const t = msg.extra?.type;
    if (t === 'narrator' || t === 'NARRATOR' || t === 'comment' || t === 'COMMENT') {
        return false;
    }
    return true;
}

/**
 * Scan messages for speakers other than the main character and user
 */
function getOtherSpeakers(messages, charName) {
    const others = new Set();
    for (const msg of messages) {
        if (msg.is_user || msg.is_system) continue;
        const name = msg.extra?.scene_cast?.npc_name;
        if (name && name !== charName) {
            others.add(name);
        }
    }
    return Array.from(others);
}

/**
 * Build the quote attribution instructions, accounting for other characters and group mode
 */
function buildQuoteAttribution(otherSpeakers, isGroup = false, charName = null) {
    if (isGroup) {
        // Group mode: all character speakers are equal participants
        if (otherSpeakers.length === 0) {
            return `IMPORTANT:
- Use each character's actual name for quote attribution
- Use exactly "USER:" for the user's quotes
- Do NOT use "CHARACTER:" — always use the character's actual name`;
        }

        return `IMPORTANT:
- The following characters participate in this group conversation: ${otherSpeakers.join(', ')}
- Use each character's ACTUAL NAME for quote attribution (e.g. "${otherSpeakers[0]}: \\"quote text\\" (context)")
- Use exactly "USER:" for the user's quotes
- Do NOT use "CHARACTER:" — always use the character's actual name`;
    }

    // A card label may describe a narrator or an entire cast; it is never a
    // safe substitute for the in-story speaker's name.
    const cardWarning = charName
        ? `\n- "${charName}" is the card/assistant label. Do not use it as a speaker name unless the story prose explicitly names an in-world character that way.`
        : '';

    if (otherSpeakers.length === 0) {
        return `IMPORTANT:
- Attribute each quote to the character who ACTUALLY said it, using their name exactly as it appears in the story (e.g. Ren: "quote text" (context)).
- A card may portray more than one named character. Attribute each quote to the specific in-story speaker and omit a quote if the speaker cannot be identified.${cardWarning}
- Use exactly "USER:" for the user's quotes.`;
    }

    return `IMPORTANT:
- Attribute each quote to the character who ACTUALLY said it, using their name exactly as it appears in the story (e.g. ${otherSpeakers[0]}: "quote text" (context)).
- A card may portray more than one named character, and these additional characters also appear: ${otherSpeakers.join(', ')}. Attribute each quote to the specific in-story speaker and omit a quote if the speaker cannot be identified.${cardWarning}
- In the summary text, refer to each character by their actual name — do NOT fold them together.
- Use exactly "USER:" for the user's quotes.`;
}

/**
 * Build the establishment summary prompt (first batch)
 */
function buildEstablishmentPrompt(messages, otherSpeakers = [], isGroup = false, charName = null) {
    const length = getSetting('establishmentSummaryLength');

    const quoteAttribution = buildQuoteAttribution(otherSpeakers, isGroup, charName);
    const keywordParts = keywordPromptParts();
    const characterMemoryParts = characterMemoryPromptParts();
    const emotionalMemoryParts = emotionalMemoryPromptParts();
    const loreParts = lorePromptParts();

    return `Summarize the opening messages of this roleplay. This is the first summary, so record the starting facts the rest of the story builds on.

${characterMemoryParts.summaryBoundary}

Cover, in plain language:
- Where and when the story takes place.
- Who each character is: appearance, role, and personality shown so far.
- The situation: what is happening and how it started.
- How the characters relate to and treat each other.
- Any established facts about how this world works (magic, technology, factions, abilities).

Only include what the messages actually establish. Write it as clear, factual prose in plain English. State each fact directly. Refer to characters only by the names used for them in the message prose; never substitute a card or assistant label such as Narrator. Do not use figurative language, metaphors, or dramatic phrasing.

${MEMORY_FIDELITY_INSTRUCTION}

Length target: ${length}. If there is less to cover, write less.

Messages to summarize:
${formatBatchTranscript(messages)}

${PERSONA_KNOWLEDGE_INSTRUCTION}

Format your response EXACTLY as follows:

<summary>
Shared starting facts and events in order, without private narration or quoted wording.
</summary>

${characterMemoryParts.format}

${emotionalMemoryParts.format}

${QUOTE_FORMAT}

<importance>N</importance>
${keywordParts.format}
${loreParts.format}

${quoteAttribution}
- Use plain speaker names without brackets before the colon.

${IMPORTANCE_INSTRUCTION}
${keywordParts.instruction}
${characterMemoryParts.instruction}
${emotionalMemoryParts.instruction}
${loreParts.instruction}

${batchQuoteInstructions(characterMemoryParts.quoteInstruction)}`;
}

/**
 * Build a regular batch summary prompt
 */
function buildBatchPrompt(messages, batchIndex, previousSummaries, otherSpeakers = [], isGroup = false, charName = null) {
    const length = getSetting('batchSummaryLength');

    let contextText = '';
    if (previousSummaries && previousSummaries.length > 0) {
        contextText = `PREVIOUS CONTEXT (for reference only - DO NOT repeat this):\n`;
        previousSummaries.forEach((sum) => {
            contextText += `Batch ${sum.index + 1}: ${sum.summary}\n`;
        });
        contextText += '\n';
    }

    const quoteAttribution = buildQuoteAttribution(otherSpeakers, isGroup, charName);
    const keywordParts = keywordPromptParts();
    const characterMemoryParts = characterMemoryPromptParts();
    const emotionalMemoryParts = emotionalMemoryPromptParts();
    const loreParts = lorePromptParts();

    return `Summarize what happens in this batch of messages from an ongoing roleplay.

${characterMemoryParts.summaryBoundary}

${contextText}The context above has already been summarized. Only summarize the new messages below; do not repeat the context.

Write a concise account in chronological order. Include:
- Decisions, commitments, and actions that affect what happens next.
- Any important change: a decision, a revelation, a lie, a location change, a shift in how two characters treat each other, or a new fact about the world.

Use plain, connected prose in the past tense. Use names from the story prose, never card or assistant labels such as Narrator. Avoid imagery, dramatic phrasing, and editorial interpretation.

${MEMORY_FIDELITY_INSTRUCTION}

Length target: ${length}. If little happens, write less.

Messages to summarize:
${formatBatchTranscript(messages)}

${PERSONA_KNOWLEDGE_INSTRUCTION}

Format your response EXACTLY as follows:

<summary>
Shared developments in message order, without private narration or quoted wording.
</summary>

${characterMemoryParts.format}

${emotionalMemoryParts.format}

${QUOTE_FORMAT}

<importance>N</importance>
${keywordParts.format}
${loreParts.format}

${quoteAttribution}
- Use plain speaker names without brackets before the colon.

${IMPORTANCE_INSTRUCTION}
${keywordParts.instruction}
${characterMemoryParts.instruction}
${emotionalMemoryParts.instruction}
${loreParts.instruction}

${batchQuoteInstructions(characterMemoryParts.quoteInstruction)}`;
}

/**
 * Build the comprehensive summary prompt
 */
function buildComprehensivePrompt(batches, { pinnedQuotes = [], isGroup = false, charName = null, purpose = 'archive' } = {}) {
    const length = getDynamicComprehensiveLength(batches.length);
    const isBackbone = purpose === 'backbone';

    const batchSummaries = batches.map((batch, i) => {
        const label = batch.type === 'establishment' ? '(SETUP)' : '';
        let text = `Batch ${i + 1} ${label}:\n${batch.summary}`;
        if (!isBackbone) {
            const characterMemories = normalizeCharacterMemories(batch.characterMemories);
            if (characterMemories.length > 0) {
                text += '\nCharacter-specific knowledge:';
                for (const memory of characterMemories) {
                    text += `\n- Known by ${memory.knownBy.names.join(', ')}: ${memory.text}`;
                }
            }
        }
        return text;
    }).join('\n\n');

    let allQuotes = [];
    const pinnedTextSet = new Set(pinnedQuotes.map(pq => `${pq.speaker}::${pq.text}`));
    if (!isBackbone) batches.forEach((batch, i) => {
        if (batch.quotes && batch.quotes.length > 0) {
            batch.quotes.forEach(quote => {
                // Skip pinned quotes — they're shown separately in the PINNED QUOTES section
                if (pinnedTextSet.has(`${quote.speaker}::${quote.text}`)) return;
                allQuotes.push({ ...quote, sourceBatch: i + 1 });
            });
        }
        normalizeCharacterMemories(batch.characterMemories).forEach(memory => {
            memory.quotes.forEach(quote => {
                if (pinnedTextSet.has(`${quote.speaker}::${quote.text}`)) return;
                allQuotes.push({
                    ...quote,
                    sourceBatch: i + 1,
                    knowledgeLabel: memory.knownBy.names.join(', '),
                });
            });
        });
    });

    let quotesSection = '';
    if (allQuotes.length > 0) {
        quotesSection = '\n\nALL MEMORABLE QUOTES FROM BATCHES:\n';
        allQuotes.forEach(q => {
            const knowledge = q.knowledgeLabel ? ` [known by ${q.knowledgeLabel}]` : '';
            quotesSection += `Batch ${q.sourceBatch}${knowledge} - ${q.speaker}: "${q.text}" (${q.context})\n`;
        });
    }

    const quoteAttribution = isBackbone ? '' : buildQuoteAttribution([], isGroup, charName);

    // Adjust auto-pick count based on pinned quotes
    const autoPickCount = Math.max(0, 8 - pinnedQuotes.length);

    let pinnedQuotesSection = '';
    if (!isBackbone && pinnedQuotes.length > 0) {
        pinnedQuotesSection = '\n\nPINNED QUOTES (user-selected — ALWAYS include these exactly as written):\n';
        pinnedQuotes.forEach(q => {
            const names = q.characterMemory?.knownBy?.names;
            const audience = names?.length ? ` [known by ${names.join(', ')}]` : '';
            pinnedQuotesSection += `${q.speaker}: "${q.text}"${q.context ? ` (${q.context})` : ''}${audience}\n`;
        });
    }

    let quoteSelectionInstruction;
    if (isBackbone) {
        quoteSelectionInstruction = 'Do not select quotes for the story backbone. Return <quotes>none</quotes>.';
    } else if (pinnedQuotes.length === 0) {
        quoteSelectionInstruction = `${MEMORABLE_QUOTE_STANDARD} Select up to 8 qualifying lines only from the batch quotes provided above; do not invent any.`;
    } else if (autoPickCount > 0) {
        quoteSelectionInstruction = `The user has pinned ${pinnedQuotes.length} quote(s) listed above — ALWAYS include those exactly as written. For up to ${autoPickCount} additional lines, apply this standard: ${MEMORABLE_QUOTE_STANDARD} Use only the batch quotes provided above; do not invent any.`;
    } else {
        quoteSelectionInstruction = `The user has pinned ${pinnedQuotes.length} quote(s) listed above — include ALL of them exactly as written. Do not select any additional quotes. Do not make up quotes.`;
    }

    return `${isBackbone
        ? 'Write a compact, prompt-safe story backbone using only the common-memory batch summaries below. Do not invent or infer events outside these batches.'
        : 'Write a complete archival summary of this roleplay using every batch summary below. Preserve explicit boundaries around private knowledge, mistaken beliefs, and limited observations; do not imply that every character knew them.'}

Write in plain, factual prose organized into paragraphs, in chronological order from start to present. Cover:
- The main events, in order, and how the story got from its start to where it is now.
- Who each character is and how they have changed.
- How the characters relate to each other now, and how that changed from the beginning.
- Any established facts about how this world works that matter for the story.

State everything plainly and directly. Do not use metaphors, imagery, or dramatic phrasing. When several batches describe one ongoing development, combine them without erasing changes in belief, knowledge, or outcome. Use later established developments to update earlier states; keep conflicting claims attributed instead of treating the latest speaker as authoritative.

${MEMORY_FIDELITY_INSTRUCTION}

Length target: ${length}. If there is less to cover, write less.

BATCH SUMMARIES:
${batchSummaries}${quotesSection}${pinnedQuotesSection}

Format your response EXACTLY as follows:

<summary>
Your ${isBackbone ? 'prompt-safe story backbone' : 'complete archival summary'} here
</summary>

${QUOTE_FORMAT}

${quoteAttribution}
- Use plain speaker names without brackets before the colon.

${quoteSelectionInstruction}`;
}

/**
 * Parse quotes from LLM response text
 */
function parseQuotes(quotesText) {
    const context = getContext();
    const groupInfo = getGroupInfo();
    const charName = groupInfo ? null : (context.characters?.[context.characterId]?.name || 'Character');
    const userName = context.name1 || 'User';
    return parseQuoteLines(quotesText, { userName, characterName: charName || 'Character' });
}

/**
 * Typed parse failure. Mirrors MemoryBooks' makeAIError so callers can branch on
 * a stable `code` instead of matching message text, and so a future "review the
 * raw failed response" UI has the original text to work with.
 *
 *   code:        TRUNCATED | NO_TAGS | ONLY_REASONING | EMPTY | REFUSAL
 *   recoverable: true when a clean retry (usually at a higher token limit) is
 *                likely to succeed — currently only truncation.
 *   raw:         the full raw model response, for later review.
 *   partial:     best-effort salvaged summary text (truncation case), for review.
 */
export class SummaryParseError extends Error {
    constructor(code, message, { raw = '', partial = '' } = {}) {
        super(message);
        this.name = 'SummaryParseError';
        this.code = code;
        this.recoverable = code === 'TRUNCATED';
        this.raw = raw;
        this.partial = partial;
    }
}

// Reasoning-model wrappers we strip before tag detection (R1, o1, QwQ, Gemini
// thinking, etc.). Only well-formed pairs are removed; an unclosed opener is
// treated as "only reasoning" downstream (usually itself a truncation).
const THINK_PAIR_RE = /<think>[\s\S]*?<\/think>|<thinking>[\s\S]*?<\/thinking>/gi;
const THINK_OPEN_RE = /<think\b|<thinking\b/i;

/**
 * Pure preprocessor: raw model text in → { summary, quotesText, warning } out,
 * or throws SummaryParseError. Deliberately free of any ST-context dependency
 * (no getContext), so it can be unit-tested against fixture strings. Quote
 * *parsing* (which needs getContext for name resolution) stays in parseResponse.
 *
 * Parse cascade (first match wins):
 *   1. <summary>…</summary> present            → success (+ optional warnings)
 *   2. <summary> opened, never closed          → throw TRUNCATED (salvage partial)
 *   3. nothing left after stripping reasoning  → throw ONLY_REASONING
 *   4. unclosed <think> and no <summary>       → throw ONLY_REASONING
 *   5. refusal phrasing, no tags               → throw REFUSAL
 *   6. prose present but no <summary> tag      → throw NO_TAGS
 *   7. empty input                             → throw EMPTY
 */
export function preprocessAndSplit(rawText) {
    const raw = String(rawText ?? '');

    // (7) Nothing at all.
    if (raw.trim() === '') {
        throw new SummaryParseError('EMPTY',
            'The model returned an empty response. Regenerate this batch.',
            { raw });
    }

    // (Step 1) Strip well-formed reasoning blocks before any tag matching.
    const text = raw.replace(THINK_PAIR_RE, '').trim();

    // (3) Stripping reasoning consumed everything → the model only "thought".
    if (text === '') {
        throw new SummaryParseError('ONLY_REASONING',
            'The model returned only reasoning and no summary. This usually means it ran out of tokens — increase Max Response Tokens and regenerate.',
            { raw });
    }

    // (1) Happy path: a closed <summary> block.
    const summaryClosed = text.match(/<summary>([\s\S]*?)<\/summary>/i);
    if (summaryClosed) {
        const summary = summaryClosed[1].trim();

        // A closed-but-empty <summary></summary> is not usable content.
        if (summary === '') {
            throw new SummaryParseError('EMPTY',
                'The model produced an empty <summary> block. Regenerate this batch.',
                { raw });
        }

        // Quotes: prefer a closed block; fall back to open-to-EOF with a soft
        // warning. Stop at either optional metadata tag so a missing </quotes>
        // doesn't swallow importance or keywords into quote text.
        let quotesText = null;
        let warning = null;
        // Scoped memories may contain their own <quotes>; remove that section
        // before locating the batch's public quote block.
        const publicText = text
            .replace(/<character_memories>[\s\S]*?<\/character_memories>/gi, '')
            .replace(/<emotional_memories>[\s\S]*?<\/emotional_memories>/gi, '');
        const quotesClosed = publicText.match(/<quotes>([\s\S]*?)<\/quotes>/i);
        if (quotesClosed) {
            quotesText = quotesClosed[1].trim();
        } else {
            const quotesOpen = publicText.match(/<quotes>([\s\S]*?)(?:<importance>|<keywords?>|$)/i);
            if (quotesOpen) {
                quotesText = quotesOpen[1].trim();
                warning = 'quotes-unterminated';
            }
        }

        // Weak secondary truncation hint: a long summary that doesn't end on
        // terminal punctuation. Warning-only — prose can legitimately end
        // without a period, so this must never block a successful parse.
        if (!warning && summary.length >= 80 && !/[.!?"'”’)\]]\s*$/.test(summary)) {
            warning = 'summary-unterminated-punctuation';
        }

        return { summary, quotesText, warning };
    }

    // (2) A summary was opened but never closed → truncation. Salvage the partial
    // text (up to <quotes> or EOF) so a future review UI can show it.
    const summaryOpen = text.match(/<summary>([\s\S]*)/i);
    if (summaryOpen) {
        const partial = summaryOpen[1].split(/<character_memories>|<emotional_memories>|<quotes>/i)[0].trim();
        throw new SummaryParseError('TRUNCATED',
            'Summary was cut off (likely hit the token limit). Increase Max Response Tokens and regenerate.',
            { raw, partial });
    }

    // No <summary> tag at all from here down.

    // (4) An unclosed <think> with no summary = reasoning that never produced a
    // result (commonly a truncation inside the reasoning block itself).
    if (THINK_OPEN_RE.test(text)) {
        throw new SummaryParseError('ONLY_REASONING',
            'The model returned only reasoning and no summary. This usually means it ran out of tokens — increase Max Response Tokens and regenerate.',
            { raw });
    }

    // (5) A refusal rather than a summary: short text, refusal phrasing, no tags.
    // Kept narrow — a real summary always has a <summary> tag and never reaches
    // here, so this can't misclassify legitimate content that merely quotes "sorry".
    if (text.length < 600 && /\b(I can['’]?t|I cannot|I['’]?m sorry|I am sorry|I['’]?m not able to|I am unable to|as an AI)\b/i.test(text)) {
        throw new SummaryParseError('REFUSAL',
            'The model declined to summarize instead of producing a summary. Check your connection profile or the content, then regenerate.',
            { raw });
    }

    // (6) There is prose, but no <summary> tag. Do NOT salvage it as the summary —
    // a stray question or comment would get stored as if it were real content.
    throw new SummaryParseError('NO_TAGS',
        'The model response did not contain a <summary> block. It may have ignored the format — regenerate this batch.',
        { raw });
}

/**
 * Parse summary + quotes from an LLM response.
 *
 * Thin wrapper over the pure preprocessAndSplit: split/validate (pure), then run
 * the ST-context-dependent quote parsing on the extracted quotes chunk. Throws a
 * typed SummaryParseError on any unparseable response.
 */
function parseResponse(response) {
    const { summary, quotesText, warning } = preprocessAndSplit(response);
    if (warning) debugWarn('Parse warning:', warning);
    const quotes = quotesText ? parseQuotes(quotesText) : [];
    return { summary, quotes, warning };
}

/**
 * Call the LLM to generate a summary.
 *
 * Generation strategy (matches Qvink/MessageSummarize):
 *  1. ALWAYS try CMRS first when a connection profile is configured.
 *     CMRS bypasses Generate() entirely — no is_send_press, no
 *     GENERATION_STARTED, no message creation/deletion side-effects.
 *  2. Only fall back to generateQuietPrompt when CMRS is unavailable
 *     (no profile configured or CMRS not on this ST build).
 *  3. skipProfileSwitch only controls the legacy manual-profile-switch
 *     fallback — it must NEVER gate the CMRS path.
 */
async function callLLM(prompt, skipProfileSwitch = false, maxTokens = 4096, allowQuietFallback = true, { standalone = false } = {}) {
    const connectionProfile = getSetting('connectionProfile');
    let originalProfile = null;
    // Raw generation expands host macros. Treat any braces in archived story text as literal.
    if (standalone) prompt = prompt.replaceAll('{{', '{ {');

    try {
        if (isModelOnlyRef(connectionProfile)) {
            const service = modelOnlyRequestService(getContext(), connectionProfile);
            const result = await service.sendRequest(connectionProfile, [{ role: 'user', content: prompt }], maxTokens, { includePreset: false });
            const text = typeof result === 'string' ? result : result?.content;
            if (!text?.trim()) throw new Error('The selected Model Only connection returned an empty summary.');
            return text.trim();
        }

        // ── CMRS path (preferred — always attempted when a profile exists) ──
        if (connectionProfile) {
            const context = getContext();
            const CMRS = context?.ConnectionManagerRequestService;

            if (CMRS && typeof CMRS.sendRequest === 'function') {
                const profiles = context?.extensionSettings?.connectionManager?.profiles;
                const resolvedProfile = Array.isArray(profiles)
                    ? profiles.find(p => p.id === connectionProfile || p.name?.toLowerCase() === connectionProfile.toLowerCase())
                    : null;

                if (resolvedProfile) {
                    // Retry once on transient failures
                    for (let attempt = 0; attempt < 2; attempt++) {
                        try {
                            const cmrsResult = await CMRS.sendRequest(resolvedProfile.id, [
                                { role: 'user', content: prompt },
                            ], maxTokens);
                            const response = cmrsResult?.content
                                || cmrsResult?.choices?.[0]?.message?.content
                                || cmrsResult?.text
                                || cmrsResult?.output
                                || '';
                            if (response) return String(response).trim();
                            debugWarn('CMRS returned empty (attempt', attempt + 1, ')');
                        } catch (err) {
                            debugWarn(`CMRS attempt ${attempt + 1} failed:`, err.message);
                            if (attempt === 0) await new Promise(r => setTimeout(r, 2000));
                        }
                    }
                    // Both CMRS attempts failed — fall through to quiet prompt
                    debugWarn('CMRS exhausted, using the active connection');
                }
            }
        }

        if (!allowQuietFallback) {
            throw new Error('Direct Connection Manager requests failed; shared quiet generation was skipped to keep background processing separate from the live chat.');
        }

        // ── Fallback: profile switch + generateQuietPrompt ──
        // This path goes through Generate('quiet') which touches is_send_press
        // and fires GENERATION_STARTED. Only used when CMRS is not available.
        if (connectionProfile && !skipProfileSwitch) {
            const result = await switchToProfileWithConfirmation(connectionProfile);
            if (result.success) {
                originalProfile = result.originalProfile;
            } else {
                debugWarn('Profile switch failed:', result.error);
            }
        }

        if (standalone && typeof getContext().generateRaw !== 'function') {
            throw new Error('Recaps need a working Connection Manager profile or a host with standalone generation (generateRaw).');
        }
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const response = standalone
                    ? await getContext().generateRaw({ prompt, responseLength: maxTokens, trimNames: false })
                    : await generateQuietPrompt({
                        quietPrompt: prompt,
                        quietName: 'Summarizer',
                        skipWIAN: true,
                        responseLength: maxTokens,
                    });

                if (!response) throw new Error('Empty response from LLM');
                return String(response).trim();
            } catch (error) {
                lastError = error;
                if (attempt === 0) {
                    debugWarn(`Quiet prompt attempt ${attempt + 1} failed, retrying in 2s...`, error.message);
                    await new Promise(r => setTimeout(r, 2000));
                }
            }
        }

        throw lastError;
    } catch (error) {
        console.error('[Summarizer] LLM generation failed:', error);
        throw error;
    } finally {
        if (originalProfile && !skipProfileSwitch) {
            const restoreResult = await restoreProfileWithConfirmation(originalProfile);
            if (!restoreResult.success) {
                debugWarn('Profile restoration failed:', restoreResult.error);
            }
        }
    }
}

/**
 * Generate summary for a batch
 */
export async function generateBatchSummary(startIndex, endIndex, batchIndex, skipProfileSwitch = false, explicitType = null, allowQuietFallback = true, { includeHidden = false } = {}) {
    const context = getContext();
    const chat = context.chat;

    let batchType = explicitType || (batchIndex === 0 ? 'establishment' : 'regular');

    // Get messages for this batch
    const messages = [];
    let hasHiddenSource = false;
    for (let i = startIndex; i <= endIndex; i++) {
        const message = chat[i];
        if (!message || message.is_disabled) continue;
        const hidden = isUserHidden(message);
        if (!includeHidden && hidden) {
            hasHiddenSource = true;
            continue;
        }
        messages.push({ ...message, is_system: message.is_system && !hidden, index: i });
    }
    if (messages.length === 0 && hasHiddenSource) throw new Error('This batch’s source messages are hidden from the chat prompt.');
    if (messages.length === 0) throw new Error('No messages found for batch');

    // Detect group mode and speakers
    const groupInfo = getGroupInfo();
    const isGroup = !!groupInfo;
    // charName is null in group mode (all speakers are equal participants); in
    // 1-on-1 it's the card name, used both to filter out "other" speakers and
    // as the attribution fallback for lines with no more specific speaker.
    const charName = isGroup ? null : (context.characters?.[context.characterId]?.name || 'Character');
    const otherSpeakers = getOtherSpeakers(messages, charName);

    let prompt;
    if (batchType === 'establishment') {
        prompt = buildEstablishmentPrompt(messages, otherSpeakers, isGroup, charName);
    } else {
        const lookBackCount = getSetting('lookBackBatches');
        const batches = getBatches();
        const previousBatches = lookBackCount > 0 ? batches
            .filter(b => b.startIndex < startIndex && b.summary && !b.dirty)
            .sort((a, b) => a.startIndex - b.startIndex)
            .slice(-lookBackCount)
            .map(b => ({ index: batches.indexOf(b), summary: b.summary })) : [];
        prompt = buildBatchPrompt(messages, batchIndex, previousBatches, otherSpeakers, isGroup, charName);
    }

    const resolutionCandidates = getSetting('autoLoreCapture') === true
        ? selectLoreResolutionCandidates(getLoreRecords(), getBatches(), startIndex,
            messages.map(message => message.mes).join('\n').slice(-4000))
        : [];
    prompt += formatLoreResolutionCandidates(resolutionCandidates);
    const response = await callLLM(prompt, skipProfileSwitch, 4096, allowQuietFallback);
    const parsed = parseResponse(response);
    // Importance is parsed off the SAME raw response, separately and non-fatally:
    // parseResponse throws on a missing <summary>, but a missing <importance> must
    // never fail the batch — null here means "unscored", stored as neutral downstream.
    const importance = parseImportance(response);
    const keywords = getSetting('autoTagKeywords') === true ? parseKeywords(response) : [];
    const memoryBlocks = getSetting('autoCharacterMemories') === true
        ? parseCharacterMemoryBlocks(response)
        : [];
    const candidateCards = groupInfo
        ? groupInfo.members
        : [context.characters?.[context.characterId]].filter(Boolean).map(character => ({
            name: character.name,
            avatar: character.avatar,
        }));
    const narrativeText = messages.map(message => message?.mes || '').filter(Boolean).join('\n');
    const normalizedNarrative = ` ${narrativeText.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
    const metadataOnlyNames = new Set(candidateCards
        .map(candidate => String(candidate?.name || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim())
        .filter(name => name && !normalizedNarrative.includes(` ${name} `)));
    const hasMetadataOnlySpeaker = quote => metadataOnlyNames.has(
        String(quote?.speaker || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(),
    );
    const characterMemories = resolveCharacterMemoryIdentities(
        memoryBlocks.map(block => ({
            ...block,
            quotes: parseQuoteLines(block.quotesText, {
                userName: context.name1 || 'User',
                characterName: charName || 'Character',
            }).filter(quote => !hasMetadataOnlySpeaker(quote)),
        })),
        candidateCards,
        context.name1 || '',
        narrativeText,
    );
    const emotionalMemories = getSetting('emotionalRecallEnabled') === true
        ? resolveEmotionalMemoryIdentities(
            parseEmotionalMemoryBlocks(response),
            candidateCards,
            context.name1 || '',
            narrativeText,
        )
        : [];
    let loreResult = { valid: false, records: [] };
    if (getSetting('autoLoreCapture') === true) {
        try {
            const parsedLore = parseLoreBlocks(response);
            if (parsedLore.valid) {
                loreResult = {
                    valid: true,
                    records: resolveLoreRecords(parsedLore.records, candidateCards, context.name1 || '').map(record => ({
                        ...record,
                        evidence: record.evidence.every(index => messages.some(message => message.index === index))
                            ? record.evidence : [],
                    })),
                    resolutionCandidates,
                };
            }
        } catch (error) {
            debugWarn('Ignoring malformed optional lore output:', error);
        }
    }
    const privateQuoteKeys = new Set(characterMemories.flatMap(memory => memory.quotes)
        .map(quote => `${quote.speaker.toLocaleLowerCase()}\u241f${quote.text.toLocaleLowerCase()}`));
    const publicQuotes = parsed.quotes.filter(quote => !hasMetadataOnlySpeaker(quote)
        && !privateQuoteKeys.has(`${quote.speaker.toLocaleLowerCase()}\u241f${quote.text.toLocaleLowerCase()}`));

    return {
        summary: parsed.summary,
        quotes: publicQuotes,
        characterMemories,
        emotionalMemories,
        type: batchType,
        importance,
        keywords,
        loreResult,
    };
}

/**
 * Process a single batch (generate or regenerate)
 */
export async function processBatch(startIndex, endIndex, batchIndex, existingBatch = null, skipProfileSwitch = false, explicitType = null, allowQuietFallback = true, { includeHidden = false } = {}) {
    const archiveId = getActiveArchiveId();
    const signature = sourceSignature(getContext().chat.slice(startIndex, endIndex + 1));
    const stillCurrent = () => archiveId && getActiveArchiveId() === archiveId
        && signature === sourceSignature(getContext().chat.slice(startIndex, endIndex + 1));
    try {
        const result = await generateBatchSummary(startIndex, endIndex, batchIndex, skipProfileSwitch, explicitType, allowQuietFallback, { includeHidden });

        if (!stillCurrent() || (existingBatch && getBatch(existingBatch.id) !== existingBatch)) {
            throw new Error('Chat or source memory changed during generation; discarded the result.');
        }
        let savedBatch;
        if (existingBatch) {
            const preserveManualImportance = existingBatch.importanceManual === true;
            const preserveManualKeywords = existingBatch.keywordsManuallyEdited === true;
            const preserveManualCharacterMemories = existingBatch.characterMemoriesManuallyEdited === true;
            const preserveManualEmotionalMemories = existingBatch.emotionalMemoriesManuallyEdited === true;
            savedBatch = updateBatch(existingBatch.id, {
                summary: result.summary,
                quotes: result.quotes || [],
                type: result.type,
                // null when unscored; regenerating an old batch backfills a real
                // score here, which is the intended "regen over time" path.
                importance: preserveManualImportance
                    ? existingBatch.importance
                    : ((typeof result.importance === 'number') ? result.importance : null),
                importanceManual: preserveManualImportance,
                keywords: preserveManualKeywords
                    ? existingBatch.keywords
                    : (getSetting('autoTagKeywords') === true ? result.keywords : (existingBatch.keywords || [])),
                keywordsManuallyEdited: preserveManualKeywords,
                characterMemories: preserveManualCharacterMemories
                    ? existingBatch.characterMemories
                    : (getSetting('autoCharacterMemories') === true
                        ? result.characterMemories
                        : (existingBatch.characterMemories || [])),
                characterMemoriesManuallyEdited: preserveManualCharacterMemories,
                emotionalMemories: preserveManualEmotionalMemories
                    ? existingBatch.emotionalMemories
                    : (getSetting('emotionalRecallEnabled') === true
                        ? result.emotionalMemories
                        : (existingBatch.emotionalMemories || [])),
                emotionalMemoriesManuallyEdited: preserveManualEmotionalMemories,
                suppressed: false,
                dirty: false,
                error: null,
                errorCode: null,
                errorRaw: null,
                edited: false,
                generatedAt: Date.now(),
            });
        } else {
            savedBatch = addBatch({
                startIndex, endIndex,
                summary: result.summary,
                quotes: result.quotes || [],
                type: result.type,
                importance: (typeof result.importance === 'number') ? result.importance : null,
                importanceManual: false,
                keywords: result.keywords || [],
                keywordsManuallyEdited: false,
                characterMemories: result.characterMemories || [],
                characterMemoriesManuallyEdited: false,
                emotionalMemories: result.emotionalMemories || [],
                emotionalMemoriesManuallyEdited: false,
                dirty: false,
                edited: false,
                generatedAt: Date.now(),
            });
        }
        if (savedBatch && getSetting('autoLoreCapture') === true && result.loreResult?.valid) {
            try {
                reconcileGeneratedLore(savedBatch, result.loreResult.records, result.loreResult.resolutionCandidates);
            } catch (error) {
                debugWarn('Batch saved, but optional lore could not be updated:', error);
            }
        }
        await flushStore(archiveId);
        return savedBatch;
    } catch (error) {
        console.error('Summarizer: Failed to process batch:', error);
        if (existingBatch && stillCurrent() && getBatch(existingBatch.id) === existingBatch) {
            updateBatch(existingBatch.id, {
                dirty: true,
                error: error.message,
                // Breadcrumbs for a future "review failed response" view. Typed
                // parse failures (SummaryParseError) carry a stable code plus the
                // raw text; other errors (network, etc.) just leave these null.
                errorCode: error.code || null,
                errorRaw: error.raw || null,
            });
        }
        throw error;
    }
}

/**
 * Process all unprocessed batches
 */
export async function processUnprocessedBatches(onProgress = null, skipProfileSwitch = false, effectiveChatLength = null, allowQuietFallback = true, onBatchSettled = null) {
    const archiveId = getActiveArchiveId();
    const context = getContext();
    const chat = context.chat;
    const batchSize = getBatchSize();
    const batches = getBatches();
    const results = [];

    // Allow callers (auto-mode) to cap the effective length so trailing
    // "active" messages are never included in a complete batch.
    const chatLength = effectiveChatLength ?? chat.length;
    const completeBatches = Math.floor(chatLength / batchSize);

    let consecutiveFailures = 0;
    const MAX_CONSECUTIVE_FAILURES = 2;
    const notifyBatchSettled = (details) => {
        if (!onBatchSettled) return;
        try {
            onBatchSettled(details);
        } catch (error) {
            debugWarn('Batch completion callback failed:', error);
        }
    };

    for (let i = 0; i < completeBatches; i++) {
        if (!archiveId || getActiveArchiveId() !== archiveId) break;
        const startIndex = i * batchSize;
        const endIndex = startIndex + batchSize - 1;

        const existing = batches.find(b => b.startIndex === startIndex && b.endIndex === endIndex);
        if (existing?.suppressed && !existing.dirty) {
            results.push(existing);
            continue;
        }
        if (existing && existing.summary && !existing.dirty) {
            results.push(existing);
            continue;
        }

        const batchType = (i === 0) ? 'establishment' : 'regular';

        if (onProgress) {
            onProgress({ current: i + 1, total: completeBatches, type: batchType });
        }

        try {
            const batch = await processBatch(startIndex, endIndex, i, existing, skipProfileSwitch, batchType, allowQuietFallback);
            results.push(batch);
            consecutiveFailures = 0; // Reset on success
            notifyBatchSettled({ current: i + 1, total: completeBatches, type: batchType, batch, error: null });
        } catch (error) {
            console.error(`Summarizer: Failed to process batch ${i}:`, error);
            results.push({ error: error.message, index: i });
            consecutiveFailures++;
            notifyBatchSettled({ current: i + 1, total: completeBatches, type: batchType, batch: null, error });

            if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                const remaining = completeBatches - i - 1;
                debugWarn(`${MAX_CONSECUTIVE_FAILURES} consecutive failures — aborting remaining ${remaining} batch(es). Backend may be down.`);
                toastr.error(`Summarizer stopped after ${MAX_CONSECUTIVE_FAILURES} consecutive failures. Check your connection profile / backend.`, 'Summarizer', { timeOut: 8000 });
                break;
            }
        }
    }

    return results;
}

/**
 * Generate comprehensive summary from all batches
 */
export async function generateComprehensive(skipProfileSwitch = false) {
    const archiveId = getActiveArchiveId();
    const correctionRevision = getCorrectionRevision();
    const context = getContext();
    const allBatches = getBatches().filter(b => !b.dirty && !b.suppressed && b.summary);
    const batches = getBackboneBatches();

    if (allBatches.length === 0) {
        throw new Error('No batch summaries available to create a comprehensive summary');
    }

    const groupInfo = getGroupInfo();
    const isGroup = !!groupInfo;
    const charName = isGroup ? null : (context.characters?.[context.characterId]?.name || 'Character');
    const sourceIds = new Set(allBatches.map(batch => batch.id));
    const pinnedQuotes = getPinnedQuotes().filter(quote => sourceIds.has(quote.batchId));
    const commonInputsOnly = allBatches.length === batches.length
        && !allBatches.some(batch => batch.characterMemories?.length);

    // Raw opening/trailing messages carry no memory policy. The backbone uses
    // only eligible batch summaries so scoped facts cannot leak through a raw tail.
    const prompt = buildComprehensivePrompt(allBatches, { pinnedQuotes, isGroup, charName });
    // Comprehensive summaries are the longest output (up to 24-32 sentences plus
    // 8 quotes for long stories). Give CMRS an explicit, generous token ceiling so
    // the response isn't silently truncated by the connection profile's default,
    // which would cut off the closing </summary> tag and cause a parse failure.
    const requestRecap = promptText => callLLM(promptText, skipProfileSwitch, 8192, true, { standalone: true });
    const response = await requestRecap(prompt);
    const parsed = parseResponse(response);
    let contextText = '';
    if (commonInputsOnly) {
        contextText = parsed.summary;
    } else if (batches.length > 0) {
        // Generate the prompt-facing text from a separate, restricted input so
        // scoped memories cannot bleed into it through the model's attention.
        const backbonePrompt = buildComprehensivePrompt(batches, { purpose: 'backbone' });
        const backboneResponse = await requestRecap(backbonePrompt);
        contextText = parseResponse(backboneResponse).summary;
    }

    // Normalize a quote string for fuzzy dedup — lowercase, collapse whitespace,
    // strip leading/trailing punctuation so minor LLM variations still match.
    const normalizeQuote = (s) => (s || '').toLowerCase().replace(/[\s]+/g, ' ').replace(/[""''.,!?;:…—\-]+/g, '').trim();
    const quoteKey = (speaker, text) => `${normalizeQuote(speaker)}::${normalizeQuote(text)}`;

    // Merge pinned quotes into the result: ensure all pinned quotes are present
    // even if the LLM missed them, and preserve their pinned flag
    const finalQuotes = [...parsed.quotes];
    for (const pq of pinnedQuotes) {
        const pqKey = quoteKey(pq.speaker, pq.text);
        const alreadyIncluded = finalQuotes.some(q =>
            quoteKey(q.speaker, q.text) === pqKey,
        );
        if (!alreadyIncluded) {
            finalQuotes.push({
                speaker: pq.speaker,
                text: pq.text,
                context: pq.context,
            });
        }
    }

    // Mark which quotes in the final set are pinned
    const pinnedKeys = new Set(pinnedQuotes.map(pq => quoteKey(pq.speaker, pq.text)));
    finalQuotes.forEach(q => {
        if (pinnedKeys.has(quoteKey(q.speaker, q.text))) {
            q.pinned = true;
        }
    });

    if (!archiveId || getActiveArchiveId() !== archiveId || correctionRevision !== getCorrectionRevision()) {
        throw new Error('Chat or source memories changed during recap generation; discarded the result.');
    }
    return setComprehensiveSummary({
        text: parsed.summary,
        contextText,
        quotes: finalQuotes,
        metadata: {
            ...getCurrentChatMetadata(),
            excludedScopedMemories: Math.max(0, allBatches.length - batches.length),
        },
        basedOnBatches: allBatches.map(batch => batch.id),
        basedOnBackboneBatches: batches.map(batch => batch.id),
        backboneSignature: getComprehensiveBackboneSignature(),
        archiveSignature: getComprehensiveArchiveSignature(),
        correctionRevision,
    });
}

/**
 * Regenerate a specific batch
 */
export async function regenerateBatch(batchId) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error(`Batch ${batchId} not found`);
    const { startIndex, endIndex } = batch;
    const context = getContext();
    const source = context.chat.slice(startIndex, endIndex + 1);
    const available = source.filter(message => message && !message.is_disabled);
    const includeHidden = available.length > 0 && available.every(isUserHidden);

    if (includeHidden) {
        const archiveId = getActiveArchiveId();
        const signature = sourceSignature(source);
        const confirmed = await context.callGenericPopup(
            'All available source messages in this batch are hidden from the chat prompt. Use them to regenerate this summary?',
            'confirm', '', { okButton: 'Regenerate', cancelButton: 'Cancel' },
        );
        if (!confirmed) return null;
        if (getActiveArchiveId() !== archiveId || getBatch(batchId) !== batch
            || sourceSignature(getContext().chat.slice(startIndex, endIndex + 1)) !== signature) {
            throw new Error('Chat or batch source changed. Reopen the batch to regenerate it.');
        }
    }

    const batchIndex = getBatches().indexOf(batch);
    return processBatch(startIndex, endIndex, batchIndex, batch, false, null, true, { includeHidden });
}

/**
 * Regenerate comprehensive summary
 */
export async function regenerateComprehensive() {
    return await generateComprehensive();
}
