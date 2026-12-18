/**
 * promptInjection.js — Prompt injection for Summarizer
 *
 * Simple, hardcoded placement using setExtensionPrompt (NOT Prompt Manager):
 *   - Batch summaries → IN_CHAT position, depth 9999, role SYSTEM
 *   - Context Archives → IN_CHAT position, depth 10000, role SYSTEM
 *   - Comprehensive summary of current chat → user places via {{comprehensive_summary}} macro
 */
import { getContext } from '../../../../extensions.js';
import {
    isEnabled,
    getSetting,
    getPromptSettings,
    getBatches,
    getBatchesToInject,
    getPinnedQuotes,
    getBatch,
    isBatchEligible,
    getCurrentMemoryAudience,
    getMemoryAudienceSignature,
    getLoreRecords,
    getLoreState,
    getChatMetadata,
    getMemoryRevision,
} from './storage.js';
import { selectIndependentCharacterMemories, isLoreRepresented, isEmotionalRecallRepresented } from './recallSelection.js';
import { selectLoreForPrompt } from './lore.js';
import { resolveKnowledgeNames } from './memoryIdentity.js';
import { rankBatchesForRecall } from './batchRecall.js';
import { buildSceneRecallQuery } from './sceneRecall.js';
import { allocateMemoryBudget } from './memoryBudget.js';
import { getBatchMemoryPolicy, KNOWLEDGE_MODES } from './memoryPolicy.js';
import {
    getCharacterMemoryKnowledge,
    getCharacterMemoryImportance,
    isCharacterMemoryEligible,
    normalizeCharacterMemories,
} from './characterMemories.js';
import {
    getEmotionalMemoryKnowledge,
    selectEmotionalRecall,
} from './emotionalMemory.js';
import {
    buildContextArchivesContent,
    getAssignedArchives,
    getConfig as getCAConfig,
    getPlacementConfig as getCAPlacement,
    isContextArchivesEnabled,
} from './contextArchives.js';

const PROMPT_IDENTIFIER = 'summarizer_batches';
const CA_PROMPT_IDENTIFIER = 'summarizer_context_archives';
const LORE_PROMPT_IDENTIFIER = 'summarizer_lore';

// Hardcoded injection settings
// Position 1 = IN_CHAT (injected into message list at depth)
// High depth = before all chat messages (effectively "before chat history")
// Higher depth appears earlier in chat, so CA (10000) comes before batches (9999)
// Role 0 = SYSTEM (extension_prompt_roles.SYSTEM)
const INJECTION_POSITION = 1;
const BATCH_DEPTH = 9999;
const CA_DEPTH = 10000;
const LORE_DEPTH = 9998;
const INJECTION_ROLE = 0;

// Signature-based cache to avoid rebuilding when nothing changed
let lastContentSignature = null;
let lastContentResult = null;
let lastBatchPlan = { selectedIds: new Set(), items: [], usedTokens: 0, omitted: [] };
let signatureData = null;
let signatureEpoch = 0;

const estimateTokens = text => Math.ceil(String(text || '').length / 4);

function getSharedMemoryParts() {
    const requested = getSetting('sharedMemoryBudgetTokens');
    if (!Number.isFinite(Number(requested)) || Number(requested) <= 0) return null;
    const archivesActive = getCAPlacement().includeInPrompts !== false
        && isContextArchivesEnabled() && getAssignedArchives().length > 0;
    return allocateMemoryBudget(requested, {
        archivesEnabled: archivesActive,
        archiveLimit: getCAConfig().maxTokens || 2000,
        loreEnabled: getSetting('loreEnabled'),
        loreLimit: getSetting('loreBudgetTokens'),
    });
}

/**
 * Build content signature to detect changes
 */
function getContentSignature(queryText, sceneQuery) {
    const context = getContext();
    const chat = context.chat;
    const data = getChatMetadata();
    if (data !== signatureData) { signatureData = data; signatureEpoch++; }
    // All supported memory mutations advance the metadata revision. Replacing
    // the data object on import/load also invalidates without hashing the story.
    const batchSig = `${signatureEpoch}:${getMemoryRevision()}:${data.rotationOffset || 0}`;
    // The relevance query is the recent scene; fold a cheap fingerprint of it in
    // so selection refreshes as the scene moves, not only when batches change.
    // Length alone collides across different same-length scenes, so use a fast
    // rolling char hash (djb2-ish) — enough to detect the scene actually changed.
    const q = [queryText, ...sceneQuery.map(part => `${part.weight}:${part.text}`)].join('\u241e');
    let querySig = 0;
    for (let i = 0; i < q.length; i++) querySig = ((querySig << 5) - querySig + q.charCodeAt(i)) | 0;
    const parts = getSharedMemoryParts();
    return `${context.chatId}:${chat?.length || 0}:${batchSig}:${getSetting('maxSummariesInContext')}:${getSetting('alwaysKeepFirstNBatches')}:${getSetting('alwaysKeepLastNBatches')}:${getSetting('enableCharacterRestrictions')}:e${getSetting('emotionalRecallEnabled')}:b${parts?.batch ?? 'off'}:a${getMemoryAudienceSignature()}:q${querySig}`;
}

/**
 * Build the relevance query from the current scene: the most recent few
 * non-hidden messages, which is what the injected summaries should be
 * relevant *to*. Kept small (last 4, capped length) so token overlap reflects
 * the immediate moment rather than the whole tail. Mirrors generator.js's
 * hidden-message handling loosely — is_system messages are skipped so ghosted
 * lines and narrator scaffolding don't skew the query.
 */
export function getRecentSceneQuery() {
    const context = getContext();
    const chat = context.chat;
    if (!chat?.length) return '';
    const parts = [];
    for (let i = chat.length - 1; i >= 0 && parts.length < 4; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.is_disabled) continue;
        if (typeof m.mes === 'string' && m.mes.trim()) parts.push(m.mes);
    }
    return parts.join(' ').slice(0, 2000);
}

export function getRecentSceneRecallQuery() {
    return buildSceneRecallQuery(getContext().chat);
}

/**
 * Build the prompt content from batch summaries
 */
function escapeXmlAttribute(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function formatCharacterMemory(memory, label, quotes = memory.quotes || []) {
    let text = `${label} — limited knowledge:\n${memory.text}`;
    if (quotes.length > 0) {
        text += '\n' + quotes.map(quote => {
            let line = `  ${quote.speaker}: "${quote.text}"`;
            if (quote.context?.trim()) line += ` (${quote.context})`;
            return line;
        }).join('\n');
    }
    return text;
}

function formatEmotionalRecall(recall) {
    const { memory } = recall;
    const name = memory.subject.name;
    let text = `Emotional echo for ${name}: ${memory.experience}`;
    if (memory.response) text += ` Earlier response: ${memory.response}`;
    return `${text}\nUse only as possible subtext; do not replay the event or force a flashback.`;
}

function formatMemory(batch, label, quotes = batch.quotes || []) {
    let text = `${label}:\n${batch.summary}`;
    if (quotes.length > 0) {
        text += '\n' + quotes.map(quote => {
            let line = `  ${quote.speaker}: "${quote.text}"`;
            if (quote.context?.trim()) line += ` (${quote.context})`;
            return line;
        }).join('\n');
    }
    return text;
}

function renderKnowledgeGroups(items) {
    const common = [];
    const narrator = [];
    const selected = new Map();

    for (const item of items) {
        const knowledge = item.knowledge || getBatchMemoryPolicy(item.batch).knowledge;
        if (knowledge.mode === KNOWLEDGE_MODES.NARRATOR) {
            narrator.push(item.text);
            continue;
        }
        if (knowledge.mode === KNOWLEDGE_MODES.SELECTED) {
            const names = resolveKnowledgeNames(knowledge, getContext().characters || []).sort((a, b) => a.localeCompare(b));
            if (names.length === 0) {
                narrator.push(item.text);
                continue;
            }
            const key = names.join('\u241f');
            if (!selected.has(key)) selected.set(key, { names, memories: [] });
            selected.get(key).memories.push(item.text);
            continue;
        }
        common.push(item.text);
    }

    const sections = [];
    if (common.length > 0) {
        sections.push(`<common_memories>\n${common.join('\n\n')}\n</common_memories>`);
    }
    if (narrator.length > 0) {
        sections.push(`<narrator_only_memories>\nThese facts are known to the narrator, but characters must not act as though they know them unless the story establishes that knowledge.\n\n${narrator.join('\n\n')}\n</narrator_only_memories>`);
    }
    for (const { names, memories } of selected.values()) {
        const list = names.join(', ');
        sections.push(`<character_memories known_by="${escapeXmlAttribute(list)}">\nThese records are limited to ${list}. Preserve attributed beliefs, suspicions and claims as such, not confirmed truth. The narrator may use them without granting this knowledge to other characters.\n\n${memories.join('\n\n')}\n</character_memories>`);
    }
    return sections.join('\n\n');
}

export function buildPromptContent() {
    if (!isEnabled()) {
        lastContentSignature = null;
        lastBatchPlan = { selectedIds: new Set(), usedTokens: 0, omitted: [] };
        return '';
    }

    const context = getContext();
    const chat = context.chat;
    if (!chat?.length) {
        lastContentSignature = null;
        lastBatchPlan = { selectedIds: new Set(), usedTokens: 0, omitted: [] };
        return '';
    }

    // Check cache
    const queryText = getRecentSceneQuery();
    const sceneQuery = buildSceneRecallQuery(chat);
    const sig = getContentSignature(queryText, sceneQuery);
    if (sig === lastContentSignature && lastContentResult !== null) {
        return lastContentResult;
    }

    // Weighted excerpts improve ranking without broadening keyword activation
    // or changing the query used by private, emotional, and Lore recall.
    const sharedParts = getSharedMemoryParts();
    const batchesToInject = getBatchesToInject(chat.length, queryText, sceneQuery);
    const selectedIds = new Set(batchesToInject.map(batch => batch.id));
    const audience = getCurrentMemoryAudience();
    const restrictionsEnabled = getSetting('enableCharacterRestrictions') !== false;
    const eligibleBatches = getBatches().filter(batch => isBatchEligible(batch, queryText, { audience, restrictionsEnabled }));
    const independentMemories = selectIndependentCharacterMemories(eligibleBatches, selectedIds,
        queryText, audience, restrictionsEnabled);
    const emotionalRecall = getSetting('emotionalRecallEnabled') === true
        ? selectEmotionalRecall(getBatches().filter(batch => isBatchEligible(batch, queryText, {
            ignoreKeywordActivation: true,
            audience,
            restrictionsEnabled,
        })), audience, queryText)
        : null;

    // Pinning is an explicit always-recall override for keyword activation, but
    // hard card/tag restrictions and knowledge instructions still apply.
    const extraPinned = getPinnedQuotes().filter(quote => {
        if (!sharedParts && selectedIds.has(quote.batchId)) return false;
        const source = getBatch(quote.batchId);
        if (!source || !isBatchEligible(source, queryText, {
            ignoreKeywordActivation: true,
            audience,
            restrictionsEnabled,
        })) return false;
        return !quote.characterMemory
            || isCharacterMemoryEligible(quote.characterMemory, audience, restrictionsEnabled);
    });

    if (batchesToInject.length === 0 && independentMemories.length === 0 && extraPinned.length === 0 && !emotionalRecall) {
        lastBatchPlan = { selectedIds: new Set(), usedTokens: 0, omitted: [] };
        lastContentSignature = sig;
        lastContentResult = '';
        return '';
    }

    const preamble = `These summaries describe events that occurred earlier in the story, presented in chronological order. They provide context for understanding the current situation but should not dictate the phrasing, tone, or style of future narration. Use them as factual reference, not as templates.`;

    // Source order is known; elapsed story time is not.
    const whenPhrase = batch => batch.type === 'establishment' ? 'Story Opening'
        : `Earlier events (messages ${batch.startIndex + 1}–${batch.endIndex + 1})`;

    const memoryItems = [];
    for (const batch of batchesToInject) {
        let label;
        if (batch.type === 'establishment') {
            label = 'Story Opening';
        } else {
            label = whenPhrase(batch);
        }

        memoryItems.push({ batch, kind: 'batch', body: batch.summary,
            knowledge: getBatchMemoryPolicy(batch).knowledge, text: formatMemory(batch, label,
            sharedParts ? (batch.quotes || []).filter(quote => !quote.pinned) : undefined) });
        for (const memory of normalizeCharacterMemories(batch.characterMemories)) {
            if (!isCharacterMemoryEligible(memory, audience, restrictionsEnabled)) continue;
            memoryItems.push({
                batch,
                kind: 'character',
                importance: getCharacterMemoryImportance(memory, batch.importance),
                body: memory.text,
                knowledge: getCharacterMemoryKnowledge(memory),
                text: formatCharacterMemory(memory, label,
                    sharedParts ? memory.quotes.filter(quote => !quote.pinned) : undefined),
            });
        }
    }

    for (const { batch, memory, relevance, importance } of independentMemories) {
        memoryItems.push({ batch, kind: 'character', independent: true, relevance, importance,
            body: memory.text, knowledge: getCharacterMemoryKnowledge(memory),
            text: formatCharacterMemory(memory, whenPhrase(batch), memory.quotes.filter(quote => !quote.pinned)) });
    }
    memoryItems.sort((a, b) => a.batch.startIndex - b.batch.startIndex);

    for (const quote of extraPinned) {
        const batch = getBatch(quote.batchId);
        if (!batch) continue;
        let quoteLine = `Key Moment (user-pinned):\n  ${quote.speaker}: "${quote.text}"`;
        if (quote.context?.trim()) quoteLine += ` (${quote.context})`;
        memoryItems.push({
            batch,
            kind: 'pinned',
            knowledge: quote.characterMemory
                ? getCharacterMemoryKnowledge(quote.characterMemory)
                : undefined,
            text: quoteLine,
        });
    }

    if (emotionalRecall) {
        memoryItems.push({
            batch: emotionalRecall.batch,
            kind: 'emotional',
            knowledge: getEmotionalMemoryKnowledge(emotionalRecall.memory),
            text: formatEmotionalRecall(emotionalRecall),
        });
    }

    let includedItems = memoryItems;
    let budgetRanked = [];
    let budgetSelected = new Set();
    const budgetOmitted = [];
    if (sharedParts) {
        const recentCount = Math.max(0, Number(getSetting('alwaysKeepLastNBatches')) || 0);
        const openingCount = Math.max(0, Number(getSetting('alwaysKeepFirstNBatches')) || 0);
        const newestBatchId = batchesToInject.at(-1)?.id;
        const recentIds = new Set((recentCount ? batchesToInject.slice(-recentCount) : []).map(batch => batch.id));
        const openingIds = new Set(batchesToInject.slice(0, openingCount).map(batch => batch.id));
        const isMiddle = batch => !recentIds.has(batch.id) && !openingIds.has(batch.id);
        // Use the same candidate pool and rotation as count selection, so packing
        // cannot erase scene priority by recomputing rarity on only the winners.
        const recallRanks = new Map(rankBatchesForRecall(eligibleBatches.filter(isMiddle)
            .sort((a, b) => a.startIndex - b.startIndex), queryText,
            (getChatMetadata().rotationOffset || 0) + chat.length,
            { sceneQuery, slotCount: batchesToInject.filter(isMiddle).length })
            .map((batch, index) => [batch.id, index]));
        budgetRanked = memoryItems.map((item, index) => {
            const group = item.kind === 'batch' && item.batch.id === newestBatchId ? -1
                : item.kind === 'pinned' ? 0
                : item.independent ? 2.5
                : item.kind === 'emotional' ? 7
                : recentIds.has(item.batch.id) ? (item.kind === 'batch' ? 1 : 2)
                    : openingIds.has(item.batch.id) ? (item.kind === 'batch' ? 3 : 4)
                        : (item.kind === 'batch' ? 5 : 6);
            return { item, index, group, tokens: estimateTokens(item.text) + 20 };
        }).sort((a, b) => a.group - b.group
            || (a.group === 2.5 ? b.item.relevance - a.item.relevance : 0)
            || (a.item.kind === 'character' && b.item.kind === 'character' ? b.item.importance - a.item.importance : 0)
            || (a.group >= 5 ? recallRanks.get(a.item.batch.id) - recallRanks.get(b.item.batch.id) : 0)
            || (a.group === 1 || a.group === 2 ? b.item.batch.startIndex - a.item.batch.startIndex : 0)
            || a.index - b.index);
        let usedTokens = estimateTokens(preamble) + 50;
        for (const entry of budgetRanked) {
            if (usedTokens + entry.tokens > sharedParts.batch) {
                budgetOmitted.push({ kind: entry.item.kind, batchId: entry.item.batch.id });
                continue;
            }
            budgetSelected.add(entry.index);
            usedTokens += entry.tokens;
        }
        includedItems = memoryItems.filter((_, index) => budgetSelected.has(index));
    }
    const withoutRepeatedEcho = items => emotionalRecall && isEmotionalRecallRepresented(emotionalRecall, items)
        ? items.filter(item => item.kind !== 'emotional') : items;
    includedItems = withoutRepeatedEcho(includedItems);
    const renderContent = items => `<prior_events>\n${preamble}\n\n${renderKnowledgeGroups(items)}\n</prior_events>`;
    let content = includedItems.length ? renderContent(includedItems) : '';
    if (sharedParts) {
        // Group wrappers can cost more than the item estimate, especially with
        // several private audiences. Remove the lowest priority item if needed.
        for (const entry of budgetRanked.slice().reverse()) {
            if (!content || estimateTokens(content) <= sharedParts.batch) break;
            if (!budgetSelected.delete(entry.index)) continue;
            budgetOmitted.push({ kind: entry.item.kind, batchId: entry.item.batch.id });
            includedItems = withoutRepeatedEcho(memoryItems.filter((_, index) => budgetSelected.has(index)));
            content = includedItems.length ? renderContent(includedItems) : '';
        }
    }
    lastBatchPlan = {
        selectedIds: new Set(includedItems.filter(item => item.kind === 'batch').map(item => item.batch.id)),
        items: includedItems,
        usedTokens: estimateTokens(content),
        omitted: budgetOmitted,
    };
    if (!includedItems.length) {
        lastContentSignature = sig;
        lastContentResult = '';
        return '';
    }
    lastContentSignature = sig;
    lastContentResult = content;
    return content;
}

export function getInjectedBatchIds() {
    if (getPromptSettings().includeInPrompts === false) return new Set();
    buildPromptContent();
    return lastBatchPlan.selectedIds;
}

function escapeLoreText(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderLoreContent(selected) {
    if (!selected.length) return '';
    const items = selected.map(record => ({
        knowledge: record.knowledge,
        text: `${record.anchor ? 'Ongoing story anchor' : record.status === 'resolved' ? 'Past lore' : 'Relevant lore'}: ${escapeLoreText(record.text)}`,
    }));
    return `<summarizer_lore>\nThese records preserve story details, including attributed claims and beliefs. Keep their stated source, uncertainty, denials, and plan/outcome distinctions; a belief is not confirmed truth. Respect each knowledge boundary; do not make a character know a narrator-only or limited-knowledge detail.\n\n${renderKnowledgeGroups(items)}\n</summarizer_lore>`;
}

export function getLoreInjectionPreview() {
    const shared = getSharedMemoryParts();
    const configuredLoreBudget = getSetting('loreBudgetTokens');
    if (!isEnabled() || !getSetting('loreEnabled')) return { selected: [], omitted: [], excluded: [], stale: [], covered: [], usedTokens: 0, budgetTokens: configuredLoreBudget, shared: null };
    const loreState = getLoreState();
    const allRecords = loreState.records;
    if (!allRecords.length) return { selected: [], omitted: [], excluded: [], stale: [], covered: [], usedTokens: 0, budgetTokens: configuredLoreBudget, shared: null };
    const query = getRecentSceneQuery();
    const batches = new Map(getBatches().map(batch => [batch.id, batch]));
    if (getPromptSettings().includeInPrompts !== false) buildPromptContent();
    const batchUsed = getPromptSettings().includeInPrompts === false ? 0 : lastBatchPlan.usedTokens;
    const budgetTokens = shared
        ? Math.min(configuredLoreBudget, shared.lore + Math.max(0, shared.batch - batchUsed))
        : configuredLoreBudget;
    const representedItems = getPromptSettings().includeInPrompts === false ? [] : (lastBatchPlan.items || []);
    const stale = allRecords.filter(record => record.needsReview || (record.sourceBatchId
        && (!batches.has(record.sourceBatchId) || batches.get(record.sourceBatchId).dirty
            || batches.get(record.sourceBatchId).suppressed)));
    const staleIds = new Set(stale.map(record => record.id));
    const covered = [];
    const resolved = [];
    const records = allRecords.filter(record => {
        if (staleIds.has(record.id)) return false;
        if (loreState.resolvedBy.has(record.id)) {
            resolved.push({ record, reason: 'Resolved by later cited evidence; retained in Lore history' });
            return false;
        }
        if (isLoreRepresented(record, representedItems)) {
            covered.push(record);
            return false;
        }
        return true;
    });
    const selection = selectLoreForPrompt(records, {
        query,
        budgetTokens,
        audience: getCurrentMemoryAudience(),
    });
    selection.excluded.push(...resolved);
    if (shared) {
        while (selection.selected.length && estimateTokens(renderLoreContent(selection.selected)) > budgetTokens) {
            selection.omitted.push(selection.selected.pop());
        }
        selection.usedTokens = estimateTokens(renderLoreContent(selection.selected));
    }
    return { ...selection, stale, covered, shared: shared && {
        totalTokens: shared.total,
        batchTokens: getPromptSettings().includeInPrompts === false ? 0 : lastBatchPlan.usedTokens,
        archiveAllowance: shared.archive,
        batchOmitted: getPromptSettings().includeInPrompts === false ? [] : lastBatchPlan.omitted,
    } };
}

export function buildLorePromptContent() {
    const { selected } = getLoreInjectionPreview();
    return renderLoreContent(selected);
}

// ============================================================
// Batch summaries injection
// ============================================================

/**
 * Apply the summarizer prompt using ST's extension prompt system.
 * Always injects directly before chat history (IN_CHAT position, depth 9999).
 */
export function applySummarizerPrompt() {
    const settings = getPromptSettings();
    const context = getContext();

    context.setExtensionPrompt(
        PROMPT_IDENTIFIER,
        settings.includeInPrompts === false ? '' : buildPromptContent(),
        INJECTION_POSITION, // 1 = IN_CHAT
        BATCH_DEPTH,        // 9999 = before all chat messages
        false,              // not scannable
        INJECTION_ROLE,     // 0 = SYSTEM
    );
    context.setExtensionPrompt(
        LORE_PROMPT_IDENTIFIER,
        buildLorePromptContent(),
        INJECTION_POSITION,
        LORE_DEPTH,
        false,
        INJECTION_ROLE,
    );
}

/**
 * Remove the summarizer prompt
 */
export function cleanupSummarizerPrompt() {
    try {
        const context = getContext();
        context.setExtensionPrompt(PROMPT_IDENTIFIER, '', 0, 0, false, 0);
        context.setExtensionPrompt(CA_PROMPT_IDENTIFIER, '', 0, 0, false, 0);
        context.setExtensionPrompt(LORE_PROMPT_IDENTIFIER, '', 0, 0, false, 0);
    } catch { /* ignore if context not ready */ }

    lastContentSignature = null;
    lastContentResult = null;
    caUpdateRevision++;
}

/**
 * Update the content of the existing prompt
 */
export function updateSummarizerPromptContent() {
    // Re-apply with fresh content
    applySummarizerPrompt();
}

/**
 * Invalidate the content cache so next update rebuilds
 */
export function invalidateSummarizerPromptCache() {
    lastContentSignature = null;
    lastContentResult = null;
}

/**
 * Refresh: cleanup then re-apply
 */
export function refreshSummarizerPrompt() {
    cleanupSummarizerPrompt();
    applySummarizerPrompt();
    applyContextArchivesPrompt();
}

// ============================================================
// Context Archives injection
// ============================================================

let caUpdateRevision = 0;

/**
 * Apply the context archives prompt.
 * Always injects directly before chat history AND before batch summaries
 * (IN_CHAT position, depth 9999, order 99 vs batch summaries at order 100).
 */
export function applyContextArchivesPrompt() {
    const placement = getCAPlacement();
    if (placement.includeInPrompts === false) return;

    updateContextArchivesPromptContent();
}

/**
 * Update context archives prompt content (async)
 */
export async function updateContextArchivesPromptContent() {
    const revision = ++caUpdateRevision;
    const placement = getCAPlacement();
    const shared = getSharedMemoryParts();
    if (shared) applySummarizerPrompt();
    if (placement.includeInPrompts === false) {
        // Clear it
        try {
            const context = getContext();
            context.setExtensionPrompt(CA_PROMPT_IDENTIFIER, '', 0, 0, false, 0);
        } catch { /* ignore */ }
        return;
    }

    try {
        const content = await buildContextArchivesContent(shared?.archive ?? null);
        if (revision !== caUpdateRevision) return;
        const context = getContext();

        context.setExtensionPrompt(
            CA_PROMPT_IDENTIFIER,
            content,
            INJECTION_POSITION, // 1 = IN_CHAT
            CA_DEPTH,           // 10000 = before batch summaries (higher depth = earlier)
            false,              // not scannable
            INJECTION_ROLE,     // 0 = SYSTEM
        );
    } catch (e) {
        console.error('[Summarizer] Failed to update context archives prompt:', e);
    }
}

/**
 * Clean up context archives prompt
 */
export function cleanupContextArchivesPrompt() {
    caUpdateRevision++;
    try {
        const context = getContext();
        context.setExtensionPrompt(CA_PROMPT_IDENTIFIER, '', 0, 0, false, 0);
    } catch { /* ignore */ }
}
