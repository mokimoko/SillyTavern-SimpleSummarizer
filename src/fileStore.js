import { getRequestHeaders } from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { sourceSignature } from './archivePortable.js';
export { sourceSignature } from './archivePortable.js';
import { chatIdentity, createRecapStore } from './archiveStore.js';

let activeArchive = null;
let activeLoad = null;
let requestedKey = '';
let errorShown = false;
let saveTimer;
const pendingMetadata = new Set();
const renamedSources = new Map();
const renamedKeys = new Map();
const newId = () => globalThis.crypto?.randomUUID?.()
    || 'archive-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

function reportError(error) {
    console.error('[Summarizer storage]', error);
    if (!errorShown) globalThis.toastr?.error(error.message, 'Summarizer memory could not be saved');
    errorShown = true;
}

function encodeBase64(text) {
    const bytes = new TextEncoder().encode(text);
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 0x8000) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
    return btoa(chunks.join(''));
}

const store = createRecapStore({
    read: async (filename, optional = false) => {
        const response = await fetch(`/user/files/${encodeURIComponent(filename)}?summarizer=${Date.now()}`, { cache: 'no-store' });
        if (optional && response.status === 404) return null;
        if (!response.ok) throw new Error(`Could not read recap library (${response.status}).`);
        return JSON.parse(await response.text());
    },
    write: async (filename, data) => {
        const response = await fetch('/api/files/upload', {
            method: 'POST', headers: getRequestHeaders(),
            body: JSON.stringify({ name: filename, data: encodeBase64(JSON.stringify(data)) }),
        });
        if (!response.ok) throw new Error(`Could not save recap library (${response.status}).`);
    },
    onError: reportError,
});

export function getActiveArchive() {
    if (!activeArchive) return null;
    const context = getContext();
    return activeArchive.identity.key === chatIdentity(context)?.key
        && activeArchive.metadata === context.chatMetadata
        && context.chatMetadata?.summarizer === activeArchive.envelope ? activeArchive : null;
}
export function getActiveArchiveId() { return getActiveArchive()?.id || ''; }
export function isArchiveReady() { return Boolean(getActiveArchive()?.data); }

function bindArchive(envelope, metadata) {
    const archive = { id: envelope.archiveId, identity: envelope.identity, envelope, metadata,
        get data() { return envelope.data; }, set data(value) { envelope.data = value; },
        get comprehensive() { return store.peek(envelope.archiveId); },
    };
    activeArchive = archive;
    return archive;
}

export async function loadChatArchive(defaults = {}) {
    const context = getContext();
    const identity = chatIdentity(context);
    if (!identity || !context.chatMetadata) { activeArchive = null; requestedKey = ''; return null; }
    const metadata = context.chatMetadata;
    const saved = metadata.summarizer;
    const current = getActiveArchive();
    if (current) return current;
    if (activeLoad?.metadata === metadata && activeLoad.key === identity.key && activeLoad.saved === saved) return activeLoad.promise;
    requestedKey = identity.key;
    const pending = (async () => {
        if (saved?.storageVersion === 2 && !saved.portable) {
            throw new Error('This chat still uses the unpublished per-chat file layout. Run the backed-up local migration before editing its memory.');
        }
        if (saved?.storageVersion && ![2, 3].includes(saved.storageVersion)) throw new Error('Unsupported chat memory version; existing data was preserved.');
        const portable = saved?.storageVersion === 2 ? saved.portable : null;
        if (portable && (portable.version !== 2 || !Array.isArray(portable.data?.batches)
            || portable.sourceSignature !== sourceSignature(context.chat))) {
            throw new Error('The embedded memory snapshot does not match these chat messages. Import a matching memory archive.');
        }
        if (saved?.storageVersion === 3 && (!saved.data || !Array.isArray(saved.data.batches) || !saved.archiveId || !saved.identity)) {
            throw new Error('Damaged chat memory; existing metadata was preserved.');
        }
        await store.load();
        if (requestedKey !== identity.key || chatIdentity(getContext())?.key !== identity.key
            || getContext().chatMetadata !== metadata || metadata.summarizer !== saved) return null;
        const unsaved = [...pendingMetadata].find(value => value.identity.key === identity.key && value !== saved);
        if (unsaved) {
            if (unsaved.provisional && unsaved.revision <= 1) pendingMetadata.delete(unsaved);
            else if (saved?.storageVersion === 3 && saved.revision >= unsaved.revision) {
                if (JSON.stringify(saved) !== JSON.stringify(unsaved)) throw new Error('Saved chat memory conflicts with pending edits. Neither copy was overwritten.');
                pendingMetadata.delete(unsaved);
            } else {
                metadata.summarizer = unsaved;
                const archive = bindArchive(unsaved, metadata);
                saveChatArchive();
                return archive;
            }
        }
        const copied = saved?.storageVersion === 3 && saved.identity.key !== identity.key;
        const existingId = store.resolve(identity.chatFilename, identity);
        const renamed = copied && (renamedSources.get(saved.archiveId) === identity.key || renamedKeys.get(saved.identity.key) === identity.key
            || (existingId === saved.archiveId && store.peek(existingId)?.identity?.key === identity.key));
        const portableId = portable?.identity?.key === identity.key && saved.archiveId
            && (!store.peek(saved.archiveId) || store.peek(saved.archiveId).identity?.key === identity.key) ? saved.archiveId : '';
        const id = copied && !renamed ? newId() : saved?.storageVersion === 3 ? saved.archiveId : existingId || portableId || newId();
        const envelope = saved?.storageVersion === 3 && !copied ? saved : {
            storageVersion: 3, archiveId: id, identity: structuredClone(identity), revision: saved?.revision || 0,
            ...(!saved ? { provisional: true } : {}),
            ...(copied && !renamed ? { forkedFrom: saved.archiveId } : {}),
            data: { ...structuredClone(defaults), ...structuredClone(saved?.storageVersion === 3 ? saved.data : portable?.data || saved || {}) },
        };
        if (saved && !saved.storageVersion && !Number.isInteger(saved.batchSize)) delete envelope.data.batchSize;
        envelope.identity = structuredClone(identity);
        if (copied && !renamed && store.peek(saved.archiveId)) store.put(id, { ...structuredClone(store.peek(saved.archiveId)), aliases: [], forkedFrom: saved.archiveId }, identity);
        else if (portable?.comprehensive) store.put(id, portable.comprehensive, identity);
        else if (store.peek(id) && store.peek(id).identity?.key !== identity.key) store.put(id, store.peek(id), identity);
        metadata.summarizer = envelope;
        const archive = bindArchive(envelope, metadata);
        if (saved !== envelope || copied) saveChatArchive();
        errorShown = false;
        return archive;
    })().finally(() => { if (activeLoad?.promise === pending) activeLoad = null; });
    activeLoad = { promise: pending, key: identity.key, metadata, saved };
    return pending;
}

export function saveChatArchive() {
    const archive = getActiveArchive();
    if (!archive?.data) throw new Error('Chat memory is still loading; try again once it is ready.');
    archive.envelope.revision = (archive.envelope.revision || 0) + 1;
    pendingMetadata.add(archive.envelope);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = null; flushStore(archive.id).catch(reportError); }, 2000);
}

export function initFileStore() {
    const flush = () => { if (store.hasPending() || pendingMetadata.size) flushStore().catch(reportError); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
    window.addEventListener('pagehide', flush);
}

export const getStore = () => store.list();
export const getSummary = reference => reference ? store.getSummary(reference) : Promise.resolve(null);
export const resolveArchiveReference = async reference => { await store.load(); return store.resolve(reference); };
const summaryIdentity = reference => {
    const archive = getActiveArchive();
    return archive && [archive.id, archive.identity.chatFilename].includes(reference) ? archive.identity : undefined;
};
export const setSummary = (reference, summary) => store.changeSummary(reference, () => summary, summaryIdentity(reference));
export const updateSummary = (reference, updates) => store.changeSummary(reference, existing => existing ? { ...existing, ...updates } : null, summaryIdentity(reference));
export const deleteSummary = reference => store.changeSummary(reference, () => null, summaryIdentity(reference));
export function markSummaryNeedsReview(reference, revision) {
    const existing = store.peek(reference);
    if (existing && Number(existing.correctionRevision || 0) < revision && !existing.needsReview) {
        existing.needsReview = true;
        store.touch();
    }
}

export async function flushStore(targetId) {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
        let recapError;
        try { await store.flush(); } catch (error) { recapError = error; }
        const archive = getActiveArchive();
        if (archive && (!targetId || targetId === archive.id) && pendingMetadata.has(archive.envelope)) {
            const revision = archive.envelope.revision;
            const context = getContext();
            const save = context.saveMetadata || context.saveChat;
            if (typeof save !== 'function') throw new Error('This host does not provide an awaited chat metadata save.');
            await save.call(context);
            if (getActiveArchive() !== archive) throw new Error('Chat changed during save; memory remains pending. Reopen the source chat to save it.');
            if (archive.envelope.revision === revision) pendingMetadata.delete(archive.envelope);
        } else if (targetId && [...pendingMetadata].some(value => value.archiveId === targetId)) {
            throw new Error('The source chat is no longer open; its memory remains pending. Reopen it to save.');
        }
        if (recapError) throw recapError;
        errorShown = false;
    } catch (error) { reportError(error); throw error; }
}

export async function renameChatArchive(event) {
    await store.load();
    const oldId = String(event?.oldFileName || '').replace(/\.jsonl$/i, '');
    const newChatId = String(event?.newFileName || '').replace(/\.jsonl$/i, '');
    if (!oldId || !newChatId) return;
    const owner = event.groupId !== undefined && event.groupId !== null && event.groupId !== ''
        ? `group:${event.groupId}` : event.avatarId ? `character:${event.avatarId}` : '';
    if (owner) renamedKeys.set(`${owner}:chat:${oldId}`, `${owner}:chat:${newChatId}`);
    const library = await store.list();
    const matches = Object.entries(library.summaries).filter(([, entry]) => entry.identity?.chatId === oldId
        && (owner ? entry.identity.owner === owner : entry.identity.owner.startsWith('character:')));
    if (matches.length > 1) throw new Error('Could not identify the renamed chat owner; recaps were preserved.');
    for (const [id, entry] of matches) {
        const identity = { ...entry.identity, chatId: newChatId, chatFilename: `${newChatId}.jsonl`, key: `${entry.identity.owner}:chat:${newChatId}` };
        store.put(id, entry, identity);
        renamedSources.set(id, identity.key);
    }
    const archive = activeArchive;
    // ST can reload the renamed chat before emitting CHAT_RENAMED. Undo only
    // the temporary branch created by that reload, preserving its memory.
    if (archive?.identity.chatId === newChatId && archive.envelope.forkedFrom && (!owner || archive.identity.owner === owner)) {
        const temporaryId = archive.id;
        const originalId = archive.envelope.forkedFrom;
        const temporaryRecap = store.peek(temporaryId);
        if (temporaryRecap?.forkedFrom === originalId) store.put(temporaryId, null);
        archive.id = originalId;
        archive.envelope.archiveId = originalId;
        delete archive.envelope.forkedFrom;
        renamedSources.set(originalId, archive.identity.key);
        if (getActiveArchive() === archive) saveChatArchive();
    }
    if (archive?.identity.chatId === oldId && (!owner || archive.identity.owner === owner)) {
        archive.envelope.identity = { ...archive.identity, chatId: newChatId, chatFilename: `${newChatId}.jsonl`,
            key: `${archive.identity.owner}:chat:${newChatId}` };
        archive.identity = archive.envelope.identity;
        renamedSources.set(archive.id, archive.identity.key);
    }
    await store.flush();
}

// Deleting a source chat retains its independently useful comprehensive recap.
export async function deleteChatArchive() { await store.flush(); }
export function invalidateCache() { activeArchive = null; requestedKey = ''; }
export function archiveStorageStatus() {
    const archive = getActiveArchive();
    return { ready: Boolean(archive), pending: pendingMetadata.size > 0 || store.hasPending(), filename: 'archive_summarizer.json' };
}

export async function importMemoryArchive(payload) {
    const context = getContext();
    const identity = chatIdentity(context);
    if (!identity) throw new Error('Open a chat before importing memory.');
    if (payload?.version !== 2 || !payload.data || !Array.isArray(payload.data.batches)) throw new Error('This is not a supported Summarizer memory archive.');
    if (payload.sourceSignature !== sourceSignature(context.chat)) throw new Error('This archive belongs to different chat messages. Import the matching chat first.');
    let archive = getActiveArchive();
    if (!archive) archive = await loadChatArchive();
    if (!archive || getActiveArchive() !== archive || chatIdentity(getContext())?.key !== identity.key) throw new Error('Chat changed during import.');
    archive.data = structuredClone(payload.data);
    store.put(archive.id, structuredClone(payload.comprehensive || null), archive.identity);
    saveChatArchive();
    await flushStore(archive.id);
}

export async function exportMemoryArchive() {
    const archive = getActiveArchive();
    if (!archive) throw new Error('Open a chat before exporting memory.');
    const signature = sourceSignature(getContext().chat);
    await flushStore(archive.id);
    if (getActiveArchive() !== archive || sourceSignature(getContext().chat) !== signature) throw new Error('Chat changed during export.');
    return { version: 2, identity: structuredClone(archive.identity), data: structuredClone(archive.data),
        comprehensive: structuredClone(archive.comprehensive), sourceSignature: signature };
}
