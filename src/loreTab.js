import { getContext } from '../../../../extensions.js';
import { getGroupInfo } from './utils.js';
import { getBatches, getLoreRecords, getLoreState, saveLoreRecord, importLoreRecords, deleteLoreRecords, getSuppressedLoreCount, clearSuppressedLore, getSetting, setSetting, isEnabled, isArchivePendingReview } from './storage.js';
import { getLoreInjectionPreview, updateSummarizerPromptContent } from './promptInjection.js';
import { LORE_CATEGORIES, prepareImportedLore } from './lore.js';
import { resolveKnowledgeNames } from './memoryIdentity.js';
import { normalizeIdentityNames } from './characterMemories.js';
import { getAssignedArchives } from './contextArchives.js';
import { getSummary, getActiveArchiveId } from './fileStore.js';

let activeChatId = '';
let searchText = '';
let editingId = null;
let editorOpen = false;
let importOpen = false;
let importSources = [];
let importSource = '';
const selectedIds = new Set();

const escapeHtml = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const matchesSearch = (record, query) => `${record.text} ${record.category} ${record.knowledge?.names?.join(' ') || ''}`
    .toLocaleLowerCase().includes(query.toLocaleLowerCase());

function characterChoices() {
    const context = getContext();
    const group = getGroupInfo();
    if (group) return group.members;
    const character = context.characters?.[context.characterId];
    return character?.avatar ? [{ name: character.name, avatar: character.avatar }] : [];
}

function recordEditor(record = null) {
    const knowledge = record?.knowledge || { mode: 'unrestricted', characters: [] };
    const choices = characterChoices();
    const sourceChoices = getBatches().map((batch, index) => ({ batch, index }))
        .filter(({ batch }) => !batch.dirty && !batch.suppressed);
    return `<div class="ss-lore-editor" id="ss-lore-editor">
        <label class="ss-field-label" for="ss-lore-text">Story detail</label>
        <textarea class="ss-textarea" id="ss-lore-text" rows="3" maxlength="1200" placeholder="The persona came to Ballyrath to attend a funeral.">${escapeHtml(record?.text || '')}</textarea>
        <div class="ss-lore-fields">
            <label>Type<select class="ss-select" id="ss-lore-category">${LORE_CATEGORIES.map(category => `<option value="${category}" ${record?.category === category ? 'selected' : ''}>${category}</option>`).join('')}</select></label>
            <label>Status<select class="ss-select" id="ss-lore-status"><option value="active" ${record?.status !== 'resolved' ? 'selected' : ''}>Active</option><option value="resolved" ${record?.status === 'resolved' ? 'selected' : ''}>Resolved / past</option></select></label>
            <label>Importance<input class="ss-input-num" type="number" id="ss-lore-importance" min="1" max="10" value="${record?.importance || 5}"></label>
            <label>Knowledge<select class="ss-select" id="ss-lore-knowledge"><option value="unrestricted" ${knowledge.mode === 'unrestricted' ? 'selected' : ''}>Shared</option><option value="narrator" ${knowledge.mode === 'narrator' ? 'selected' : ''}>Narrator only</option><option value="selected" ${knowledge.mode === 'selected' ? 'selected' : ''}>Selected characters</option></select></label>
        </div>
        <label class="ss-lore-check"><input type="checkbox" id="ss-lore-anchor" ${record?.anchor || !record ? 'checked' : ''}> Keep this ongoing detail available, even when its batch is omitted</label>
        <div class="ss-lore-known-by" id="ss-lore-known-by" ${knowledge.mode === 'selected' ? '' : 'hidden'}>
            <label class="ss-field-label" for="ss-lore-names">Known by (story names)</label>
            <input class="text_pole" id="ss-lore-names" type="text" placeholder="Comma-separated names" value="${escapeHtml(resolveKnowledgeNames(knowledge, choices).join(', '))}">
            <small>These names identify who knows the detail. Linked cards control delivery without adding their other characters.</small>
            <span class="ss-field-label">Linked cards for delivery</span>
            ${choices.length ? choices.map(choice => `<label class="ss-lore-check"><input type="checkbox" class="ss-lore-character" value="${escapeHtml(choice.avatar)}" ${knowledge.characters?.includes(choice.avatar) ? 'checked' : ''}> ${escapeHtml(choice.name)} (${escapeHtml(choice.avatar)})</label>`).join('') : '<small>No active character cards are available.</small>'}
        </div>
        <label class="ss-field-label" for="ss-lore-source">Source batch (optional)</label>
        ${record?.resolves?.length ? '<small>This record resolves earlier details using cited messages. Saving an edit clears those links so the earlier details can become active again.</small>' : ''}
        <select class="ss-select" id="ss-lore-source"><option value="">No linked batch</option>${sourceChoices.map(({ batch, index }) => `<option value="${escapeHtml(batch.id)}" ${record?.sourceBatchId === batch.id ? 'selected' : ''}>Batch ${index + 1} · messages ${batch.startIndex + 1}–${batch.endIndex + 1}</option>`).join('')}</select>
        <div class="ss-lore-editor-actions"><button class="ss-btn ss-btn-accent" id="ss-lore-save">Save lore</button><button class="ss-btn ss-btn-ghost" id="ss-lore-cancel">Cancel</button></div>
    </div>`;
}

function importPanel() {
    if (!importOpen) return '';
    const source = importSources.find(item => item.filename === importSource);
    if (!importSources.length) return `<div class="ss-lore-editor ss-lore-import">
        <p>Assigned archives have no ready Lore snapshots. Assign an archive in the Archives tab, then regenerate its comprehensive summary in its source chat if needed.</p>
        <button class="ss-btn ss-btn-ghost" id="ss-lore-import-cancel">Close</button></div>`;
    const choices = characterChoices();
    const importedKeys = new Set(getLoreRecords().filter(record => record.importedFrom)
        .map(record => `${record.importedFrom.chatFilename}\u0000${record.importedFrom.loreId}`));
    return `<div class="ss-lore-editor ss-lore-import">
        <label class="ss-field-label" for="ss-lore-import-source">Import selected Lore from an assigned archive</label>
        <select class="ss-select" id="ss-lore-import-source">${importSources.map(item =>
            `<option value="${escapeHtml(item.filename)}" ${item.filename === importSource ? 'selected' : ''}>${escapeHtml(item.label)} (${item.records.length})</option>`).join('')}</select>
        <p class="ss-lore-import-help">Selected records become editable copies in this chat. Knowledge stays limited to matching character cards; records with any missing audience card or special source delivery rules become narrator-only.</p>
        <div class="ss-lore-import-list">${source.records.map(record => {
            const prepared = prepareImportedLore(record, source.filename, choices);
            const scope = prepared.knowledge.mode === 'selected'
                ? `Known by: ${prepared.knowledge.names.join(', ')}`
                : prepared.knowledge.mode === 'narrator' ? 'Narrator only' : 'Shared';
            const alreadyImported = importedKeys.has(`${prepared.importedFrom.chatFilename}\u0000${prepared.importedFrom.loreId}`);
            return `<label class="ss-lore-import-item"><input type="checkbox" class="ss-lore-import-check" value="${escapeHtml(record.id)}" ${alreadyImported ? 'disabled' : ''}>
                <span><strong>${escapeHtml(record.text)}</strong><small>${escapeHtml(categoryLabel(record.category))} · ${record.status === 'resolved' ? 'Resolved / past' : record.anchor ? 'Active anchor' : 'Active'} · ${escapeHtml(scope)}${alreadyImported ? ' · Already imported' : ''}</small></span></label>`;
        }).join('')}</div>
        <div class="ss-lore-editor-actions"><button class="ss-btn ss-btn-accent" id="ss-lore-import-save" disabled>Import selected (0)</button>
            <button class="ss-btn ss-btn-ghost" id="ss-lore-import-cancel">Cancel</button></div>
    </div>`;
}

function refreshList(container) {
    const state = getLoreState();
    const records = state.records;
    const byId = new Map(records.map(record => [record.id, record]));
    const resolvedTargets = new Map();
    for (const [earlierId, laterIds] of state.resolvedBy) {
        for (const laterId of laterIds) {
            if (!resolvedTargets.has(laterId)) resolvedTargets.set(laterId, []);
            resolvedTargets.get(laterId).push(byId.get(earlierId));
        }
    }
    const batches = getBatches();
    const filtered = records.filter(record => matchesSearch(record, searchText));
    const validBatchIds = new Set(batches.filter(batch => !batch.dirty && !batch.suppressed).map(batch => batch.id));
    container.querySelector('#ss-lore-count').textContent = `${filtered.length} of ${records.length} records`;
    const list = container.querySelector('#ss-lore-list');
    list.innerHTML = filtered.length ? filtered.map(record => {
        const source = Number.isInteger(record.sourceStartIndex) && Number.isInteger(record.sourceEndIndex)
            ? ` · messages ${record.sourceStartIndex + 1}–${record.sourceEndIndex + 1}` : '';
        const sourceStale = record.sourceBatchId && !validBatchIds.has(record.sourceBatchId);
        const reviewNote = record.needsReview
            ? ' · Review and save this record to restore recall'
            : sourceStale ? ' · Source changed; rebuild the batch or unlink it to restore recall' : '';
        const scope = record.knowledge?.mode === 'selected'
            ? `Known by: ${(record.knowledge.names || []).join(', ')}`
            : record.knowledge?.mode === 'narrator' ? 'Narrator only' : 'Shared';
        const origin = record.origin === 'ai' ? 'AI suggestion' : 'Manual';
        const imported = record.importedFrom ? ` · Imported from ${(record.importedFrom.label || record.importedFrom.chatFilename.replace(/\.jsonl$/, ''))}` : '';
        const targets = resolvedTargets.get(record.id) || [];
        const inactiveLinks = (record.resolves?.length || 0) - targets.length;
        const resolutionNote = (state.resolvedBy.has(record.id) ? ' · Resolved by later evidence; original kept' : '')
            + (targets.length ? ` · Resolves ${targets.length} earlier detail(s)` : '')
            + (inactiveLinks ? ' · Earlier resolution links no longer apply' : '');
        const evidenceNote = record.evidence?.length ? ` · Evidence: messages ${record.evidence.map(index => index + 1).join(', ')}` : '';
        return `<article class="ss-lore-card" data-id="${escapeHtml(record.id)}">
            <label class="ss-lore-select"><input type="checkbox" class="ss-lore-item-select" ${selectedIds.has(record.id) ? 'checked' : ''} aria-label="Select lore record"></label>
            <div class="ss-lore-card-main"><div class="ss-lore-card-text">${escapeHtml(record.text)}</div>
            <div class="ss-lore-card-meta">${escapeHtml(categoryLabel(record.category))} · ${record.status === 'resolved' ? 'Resolved' : record.anchor ? 'Active anchor' : 'Active'} · ${escapeHtml(scope)} · Importance ${record.importance} · ${origin}${escapeHtml(imported)}${source}${reviewNote}${escapeHtml(resolutionNote)}${escapeHtml(evidenceNote)}</div>
            ${targets.length ? `<details class="ss-lore-preview-details"><summary>Earlier details resolved (${targets.length})</summary><ul>${targets.map(target => `<li>${escapeHtml(target.text)}</li>`).join('')}</ul></details>` : ''}</div>
            <button class="ss-btn-icon ss-lore-edit" title="Edit lore" aria-label="Edit lore"><i class="fa-solid fa-pen"></i></button>
            <button class="ss-btn-icon ss-lore-delete" title="Delete lore" aria-label="Delete lore"><i class="fa-solid fa-trash"></i></button>
        </article>`;
    }).join('') : '<div class="ss-empty">No lore matches. Add an ongoing story detail above.</div>';
    const bulkButton = container.querySelector('#ss-lore-delete-selected');
    bulkButton.disabled = selectedIds.size === 0;
    bulkButton.textContent = `Delete selected (${selectedIds.size})`;
    container.querySelector('#ss-lore-select-all').checked = filtered.length > 0 && filtered.every(record => selectedIds.has(record.id));
}

function categoryLabel(category) {
    const value = String(category || 'fact');
    return value.charAt(0).toLocaleUpperCase() + value.slice(1);
}

function previewList(items) {
    const limit = 20;
    return `<ul class="ss-lore-preview-list">${items.slice(0, limit).map(({ record, reason }) =>
        `<li><strong>${escapeHtml(reason)}</strong> · ${escapeHtml(record.text)}</li>`).join('')}
        ${items.length > limit ? `<li>…and ${items.length - limit} more</li>` : ''}</ul>`;
}

export function renderLoreTab(container) {
    const context = getContext();
    if (!context?.chatId) {
        container.innerHTML = '<div class="ss-empty-state"><p>Open a chat to manage its lore.</p></div>';
        return;
    }
    if (context.chatId !== activeChatId) {
        activeChatId = context.chatId;
        selectedIds.clear();
        searchText = '';
        editorOpen = false;
        editingId = null;
        importOpen = false;
        importSources = [];
        importSource = '';
    }
    const records = getLoreRecords();
    const batches = getBatches();
    for (const id of selectedIds) if (!records.some(record => record.id === id)) selectedIds.delete(id);
    const preview = getLoreInjectionPreview();
    const excludedAnchors = preview.omitted.filter(record => record.anchor).length;
    const staleCount = preview.stale.length;
    const suppressedCount = getSuppressedLoreCount();
    const editingRecord = records.find(record => record.id === editingId) || null;
    const skipped = [
        ...preview.omitted.map(record => ({ record, reason: 'Did not fit the lore allowance' })),
        ...preview.excluded,
        ...preview.stale.map(record => ({ record, reason: record.needsReview ? 'Needs review after source removal' : 'Source batch changed or is missing' })),
        ...preview.covered.map(record => ({ record, reason: 'Already in selected memory with the same knowledge audience' })),
    ];
    const included = preview.selected.map(record => ({
        record,
        reason: record.anchor ? 'Active anchor' : 'Matches the recent scene',
    }));
    const batchOmitted = (preview.shared?.batchOmitted || []).map(item => {
        const index = batches.findIndex(batch => batch.id === item.batchId);
        const label = item.kind === 'pinned' ? 'Pinned quote' : item.kind === 'character' ? 'Character memory'
            : item.kind === 'emotional' ? 'Emotional recall' : 'Batch summary';
        return `${label} from Batch ${index + 1}`;
    });
    container.innerHTML = `<div class="ss-tab-header"><span class="ss-tab-title">Lore</span><div class="ss-lore-header-actions"><button class="ss-btn ss-btn-ghost" id="ss-lore-import"><i class="fa-solid fa-file-import"></i> Import from archive</button><button class="ss-btn ss-btn-accent" id="ss-lore-add"><i class="fa-solid fa-plus"></i> Add lore</button></div></div>
        <div class="ss-info-block">Keep important story details available after their original batch leaves context. Lore is saved with this chat and does not change Lorebooks.</div>
        <div class="ss-lore-controls"><label class="ss-lore-check"><input type="checkbox" id="ss-lore-enabled" ${getSetting('loreEnabled') ? 'checked' : ''}> Inject lore for this extension</label>
        <label>Recall allowance <input class="ss-input-num" type="number" id="ss-lore-budget" min="100" max="1200" step="50" value="${getSetting('loreBudgetTokens')}"> tokens</label></div>
        <div class="ss-lore-controls"><label class="ss-lore-check"><input type="checkbox" id="ss-lore-auto" ${getSetting('autoLoreCapture') ? 'checked' : ''}> Save AI lore from new batches</label>
        <small>New batches can save details and resolve earlier source-linked Lore using cited messages and matching knowledge audiences. Records stay with each chat for review; existing batches are unchanged.</small></div>
        <div class="ss-lore-preview">${!isEnabled() ? 'Summarizer is disabled for this chat.' : getSetting('loreEnabled') ? `${preview.selected.length} included · about ${preview.usedTokens}/${preview.budgetTokens} tokens${excludedAnchors ? ` · ${excludedAnchors} anchor(s) did not fit` : ''}${staleCount ? ` · ${staleCount} linked record(s) need source review` : ''}` : 'Lore injection is off; saved records remain available here.'}</div>
        ${preview.shared ? `<div class="ss-lore-preview">Shared allowance: about ${preview.shared.totalTokens} tokens total; up to ${preview.shared.archiveAllowance} reserved for Context Archives; batches, quotes, and character memories use about ${preview.shared.batchTokens} tokens.</div>` : ''}
        ${getSetting('loreEnabled') && isEnabled() && records.length ? `<details class="ss-lore-preview-details"><summary>Review recall choices</summary>
            <div>Included (${included.length})</div>${included.length ? previewList(included) : '<p>None for the recent scene.</p>'}
            <div>Skipped (${skipped.length})</div>${skipped.length ? previewList(skipped) : '<p>None.</p>'}
            ${batchOmitted.length ? `<div>Other memory omitted by shared allowance (${batchOmitted.length})</div><ul class="ss-lore-preview-list">${batchOmitted.slice(0, 20).map(label => `<li>${escapeHtml(label)}</li>`).join('')}${batchOmitted.length > 20 ? `<li>…and ${batchOmitted.length - 20} more</li>` : ''}</ul>` : ''}</details>` : ''}
        ${suppressedCount ? `<div class="ss-lore-controls"><small>${suppressedCount} deleted AI suggestion(s) will stay hidden if their source batches regenerate.</small><button class="ss-btn ss-btn-ghost" id="ss-lore-clear-suppressed" type="button">Allow them again</button></div>` : ''}
        ${importPanel()}
        ${editorOpen ? recordEditor(editingRecord) : ''}
        <div class="ss-lore-toolbar"><input class="ss-archive-search" id="ss-lore-search" type="search" placeholder="Search lore" value="${escapeHtml(searchText)}"><span id="ss-lore-count"></span></div>
        <div class="ss-lore-toolbar"><label class="ss-lore-check"><input type="checkbox" id="ss-lore-select-all"> Select visible</label><button class="ss-btn ss-btn-ghost ss-btn-danger-text" id="ss-lore-delete-selected" type="button"></button></div>
        <div class="ss-lore-list" id="ss-lore-list"></div>`;
    refreshList(container);

    const refreshPrompt = () => updateSummarizerPromptContent();
    container.querySelector('#ss-lore-enabled').addEventListener('change', event => {
        setSetting('loreEnabled', event.target.checked);
        refreshPrompt();
        renderLoreTab(container);
    });
    container.querySelector('#ss-lore-auto').addEventListener('change', event => {
        setSetting('autoLoreCapture', event.target.checked);
        renderLoreTab(container);
    });
    container.querySelector('#ss-lore-clear-suppressed')?.addEventListener('click', () => {
        clearSuppressedLore();
        renderLoreTab(container);
    });
    container.querySelector('#ss-lore-budget').addEventListener('change', event => {
        const value = Math.max(100, Math.min(1200, Number(event.target.value) || 400));
        setSetting('loreBudgetTokens', value);
        refreshPrompt();
        renderLoreTab(container);
    });
    container.querySelector('#ss-lore-add').addEventListener('click', () => {
        importOpen = false;
        editorOpen = true;
        editingId = null;
        renderLoreTab(container);
        container.querySelector('#ss-lore-text')?.focus();
    });
    container.querySelector('#ss-lore-import').addEventListener('click', async () => {
        const chatId = activeChatId;
        try {
            const archiveId = getActiveArchiveId();
            const sources = [];
            for (const assignment of getAssignedArchives()) {
                if (assignment.chatFilename === archiveId) continue;
                const entry = await getSummary(assignment.chatFilename);
                if (getActiveArchiveId() !== archiveId || activeChatId !== chatId) return;
                if (entry && !entry.needsReview && !isArchivePendingReview(assignment.chatFilename)
                    && Array.isArray(entry.loreSnapshot) && entry.loreSnapshot.length) {
                    sources.push({ filename: assignment.chatFilename, label: assignment.label, records: entry.loreSnapshot });
                }
            }
            importSources = sources;
            importSource = importSources[0]?.filename || '';
            importOpen = true;
            editorOpen = false;
            renderLoreTab(container);
        } catch (error) {
            console.error('[Summarizer] Could not load Lore snapshots:', error);
            toastr.error('Could not load archive Lore.');
        }
    });
    container.querySelector('#ss-lore-import-source')?.addEventListener('change', event => {
        importSource = event.target.value;
        renderLoreTab(container);
    });
    container.querySelector('#ss-lore-import-cancel')?.addEventListener('click', () => {
        importOpen = false;
        renderLoreTab(container);
    });
    container.querySelector('.ss-lore-import-list')?.addEventListener('change', () => {
        const count = container.querySelectorAll('.ss-lore-import-check:checked').length;
        const button = container.querySelector('#ss-lore-import-save');
        button.disabled = count === 0;
        button.textContent = `Import selected (${count})`;
    });
    container.querySelector('#ss-lore-import-save')?.addEventListener('click', async () => {
        const source = importSources.find(item => item.filename === importSource);
        if (!source) return;
        try {
            const destinationId = getActiveArchiveId();
            const entry = await getSummary(source.filename);
            if (getActiveArchiveId() !== destinationId) return;
            if (entry?.needsReview || isArchivePendingReview(source.filename) || JSON.stringify(entry?.loreSnapshot) !== JSON.stringify(source.records)) {
                toastr.warning('This source archive changed. Reopen import to review the current Lore.');
                importOpen = false;
                renderLoreTab(container);
                return;
            }
            if (getContext()?.chatId !== activeChatId) return;
            const ids = new Set([...container.querySelectorAll('.ss-lore-import-check:checked')].map(item => item.value));
            const values = source.records.filter(record => ids.has(record.id))
                .map(record => {
                    const prepared = prepareImportedLore(record, source.filename, characterChoices());
                    if (!prepared.importedFrom.label) prepared.importedFrom.label = source.label;
                    return prepared;
                });
            const count = importLoreRecords(values);
            if (count) refreshPrompt();
            toastr.info(count ? `Imported ${count} Lore record(s).` : 'No new Lore records to import.');
            importOpen = false;
            renderLoreTab(container);
        } catch (error) {
            console.error('[Summarizer] Could not import Lore:', error);
            toastr.error('Could not import archive Lore.');
        }
    });
    container.querySelector('#ss-lore-search').addEventListener('input', event => {
        searchText = event.target.value;
        refreshList(container);
    });
    container.querySelector('#ss-lore-select-all').addEventListener('change', event => {
        for (const record of getLoreRecords().filter(item => matchesSearch(item, searchText))) {
            if (event.target.checked) selectedIds.add(record.id);
            else selectedIds.delete(record.id);
        }
        refreshList(container);
    });
    container.querySelector('#ss-lore-delete-selected').addEventListener('click', () => {
        if (!selectedIds.size || !confirm(`Delete ${selectedIds.size} selected lore record(s)?`)) return;
        deleteLoreRecords(selectedIds);
        selectedIds.clear();
        refreshPrompt();
        renderLoreTab(container);
    });
    container.querySelector('#ss-lore-list').addEventListener('change', event => {
        if (!event.target.matches('.ss-lore-item-select')) return;
        const id = event.target.closest('[data-id]')?.dataset.id;
        if (!id) return;
        if (event.target.checked) selectedIds.add(id);
        else selectedIds.delete(id);
        refreshList(container);
    });
    container.querySelector('#ss-lore-list').addEventListener('click', event => {
        const id = event.target.closest('[data-id]')?.dataset.id;
        if (!id) return;
        if (event.target.closest('.ss-lore-edit')) {
            editingId = id;
            editorOpen = true;
            renderLoreTab(container);
        } else if (event.target.closest('.ss-lore-delete')) {
            if (!confirm('Delete this lore record?')) return;
            deleteLoreRecords([id]);
            selectedIds.delete(id);
            refreshPrompt();
            renderLoreTab(container);
        }
    });
    if (!editorOpen) return;
    container.querySelector('#ss-lore-knowledge').addEventListener('change', event => {
        container.querySelector('#ss-lore-known-by').hidden = event.target.value !== 'selected';
    });
    container.querySelector('#ss-lore-cancel').addEventListener('click', () => {
        editorOpen = false;
        editingId = null;
        renderLoreTab(container);
    });
    container.querySelector('#ss-lore-save').addEventListener('click', () => {
        const text = container.querySelector('#ss-lore-text').value.trim();
        const mode = container.querySelector('#ss-lore-knowledge').value;
        const avatars = [...container.querySelectorAll('.ss-lore-character:checked')].map(item => item.value);
        if (!text) return toastr.warning('Write the lore detail first.');
        if (mode === 'selected' && !avatars.length) return toastr.warning('Choose at least one character who knows this detail.');
        const sourceBatchId = container.querySelector('#ss-lore-source').value;
        const sourceBatch = getBatches().find(batch => batch.id === sourceBatchId);
        const names = normalizeIdentityNames(container.querySelector('#ss-lore-names').value);
        if (mode === 'selected' && !names.length) return toastr.warning('Enter the story names of the people who know this detail.');
        saveLoreRecord({
            ...editingRecord,
            text,
            category: container.querySelector('#ss-lore-category').value,
            status: container.querySelector('#ss-lore-status').value,
            anchor: container.querySelector('#ss-lore-anchor').checked,
            importance: Number(container.querySelector('#ss-lore-importance').value),
            knowledge: { mode, characters: mode === 'selected' ? avatars : [], names: mode === 'selected' ? names : [] },
            sourceBatchId,
            sourceStartIndex: sourceBatch?.startIndex ?? null,
            sourceEndIndex: sourceBatch?.endIndex ?? null,
            origin: editingRecord?.origin || 'manual',
            manuallyEdited: Boolean(editingRecord),
            needsReview: false,
            editedAt: Date.now(),
        });
        editorOpen = false;
        editingId = null;
        refreshPrompt();
        renderLoreTab(container);
    });
}
