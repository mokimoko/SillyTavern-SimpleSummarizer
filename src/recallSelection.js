import { getCharacterMemoryImportance, isCharacterMemoryEligible, normalizeCharacterMemories } from './characterMemories.js';
import { KNOWLEDGE_MODES, normalizeKnowledge } from './memoryPolicy.js';

const STOP_WORDS = new Set('the and but for with from that this their they them there here what when where which who why how was were has have had does did not you your she her him his our are can could would should said says told felt feels feeling earlier recent'.split(' '));
const termCache = new Map();

/** Bounded text cache; changed text gets a new entry without mutation tracking. */
export function recallTerms(text) {
    const value = String(text || '');
    if (termCache.has(value)) return termCache.get(value);
    const result = new Set((value.normalize('NFKC').toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
        .filter(word => word.length > 2 && !STOP_WORDS.has(word)));
    termCache.set(value, result);
    if (termCache.size > 512) termCache.delete(termCache.keys().next().value);
    return result;
}

export function topicOverlap(left, right, names = []) {
    const excluded = new Set(names.flatMap(name => [...recallTerms(name)]));
    const other = recallTerms(right);
    return [...recallTerms(left)].filter(word => !excluded.has(word) && other.has(word)).length;
}

/** Parents must already pass source, keyword and delivery gates. */
export function selectIndependentCharacterMemories(batches, selectedIds, query, audience, restrictionsEnabled) {
    const candidates = [];
    for (const batch of batches) {
        if (selectedIds.has(batch.id)) continue;
        for (const memory of normalizeCharacterMemories(batch.characterMemories)) {
            if (!isCharacterMemoryEligible(memory, audience, restrictionsEnabled)) continue;
            const relevance = topicOverlap(memory.text, query, memory.knownBy.names);
            if (!relevance) continue;
            const quotes = memory.quotes.filter(quote => !quote.pinned);
            const tokens = Math.ceil((memory.text.length + quotes.reduce((sum, quote) =>
                sum + quote.speaker.length + quote.text.length + quote.context.length + 12, 0) + 120) / 4);
            candidates.push({ batch, memory, relevance, tokens,
                importance: getCharacterMemoryImportance(memory, batch.importance) });
        }
    }
    candidates.sort((a, b) => b.relevance - a.relevance
        || b.importance - a.importance
        || b.batch.startIndex - a.batch.startIndex);
    const selected = [];
    let tokens = 0;
    for (const candidate of candidates) {
        if (tokens + candidate.tokens > 400) continue;
        selected.push(candidate);
        tokens += candidate.tokens;
        if (selected.length === 3) break;
    }
    return selected;
}

function knowledgeKey(value) {
    const knowledge = normalizeKnowledge(value);
    return JSON.stringify([knowledge.mode,
        [...knowledge.characters].sort(), [...knowledge.names].sort()]);
}

// Keep wording, attribution, negation and numbers. Only normalize typography/spacing.
function statementKey(text) {
    return String(text || '').normalize('NFKC').toLocaleLowerCase()
        .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
        .replace(/\s+/g, ' ').trim().replace(/\.$/, '').trim();
}

/** Compare complete statements only, never a substring inside an attributed claim. */
export function containsStatement(text, statement) {
    const target = statementKey(statement);
    if (!target) return false;
    return statementKey(text) === target || String(text || '').split(/(?<=[.!?])\s+|\n+/)
        .some(sentence => statementKey(sentence) === target);
}

/** Only suppress a source-linked record when an equivalent audience actually receives it. */
export function isLoreRepresented(record, includedItems) {
    if (!record.sourceBatchId) return false;
    const scope = knowledgeKey(record.knowledge);
    return includedItems.some(item => item.batch.id === record.sourceBatchId
        && item.body && knowledgeKey(item.knowledge) === scope
        && containsStatement(item.body, record.text));
}

export function isEmotionalRecallRepresented(recall, includedItems) {
    const scope = knowledgeKey({ mode: KNOWLEDGE_MODES.SELECTED,
        names: [recall.memory.subject.name], characters: recall.memory.subject.card ? [recall.memory.subject.card] : [] });
    return includedItems.some(item => item.batch.id === recall.batch.id && item.body
        && knowledgeKey(item.knowledge) === scope
        && containsStatement(item.body, recall.memory.experience)
        && (!recall.memory.response || containsStatement(item.body, recall.memory.response)));
}
