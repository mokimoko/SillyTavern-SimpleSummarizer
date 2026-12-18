import { KNOWLEDGE_MODES } from './memoryPolicy.js';
import { topicOverlap } from './recallSelection.js';

const MAX_MEMORIES = 12;
const MIN_QUERY_INTENSITY = 35;
const MIN_MEMORY_INTENSITY = 30;
const MIN_CONFIDENCE = 45;
const MAX_DISTANCE = 110;

const clampScore = (value, fallback = 0) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(-100, Math.min(100, Math.round(number))) : fallback;
};

const clampPercent = (value, fallback = 50) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : fallback;
};

const identityKey = value => String(value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const avatarStem = value => String(value ?? '').trim().replace(/\.[^/.]+$/, '').toLocaleLowerCase();

function getTagBody(text, tagName) {
    return String(text ?? '').match(new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i'))?.[1]?.trim() || '';
}

function parseRequiredScore(body, tagName) {
    const raw = getTagBody(body, tagName);
    if (!raw || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
    return clampScore(raw);
}

export function normalizeEmotionalMemory(value, index = 0) {
    const source = value && typeof value === 'object' ? value : {};
    const subject = source.subject && typeof source.subject === 'object'
        ? source.subject
        : { name: source.subject };
    return {
        id: String(source.id || `em_${index}`),
        subject: {
            name: String(subject.name ?? '').trim(),
            card: String(subject.card ?? '').trim(),
        },
        valence: clampScore(source.valence),
        arousal: clampScore(source.arousal),
        dominance: clampScore(source.dominance),
        intensity: clampPercent(source.intensity),
        confidence: clampPercent(source.confidence),
        experience: String(source.experience ?? '').trim(),
        response: String(source.response ?? '').trim(),
        source: source.source === 'manual' ? 'manual' : 'ai',
    };
}

export function normalizeEmotionalMemories(value) {
    if (!Array.isArray(value)) return [];
    return value
        .map((memory, index) => normalizeEmotionalMemory(memory, index))
        .filter(memory => memory.subject.name && memory.experience)
        .slice(0, MAX_MEMORIES);
}

/** Parse optional PAD metadata without making batch generation fail. */
export function parseEmotionalMemoryBlocks(rawText) {
    const section = String(rawText ?? '').match(/<emotional_memories>([\s\S]*?)<\/emotional_memories>/i)?.[1];
    if (!section || section.trim().toLocaleLowerCase() === 'none') return [];

    const results = [];
    const pattern = /<memory\b[^>]*>([\s\S]*?)<\/memory>/gi;
    let match;
    while ((match = pattern.exec(section)) !== null && results.length < MAX_MEMORIES) {
        const body = match[1];
        const subject = getTagBody(body, 'subject');
        const experience = getTagBody(body, 'experience');
        const valence = parseRequiredScore(body, 'valence');
        const arousal = parseRequiredScore(body, 'arousal');
        const dominance = parseRequiredScore(body, 'dominance');
        if (!subject || !experience || valence === null || arousal === null || dominance === null) continue;
        results.push({
            subject,
            valence,
            arousal,
            dominance,
            intensity: clampPercent(getTagBody(body, 'intensity')),
            confidence: clampPercent(getTagBody(body, 'confidence')),
            experience,
            response: getTagBody(body, 'response'),
        });
    }
    return results;
}

/** Preserve narrative identities while binding them to active cards for recall. */
export function resolveEmotionalMemoryIdentities(memories, candidates = [], personaName = '', narrativeText = '') {
    const personaKey = identityKey(personaName);
    const narrativeKey = ` ${identityKey(narrativeText)} `;
    const byName = new Map();
    for (const candidate of candidates || []) {
        const key = identityKey(candidate?.name);
        if (!key || !candidate?.avatar) continue;
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(candidate);
    }

    return (memories || []).flatMap((memory, index) => {
        const name = String(memory.subject?.name ?? memory.subject ?? '').trim();
        const nameKey = identityKey(name);
        if (nameKey === 'user' || (personaKey && nameKey === personaKey)) return [];
        if (narrativeText && byName.has(nameKey) && !narrativeKey.includes(` ${nameKey} `)) return [];
        const matches = byName.get(nameKey) || [];
        // A single card may portray several named characters. In 1-on-1 mode,
        // bind those in-story names to that sole responding card.
        const fallbackCard = matches.length === 0 && candidates.length === 1
            ? candidates[0].avatar
            : '';
        return [normalizeEmotionalMemory({
            ...memory,
            id: `em_${index}`,
            subject: { name, card: matches.length === 1 ? matches[0].avatar : fallbackCard },
            source: 'ai',
        }, index)];
    });
}

export function getEmotionalMemoryKnowledge(memory) {
    const normalized = normalizeEmotionalMemory(memory);
    return {
        mode: KNOWLEDGE_MODES.SELECTED,
        characters: normalized.subject.card ? [normalized.subject.card] : [],
        names: normalized.subject.name ? [normalized.subject.name] : [],
    };
}

export function emotionalDistance(left, right) {
    const a = normalizeEmotionalMemory(left);
    const b = normalizeEmotionalMemory(right);
    const valence = a.valence - b.valence;
    const arousal = a.arousal - b.arousal;
    const dominance = a.dominance - b.dominance;
    return Math.sqrt(valence ** 2 + 0.8 * arousal ** 2 + 1.2 * dominance ** 2);
}

function matchesAudience(memory, audience) {
    if (!Array.isArray(audience) || audience.length !== 1) return false;
    const target = audience[0];
    const normalized = normalizeEmotionalMemory(memory);
    if (normalized.subject.card) return avatarStem(normalized.subject.card) === avatarStem(target?.avatar);
    return identityKey(normalized.subject.name) === identityKey(target?.name);
}

/** Select one older reaction similar to the active character's latest completed batch. */
export function selectEmotionalRecall(batches, audience, sceneQuery = '') {
    if (!Array.isArray(batches) || batches.length < 3 || audience?.length !== 1) return null;
    const ordered = [...batches].sort((a, b) => a.startIndex - b.startIndex);
    const queryBatchIndex = ordered.length - 1;
    const queryBatch = ordered[queryBatchIndex];
    const query = normalizeEmotionalMemories(queryBatch.emotionalMemories)
        .filter(memory => matchesAudience(memory, audience))
        .sort((a, b) => b.intensity - a.intensity)[0];
    if (!query || query.intensity < MIN_QUERY_INTENSITY || query.confidence < MIN_CONFIDENCE) return null;

    const candidates = [];
    // Keep at least one complete batch between the current state and its echo.
    for (let batchIndex = 0; batchIndex <= queryBatchIndex - 2; batchIndex++) {
        const batch = ordered[batchIndex];
        for (const memory of normalizeEmotionalMemories(batch.emotionalMemories)) {
            if (!matchesAudience(memory, audience)
                || identityKey(memory.subject.name) !== identityKey(query.subject.name)
                || memory.intensity < MIN_MEMORY_INTENSITY
                || memory.confidence < MIN_CONFIDENCE) continue;
            const distance = emotionalDistance(query, memory);
            if (distance > MAX_DISTANCE) continue;
            const names = [query.subject.name];
            if (!topicOverlap(query.experience, memory.experience, names)) continue;
            if (sceneQuery && !topicOverlap(memory.experience, sceneQuery, names)) continue;
            candidates.push({
                batch,
                memory,
                distance,
                score: distance - memory.intensity * 0.08 - memory.confidence * 0.04,
            });
        }
    }
    candidates.sort((a, b) => a.score - b.score || b.batch.startIndex - a.batch.startIndex);
    return candidates.length ? { queryBatch, query, ...candidates[0] } : null;
}
