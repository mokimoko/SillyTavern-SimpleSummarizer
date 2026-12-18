/** Per-chat memory lives in chat metadata; comprehensive recaps use a shared library. */
import { saveSettingsDebounced, characters, this_chid } from '../../../../../script.js';
import { extension_settings, getContext } from '../../../../extensions.js';
import { user_avatar } from '../../../../personas.js';
import { power_user } from '../../../../power-user.js';
import { tag_map } from '../../../../tags.js';
import { getGroupInfo } from './utils.js';
import {
    getBatchMemoryPolicy,
    hasBackboneEligibilityChanged,
    isBackboneBatch,
    needsBackboneReview,
    normalizeKeywords,
    normalizeKnowledge,
    normalizeRestriction,
    passesCharacterRestriction,
    passesKeywordActivation,
} from './memoryPolicy.js';
import { normalizeCharacterMemories, normalizeQuoteSpeaker } from './characterMemories.js';
import { normalizeEmotionalMemories } from './emotionalMemory.js';
import { rankBatchesForRecall } from './batchRecall.js';
import { LORE_SCHEMA_VERSION, isNearDuplicateLore, loreSourceKey, normalizeLoreRecord, snapshotLoreForArchive } from './lore.js';
import { evaluateLoreState, validateLoreResolutions } from './loreLifecycle.js';
import {
    getSummary,
    setSummary,
    updateSummary,
    deleteSummary,
    flushStore, getActiveArchive, getActiveArchiveId, isArchiveReady, loadChatArchive, saveChatArchive, sourceSignature, resolveArchiveReference, markSummaryNeedsReview,
} from './fileStore.js';

export const MODULE_NAME = 'summarizer';

const logError = (...args) => console.error('[Summarizer]', ...args);
const COMPREHENSIVE_CHANGED_EVENT = 'summarizer:comprehensive-changed';
const pendingArchiveReviews = new Set();

function notifyComprehensiveChanged() {
    if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        globalThis.dispatchEvent(new CustomEvent(COMPREHENSIVE_CHANGED_EVENT));
    }
}

/** A source correction invalidates the saved recap in this chat and in assigned archives. */
function markComprehensiveForReview() {
    const data = getActiveArchive()?.data;
    if (!data || !getContext()?.chatId) return;
    const chatFilename = getCurrentChatFilename();
    const revision = (Number(data.correctionRevision) || 0) + 1;
    data.correctionRevision = revision;
    pendingArchiveReviews.add(chatFilename);
    notifyComprehensiveChanged();
    markSummaryNeedsReview(chatFilename, revision);
}

export function isArchivePendingReview(chatFilename) {
    return pendingArchiveReviews.has(chatFilename);
}

export function getCorrectionRevision() {
    return Number(getActiveArchive()?.data?.correctionRevision) || 0;
}

/**
 * Verbose logging helper. Only prints when the `debug` setting is enabled,
 * so normal operation (retries, fallbacks, parse warnings) stays quiet.
 * Reads the setting live so it responds to toggles without a reload.
 */
export const debugWarn = (...args) => {
    if (extension_settings[MODULE_NAME]?.debug) console.warn('[Summarizer]', ...args);
};

// Default settings
export const default_settings = {
    enabled: true,
    auto: false,

    // Verbose console logging (retries, fallbacks, parse warnings).
    // When false, only genuine errors reach the console.
    debug: false,

    // Batch configuration
    batchSize: 6,
    maxSummariesInContext: 10,

    // Message exclusion
    messageExclusionMode: 'batches',
    messageExclusionBatches: 4,
    messageExclusionMessages: 24,

    alwaysKeepFirstNBatches: 3,
    alwaysKeepLastNBatches: 3,

    // Summary lengths (for prompts)
    establishmentSummaryLength: '6-10 concise factual sentences',
    batchSummaryLength: '3-6 concise factual sentences',
    comprehensiveSummaryLength: '12-18 concise factual sentences',

    // Connection settings
    connectionProfile: '',

    // Auto-mode active message buffer
    // Never auto-summarize the last N messages (they're "active" in RP)
    autoBuffer: 2,

    // Display
    showSummariesInChat: true,
    summaryDisplayStyle: 'minimal',

    // Context looking back for batch generation
    lookBackBatches: 2,

    // Smart-memory defaults. These are copied onto newly created batches;
    // changing them never rewrites existing batch metadata.
    autoTagKeywords: false,
    autoCharacterMemories: true,
    emotionalRecallEnabled: true,
    keywordActivatedByDefault: false,
    enableCharacterRestrictions: true,
    loreEnabled: false,
    autoLoreCapture: false,
    loreBudgetTokens: 400,
    sharedMemoryBudgetTokens: 0,

    // Prompt injection (placement is hardcoded in promptInjection.js)
    prompt: {
        includeInPrompts: true,
    },
};

/**
 * Calculate dynamic comprehensive summary length based on story size
 */
export function getDynamicComprehensiveLength(batchCountOverride = null) {
    const batches = getBatches().filter(b => !b.dirty && b.summary);
    const batchCount = Number.isInteger(batchCountOverride) ? batchCountOverride : batches.length;

    if (batchCount < 10) return '8-12 sentences';
    if (batchCount <= 20) return '12-18 sentences';
    if (batchCount <= 30) return '18-24 sentences';
    return '24-32 sentences';
}

/**
 * Get comprehensive summary length description for UI display
 */
export function getComprehensiveLengthDescription() {
    const batches = getBatches().filter(b => !b.dirty && b.summary);
    const batchCount = batches.length;

    if (batchCount < 10) return '8-12 sentences (short story)';
    if (batchCount <= 20) return '12-18 sentences (medium story)';
    return '18-32 sentences (long story)';
}

/**
 * Get current chat filename
 */
function getCurrentChatFilename() {
    return getActiveArchiveId();
}

/**
 * Get current character and persona metadata for comprehensive summaries.
 * Group-aware: stores all members when in a group chat.
 */
export function getCurrentChatMetadata() {
    const context = getContext();
    const groupInfo = getGroupInfo();

    // Get character(s) metadata
    let characterMeta = null;

    if (groupInfo) {
        // Group mode: store all members as equal participants
        characterMeta = {
            isGroup: true,
            groupName: groupInfo.groupName,
            groupId: groupInfo.groupId,
            members: groupInfo.members.map(m => ({
                name: m.name,
                avatar: m.avatar,
            })),
        };
    } else {
        // 1-on-1 mode: existing single-character logic
        const character = context.characters?.[context.characterId];

        if (character) {
            const allChars = context.characters.filter(c => c.name && c.avatar);
            const nameCounts = {};
            allChars.forEach(c => {
                nameCounts[c.name] = (nameCounts[c.name] || 0) + 1;
            });

            characterMeta = {
                name: character.name,
                avatar: character.avatar,
                displayName: nameCounts[character.name] > 1
                    ? `${character.name} (${character.avatar})`
                    : character.name,
            };
        }
    }

    // Get current persona
    let personaMeta = null;

    if (user_avatar) {
        const personaName = power_user.personas?.[user_avatar] || user_avatar;
        const personaTitle = power_user.persona_descriptions?.[user_avatar]?.title || '';

        personaMeta = {
            name: personaName,
            avatar: user_avatar,
            title: personaTitle,
            displayName: personaTitle ? `${personaName} (${personaTitle})` : personaName,
        };
    }

    return {
        character: characterMeta,
        persona: personaMeta,
        chatCreated: context.chatMetadata?.create_date || Date.now(),
    };
}

// ============================================================
// Extension settings (global, not per-chat)
// ============================================================

/**
 * Initialize extension settings
 */
export function initSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = structuredClone(default_settings);
    } else {
        // Merge with defaults to add any new properties
        const merged = Object.assign(structuredClone(default_settings), extension_settings[MODULE_NAME]);
        // Deep-merge the prompt sub-object
        merged.prompt = Object.assign(
            structuredClone(default_settings.prompt),
            extension_settings[MODULE_NAME].prompt || {},
        );
        extension_settings[MODULE_NAME] = merged;
    }

    saveSettingsDebounced();
}

/**
 * Get a setting value
 */
export function getSetting(key) {
    return extension_settings[MODULE_NAME]?.[key] ?? default_settings[key];
}

/**
 * Set a setting value
 */
export function setSetting(key, value) {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {};
    }
    extension_settings[MODULE_NAME][key] = value;
    saveSettingsDebounced();
}

/**
 * Get prompt placement settings
 */
export function getPromptSettings() {
    return extension_settings[MODULE_NAME]?.prompt ?? default_settings.prompt;
}

/**
 * Set a prompt placement setting
 */
export function setPromptSetting(key, value) {
    if (!extension_settings[MODULE_NAME]) extension_settings[MODULE_NAME] = {};
    if (!extension_settings[MODULE_NAME].prompt) extension_settings[MODULE_NAME].prompt = {};
    extension_settings[MODULE_NAME].prompt[key] = value;
    saveSettingsDebounced();
}

// ============================================================
// Chat metadata (per-chat, batch data)
// ============================================================

export async function initializeChatArchive(force = false) {
    if (isArchiveReady() && !force) return;
    const archive = await loadChatArchive({ enabled: true, batches: [], loreRecords: [], loreSuppressed: [],
        batchSize: getSetting('batchSize'), rotationOffset: 0, correctionRevision: 0,
        contextArchives: { assigned: [], enabled: true, includeQuotes: false } });
    if (!archive || !isArchiveReady()) return;
    initChatMetadata();
    let changed = false;
    // Older prompt examples put square brackets around generated speaker names.
    for (const batch of archive.data.batches) {
        if (batch.edited || !Array.isArray(batch.quotes)) continue;
        for (const quote of batch.quotes) {
            if (typeof quote?.speaker !== 'string' || !quote.speaker.startsWith('[')) continue;
            const name = normalizeQuoteSpeaker(quote.speaker);
            if (name === quote.speaker) continue;
            quote.speaker = name;
            changed = true;
        }
    }
    for (const assignment of archive.data.contextArchives.assigned) {
        const id = await resolveArchiveReference(assignment.chatFilename);
        if (!isArchiveReady() || getActiveArchive() !== archive) return;
        if (id && id !== assignment.chatFilename) { assignment.chatFilename = id; changed = true; }
    }
    const sourcesChanged = checkBatchSources(archive);
    if (changed || sourcesChanged) saveChatArchive();
}

function checkBatchSources(archive, afterDeletion = false) {
    const messages = getContext().chat || [];
    let changed = false;
    let invalid = false;
    for (const batch of archive.data.batches) {
        if (batch.type === 'history') continue;
        if (batch.dirty && archive.comprehensive && !archive.comprehensive.needsReview) invalid = true;
        if (batch.dirty) continue;
        const signature = sourceSignature(messages.slice(batch.startIndex, batch.endIndex + 1));
        if (batch.endIndex >= messages.length || (batch.sourceSignature ? batch.sourceSignature !== signature : afterDeletion)) {
            batch.dirty = true;
            invalid = true;
            changed = true;
        } else if (!batch.sourceSignature) { batch.sourceSignature = signature; changed = true; }
    }
    if (invalid) { markComprehensiveForReview(); changed = true; }
    else if (!archive.comprehensive?.needsReview) pendingArchiveReviews.delete(archive.id);
    return changed;
}

function initChatMetadata() {
    if (!isArchiveReady()) throw new Error('Chat memory is still loading.');
    const data = getActiveArchive().data;
    let changed = false;
    if (!Array.isArray(data.batches)) { data.batches = []; changed = true; }
    if (!data.contextArchives) {
        data.contextArchives = { assigned: [], enabled: true, includeQuotes: false };
        changed = true;
    }
    if (!Number.isInteger(data.batchSize)) {
        const counts = new Map();
        for (const batch of data.batches) {
            if (batch.type === 'history') continue;
            const size = Number(batch.endIndex) - Number(batch.startIndex) + 1;
            if (Number.isInteger(size) && size > 0 && size <= 20) counts.set(size, (counts.get(size) || 0) + 1);
        }
        data.batchSize = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || getSetting('batchSize');
        changed = true;
    }
    if (changed) saveChatArchive();
}

export function getChatMetadata() {
    if (!isArchiveReady()) return { enabled: false, batches: [], comprehensive: null, rotationOffset: 0 };
    initChatMetadata();
    return getActiveArchive().data;
}

export function isEnabled() {
    if (!isArchiveReady()) return false;
    initChatMetadata();
    return getActiveArchive().data.enabled;
}

export function toggleEnabled(state = null) {
    if (!isArchiveReady()) return false;
    initChatMetadata();
    if (state === null) {
        getActiveArchive().data.enabled = !getActiveArchive().data.enabled;
    } else {
        getActiveArchive().data.enabled = state;
    }
    saveChatArchive();
    return getActiveArchive().data.enabled;
}

// ============================================================
// Batch CRUD
// ============================================================

export function getBatches() {
    if (!isArchiveReady()) return [];
    initChatMetadata();
    return getActiveArchive().data.batches || [];
}

export function getMemoryRevision() {
    return getActiveArchive()?.envelope?.revision || 0;
}

// Lore is opt-in and per chat. Older chats stay untouched until a record is saved.
export function getLoreRecords() {
    if (!isArchiveReady()) return [];
    initChatMetadata();
    return getActiveArchive().data.loreRecords || [];
}

let loreStateCache = null;
export function getLoreState() {
    const records = getLoreRecords();
    const data = getActiveArchive()?.data;
    const revision = getMemoryRevision();
    if (loreStateCache?.data === data && loreStateCache.records === records && loreStateCache.revision === revision) {
        return loreStateCache.state;
    }
    const state = evaluateLoreState(records, getBatches());
    loreStateCache = { data, records, revision, state };
    return state;
}

export function saveLoreRecord(value) {
    if (!isArchiveReady()) return null;
    initChatMetadata();
    const data = getActiveArchive().data;
    data.loreRecords ||= [];
    const record = normalizeLoreRecord(value);
    if (!record.text) return null;
    if (record.manuallyEdited) {
        record.resolves = [];
        record.evidence = [];
    }
    if (!record.id) record.id = `lore_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
    const index = data.loreRecords.findIndex(item => item.id === record.id);
    if (index >= 0) data.loreRecords[index] = record;
    else data.loreRecords.push(record);
    data.loreVersion = LORE_SCHEMA_VERSION;
    markComprehensiveForReview();
    saveChatArchive();
    return record;
}

/** Import reviewed archive records in one metadata save. Existing edits stay untouched. */
export function importLoreRecords(values) {
    if (!isArchiveReady()) return 0;
    initChatMetadata();
    const data = getActiveArchive().data;
    data.loreRecords ||= [];
    let added = 0;
    for (const value of values || []) {
        const record = normalizeLoreRecord(value);
        if (!record.text || !record.importedFrom?.chatFilename || !record.importedFrom?.loreId) continue;
        if (data.loreRecords.some(item => item.importedFrom?.chatFilename === record.importedFrom.chatFilename
            && item.importedFrom?.loreId === record.importedFrom.loreId)) continue;
        if (data.loreRecords.some(item => item.category === record.category
            && item.status === record.status && item.anchor === record.anchor
            && sameLoreKnowledge(item, record) && isNearDuplicateLore(item, record))) continue;
        record.id = `lore_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
        data.loreRecords.push(record);
        added++;
    }
    if (added) {
        data.loreVersion = LORE_SCHEMA_VERSION;
        markComprehensiveForReview();
        saveChatArchive();
    }
    return added;
}

export function deleteLoreRecords(ids) {
    if (!isArchiveReady()) return 0;
    initChatMetadata();
    const data = getActiveArchive().data;
    const target = new Set(ids);
    const before = data.loreRecords?.length || 0;
    const removedRecords = (data.loreRecords || []).filter(item => target.has(item.id));
    data.loreSuppressed ||= [];
    for (const record of removedRecords) {
        if (record.origin !== 'ai' || !record.sourceBatchId) continue;
        const sourceKey = record.sourceKey || loreSourceKey(record.category, record.text);
        if (!data.loreSuppressed.some(item => item.batchId === record.sourceBatchId && item.sourceKey === sourceKey)) {
            data.loreSuppressed.push({
                batchId: record.sourceBatchId,
                startIndex: record.sourceStartIndex,
                endIndex: record.sourceEndIndex,
                sourceKey,
            });
        }
    }
    data.loreRecords = (data.loreRecords || []).filter(item => !target.has(item.id));
    const removed = before - data.loreRecords.length;
    if (removed) {
        markComprehensiveForReview();
        saveChatArchive();
    }
    return removed;
}

export function getSuppressedLoreCount() {
    if (!isArchiveReady()) return 0;
    initChatMetadata();
    return getActiveArchive().data.loreSuppressed?.length || 0;
}

export function clearSuppressedLore() {
    if (!isArchiveReady()) return 0;
    initChatMetadata();
    const data = getActiveArchive().data;
    const count = data.loreSuppressed?.length || 0;
    if (count) {
        data.loreSuppressed = [];
        saveChatArchive();
    }
    return count;
}

function loreKeyMatches(candidate, key) {
    const separator = String(key || '').indexOf(':');
    if (separator < 0) return false;
    return isNearDuplicateLore(candidate, {
        category: key.slice(0, separator),
        text: key.slice(separator + 1),
    });
}

function sameLoreKnowledge(first, second) {
    const left = normalizeKnowledge(first.knowledge);
    const right = normalizeKnowledge(second.knowledge);
    return left.mode === right.mode
        && left.characters.length === right.characters.length
        && left.characters.every(card => right.characters.includes(card))
        && left.names.length === right.names.length
        && left.names.every(name => right.names.some(other => other.toLocaleLowerCase() === name.toLocaleLowerCase()));
}

/** Replace only untouched AI suggestions linked to this batch in one metadata write. */
export function reconcileGeneratedLore(batch, candidates = [], resolutionCandidates = []) {
    if (!isArchiveReady() || !batch?.id) return 0;
    initChatMetadata();
    const data = getActiveArchive().data;
    const prior = data.loreRecords || [];
    const linked = prior.filter(item => item.sourceBatchId === batch.id && item.origin === 'ai');
    const replaceable = linked.filter(item => !item.manuallyEdited);
    const kept = prior.filter(item => item.sourceBatchId !== batch.id || item.origin !== 'ai' || item.manuallyEdited);
    const protectedRecords = kept.filter(item => item.sourceBatchId === batch.id);
    const suppressed = (data.loreSuppressed || []).filter(item => item.batchId === batch.id
        || (item.startIndex === batch.startIndex && item.endIndex === batch.endIndex));
    const activeBatchIds = new Set((data.batches || []).filter(item => !item.dirty && !item.suppressed).map(item => item.id));
    const added = [];
    for (const candidate of candidates.slice(0, 3)) {
        const sourceKey = loreSourceKey(candidate.category, candidate.text);
        const resolves = validateLoreResolutions(candidate, resolutionCandidates, prior, data.batches || [], batch);
        if (!candidate.text?.trim()) continue;
        if (protectedRecords.some(item => isNearDuplicateLore(candidate, item)
            || loreKeyMatches(candidate, item.sourceKey))) continue;
        if (suppressed.some(item => loreKeyMatches(candidate, item.sourceKey))) continue;
        if (added.some(item => sameLoreKnowledge(candidate, item) && isNearDuplicateLore(candidate, item))) continue;
        if (!resolves.length && kept.some(item => isNearDuplicateLore(candidate, item)
            && (!item.sourceBatchId || activeBatchIds.has(item.sourceBatchId))
            && (item.origin !== 'ai' || (sameLoreKnowledge(candidate, item)
                && item.status === candidate.status && item.anchor === candidate.anchor)))) continue;
        const previous = replaceable.find(item => !added.some(record => record.id === item.id)
            && (loreKeyMatches(candidate, item.sourceKey) || isNearDuplicateLore(candidate, item)));
        const record = normalizeLoreRecord({
            ...candidate,
            resolves,
            id: previous?.id || `lore_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`,
            sourceBatchId: batch.id,
            sourceStartIndex: batch.startIndex,
            sourceEndIndex: batch.endIndex,
            sourceKey,
            origin: 'ai',
            manuallyEdited: false,
            editedAt: Date.now(),
        });
        added.push(record);
    }
    data.loreRecords = [...kept, ...added];
    data.loreVersion = LORE_SCHEMA_VERSION;
    if (JSON.stringify(prior) !== JSON.stringify(data.loreRecords)) markComprehensiveForReview();
    saveChatArchive();
    return added.length;
}

/** Batch size is stored per chat so changing the global default cannot overlap old ranges. */
export function getBatchSize() {
    const fallback = Math.max(1, Math.min(20, Number.parseInt(getSetting('batchSize'), 10) || 6));
    if (!isArchiveReady()) return fallback;
    initChatMetadata();
    return Math.max(1, Math.min(20, Number.parseInt(getActiveArchive().data.batchSize, 10) || fallback));
}

export function setBatchSize(size, { clearExisting = false } = {}) {
    const normalized = Math.max(1, Math.min(20, Number.parseInt(size, 10) || 6));
    setSetting('batchSize', normalized);
    if (!isArchiveReady()) return normalized;
    initChatMetadata();
    const meta = getActiveArchive().data;
    meta.batchSize = normalized;
    if (clearExisting) {
        meta.batches = [];
        meta.rotationOffset = 0;
        markComprehensiveForReview();
    }
    saveChatArchive();
    return normalized;
}

export function getBatch(batchId) {
    return getBatches().find(b => b.id === batchId);
}

export function addBatch(batch) {
    initChatMetadata();
    const batches = getActiveArchive().data.batches;

    if (!batch.id) {
        batch.id = `batch_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
    }

    const newBatch = {
        id: batch.id,
        startIndex: batch.startIndex,
        endIndex: batch.endIndex,
        summary: batch.summary || '',
        suppressed: batch.suppressed === true,
        quotes: batch.quotes || [],
        type: batch.type || 'regular',
        // Importance 1-10 (LLM-scored during summarization). Batches created
        // before this feature — or where the model omitted/garbled the tag —
        // have no score; selection treats a missing value as neutral 5. Stored
        // as null (not 5) so we can tell "unscored" from "genuinely scored 5",
        // e.g. to surface a regen hint in the UI later.
        importance: (typeof batch.importance === 'number') ? batch.importance : null,
        importanceManual: batch.importanceManual === true,
        keywords: normalizeKeywords(batch.keywords),
        keywordsManuallyEdited: batch.keywordsManuallyEdited === true,
        characterMemories: normalizeCharacterMemories(batch.characterMemories),
        characterMemoriesManuallyEdited: batch.characterMemoriesManuallyEdited === true,
        emotionalMemories: normalizeEmotionalMemories(batch.emotionalMemories),
        emotionalMemoriesManuallyEdited: batch.emotionalMemoriesManuallyEdited === true,
        keywordActivated: typeof batch.keywordActivated === 'boolean'
            ? batch.keywordActivated
            : getSetting('keywordActivatedByDefault') === true,
        // True only after a person deliberately changes keyword recall in the
        // batch editor. Automatic/default flags remain subject to the low-
        // importance safety gate in memoryPolicy.js.
        keywordActivationManual: batch.keywordActivationManual === true,
        knowledge: normalizeKnowledge(batch.knowledge),
        restriction: normalizeRestriction(batch.restriction),
        edited: batch.edited || false,
        dirty: batch.dirty || false,
        generatedAt: batch.generatedAt || Date.now(),
        sourceSignature: batch.sourceSignature || sourceSignature(getContext().chat.slice(batch.startIndex, batch.endIndex + 1)),
        lookBackBatches: batch.lookBackBatches || [],
    };

    batches.push(newBatch);
    markComprehensiveForReview();
    saveChatArchive();
    return newBatch;
}

export function updateBatch(batchId, updates) {
    initChatMetadata();
    const batches = getActiveArchive().data.batches;
    const index = batches.findIndex(b => b.id === batchId);
    if (index === -1) {
        logError(`Batch ${batchId} not found`);
        return null;
    }
    const normalizedUpdates = { ...updates };
    if (Object.prototype.hasOwnProperty.call(normalizedUpdates, 'characterMemories')) {
        normalizedUpdates.characterMemories = normalizeCharacterMemories(normalizedUpdates.characterMemories);
    }
    if (Object.prototype.hasOwnProperty.call(normalizedUpdates, 'emotionalMemories')) {
        normalizedUpdates.emotionalMemories = normalizeEmotionalMemories(normalizedUpdates.emotionalMemories);
    }
    if (normalizedUpdates.dirty === false) normalizedUpdates.sourceSignature = sourceSignature(getContext().chat.slice(batches[index].startIndex, batches[index].endIndex + 1));
    const previous = batches[index];
    const sourceFields = ['summary', 'quotes', 'characterMemories', 'knowledge', 'restriction', 'dirty', 'suppressed'];
    const next = { ...previous, ...normalizedUpdates };
    const sourceChanged = sourceFields.some(key => Object.prototype.hasOwnProperty.call(normalizedUpdates, key)
        && JSON.stringify(previous[key]) !== JSON.stringify(normalizedUpdates[key]))
        || hasBackboneEligibilityChanged(previous, next);
    batches[index] = next;
    if (sourceChanged) markComprehensiveForReview();
    saveChatArchive();
    return batches[index];
}

export function deleteBatches(ids, { suppress = false } = {}) {
    if (!isArchiveReady()) return 0;
    initChatMetadata();
    const batches = getActiveArchive().data.batches;
    const selected = new Set(ids);
    if (selected.size === 0) return 0;
    const matches = batches.filter(batch => selected.has(batch.id));
    if (!matches.length) return 0;
    const removedById = new Map(matches.map(batch => [batch.id, batch]));
    // Unedited AI suggestions are tied to the removed source. User edits stay
    // visible but need explicit review before prompt recall resumes.
    if (getActiveArchive().data.loreRecords) {
        getActiveArchive().data.loreRecords = getActiveArchive().data.loreRecords.filter(record =>
            !removedById.has(record.sourceBatchId) || record.origin !== 'ai' || record.manuallyEdited);
        for (const record of getActiveArchive().data.loreRecords) {
            if (removedById.has(record.sourceBatchId)) record.needsReview = true;
        }
    }
    if (suppress) {
        for (const batch of matches) {
            batch.suppressed = true;
            batch.summary = '';
            batch.quotes = [];
            batch.characterMemories = [];
            batch.characterMemoriesManuallyEdited = false;
            batch.emotionalMemories = [];
            batch.emotionalMemoriesManuallyEdited = false;
            batch.keywordsManuallyEdited = false;
            batch.importanceManual = false;
            batch.edited = false;
            batch.dirty = false;
        }
    } else {
        for (const entry of getActiveArchive().data.loreSuppressed || []) {
            const source = removedById.get(entry.batchId);
            if (source) {
                entry.startIndex ??= source.startIndex;
                entry.endIndex ??= source.endIndex;
            }
        }
        getActiveArchive().data.batches = batches.filter(batch => !selected.has(batch.id));
    }
    markComprehensiveForReview();
    saveChatArchive();
    return matches.length;
}

export function deleteBatch(batchId) {
    return deleteBatches([batchId]) > 0;
}

export function clearAllBatches() {
    initChatMetadata();
    getActiveArchive().data.batches = [];
    markComprehensiveForReview();
    saveChatArchive();
}

export function markBatchDirty(batchId) {
    return updateBatch(batchId, { dirty: true });
}

export function markBatchRangeDirty(startIndex, endIndex) {
    const batches = getBatches();
    let marked = 0;
    batches.forEach(batch => {
        if (!batch.dirty && batch.endIndex >= startIndex && batch.startIndex <= endIndex) {
            batch.dirty = true;
            marked++;
        }
    });
    if (marked > 0) {
        markComprehensiveForReview();
        saveChatArchive();
    }
    return marked;
}

export function reconcileDeletedMessages() {
    const archive = getActiveArchive();
    if (!archive || !checkBatchSources(archive, true)) return false;
    saveChatArchive();
    return true;
}

// ============================================================
// Pinned Quotes
// ============================================================

/**
 * Toggle the pinned state of a quote within a batch.
 * @param {string} batchId - The batch containing the quote
 * @param {number} quoteIndex - Index of the quote in its public or character-memory array
 * @param {string|null} characterMemoryId - Character-memory owner for a private quote
 * @returns {boolean|null} New pinned state, or null if not found
 */
export function toggleQuotePin(batchId, quoteIndex, characterMemoryId = null) {
    const batch = getBatch(batchId);
    if (!batch || quoteIndex < 0) return null;

    if (characterMemoryId) {
        const characterMemories = normalizeCharacterMemories(batch.characterMemories);
        const memory = characterMemories.find(item => item.id === characterMemoryId);
        if (!memory || quoteIndex >= memory.quotes.length) return null;
        memory.quotes[quoteIndex].pinned = !memory.quotes[quoteIndex].pinned;
        updateBatch(batchId, {
            characterMemories,
            characterMemoriesManuallyEdited: true,
        });
        return memory.quotes[quoteIndex].pinned;
    }

    if (!batch.quotes || quoteIndex >= batch.quotes.length) return null;

    const quote = batch.quotes[quoteIndex];
    quote.pinned = !quote.pinned;
    markComprehensiveForReview();
    updateBatch(batchId, { quotes: batch.quotes });
    return quote.pinned;
}

/** Apply cross-batch pinned quote changes in one chat metadata save. */
export function updatePinnedQuotes(selections, { remove = false } = {}) {
    if (!isArchiveReady()) return 0;
    initChatMetadata();
    const targets = new Map();
    for (const selection of selections || []) {
        if (!selection?.batchId || !Number.isInteger(selection.quoteIndex) || selection.quoteIndex < 0) continue;
        if (!targets.has(selection.batchId)) targets.set(selection.batchId, { public: new Set(), private: new Map() });
        const target = targets.get(selection.batchId);
        if (selection.characterMemoryId) {
            if (!target.private.has(selection.characterMemoryId)) target.private.set(selection.characterMemoryId, new Set());
            target.private.get(selection.characterMemoryId).add(selection.quoteIndex);
        } else {
            target.public.add(selection.quoteIndex);
        }
    }
    let changed = 0;
    for (const batch of getActiveArchive().data.batches || []) {
        const target = targets.get(batch.id);
        if (!target) continue;
        if (target.public.size) {
            const quotes = batch.quotes || [];
            changed += [...target.public].filter(index => quotes[index]?.pinned).length;
            if (remove) batch.quotes = quotes.filter((quote, index) => !target.public.has(index) || !quote.pinned);
            else for (const index of target.public) if (quotes[index]?.pinned) quotes[index].pinned = false;
        }
        if (target.private.size) {
            const memories = normalizeCharacterMemories(batch.characterMemories);
            let privateChanged = 0;
            for (const memory of memories) {
                const indices = target.private.get(memory.id);
                if (!indices) continue;
                privateChanged += [...indices].filter(index => memory.quotes[index]?.pinned).length;
                if (remove) memory.quotes = memory.quotes.filter((quote, index) => !indices.has(index) || !quote.pinned);
                else for (const index of indices) if (memory.quotes[index]?.pinned) memory.quotes[index].pinned = false;
            }
            if (privateChanged) {
                batch.characterMemories = memories;
                batch.characterMemoriesManuallyEdited = true;
                changed += privateChanged;
            }
        }
    }
    if (changed) {
        markComprehensiveForReview();
        saveChatArchive();
    }
    return changed;
}

/** Pin quotes across batches in one chat-archive save. */
export function pinQuotes(selections) {
    if (!isArchiveReady()) return 0;
    initChatMetadata();
    const targets = new Map();
    for (const selection of selections || []) {
        if (!selection?.batchId || !Number.isInteger(selection.quoteIndex) || selection.quoteIndex < 0) continue;
        if (!targets.has(selection.batchId)) targets.set(selection.batchId, { public: new Set(), private: new Map() });
        const target = targets.get(selection.batchId);
        if (selection.characterMemoryId) {
            if (!target.private.has(selection.characterMemoryId)) target.private.set(selection.characterMemoryId, new Set());
            target.private.get(selection.characterMemoryId).add(selection.quoteIndex);
        } else {
            target.public.add(selection.quoteIndex);
        }
    }

    let changed = 0;
    for (const batch of getActiveArchive().data.batches || []) {
        const target = targets.get(batch.id);
        if (!target) continue;

        for (const index of target.public) {
            const quote = batch.quotes?.[index];
            if (!quote || quote.pinned) continue;
            quote.pinned = true;
            changed++;
        }

        if (target.private.size) {
            const memories = normalizeCharacterMemories(batch.characterMemories);
            let privateChanged = false;
            for (const memory of memories) {
                const indices = target.private.get(memory.id);
                if (!indices) continue;
                for (const index of indices) {
                    const quote = memory.quotes[index];
                    if (!quote || quote.pinned) continue;
                    quote.pinned = true;
                    changed++;
                    privateChanged = true;
                }
            }
            if (privateChanged) {
                batch.characterMemories = memories;
                batch.characterMemoriesManuallyEdited = true;
            }
        }
    }

    if (changed) {
        markComprehensiveForReview();
        saveChatArchive();
    }
    return changed;
}

/**
 * Get every available quote across all batches in the current chat.
 * Returns public and scoped quotes with enough ownership metadata to update them safely.
 */
function collectQuotes(pinnedOnly) {
    const batches = getBatches();
    const quotes = [];

    batches.forEach((batch, batchIdx) => {
        (batch.quotes || []).forEach((quote, quoteIdx) => {
            if (pinnedOnly && !quote.pinned) return;
            quotes.push({
                speaker: quote.speaker,
                text: quote.text,
                context: quote.context || '',
                pinned: !!quote.pinned,
                batchId: batch.id,
                batchIndex: batchIdx,
                quoteIndex: quoteIdx,
                startIndex: batch.startIndex ?? 0,
                characterMemoryId: null,
            });
        });

        if (pinnedOnly && !(Array.isArray(batch.characterMemories) && batch.characterMemories.some(
            memory => Array.isArray(memory?.quotes) && memory.quotes.some(quote => quote?.pinned === true),
        ))) return;
        normalizeCharacterMemories(batch.characterMemories).forEach((memory, memoryIdx) => {
            memory.quotes.forEach((quote, quoteIdx) => {
                if (pinnedOnly && !quote.pinned) return;
                quotes.push({
                    speaker: quote.speaker,
                    text: quote.text,
                    context: quote.context || '',
                    pinned: !!quote.pinned,
                    batchId: batch.id,
                    batchIndex: batchIdx,
                    quoteIndex: quoteIdx,
                    startIndex: batch.startIndex ?? 0,
                    characterMemoryId: memory.id,
                    characterMemoryIndex: memoryIdx,
                    characterMemory: memory,
                });
            });
        });
    });

    // Keep quotes in chronological order even if the batches array
    // isn't strictly ordered (e.g. after regeneration). Sort by the batch's
    // message start index, then by quote position within the batch.
    quotes.sort((a, b) => a.startIndex - b.startIndex
        || (a.characterMemoryIndex ?? -1) - (b.characterMemoryIndex ?? -1)
        || a.quoteIndex - b.quoteIndex);

    return quotes;
}

export function getAllQuotes() {
    return collectQuotes(false);
}

export function getPinnedQuotes() {
    return collectQuotes(true);
}

/**
 * Count of pinned quotes in current chat.
 * @returns {number}
 */
export function getPinnedQuoteCount() {
    return getPinnedQuotes().length;
}

// ============================================================
// Comprehensive summary (now uses own fileStore)
// ============================================================

/**
 * Get the comprehensive summary for the current chat
 */
export async function getComprehensiveSummary({ forEditing = false } = {}) {
    const chatFilename = getCurrentChatFilename();

    try {
        const data = await getSummary(chatFilename);
        if (!data) return null;

        return {
            text: data.text || '',
            contextText: !forEditing && needsBackboneReview(data) ? ''
                : data.contextText || (data.memoryPolicyVersion ? '' : (data.text || '')),
            quotes: data.quotes || [],
            metadata: data.metadata || null,
            lastGenerated: data.lastGenerated || Date.now(),
            edited: data.edited || false,
            basedOnBatches: data.basedOnBatches || [],
            basedOnBackboneBatches: data.basedOnBackboneBatches || [],
            backboneSignature: data.backboneSignature || '',
            archiveSignature: data.archiveSignature || '',
            memoryPolicyVersion: data.memoryPolicyVersion || 0,
            correctionRevision: Number(data.correctionRevision) || 0,
            needsReview: data.needsReview === true,
        };
    } catch (error) {
        logError('Failed to load comprehensive summary:', error);
        return null;
    }
}

/**
 * Set the comprehensive summary for the current chat
 */
export async function setComprehensiveSummary(summaryData) {
    const targetArchive = getActiveArchive();
    const chatFilename = getCurrentChatFilename();
    if (!chatFilename) {
        logError('No chat filename found, cannot save comprehensive summary');
        return null;
    }

    const summaryText = typeof summaryData === 'string' ? summaryData : summaryData.text;
    const quotes = typeof summaryData === 'object' && summaryData.quotes ? summaryData.quotes : [];

    const sourceRevision = typeof summaryData === 'object' && Number.isInteger(summaryData.correctionRevision)
        ? summaryData.correctionRevision : getCorrectionRevision();
    const summaryObject = {
        text: summaryText,
        contextText: typeof summaryData === 'object' ? (summaryData.contextText || '') : '',
        quotes,
        metadata: summaryData.metadata || null,
        lastGenerated: Date.now(),
        edited: false,
        basedOnBatches: summaryData.basedOnBatches || getBatches().filter(b => !b.dirty && b.summary).map(b => b.id),
        basedOnBackboneBatches: summaryData.basedOnBackboneBatches || getBackboneBatches().map(b => b.id),
        backboneSignature: summaryData.backboneSignature || getComprehensiveBackboneSignature(),
        archiveSignature: summaryData.archiveSignature || getComprehensiveArchiveSignature(),
        memoryPolicyVersion: 2,
        correctionRevision: sourceRevision,
        needsReview: sourceRevision !== getCorrectionRevision(),
        loreSnapshot: snapshotLoreForArchive(getLoreRecords(), getBatches()),
    };

    try {
        const savedSummary = await setSummary(chatFilename, summaryObject);
        // setSummary may have waited for the file store to load. A correction
        // during that wait must stay visible on the newly stored object.
        if (sourceRevision !== Number(targetArchive.data.correctionRevision || 0)) markSummaryNeedsReview(chatFilename, targetArchive.data.correctionRevision);
        await flushStore(chatFilename);
        if (sourceRevision !== Number(targetArchive.data.correctionRevision || 0)) markSummaryNeedsReview(chatFilename, targetArchive.data.correctionRevision);
        else if (!savedSummary.needsReview) pendingArchiveReviews.delete(chatFilename);
        notifyComprehensiveChanged();
        return savedSummary;
    } catch (error) {
        logError('Failed to save comprehensive summary:', error);
        throw error;
    }
}

/**
 * Update the comprehensive summary (partial update)
 */
export async function updateComprehensiveSummary(updates) {
    const chatFilename = getCurrentChatFilename();

    try {
        const result = await updateSummary(chatFilename, updates);
        if (result) await flushStore(chatFilename);
        if (result) notifyComprehensiveChanged();
        return result;
    } catch (error) {
        logError('Failed to update comprehensive summary:', error);
        return null;
    }
}

/**
 * Clear the comprehensive summary for the current chat
 */
export async function clearComprehensiveSummary() {
    const chatFilename = getCurrentChatFilename();
    try {
        await deleteSummary(chatFilename);
        await flushStore(chatFilename);
        pendingArchiveReviews.delete(chatFilename);
        notifyComprehensiveChanged();
    } catch (error) {
        logError('Failed to clear comprehensive summary:', error);
    }
}

/**
 * Full reset — clear everything for the current chat
 */
export async function fullReset() {
    initChatMetadata();
    const archive = getActiveArchive();
    archive.data = {
        enabled: true,
        batches: [],
        loreVersion: LORE_SCHEMA_VERSION,
        loreRecords: [],
        loreSuppressed: [],
        batchSize: getBatchSize(),
        comprehensive: null,
        rotationOffset: 0,
        contextArchives: {
            assigned: [],
            enabled: true,
            includeQuotes: false,
        },
    };
    saveChatArchive();

    await deleteSummary(archive.id);
    pendingArchiveReviews.delete(archive.id);
    notifyComprehensiveChanged();
    await flushStore(archive.id);
}

// ============================================================
// Batch selection + injection helpers (unchanged logic)
// ============================================================

export function getUnprocessedBatches(chatLength) {
    const batches = getBatches();
    const batchSize = getBatchSize();
    const completeBatches = Math.floor(chatLength / batchSize);
    const unprocessed = [];
    const batchesByRange = new Map(batches.map(batch => [`${batch.startIndex}:${batch.endIndex}`, batch]));

    for (let i = 0; i < completeBatches; i++) {
        const startIndex = i * batchSize;
        const endIndex = startIndex + batchSize - 1;
        const existing = batchesByRange.get(`${startIndex}:${endIndex}`);
        if (!existing || existing.dirty) {
            unprocessed.push({
                index: i,
                startIndex,
                endIndex,
                type: i === 0 ? 'establishment' : 'regular',
                existing: existing || null,
            });
        }
    }

    return unprocessed;
}

function getRotationOffset() {
    initChatMetadata();
    return getActiveArchive().data.rotationOffset || 0;
}

/** Resolve the current card audience, including ST tag IDs used by hard filters. */
export function getCurrentMemoryAudience() {
    const context = getContext();
    const withTags = (character) => character?.avatar ? {
        name: character.name || character.avatar,
        avatar: character.avatar,
        tags: Array.isArray(tag_map?.[character.avatar]) ? [...tag_map[character.avatar]] : [],
    } : null;

    const groupInfo = getGroupInfo();
    if (groupInfo) {
        const enabledAvatars = new Set(groupInfo.members.map(member => member.avatar));
        const responderIndex = Number.parseInt(this_chid, 10);
        const currentResponder = Number.isInteger(responderIndex) ? characters?.[responderIndex] : null;
        if (currentResponder?.avatar && enabledAvatars.has(currentResponder.avatar)) {
            const resolved = withTags(currentResponder);
            return resolved ? [resolved] : [];
        }
        return groupInfo.members.map(member => {
            const character = context.characters?.find(item => item.avatar === member.avatar) || member;
            return withTags(character);
        }).filter(Boolean);
    }

    const character = context.characters?.[context.characterId];
    const resolved = withTags(character);
    return resolved ? [resolved] : [];
}

export function getMemoryAudienceSignature() {
    return getCurrentMemoryAudience()
        .map(item => `${item.avatar}:${[...item.tags].sort().join(',')}`)
        .sort()
        .join('|');
}

export function isBatchEligible(batch, queryText = '', {
    ignoreKeywordActivation = false,
    audience = getCurrentMemoryAudience(),
    restrictionsEnabled = getSetting('enableCharacterRestrictions') !== false,
} = {}) {
    if (!batch || batch.dirty || batch.suppressed || !batch.summary) return false;
    const restrictionPasses = passesCharacterRestriction(
        batch,
        audience,
        restrictionsEnabled,
    );
    if (!restrictionPasses) return false;
    return ignoreKeywordActivation || passesKeywordActivation(batch, queryText);
}

export function getBackboneBatches() {
    return getBatches()
        .filter(batch => !batch.dirty && !batch.suppressed && batch.summary && isBackboneBatch(batch))
        .sort((a, b) => a.startIndex - b.startIndex);
}

function hashText(value) {
    let hash = 5381;
    const text = String(value ?? '');
    for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    return (hash >>> 0).toString(36);
}

export function getComprehensiveBackboneSignature() {
    const source = getBackboneBatches()
        .map(batch => `${batch.id}:${batch.startIndex}:${batch.endIndex}:${batch.summary}`)
        .join('\u241e');
    return `v1:${hashText(source)}`;
}

export function getComprehensiveArchiveSignature() {
    const source = getBatches()
        .filter(batch => !batch.dirty && batch.summary)
        .sort((a, b) => a.startIndex - b.startIndex)
        .map(batch => `${batch.id}:${batch.startIndex}:${batch.endIndex}:${batch.summary}:${JSON.stringify(normalizeCharacterMemories(batch.characterMemories))}`)
        .join('\u241e');
    return `v1:${hashText(source)}`;
}

export function isComprehensiveContextCurrent(summary) {
    if (!summary || needsBackboneReview(summary) || summary.needsReview || pendingArchiveReviews.has(getCurrentChatFilename())
        || Number(summary.correctionRevision || 0) !== getCorrectionRevision()) return false;
    if (Number(summary.memoryPolicyVersion) >= 1) {
        return summary.backboneSignature === getComprehensiveBackboneSignature();
    }
    return getBatches().every(batch => isBackboneBatch(batch) && !batch.characterMemories?.length);
}

export function isComprehensiveSummaryCurrent(summary) {
    if (!summary || summary.needsReview || pendingArchiveReviews.has(getCurrentChatFilename())
        || Number(summary.correctionRevision || 0) !== getCorrectionRevision()) return false;
    if (Number(summary.memoryPolicyVersion) >= 1) {
        return summary.backboneSignature === getComprehensiveBackboneSignature()
            && summary.archiveSignature === getComprehensiveArchiveSignature();
    }
    // Legacy comprehensive summaries remain usable only while every batch has
    // legacy/common behavior. Once a special policy exists they could leak it.
    return getBatches().every(isBackboneBatch);
}

/** Keep configured opening/recent windows, then rank the eligible middle pool. */
export function getBatchesToInject(chatLength, queryText = '', sceneQuery) {
    const batches = getBatches();
    const maxSummaries = getSetting('maxSummariesInContext');
    const alwaysFirst = getSetting('alwaysKeepFirstNBatches');
    const alwaysLast = getSetting('alwaysKeepLastNBatches');

    // Sort chronologically so "first N" / "last N" are actually earliest / latest
    const audience = getCurrentMemoryAudience();
    const restrictionsEnabled = getSetting('enableCharacterRestrictions') !== false;
    const seenIds = new Set();
    const validBatches = batches
        .filter(batch => {
            if (!isBatchEligible(batch, queryText, { audience, restrictionsEnabled }) || seenIds.has(batch.id)) return false;
            seenIds.add(batch.id);
            return true;
        })
        .sort((a, b) => a.startIndex - b.startIndex);

    if (validBatches.length <= maxSummaries) return validBatches;

    // Honor the hard context cap even when the two protected-window settings
    // add up to more than it. Reserve recent memory first, then opening memory.
    const lastCount = Math.min(alwaysLast, maxSummaries, validBatches.length);
    const firstCount = Math.min(alwaysFirst, maxSummaries - lastCount, validBatches.length - lastCount);
    const firstN = validBatches.slice(0, firstCount);
    const lastN = lastCount > 0 ? validBatches.slice(-lastCount) : [];
    const remaining = maxSummaries - (firstN.length + lastN.length);

    if (remaining <= 0) return [...firstN, ...lastN];

    const middleStart = firstN.length;
    const middleEnd = validBatches.length - lastN.length;
    const middleBatches = validBatches.slice(middleStart, middleEnd);

    if (middleBatches.length === 0) return [...firstN, ...lastN];
    if (middleBatches.length <= remaining) {
        // Everything in the middle fits — no need to rank, keep chronological.
        return [...firstN, ...middleBatches, ...lastN];
    }

    const offset = getRotationOffset() + chatLength;
    const selected = rankBatchesForRecall(middleBatches, queryText, offset, { sceneQuery, slotCount: remaining }).slice(0, remaining);
    selected.sort((a, b) => a.startIndex - b.startIndex);  // re-chronologize for display
    return [...firstN, ...selected, ...lastN];
}

export function getMessageExclusionCount(chatLength) {
    const mode = getSetting('messageExclusionMode');
    const batchSize = getBatchSize();
    const threshold = mode === 'batches'
        ? getSetting('messageExclusionBatches') * batchSize
        : getSetting('messageExclusionMessages');

    // Don't exclude anything until chat reaches the threshold
    if (chatLength < threshold) return 0;

    // A deliberately suppressed range is covered too: its old raw messages
    // should not re-enter the prompt once trimming begins.
    const summarized = getBatches().filter(b => !b.dirty && (b.summary || b.suppressed));
    if (summarized.length === 0) return 0;

    // Sort by startIndex and find contiguous coverage from the start of chat
    summarized.sort((a, b) => a.startIndex - b.startIndex);
    let coveredUpTo = 0;
    for (const batch of summarized) {
        if (batch.startIndex <= coveredUpTo) {
            coveredUpTo = Math.max(coveredUpTo, batch.endIndex + 1);
        } else {
            break; // gap — stop here, don't skip unsummarized messages
        }
    }

    if (coveredUpTo === 0) return 0;

    // The interceptor applies the recent-message floor to the filtered prompt.
    return Math.min(coveredUpTo, chatLength);
}
