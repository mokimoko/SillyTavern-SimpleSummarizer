/** Small, local lore model. No SillyTavern imports so recall stays cheap. */
import { normalizeKnowledge, normalizeRestriction, passesCharacterRestriction, KNOWLEDGE_MODES } from './memoryPolicy.js';
import { resolveCharacterMemoryIdentities } from './characterMemories.js';
import { resolveKnowledgeNames } from './memoryIdentity.js';
import { evaluateLoreState, normalizeLoreEvidence, normalizeLoreResolutions } from './loreLifecycle.js';

export const LORE_SCHEMA_VERSION = 2;
export const LORE_CATEGORIES = Object.freeze(['motive', 'fact', 'relationship', 'world', 'event']);

const STOP_WORDS = new Set('a an and are as at be been but by for from had has have he her him his i in is it its me my of on or our she that the their them they this to was were what when where who why will with you your'.split(' '));

function terms(text) {
    return new Set((String(text || '').toLocaleLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) || [])
        .filter(term => term.length > 2 && !STOP_WORDS.has(term)));
}

function normalizedLoreText(text) {
    return String(text || '').normalize('NFKC')
        .toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function loreSourceKey(category, text) {
    return `${LORE_CATEGORIES.includes(category) ? category : 'fact'}:${normalizedLoreText(text)}`;
}

/** Match close rewordings without guessing that two different story facts agree. */
export function isNearDuplicateLore(first, second) {
    if (!first || !second) return false;
    const firstText = normalizedLoreText(first.text);
    const secondText = normalizedLoreText(second.text);
    if (!firstText || !secondText) return false;
    if (firstText === secondText) return true;
    const left = terms(first.text);
    const right = terms(second.text);
    if (left.size < 3 || right.size < 3) return false;
    const negation = text => /\b(?:no|not|never|without)\b/iu.test(String(text));
    if (negation(first.text) !== negation(second.text)) return false;
    const numbers = text => (String(text).match(/\b\d+\b/gu) || []).sort().join('|');
    if (numbers(first.text) !== numbers(second.text)) return false;
    const shared = [...left].filter(word => right.has(word)).length;
    return shared >= 3 && shared === Math.min(left.size, right.size)
        && shared / (left.size + right.size - shared) >= 0.72;
}

function tagBody(body, tag) {
    return String(body || '').match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))?.[1]?.trim() || '';
}

function jsonList(body, tag) {
    try {
        const value = JSON.parse(tagBody(body, tag));
        return Array.isArray(value) ? value : [];
    } catch { return []; }
}

/** Optional model output; malformed lore never invalidates a batch summary. */
export function parseLoreBlocks(rawText) {
    const section = String(rawText || '').match(/<lore>([\s\S]*?)<\/lore>/i)?.[1];
    if (section === undefined) return { valid: false, records: [] };
    if (section.trim().toLocaleLowerCase() === 'none') return { valid: true, records: [] };
    const records = [];
    const pattern = /<entry>([\s\S]*?)<\/entry>/gi;
    let match;
    while ((match = pattern.exec(section)) && records.length < 3) {
        const body = match[1];
        const text = tagBody(body, 'text').replace(/\s+/g, ' ').trim().slice(0, 240);
        if (!text) continue;
        const category = tagBody(body, 'category').toLocaleLowerCase();
        const audience = tagBody(body, 'known_by');
        let knownBy = [];
        if (audience.startsWith('[')) {
            try {
                const parsed = JSON.parse(audience);
                if (Array.isArray(parsed)) knownBy = parsed.map(value => String(value).trim()).filter(Boolean);
            } catch { /* malformed audience becomes narrator-only */ }
        }
        records.push({
            text,
            category: LORE_CATEGORIES.includes(category) ? category : 'fact',
            status: tagBody(body, 'status').toLocaleLowerCase() === 'resolved' ? 'resolved' : 'active',
            anchor: tagBody(body, 'anchor').toLocaleLowerCase() === 'true',
            importance: Math.max(1, Math.min(10, Math.round(Number(tagBody(body, 'importance')) || 5))),
            audience: audience.toLocaleLowerCase() === 'shared' ? 'shared' : 'limited',
            knownBy,
            evidence: normalizeLoreEvidence(jsonList(body, 'evidence').map(index => Number.isInteger(index) && index > 0 ? index - 1 : -1)),
            resolutionIds: jsonList(body, 'resolves').filter(id => typeof id === 'string').slice(0, 3),
        });
    }
    return { valid: records.length > 0, records };
}

/** Unknown or ambiguous character names cannot turn limited lore into shared knowledge. */
export function resolveLoreRecords(records, candidateCards = [], personaName = '') {
    return records.map(record => {
        // Identity resolution omits empty/persona-only audiences; resolve each
        // record separately so those omissions cannot shift another audience.
        const [identity] = resolveCharacterMemoryIdentities(
            [{ text: record.text, names: record.knownBy }],
            candidateCards,
            personaName,
        );
        const cards = identity?.knownBy.cards || [];
        const safeLimited = record.audience === 'limited'
            && cards.length > 0
            && identity.unresolvedNames.length === 0
            && identity.ambiguousNames.length === 0;
        return {
            text: record.text,
            category: record.category,
            status: record.status,
            anchor: record.anchor,
            importance: record.importance,
            evidence: record.evidence,
            resolutionIds: record.resolutionIds,
            knowledge: record.audience === 'shared'
                ? { mode: 'unrestricted', characters: [], names: [] }
                : safeLimited
                    ? { mode: 'selected', characters: cards, names: identity.knownBy.names }
                    : { mode: 'narrator', characters: [], names: [] },
        };
    });
}

export function normalizeLoreRecord(value) {
    const source = value && typeof value === 'object' ? value : {};
    const category = LORE_CATEGORIES.includes(source.category) ? source.category : 'fact';
    const status = source.status === 'resolved' ? 'resolved' : 'active';
    const knowledge = normalizeKnowledge(source.knowledge);
    return {
        id: String(source.id || ''),
        text: String(source.text || '').trim().slice(0, 1200),
        category,
        status,
        anchor: source.anchor === true && status === 'active',
        importance: Math.max(1, Math.min(10, Math.round(Number(source.importance) || 5))),
        knowledge,
        restriction: normalizeRestriction(source.restriction),
        sourceBatchId: String(source.sourceBatchId || ''),
        sourceStartIndex: Number.isInteger(source.sourceStartIndex) ? source.sourceStartIndex : null,
        sourceEndIndex: Number.isInteger(source.sourceEndIndex) ? source.sourceEndIndex : null,
        origin: source.origin === 'ai' ? 'ai' : 'manual',
        sourceKey: String(source.sourceKey || ''),
        manuallyEdited: source.manuallyEdited === true,
        needsReview: source.needsReview === true,
        evidence: normalizeLoreEvidence(source.evidence),
        resolves: normalizeLoreResolutions(source.resolves),
        importedFrom: source.importedFrom?.chatFilename && source.importedFrom?.loreId
            ? { chatFilename: String(source.importedFrom.chatFilename), loreId: String(source.importedFrom.loreId), ...(source.importedFrom.label ? { label: String(source.importedFrom.label) } : {}) }
            : null,
        editedAt: Number(source.editedAt) || Date.now(),
    };
}

/** Save only current, reviewable records beside a comprehensive summary. */
export function snapshotLoreForArchive(records, batches) {
    records = evaluateLoreState((records || []).map(normalizeLoreRecord), batches).records;
    const usableBatches = new Set((batches || []).filter(batch => !batch.dirty && !batch.suppressed)
        .map(batch => batch.id));
    return (records || []).map(normalizeLoreRecord).filter(record => record.id && record.text
        && !record.needsReview && (!record.sourceBatchId || usableBatches.has(record.sourceBatchId)))
        .map(record => ({
            id: record.id,
            text: record.text,
            category: record.category,
            status: record.status,
            anchor: record.anchor,
            importance: record.importance,
            knowledge: record.knowledge,
            restriction: record.restriction,
            importedFrom: record.importedFrom,
        }));
}

/** A destination receives its own copy, with unfamiliar audience rules narrowed. */
export function prepareImportedLore(value, sourceFilename, availableCards = []) {
    const source = normalizeLoreRecord(value);
    const knownCards = new Set(availableCards.map(card => String(card.avatar)));
    const selectedCards = source.knowledge.characters.filter(avatar => knownCards.has(avatar));
    const restricted = !['auto', 'any'].includes(source.restriction.cardMode)
        || source.restriction.tagMode !== 'any';
    const mode = restricted || (source.knowledge.mode === KNOWLEDGE_MODES.SELECTED
        && (!selectedCards.length || selectedCards.length !== source.knowledge.characters.length))
        ? KNOWLEDGE_MODES.NARRATOR : source.knowledge.mode;
    return normalizeLoreRecord({
        ...source,
        id: '',
        origin: 'manual',
        sourceBatchId: '',
        sourceStartIndex: null,
        sourceEndIndex: null,
        sourceKey: '',
        evidence: [],
        resolves: [],
        knowledge: {
            mode,
            characters: mode === KNOWLEDGE_MODES.SELECTED ? selectedCards : [],
            names: mode === KNOWLEDGE_MODES.SELECTED
                ? resolveKnowledgeNames(source.knowledge, availableCards) : [],
        },
        restriction: {},
        importedFrom: source.importedFrom || { chatFilename: sourceFilename, loreId: source.id },
        editedAt: Date.now(),
    });
}

/** Reserve anchors first, then admit matching ordinary lore within the allowance. */
export function selectLoreForPrompt(records, { query = '', budgetTokens = 400, audience = [] } = {}) {
    const budget = Math.max(100, Math.min(1200, Math.round(Number(budgetTokens) || 400)));
    const queryTerms = terms(query);
    const candidates = [];
    const excluded = [];
    for (const value of Array.isArray(records) ? records : []) {
        const record = normalizeLoreRecord(value);
        if (!record.text) continue;
        if (record.knowledge.mode === KNOWLEDGE_MODES.SELECTED && !record.knowledge.characters.length) {
            excluded.push({ record, reason: 'No character linked to this knowledge' });
            continue;
        }
        if (!passesCharacterRestriction(record, audience, true)) {
            excluded.push({ record, reason: 'Outside the current character scope' });
            continue;
        }
        const overlap = [...terms(record.text)].filter(term => queryTerms.has(term)).length;
        if (!record.anchor && overlap === 0) {
            excluded.push({ record, reason: 'No match in the recent scene' });
            continue;
        }
        candidates.push({ record, overlap, tokens: Math.ceil((record.text.length + 90) / 4) });
    }
    candidates.sort((a, b) => Number(b.record.anchor) - Number(a.record.anchor)
        || b.overlap - a.overlap
        || b.record.importance - a.record.importance
        || b.record.editedAt - a.record.editedAt);
    const selected = [];
    const omitted = [];
    let usedTokens = 0;
    for (const item of candidates) {
        if (usedTokens + item.tokens > budget) {
            omitted.push(item.record);
            continue;
        }
        selected.push(item.record);
        usedTokens += item.tokens;
    }
    return { selected, omitted, excluded, usedTokens, budgetTokens: budget };
}
