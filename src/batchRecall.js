import { getBatchMemoryPolicy, getKeywordMatches } from './memoryPolicy.js';

const STOP_WORDS = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'is', 'are',
    'was', 'were', 'be', 'been', 'it', 'its', 'with', 'for', 'as', 'that', 'this',
    'she', 'he', 'they', 'her', 'his', 'their', 'you', 'your', 'i', 'my', 'we', 'him',
    'them', 'had', 'has', 'have', 'not', 'no', 'so', 'if', 'then', 'than', 'from',
    'by', 'about', 'into', 'out', 'up', 'down', 'over', 'after', 'before', 'when',
    'while', 'who', 'what', 'which', 'there', 'here', 'said', 'says',
]);

const termCache = new Map();
function terms(text) {
    const value = String(text || '');
    if (termCache.has(value)) return termCache.get(value);
    const result = new Set((value.normalize('NFKC').toLocaleLowerCase()
        .match(/[\p{L}\p{N}]+/gu) || []).filter(term => term.length > 1 && !STOP_WORDS.has(term)));
    termCache.set(value, result);
    if (termCache.size > 512) termCache.delete(termCache.keys().next().value);
    return result;
}

/** Rank already-eligible batches; this never overrides delivery or source gates. */
export function rankBatchesForRecall(batches, queryText = '', offset = 0, {
    sceneQuery = [{ text: queryText, weight: 1 }],
    slotCount = batches.length,
} = {}) {
    if (!batches.length) return [];
    batches = [...new Map(batches.map(batch => [batch.id, batch])).values()];
    const query = new Map();
    for (const { text, weight } of sceneQuery) {
        for (const term of terms(text)) query.set(term, Math.max(query.get(term) || 0, weight));
    }
    const documents = batches.map(batch => terms(batch.summary));
    const frequency = new Map();
    for (const document of documents) {
        for (const term of query.keys()) {
            if (document.has(term)) frequency.set(term, (frequency.get(term) || 0) + 1);
        }
    }
    // Ubiquitous words (often character names) are not strong scene evidence.
    const commonThreshold = Math.max(2, Math.ceil(batches.length * 0.75));
    const scored = batches.map((batch, index) => {
        const policy = getBatchMemoryPolicy(batch);
        let relevance = 0;
        let sceneRelevance = 0;
        for (const [term, weight] of query) {
            if (!documents[index].has(term)) continue;
            const score = weight * Math.log(1 + batches.length / (1 + frequency.get(term)));
            relevance += score;
            if (frequency.get(term) < commonThreshold) sceneRelevance += score;
        }
        return {
            batch,
            // Keywords aid ranking even when they do not gate delivery.
            matches: getKeywordMatches(policy.keywords, queryText).length,
            importance: Number.isFinite(batch.importance) ? batch.importance : 5,
            relevance,
            sceneRelevance,
            rotation: ((index + offset) % batches.length) / batches.length,
        };
    });
    scored.sort((a, b) => b.matches - a.matches || b.importance - a.importance
        || b.relevance - a.relevance || a.rotation - b.rotation);

    // Reserve roughly half the available slots for distinctive scene matches.
    // Unfilled slots retain the keyword/importance/rotation fallback above.
    const sceneSlots = Math.ceil(Math.max(0, Math.min(slotCount, batches.length)) / 2);
    const sceneMatches = scored.filter(item => item.sceneRelevance > 0)
        .sort((a, b) => b.sceneRelevance - a.sceneRelevance || b.matches - a.matches
            || b.importance - a.importance || a.rotation - b.rotation).slice(0, sceneSlots);
    const sceneIds = new Set(sceneMatches.map(item => item.batch.id));
    return [...sceneMatches, ...scored.filter(item => !sceneIds.has(item.batch.id))].map(item => item.batch);
}
