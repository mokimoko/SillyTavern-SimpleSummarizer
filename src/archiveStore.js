// Comprehensive recaps form a shared library, independent of chat message files.
export const LIBRARY_FILENAME = 'archive_summarizer.json';

export function chatIdentity(context) {
    if (!context?.chatId) return null;
    const avatar = context.characters?.[context.characterId]?.avatar;
    const owner = context.groupId ? `group:${context.groupId}` : `character:${avatar || (context.characterId ?? 'unknown')}`;
    const ownerName = context.groupId ? context.groups?.find(group => String(group.id) === String(context.groupId))?.name
        : context.characters?.[context.characterId]?.name;
    return { owner, ownerName, chatId: String(context.chatId), chatFilename: context.chatMetadata?.file_name || `${context.chatId}.jsonl`, key: `${owner}:chat:${context.chatId}` };
}

export function createRecapStore({ read, write, onError = console.error, debounceMs = 2000 }) {
    let library;
    let loading;
    let queue = Promise.resolve();
    let timer;
    let change = 0;
    let savedChange = 0;
    const exclusive = task => {
        const result = queue.then(task);
        queue = result.catch(() => {});
        return result;
    };

    async function load() {
        if (library) return library;
        if (!loading) loading = (async () => {
            const value = await read(LIBRARY_FILENAME, true);
            if (value && (!value.summaries || typeof value.summaries !== 'object' || Array.isArray(value.summaries)
                || ![undefined, 1, 3].includes(value.version))) throw new Error('Unsupported or damaged recap library; existing data was preserved.');
            library = value || { version: 3, revision: 0, summaries: {} };
            return library;
        })().finally(() => { loading = null; });
        return loading;
    }

    function matchesOwner(entry, identity) {
        if (entry.identity?.owner) return entry.identity.owner === identity.owner;
        const character = entry.metadata?.character;
        if (character?.avatar) return identity.owner === `character:${character.avatar}`;
        if (character && Boolean(character.isGroup) !== identity.owner.startsWith('group:')) return false;
        const name = character?.groupName || character?.name;
        return !name || name === identity.ownerName;
    }

    function resolve(reference, identity) {
        if (!library) throw new Error('Recap library is still loading.');
        if (identity) {
            const exact = Object.entries(library.summaries).filter(([, entry]) => entry.identity?.key === identity.key);
            if (exact.length > 1) throw new Error('Several recaps match that chat. Select its archive by its label.');
            if (exact.length) return exact[0][0];
        }
        if (Object.hasOwn(library.summaries, reference)) {
            const entry = library.summaries[reference];
            if (!identity || (!entry.identity?.key && matchesOwner(entry, identity))) return reference;
        }
        const matches = Object.entries(library.summaries).filter(([id, entry]) =>
            ((identity && entry.identity?.key === identity.key)
                || id === reference || entry.chatFilename === reference || entry.aliases?.includes(reference))
            && (!identity || (!entry.identity?.key && matchesOwner(entry, identity))));
        if (matches.length > 1) throw new Error('Several recaps match that chat. Select its archive by its label.');
        return matches[0]?.[0] || '';
    }

    function touch() {
        change++;
        clearTimeout(timer);
        timer = setTimeout(() => { timer = null; flush().catch(onError); }, debounceMs);
    }

    function put(id, summary, identity) {
        if (!library) throw new Error('Recap library is still loading.');
        const existing = library.summaries[id];
        if (summary) library.summaries[id] = { ...summary,
            identity: structuredClone(identity || summary.identity || existing?.identity),
            chatFilename: identity?.chatFilename || summary.chatFilename || existing?.chatFilename || id,
            aliases: [...new Set([...(existing?.aliases || []), ...(summary.aliases || []), existing?.chatFilename].filter(Boolean))],
        };
        else delete library.summaries[id];
        touch();
        return library.summaries[id] || null;
    }

    function flush() {
        clearTimeout(timer);
        timer = null;
        return exclusive(async () => {
            if (change === savedChange) return;
            await load();
            const disk = await read(LIBRARY_FILENAME, true);
            if ((disk?.revision || 0) !== (library.revision || 0)) {
                throw new Error('The recap library changed in another tab or device. Reload before saving; unsaved changes remain in memory.');
            }
            const generation = change;
            const snapshot = structuredClone(library);
            snapshot.version = 3;
            snapshot.revision = (library.revision || 0) + 1;
            await write(LIBRARY_FILENAME, snapshot);
            library.revision = snapshot.revision;
            savedChange = generation;
        });
    }

    return { load, resolve, put, touch, flush,
        peek: id => library?.summaries[id] || null,
        hasPending: () => change !== savedChange,
        list: async () => { await load(); return library; },
        getSummary: async reference => { await load(); return library.summaries[resolve(reference)] || null; },
        changeSummary: async (reference, update, identity) => {
            await load();
            const id = resolve(reference) || (identity ? reference : '');
            if (!id) throw new Error('Summary archive not found.');
            return put(id, update(library.summaries[id] || null), identity);
        },
    };
}
