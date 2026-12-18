import { normalizeKnowledge, normalizeRestriction } from './memoryPolicy.js';
import { topicOverlap } from './recallSelection.js';

const sorted = values => [...values].map(value => String(value).toLocaleLowerCase()).sort();

function scopeKey(record) {
    const knowledge = normalizeKnowledge(record.knowledge);
    const restriction = normalizeRestriction(record.restriction);
    return JSON.stringify([knowledge.mode, sorted(knowledge.names), sorted(knowledge.characters),
        restriction.cardMode, sorted(restriction.characters), restriction.tagMode, sorted(restriction.tags)]);
}

/** Bind a resolution to the precise earlier record reviewed during generation. */
export function loreResolutionKey(record) {
    return JSON.stringify([record.text, record.category, record.status, scopeKey(record),
        record.sourceBatchId, record.sourceStartIndex, record.sourceEndIndex, record.editedAt]);
}

export function normalizeLoreEvidence(value) {
    return [...new Set((Array.isArray(value) ? value : [])
        .filter(index => Number.isInteger(index) && index >= 0))].slice(0, 8);
}

export function normalizeLoreResolutions(value) {
    const seen = new Set();
    return (Array.isArray(value) ? value : []).filter(link => {
        if (typeof link?.id !== 'string' || typeof link?.key !== 'string'
            || !link.id || !link.key || link.key.length > 10000 || seen.has(link.id)) return false;
        seen.add(link.id);
        return true;
    }).slice(0, 3).map(({ id, key }) => ({ id, key }));
}

function usable(record, batches) {
    const batch = batches.get(record.sourceBatchId);
    return Boolean(record.id && record.text && !record.needsReview
        && (!record.sourceBatchId || (batch && !batch.dirty && !batch.suppressed)));
}

function validEvidence(record, batch) {
    const evidence = normalizeLoreEvidence(record.evidence);
    return Boolean(batch && Number.isInteger(batch.startIndex) && Number.isInteger(batch.endIndex)
        && evidence.length && evidence.every(index =>
        index >= batch.startIndex && index <= batch.endIndex));
}

/** Derive state; never overwrite the earlier episode. Invalidated evidence restores it. */
export function evaluateLoreState(records = [], batches = []) {
    const byId = new Map(records.map(record => [record.id, record]));
    const byBatch = new Map(batches.map(batch => [batch.id, batch]));
    const resolvedBy = new Map();
    for (const later of records) {
        const source = byBatch.get(later.sourceBatchId);
        if (!usable(later, byBatch) || !validEvidence(later, source)) continue;
        for (const link of normalizeLoreResolutions(later.resolves)) {
            const earlier = byId.get(link.id);
            const priorSource = earlier && byBatch.get(earlier.sourceBatchId);
            if (!earlier || earlier.status === 'resolved' || !usable(earlier, byBatch)
                || !Number.isInteger(priorSource?.endIndex) || priorSource.endIndex >= source.startIndex
                || link.key !== loreResolutionKey(earlier) || scopeKey(earlier) !== scopeKey(later)) continue;
            if (!resolvedBy.has(earlier.id)) resolvedBy.set(earlier.id, []);
            resolvedBy.get(earlier.id).push(later.id);
        }
    }
    return {
        resolvedBy,
        records: records.map(record => resolvedBy.has(record.id)
            ? { ...record, status: 'resolved', anchor: false } : record),
    };
}

/** A small relevant set for the existing batch request, never a second model call. */
export function selectLoreResolutionCandidates(records, batches, startIndex, query) {
    const state = evaluateLoreState(records, batches);
    const byBatch = new Map(batches.map(batch => [batch.id, batch]));
    const candidates = records.filter(record => {
        const source = byBatch.get(record.sourceBatchId);
        return usable(record, byBatch) && record.status !== 'resolved' && !state.resolvedBy.has(record.id)
            && Number.isInteger(source?.endIndex) && source.endIndex < startIndex;
    }).map(record => ({ record, overlap: topicOverlap(record.text, query) }));
    candidates.sort((a, b) => b.overlap - a.overlap || Number(b.record.anchor) - Number(a.record.anchor)
        || (b.record.importance || 5) - (a.record.importance || 5)
        || (b.record.sourceEndIndex || 0) - (a.record.sourceEndIndex || 0));
    const selected = [];
    let chars = 0;
    for (const { record } of candidates) {
        // Long authored records cannot be safely shortened without losing attribution.
        if (record.text.length > 400 || chars + record.text.length + 160 > 4000) continue;
        selected.push({ ...record, resolutionKey: loreResolutionKey(record) });
        chars += record.text.length + 160;
        if (selected.length === 12) break;
    }
    return selected;
}

export function formatLoreResolutionCandidates(records) {
    if (!records.length) return '';
    return '\nEARLIER LORE FOR POSSIBLE RESOLUTION (reference only; not new evidence):\n'
        + JSON.stringify(records.map(record => ({ id: record.id, text: record.text,
            known_by: normalizeKnowledge(record.knowledge) })))
        + '\nClose an earlier record only when the NEW messages explicitly establish its completion, cancellation, correction, or replacement for the SAME people. '
        + 'A new claim or suspicion does not disprove an earlier fact or another person\'s belief. '
        + 'Preserve the earlier event as history; never treat being mentioned again as a resolution. '
        + 'The new entry must have the identical knowledge audience. If only some people learned the outcome, save their limited new detail without closing the earlier record.\n';
}

/** Check supplied IDs, current target identity, chronology, citations, and exact scope. */
export function validateLoreResolutions(candidate, supplied, currentRecords, batches, batch) {
    if (!validEvidence(candidate, batch)) return [];
    const allowed = new Map(supplied.map(record => [record.id, record]));
    const current = new Map(currentRecords.map(record => [record.id, record]));
    const byBatch = new Map(batches.map(item => [item.id, item]));
    const links = [];
    for (const id of new Set(candidate.resolutionIds || [])) {
        const shown = allowed.get(id);
        const target = current.get(id);
        const source = target && byBatch.get(target.sourceBatchId);
        if (!shown || !target || !usable(target, byBatch) || target.status === 'resolved'
            || !Number.isInteger(source?.endIndex) || source.endIndex >= batch.startIndex
            || shown.resolutionKey !== loreResolutionKey(target)
            || scopeKey(target) !== scopeKey(candidate)) continue;
        links.push({ id, key: shown.resolutionKey });
        if (links.length === 3) break;
    }
    return links;
}
