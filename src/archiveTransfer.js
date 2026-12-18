import { getRequestHeaders } from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { archiveStorageStatus, exportMemoryArchive, importMemoryArchive, getActiveArchiveId, flushStore } from './fileStore.js';
import { initializeChatArchive } from './storage.js';
import { embedArchiveInChat, parsePortableArchive, sourceSignature } from './archivePortable.js';

function download(text, filename, type = 'application/json') {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportChatWithMemory() {
    const context = getContext();
    const archiveId = getActiveArchiveId();
    const payload = await exportMemoryArchive();
    const filename = /\.jsonl$/i.test(payload.identity.chatFilename) ? payload.identity.chatFilename : payload.identity.chatFilename + '.jsonl';
    if (typeof context.saveChat === 'function') await context.saveChat();
    const response = await fetch('/api/chats/export', {
        method: 'POST', headers: getRequestHeaders(),
        body: JSON.stringify({ is_group: Boolean(context.groupId), avatar_url: context.characters?.[context.characterId]?.avatar || '',
            file: filename, exportfilename: filename, format: 'jsonl' }),
    });
    const result = await response.json();
    if (!response.ok || typeof result.result !== 'string') throw new Error(result.message || 'Chat export failed.');
    if (getActiveArchiveId() !== archiveId) throw new Error('Chat changed during export.');
    const messages = result.result.split(/\r?\n/u).slice(1).filter(line => line.trim()).map(line => JSON.parse(line));
    if (sourceSignature(messages) !== payload.sourceSignature) throw new Error('The saved chat differs from the current messages. Save the chat and retry the export.');
    download(embedArchiveInChat(result.result, payload, archiveId), filename, 'application/jsonl');
}

export function renderArchiveStorageTab(container, refresh) {
    const status = archiveStorageStatus();
    container.innerHTML = `
        <div class="ss-tab-header"><span class="ss-tab-title">Memory Storage</span></div>
        <p>Batches, quotes, memories, Lore, settings, and archive assignments are saved inside each chat. Comprehensive recaps share one library, accessible without opening their source chats.</p>
        <p>Regular chat exports carry per-chat memory. Use Export chat with memory to include its comprehensive recap too, or export memory separately and import it into the matching chat.</p>
        <div class="ss-editor-actions">
            <button class="ss-btn ss-btn-accent" id="ss-storage-chat" ${status.ready ? '' : 'disabled'}>Export chat with memory</button>
            <button class="ss-btn ss-btn-ghost" id="ss-storage-export" ${status.ready ? '' : 'disabled'}>Export memory</button>
            <button class="ss-btn ss-btn-ghost" id="ss-storage-import" ${getContext()?.chatId ? '' : 'disabled'}>Import memory</button>
            <button class="ss-btn ss-btn-ghost" id="ss-storage-retry">Retry load / save</button>
        </div>
        <p id="ss-storage-status" role="status"></p>
        <input type="file" id="ss-storage-file" accept=".json,.jsonl" hidden>`;
    const message = container.querySelector('#ss-storage-status');
    message.textContent = !status.ready ? 'No chat memory is loaded.' : status.pending ? 'Changes are waiting to save.' : 'Chat memory and recap library are ready.';
    const run = async action => {
        try { await action(); message.textContent = 'Done.'; }
        catch (error) { message.textContent = error.message; globalThis.toastr?.error(error.message); }
    };
    container.querySelector('#ss-storage-export').onclick = () => run(async () => {
        const payload = await exportMemoryArchive();
        download(JSON.stringify(payload, null, 2), `${payload.identity.chatId}-memory.json`);
    });
    container.querySelector('#ss-storage-chat').onclick = () => run(exportChatWithMemory);
    container.querySelector('#ss-storage-retry').onclick = () => run(async () => {
        await flushStore();
        await initializeChatArchive();
        refresh();
    });
    const picker = container.querySelector('#ss-storage-file');
    container.querySelector('#ss-storage-import').onclick = () => picker.click();
    picker.onchange = () => run(async () => {
        const file = picker.files?.[0];
        if (!file) return;
        const payload = parsePortableArchive(await file.text());
        if (!window.confirm('Replace this chat’s Summarizer memory with the selected archive?')) return;
        await importMemoryArchive(payload);
        await initializeChatArchive(true);
        globalThis.dispatchEvent(new CustomEvent('summarizer:comprehensive-changed'));
        refresh();
    });
}
