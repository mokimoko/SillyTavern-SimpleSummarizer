/**
 * modal.js — Main management modal for Simple Summarizer
 *
 * Pattern: Chat Design / Dynamic Events modal
 * - Persistent DOM, created once and reused across open/close
 * - Left sidebar: icon-only nav (56px)
 * - Right content: tab-specific views
 * - CSS class prefix: ss-
 */
import { appendModelOnlyOptions } from './modelOnlyConnections.js';
import { getContext } from '../../../../extensions.js';
import { tags, tag_map } from '../../../../tags.js';
import {
    getBatches, getBatch, updateBatch, deleteBatch, deleteBatches,
    getBatchSize, setBatchSize,
    getSetting, setSetting, getPromptSettings, setPromptSetting,
    toggleEnabled, isEnabled,
    getComprehensiveSummary, updateComprehensiveSummary, clearComprehensiveSummary,
    getBackboneBatches, isComprehensiveSummaryCurrent, isArchivePendingReview,
    toggleQuotePin, updatePinnedQuotes, getPinnedQuotes, getPinnedQuoteCount,
} from './storage.js';
import { regenerateBatch, regenerateComprehensive } from './generator.js';
import {
    invalidateSummarizerPromptCache, updateSummarizerPromptContent,
    refreshSummarizerPrompt,
    updateContextArchivesPromptContent,
} from './promptInjection.js';
import { updateBatchVisuals } from './ui.js';
import { makeModalDraggable } from './draggableModal.js';
import { renderLoreTab } from './loreTab.js';
import {
    CARD_DELIVERY_MODES,
    getBatchMemoryPolicy,
    needsBackboneReview,
    KNOWLEDGE_MODES,
    TAG_DELIVERY_MODES,
} from './memoryPolicy.js';
import { normalizeCharacterMemories } from './characterMemories.js';
import { normalizeEmotionalMemories } from './emotionalMemory.js';
import { renderArchiveStorageTab } from './archiveTransfer.js';
import { openQuoteBrowser } from './quoteBrowser.js';
import { getStore, getSummary, updateSummary, deleteSummary, flushStore, isArchiveReady, getActiveArchiveId } from './fileStore.js';
import {
    getConfig as getCAConfig, setConfig as setCAConfig,
    getPlacementConfig as getCAPlacement, setPlacementConfig as setCAPlacement,
    getAssignedArchives, assignArchive, removeArchive, moveArchive,
    getArchivePool, isContextArchivesEnabled, setContextArchivesEnabled,
    isContextArchivesQuotesEnabled, setContextArchivesQuotesEnabled,
} from './contextArchives.js';

// ============================================================
// State
// ============================================================

let isOpen = false;
let activeTab = 'batches';
let draggableModal = null;
let contentRenderVersion = 0;
let batchSelectionChatId = '';
const selectedBatchIds = new Set();
let pinnedSelectionChatId = '';
const selectedPinnedKeys = new Set();

// Archive filter state (persists while modal is open)
let archiveSearchText = '';
let archiveCharFilter = '';
let cachedArchiveData = null;

const MODAL_ID = 'ss-modal';
const OVERLAY_ID = 'ss-overlay';

const TABS = [
    { id: 'batches',       icon: 'fa-layer-group', label: 'Batches' },
    { id: 'lore',          icon: 'fa-book-open',   label: 'Lore' },
    { id: 'comprehensive', icon: 'fa-scroll',       label: 'Comprehensive' },
    { id: 'pinned',        icon: 'fa-thumbtack',    label: 'Pinned Quotes' },
    { id: 'archives',      icon: 'fa-box-archive',  label: 'Archives' },
    { id: 'settings',      icon: 'fa-gear',         label: 'Settings' },
    { id: 'storage',       icon: 'fa-floppy-disk',  label: 'Memory Storage' },
];

// ============================================================
// Open / Close
// ============================================================

export function openSummarizerModal(tab = null) {
    if (tab && TABS.some(t => t.id === tab)) activeTab = tab;

    if (isOpen) {
        // Already open — just switch tab and re-render
        renderContent();
        return;
    }

    isOpen = true;
    ensureModalDOM();
    renderContent();

    requestAnimationFrame(() => {
        document.getElementById(OVERLAY_ID)?.classList.add('ss-visible');
        document.getElementById(MODAL_ID)?.classList.add('ss-visible');
        requestAnimationFrame(() => draggableModal?.clamp());
    });
}

export function closeSummarizerModal() {
    if (!isOpen) return;

    contentRenderVersion++;

    document.getElementById(OVERLAY_ID)?.classList.remove('ss-visible');
    document.getElementById(MODAL_ID)?.classList.remove('ss-visible');

    // Reset archive filters
    archiveSearchText = '';
    archiveCharFilter = '';
    cachedArchiveData = null;

    isOpen = false;
}

export function refreshSummarizerModal() {
    if (isOpen) renderContent();
}

// ============================================================
// DOM Creation
// ============================================================

function ensureModalDOM() {
    if (document.getElementById(MODAL_ID)) return;

    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.className = 'ss-overlay';
    overlay.addEventListener('click', closeSummarizerModal);
    document.body.appendChild(overlay);

    const modal = document.createElement('div');
    modal.id = MODAL_ID;
    modal.className = 'ss-modal';
    modal.innerHTML = `
        <div class="ss-header">
            <div class="ss-title"><i class="fa-solid fa-scroll"></i> Simple Summarizer</div>
            <div class="ss-close" id="ss-close">✕</div>
        </div>
        <div class="ss-body">
            <div class="ss-sidebar" id="ss-sidebar"></div>
            <div class="ss-content" id="ss-content"></div>
        </div>
    `;
    document.body.appendChild(modal);

    draggableModal = makeModalDraggable(modal, modal.querySelector('.ss-header'), {
        prefix: 'ss-modal',
        visibleClass: 'ss-visible',
        ignoreSelector: '.ss-close',
    });

    modal.querySelector('#ss-close')?.addEventListener('click', closeSummarizerModal);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen) closeSummarizerModal();
    });
}

// ============================================================
// Sidebar
// ============================================================

function renderSidebar() {
    const sidebar = document.getElementById('ss-sidebar');
    if (!sidebar) return;

    sidebar.innerHTML = TABS.map(t => `
        <div class="ss-nav-item ${t.id === activeTab ? 'ss-nav-active' : ''}" data-tab="${t.id}" title="${t.label}">
            <i class="fa-solid ${t.icon}"></i>
        </div>
    `).join('');

    sidebar.querySelectorAll('.ss-nav-item').forEach(el => {
        el.addEventListener('click', () => {
            activeTab = el.dataset.tab;
            renderContent();
        });
    });
}

// ============================================================
// Content Rendering
// ============================================================

function renderContent() {
    const version = ++contentRenderVersion;
    renderSidebar();
    const content = document.getElementById('ss-content');
    if (!content) return;

    if (getContext()?.chatId && !isArchiveReady() && activeTab !== 'archives' && activeTab !== 'storage') {
        content.innerHTML = '<div class="ss-empty-state"><p>Chat memory is loading. If loading fails, use Memory Storage to import a backup.</p></div>';
        return;
    }
    switch (activeTab) {
        case 'storage': renderArchiveStorageTab(content, () => {
            invalidateSummarizerPromptCache();
            updateSummarizerPromptContent();
            updateContextArchivesPromptContent();
            renderContent();
        }); break;
        case 'batches':       renderBatchesTab(content); break;
        case 'lore':          renderLoreTab(content); break;
        case 'comprehensive': renderComprehensiveTab(content, version); break;
        case 'pinned':        renderPinnedTab(content); break;
        case 'archives':      renderArchivesTab(content, version); break;
        case 'settings':      renderSettingsTab(content); break;
    }
}

// ============================================================
// Tab: Batches
// ============================================================

function renderBatchesTab(container) {
    const context = getContext();
    if (!context?.chatId) {
        container.innerHTML = `<div class="ss-empty-state"><i class="fa-solid fa-comments"></i><p>Open a chat to manage batches</p></div>`;
        return;
    }

    const batches = getBatches();
    if (context.chatId !== batchSelectionChatId) {
        batchSelectionChatId = context.chatId;
        selectedBatchIds.clear();
    }
    for (const id of selectedBatchIds) if (!batches.some(batch => batch.id === id)) selectedBatchIds.delete(id);
    const enabled = isEnabled();
    const pinnedTotal = getPinnedQuoteCount();
    const processing = globalThis.Summarizer?.getBatchProcessingStatus?.();
    const processLabel = processing
        ? `<i class="fa-solid fa-bars-progress"></i> View Progress${processing.total > 0 ? ` ${processing.current}/${processing.total}` : ''}`
        : '<i class="fa-solid fa-play"></i> Process All';

    container.innerHTML = `
        <div class="ss-tab-header">
            <span class="ss-tab-title">Batches</span>
            <div class="ss-tab-actions">
                <button class="ss-btn ss-btn-accent" id="ss-process-all">${processLabel}</button>
                <button class="ss-btn ss-btn-ghost" id="ss-clear-all"><i class="fa-solid fa-trash"></i> Clear</button>
            </div>
        </div>
        ${pinnedTotal > 0 ? `<div class="ss-pinned-summary"><i class="fa-solid fa-thumbtack"></i> ${pinnedTotal} pinned quote${pinnedTotal !== 1 ? 's' : ''} — ${getSetting('sharedMemoryBudgetTokens') > 0 ? 'high priority within the shared allowance' : 'always included in context'}</div>` : ''}
        ${batches.length ? `<div class="ss-batch-bulk"><label><input type="checkbox" id="ss-batch-select-all" ${selectedBatchIds.size === batches.length ? 'checked' : ''}> Select all</label>
            <button class="ss-btn ss-btn-ghost ss-btn-danger-text" id="ss-batch-delete-selected" ${selectedBatchIds.size ? '' : 'disabled'}>Delete for regeneration (${selectedBatchIds.size})</button>
            <button class="ss-btn ss-btn-ghost" id="ss-batch-suppress-selected" ${selectedBatchIds.size ? '' : 'disabled'}>Suppress selected (${selectedBatchIds.size})</button></div>` : ''}
        <div class="ss-batch-list" id="ss-batch-list">
            ${batches.length === 0
                ? '<div class="ss-empty">No batches yet. Process messages to create summaries.</div>'
                : batches.map((b, i) => renderBatchCard(b, i)).join('')}
        </div>
    `;

    wireBatchesEvents(container);
}

function renderBatchCard(batch, index) {
    const isDirty = batch.dirty;
    const isEdited = batch.edited;
    const quoteCount = batch.quotes?.length || 0;
    const pinnedCount = batch.quotes?.filter(q => q.pinned)?.length || 0;
    const characterMemoryCount = normalizeCharacterMemories(batch.characterMemories).length;
    const emotionalMemoryCount = normalizeEmotionalMemories(batch.emotionalMemories).length;
    const typeLabel = batch.type === 'establishment' ? 'Setup' : batch.type === 'history' ? 'History' : '';
    const summaryPreview = batch.suppressed && !batch.dirty
        ? 'Skipped during Process All. Regenerate this batch or delete it to make it eligible again.'
        : batch.summary?.length > 120 ? batch.summary.substring(0, 117) + '...' : (batch.summary || '');
    const memoryPolicy = getBatchMemoryPolicy(batch);
    const importance = Number.isFinite(batch.importance) ? Math.max(1, Math.min(10, Math.round(batch.importance))) : 5;
    const keywordLabel = memoryPolicy.keywordActivated
        ? `Triggered · ${memoryPolicy.keywords.length}`
        : (memoryPolicy.keywordRequested ? 'Always active · protected' : '');
    const knowledgeLabel = memoryPolicy.knowledge.mode === KNOWLEDGE_MODES.NARRATOR
        ? 'Narrator only'
        : (memoryPolicy.knowledge.mode === KNOWLEDGE_MODES.SELECTED ? 'Scoped knowledge' : '');
    const restrictionLabel = memoryPolicy.restriction.cardMode !== CARD_DELIVERY_MODES.AUTO
        || memoryPolicy.restriction.tagMode !== TAG_DELIVERY_MODES.ANY
        ? 'Custom delivery'
        : '';

    let statusClass = '';
    let statusLabel = '';
    if (isDirty) { statusClass = 'ss-batch-dirty'; statusLabel = 'Needs regen'; }
    else if (batch.suppressed) { statusLabel = 'Suppressed'; }
    else if (isEdited) { statusClass = 'ss-batch-edited'; statusLabel = 'Edited'; }

    return `
        <div class="ss-batch-card ${statusClass}" data-batch-id="${batch.id}">
            <div class="ss-batch-card-header">
                <label class="ss-batch-select" title="Select batch"><input type="checkbox" class="ss-batch-item-select" ${selectedBatchIds.has(batch.id) ? 'checked' : ''} aria-label="Select Batch ${index + 1}"></label>
                <div class="ss-batch-card-info">
                    <span class="ss-batch-num">Batch ${index + 1}</span>
                    ${typeLabel ? `<span class="ss-batch-type">${typeLabel}</span>` : ''}
                    <span class="ss-batch-range">msgs ${batch.startIndex + 1}–${batch.endIndex + 1}</span>
                    ${statusLabel ? `<span class="ss-batch-status">${statusLabel}</span>` : ''}
                </div>
                <div class="ss-batch-card-meta">
                    <span class="ss-batch-memory-badge" title="Memory importance"><i class="fa-solid fa-star"></i> ${importance}</span>
                    ${keywordLabel ? `<span class="ss-batch-memory-badge" title="Keyword recall status"><i class="fa-solid fa-key"></i> ${keywordLabel}</span>` : ''}
                    ${knowledgeLabel ? `<span class="ss-batch-memory-badge" title="Character knowledge"><i class="fa-solid fa-brain"></i> ${knowledgeLabel}</span>` : ''}
                    ${restrictionLabel ? `<span class="ss-batch-memory-badge" title="Delivery overrides"><i class="fa-solid fa-filter"></i> ${restrictionLabel}</span>` : ''}
                    ${characterMemoryCount > 0 ? `<span class="ss-batch-memory-badge" title="Character memories"><i class="fa-solid fa-user-shield"></i> ${characterMemoryCount}</span>` : ''}
                    ${emotionalMemoryCount > 0 ? `<span class="ss-batch-memory-badge" title="Emotional memories"><i class="fa-solid fa-heart-pulse"></i> ${emotionalMemoryCount}</span>` : ''}
                    ${quoteCount > 0 ? `<span class="ss-batch-quotes">💬 ${quoteCount}${pinnedCount > 0 ? ` <i class="fa-solid fa-thumbtack"></i>${pinnedCount}` : ''}</span>` : ''}
                    <div class="ss-batch-card-actions">
                        <button class="ss-btn-icon ss-batch-jump" title="Jump to message"><i class="fa-solid fa-arrow-up-right-from-square"></i></button>
                        <button class="ss-btn-icon ss-batch-regen" title="Regenerate"><i class="fa-solid fa-refresh"></i></button>
                        <button class="ss-btn-icon ss-batch-del" title="Delete"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </div>
            </div>
            <div class="ss-batch-card-body">
                <div class="ss-batch-preview">${escapeHtml(summaryPreview)}</div>
            </div>
        </div>
    `;
}

function wireBatchesEvents(container) {
    const refreshSelection = () => {
        const count = selectedBatchIds.size;
        const deleteButton = container.querySelector('#ss-batch-delete-selected');
        const suppressButton = container.querySelector('#ss-batch-suppress-selected');
        if (deleteButton) { deleteButton.disabled = count === 0; deleteButton.textContent = `Delete for regeneration (${count})`; }
        if (suppressButton) { suppressButton.disabled = count === 0; suppressButton.textContent = `Suppress selected (${count})`; }
        const all = container.querySelector('#ss-batch-select-all');
        if (all) all.checked = count > 0 && count === getBatches().length;
    };
    container.querySelector('#ss-batch-select-all')?.addEventListener('change', (e) => {
        for (const batch of getBatches()) {
            if (e.target.checked) selectedBatchIds.add(batch.id);
            else selectedBatchIds.delete(batch.id);
        }
        container.querySelectorAll('.ss-batch-item-select').forEach(input => { input.checked = e.target.checked; });
        refreshSelection();
    });
    container.querySelector('#ss-batch-list')?.addEventListener('change', (e) => {
        if (!e.target.matches('.ss-batch-item-select')) return;
        const id = e.target.closest('.ss-batch-card')?.dataset.batchId;
        if (!id) return;
        if (e.target.checked) selectedBatchIds.add(id);
        else selectedBatchIds.delete(id);
        refreshSelection();
    });
    const applyBulkAction = suppress => {
        const ids = getBatches().filter(batch => selectedBatchIds.has(batch.id)).map(batch => batch.id);
        if (!ids.length) return;
        const message = suppress
            ? `Suppress ${ids.length} selected batch(es)? Their summaries, quotes, and untouched AI Lore will be removed. Process All will skip them until their source messages change; you can regenerate them manually.`
            : `Delete ${ids.length} selected batch(es)? Untouched AI Lore from them will be removed. Process All or auto-mode can regenerate the batches later.`;
        if (!confirm(message)) return;
        deleteBatches(ids, { suppress });
        selectedBatchIds.clear();
        updateBatchVisuals();
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
        renderContent();
    };
    container.querySelector('#ss-batch-delete-selected')?.addEventListener('click', () => applyBulkAction(false));
    container.querySelector('#ss-batch-suppress-selected')?.addEventListener('click', () => applyBulkAction(true));

    // Process All
    container.querySelector('#ss-process-all')?.addEventListener('click', async () => {
        await getContext().executeSlashCommandsWithOptions('/summarizer-process');
        renderContent();
    });

    // Clear All
    container.querySelector('#ss-clear-all')?.addEventListener('click', async () => {
        const ctx = getContext();
        const ok = await ctx.callGenericPopup('Clear all summaries for this chat?\n\nThis cannot be undone.', 'confirm', '', { okButton: 'Clear All', cancelButton: 'Cancel' });
        if (!ok) return;
        const { fullReset } = await import('./storage.js');
        try { await fullReset(); } catch (error) { toastr.error(error.message); return; }
        updateBatchVisuals();
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
        toastr.success('All summaries cleared');
        renderContent();
    });

    // Batch card actions (event delegation)
    container.querySelector('#ss-batch-list')?.addEventListener('click', async (e) => {
        const card = e.target.closest('.ss-batch-card');
        if (!card) return;
        const batchId = card.dataset.batchId;
        if (e.target.closest('.ss-batch-select')) return;

        // Jump to message
        if (e.target.closest('.ss-batch-jump')) {
            const batch = getBatch(batchId);
            if (batch) {
                const $msg = $(`#chat .mes[mesid="${batch.endIndex}"]`);
                if ($msg.length) $msg[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            return;
        }

        // Regenerate
        const regenerateButton = e.target.closest('.ss-batch-regen');
        if (regenerateButton) {
            regenerateButton.disabled = true;
            card.querySelector('.ss-batch-preview').textContent = 'Regenerating...';
            try {
                if (await regenerateBatch(batchId)) {
                    updateBatchVisuals();
                    invalidateSummarizerPromptCache();
                    updateSummarizerPromptContent();
                    toastr.success('Batch regenerated');
                }
            } catch (err) {
                toastr.error('Failed: ' + err.message);
            } finally {
                renderContent();
            }
            return;
        }

        // Delete
        if (e.target.closest('.ss-batch-del')) {
            const batch = getBatch(batchId);
            if (!batch) return;
            const batches = getBatches();
            const idx = batches.indexOf(batch);
            if (!confirm(`Delete Batch ${idx + 1}? Its untouched AI Lore will be removed. Process All or auto-mode can regenerate the batch later.`)) return;
            deleteBatch(batchId);
            updateBatchVisuals();
            invalidateSummarizerPromptCache();
            updateSummarizerPromptContent();
            toastr.success('Batch deleted');
            renderContent();
            return;
        }

        // Click card body → open edit dialog
        const { showEditBatchDialog } = await import('./ui.js');
        showEditBatchDialog(batchId, renderContent);
    });
}

// ============================================================
// Tab: Comprehensive
// ============================================================

async function renderComprehensiveTab(container, version) {
    const context = getContext();
    if (!context?.chatId) {
        container.innerHTML = `<div class="ss-empty-state"><i class="fa-solid fa-comments"></i><p>Open a chat to view comprehensive summary</p></div>`;
        return;
    }

    const comprehensive = await getComprehensiveSummary({ forEditing: true });
    if (!isOpen || version !== contentRenderVersion || activeTab !== 'comprehensive') return;

    if (!comprehensive) {
        const batchCount = getBatches().filter(b => !b.dirty && b.summary).length;
        const backboneCount = getBackboneBatches().length;
        container.innerHTML = `
            <div class="ss-tab-header">
                <span class="ss-tab-title">Comprehensive Summary</span>
            </div>
            <div class="ss-empty-state">
                <i class="fa-solid fa-scroll"></i>
                <p>No comprehensive summary yet</p>
                <p class="ss-empty-hint">${batchCount > 0
                    ? `${backboneCount} of ${batchCount} batches are always-active, unrestricted common memory and can be safely combined.`
                    : 'Process batches first, then generate a story backbone.'}</p>
                ${batchCount > 0 ? '<button class="ss-btn ss-btn-accent" id="ss-comp-generate"><i class="fa-solid fa-wand-magic-sparkles"></i> Generate</button>' : ''}
            </div>
        `;
        container.querySelector('#ss-comp-generate')?.addEventListener('click', () => {
            closeSummarizerModal();
            getContext().executeSlashCommandsWithOptions('/summarizer-comprehensive');
        });
        return;
    }

    const lastUpdated = new Date(comprehensive.lastGenerated).toLocaleString();
    const quoteCount = comprehensive.quotes?.length || 0;
    const current = isComprehensiveSummaryCurrent(comprehensive);
    const reviewBackbone = needsBackboneReview(comprehensive);
    const includedCount = comprehensive.basedOnBackboneBatches?.length || 0;
    const excludedCount = comprehensive.metadata?.excludedScopedMemories || 0;
    let metaParts = [];
    if (comprehensive.metadata?.character) metaParts.push(comprehensive.metadata.character.displayName);
    if (comprehensive.metadata?.persona) metaParts.push(comprehensive.metadata.persona.displayName);

    container.innerHTML = `
        <div class="ss-tab-header">
            <span class="ss-tab-title">Comprehensive Summary</span>
            <div class="ss-tab-actions">
                <button class="ss-btn ss-btn-accent" id="ss-comp-regen"><i class="fa-solid fa-refresh"></i> Regenerate</button>
                <button class="ss-btn ss-btn-ghost ss-btn-danger-text" id="ss-comp-delete"><i class="fa-solid fa-trash"></i></button>
            </div>
        </div>
        <div class="ss-comp-meta">
            <span>${lastUpdated}</span>
            <span>${includedCount} common memor${includedCount === 1 ? 'y' : 'ies'}</span>
            ${excludedCount > 0 ? `<span>${excludedCount} scoped separately</span>` : ''}
            ${metaParts.length > 0 ? `<span>${metaParts.map(escapeHtml).join(' · ')}</span>` : ''}
            ${comprehensive.edited ? '<span class="ss-comp-edited">Edited</span>' : ''}
        </div>
        <div class="ss-comp-policy-note ${current && !reviewBackbone ? '' : 'ss-comp-policy-stale'}">
            <i class="fa-solid ${current && !reviewBackbone ? 'fa-shield-halved' : 'fa-triangle-exclamation'}"></i>
            ${!current ? 'The source memories changed. Regenerate the recap to use it in prompts.'
                : reviewBackbone ? 'This older backbone may include character-only details. Review the shared text below or regenerate it to resume sharing.'
                    : 'The archive preserves character-specific knowledge. The shared backbone uses unrestricted common memories.'}
        </div>
        <div class="ss-comp-body">
            <div class="ss-comp-section">
                <label class="ss-field-label">Complete archive recap</label>
                <textarea class="ss-textarea" id="ss-comp-text" rows="10"></textarea>
            </div>
            <div class="ss-comp-section">
                <label class="ss-field-label">Prompt-safe story backbone</label>
                <textarea class="ss-textarea" id="ss-comp-context-text" rows="7" placeholder="No unrestricted common memories — scoped memories will remain individual."></textarea>
                ${reviewBackbone && current ? backboneReviewControl() : ''}
            </div>
            <div class="ss-comp-section">
                <label class="ss-field-label">Quotes (${quoteCount})</label>
                <div class="ss-comp-quotes" id="ss-comp-quotes">
                    ${quoteCount > 0
                        ? comprehensive.quotes.map((q, i) => renderCompQuoteItem(q, i, quoteCount)).join('')
                        : '<div class="ss-empty-sm">No quotes selected</div>'}
                </div>
            </div>
        </div>
        <div class="ss-comp-footer">
            <button class="ss-btn ss-btn-accent" id="ss-comp-save"><i class="fa-solid fa-floppy-disk"></i> Save</button>
        </div>
    `;

    container.querySelector('#ss-comp-text').value = comprehensive.text || '';
    container.querySelector('#ss-comp-context-text').value = comprehensive.contextText || '';
    wireComprehensiveEvents(container, comprehensive);
}

function renderCompQuoteItem(quote, idx, total) {
    return `
        <div class="ss-comp-quote-item" data-index="${idx}">
            <div class="ss-comp-quote-reorder">
                <button class="ss-btn-icon ss-comp-quote-move" data-dir="up" title="Move up" ${idx === 0 ? 'disabled' : ''}><i class="fa-solid fa-chevron-up"></i></button>
                <button class="ss-btn-icon ss-comp-quote-move" data-dir="down" title="Move down" ${idx === total - 1 ? 'disabled' : ''}><i class="fa-solid fa-chevron-down"></i></button>
            </div>
            <div class="ss-comp-quote-content">
                <div class="ss-comp-quote-main">
                    <span class="ss-comp-quote-speaker">${escapeHtml(quote.speaker)}</span>
                    <span class="ss-comp-quote-text">"${escapeHtml(quote.text)}"</span>
                </div>
                ${quote.context ? `<div class="ss-comp-quote-ctx">${escapeHtml(quote.context)}</div>` : ''}
            </div>
        </div>`;
}

function wireComprehensiveEvents(container, comp) {
    const sourceId = getActiveArchiveId();
    // Local working copy of the quote order. Reorder buttons mutate this and
    // persist immediately; Save also writes it so a pending text edit and any
    // reordering are stored together.
    let workingQuotes = Array.isArray(comp.quotes) ? comp.quotes.slice() : [];

    // Re-render only the quotes list (keeps the Summary textarea's unsaved edits
    // intact while reordering).
    function refreshQuotesList() {
        const listEl = container.querySelector('#ss-comp-quotes');
        if (!listEl) return;
        listEl.innerHTML = workingQuotes.length > 0
            ? workingQuotes.map((q, i) => renderCompQuoteItem(q, i, workingQuotes.length)).join('')
            : '<div class="ss-empty-sm">No quotes selected</div>';
        const label = container.querySelector('.ss-comp-section:nth-of-type(3) .ss-field-label');
        if (label) label.textContent = `Quotes (${workingQuotes.length})`;
    }

    container.querySelector('#ss-comp-regen')?.addEventListener('click', () => {
        getContext().executeSlashCommandsWithOptions('/summarizer-comprehensive');
    });

    container.querySelector('#ss-comp-delete')?.addEventListener('click', async () => {
        if (!confirm('Delete comprehensive summary?')) return;
        await clearComprehensiveSummary();
        toastr.success('Comprehensive summary deleted');
        renderContent();
    });

    // Quote reordering (event delegation on the quotes container)
    container.querySelector('#ss-comp-quotes')?.addEventListener('click', async (e) => {
        const moveBtn = e.target.closest('.ss-comp-quote-move');
        if (!moveBtn) return;

        const item = moveBtn.closest('.ss-comp-quote-item');
        const idx = parseInt(item?.dataset?.index, 10);
        if (Number.isNaN(idx)) return;

        const dir = moveBtn.dataset.dir;
        const swapWith = dir === 'up' ? idx - 1 : idx + 1;
        if (swapWith < 0 || swapWith >= workingQuotes.length) return;

        // Swap in the working copy and re-render the list
        [workingQuotes[idx], workingQuotes[swapWith]] = [workingQuotes[swapWith], workingQuotes[idx]];
        refreshQuotesList();

        // Persist the new order immediately
        await updateComprehensiveSummary({ quotes: workingQuotes, edited: true });
    });

    container.querySelector('#ss-comp-save')?.addEventListener('click', async () => {
        if (sourceId !== getActiveArchiveId()) { toastr.warning('Reopen the recap in its source chat to save it.'); return; }
        const newText = container.querySelector('#ss-comp-text')?.value?.trim();
        const newContextText = container.querySelector('#ss-comp-context-text')?.value?.trim() || '';
        const updates = { quotes: workingQuotes, edited: true };
        if (newText) updates.text = newText;
        updates.contextText = newContextText;
        if (container.querySelector('.ss-backbone-reviewed')?.checked) updates.memoryPolicyVersion = 2;
        if (!await updateComprehensiveSummary(updates)) { toastr.error('Could not save the recap'); return; }
        toastr.success('Summary saved');
        if (updates.memoryPolicyVersion) renderContent();
    });
}

function backboneReviewControl() {
    return '<label><input type="checkbox" class="ss-backbone-reviewed"> I reviewed the shared text for character-only details. Use it in prompts.</label>';
}

// ============================================================
// Archive Filtering
// ============================================================

/**
 * Get lowercase tag names for a character avatar via ST's tag system.
 */
function getTagNamesForAvatar(avatar) {
    if (!avatar || !tag_map[avatar]) return [];
    return tag_map[avatar]
        .map(tagId => tags.find(t => t.id === tagId))
        .filter(t => t)
        .map(t => t.name.toLowerCase());
}

/**
 * Apply search + character filters to archive entries.
 * Search matches against: character name, chat filename, summary text, and tag names.
 * Multiple search terms use AND logic (every term must hit at least one field).
 */
function applyArchiveFilters(entries) {
    let filtered = entries;

    // Character avatar filter
    if (archiveCharFilter) {
        filtered = filtered.filter(([, data]) =>
            data.metadata?.character?.avatar === archiveCharFilter,
        );
    }

    // Unified text search (words + tags in one field)
    if (archiveSearchText) {
        const terms = archiveSearchText.toLowerCase().split(/\s+/).filter(t => t);
        filtered = filtered.filter(([filename, data]) => {
            const charName = (data.metadata?.character?.displayName
                || data.metadata?.character?.name || '').toLowerCase();
            const label = (data.chatFilename || filename).replace(/\.jsonl$/i, '').replace(/_/g, ' ').toLowerCase();
            const text = (data.searchText || data.text || '').toLowerCase();
            const tagNames = getTagNamesForAvatar(data.metadata?.character?.avatar);

            return terms.every(term =>
                charName.includes(term)
                || label.includes(term)
                || text.includes(term)
                || tagNames.some(tn => tn.includes(term)),
            );
        });
    }

    return filtered;
}

/**
 * Refresh just the archive list + results count without rebuilding the filter bar.
 * Preserves input focus during typing.
 */
function refreshArchiveList(container) {
    if (!cachedArchiveData) return;
    const { entries, assignedSet, hasChat } = cachedArchiveData;

    const filtered = applyArchiveFilters(entries);
    const isFiltered = !!(archiveSearchText || archiveCharFilter);
    const resultText = isFiltered
        ? `${filtered.length} of ${entries.length}`
        : `${entries.length} total`;

    // Update list
    const listEl = container.querySelector('#ss-archives-list');
    if (listEl) {
        listEl.innerHTML = filtered.length === 0
            ? `<div class="ss-empty">${entries.length === 0
                ? 'No comprehensive summaries stored yet'
                : 'No summaries match your filters'}</div>`
            : filtered.map(([filename, data]) =>
                renderArchiveRow(filename, data, assignedSet, hasChat)).join('');
    }

    // Update results info
    const infoEl = container.querySelector('#ss-archive-results-info');
    if (infoEl) {
        infoEl.innerHTML = `
            <span class="ss-archive-results-count">${resultText}</span>
            ${isFiltered ? '<button class="ss-archive-clear-filters" id="ss-archive-clear-filters">Clear</button>' : ''}
        `;
    }
}

// ============================================================
// Tab: Archives
// ============================================================

async function renderArchivesTab(container, version) {
    let store;
    try {
        store = await getStore();
    } catch {
        if (isOpen && version === contentRenderVersion && activeTab === 'archives') {
            container.innerHTML = `<div class="ss-empty-state"><i class="fa-solid fa-triangle-exclamation"></i><p>Could not load the summary archive</p></div>`;
        }
        return;
    }
    if (!isOpen || version !== contentRenderVersion || activeTab !== 'archives') return;
    const allSummaries = store?.summaries || {};
    const entries = Object.entries(allSummaries);

    const context = getContext();
    const hasChat = !!(context?.chatId);
    const caAssigned = hasChat ? getAssignedArchives() : [];
    const assignedSet = new Set(caAssigned.map(a => a.chatFilename));
    const caQuotes = hasChat ? isContextArchivesQuotesEnabled() : false;

    // Cache for filter refresh (avoids re-fetching store on every keystroke)
    cachedArchiveData = { allSummaries, entries, assignedSet, hasChat };

    // Collect unique characters for the dropdown
    const charMap = new Map();
    for (const [, data] of entries) {
        const avatar = data.metadata?.character?.avatar;
        const name = data.metadata?.character?.displayName || data.metadata?.character?.name;
        if (avatar && name && !charMap.has(avatar)) {
            charMap.set(avatar, name);
        }
    }
    const charOptions = [...charMap.entries()]
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([avatar, name]) =>
            `<option value="${escapeAttr(avatar)}" ${archiveCharFilter === avatar ? 'selected' : ''}>${escapeHtml(name)}</option>`)
        .join('');

    // Apply current filters
    const filtered = applyArchiveFilters(entries);
    const isFiltered = !!(archiveSearchText || archiveCharFilter);
    const resultText = isFiltered
        ? `${filtered.length} of ${entries.length}`
        : `${entries.length} total`;

    container.innerHTML = `
        <div class="ss-tab-header">
            <span class="ss-tab-title">Archives</span>
            <span class="ss-tab-subtitle">${entries.length} comprehensive summar${entries.length !== 1 ? 'ies' : 'y'} stored</span>
        </div>
        ${hasChat ? `
            <div class="ss-archives-section">
                <div class="ss-section-label">Context Archives for this Chat</div>
                <div class="ss-archives-assigned" id="ss-archives-assigned">
                    ${caAssigned.length === 0 ? '<div class="ss-empty-sm">No archives assigned to this chat</div>' : caAssigned.map((a, i) => {
                        const data = allSummaries[a.chatFilename] || {};
                        const needsReview = data.needsReview === true || isArchivePendingReview(a.chatFilename);
                        const date = data.lastGenerated ? new Date(data.lastGenerated).toLocaleDateString() : '';
                        const preview = data.text?.length > 50 ? data.text.substring(0, 47) + '...' : (data.text || '');
                        return `
                        <div class="ss-archive-assigned-row" data-filename="${escapeAttr(a.chatFilename)}">
                            <div class="ss-archive-reorder">
                                <button class="ss-btn-icon ss-archive-move" data-dir="up" ${i === 0 ? 'disabled' : ''}><i class="fa-solid fa-chevron-up"></i></button>
                                <button class="ss-btn-icon ss-archive-move" data-dir="down" ${i === caAssigned.length - 1 ? 'disabled' : ''}><i class="fa-solid fa-chevron-down"></i></button>
                            </div>
                            <span class="ss-archive-assigned-label">${escapeHtml(a.label)}</span>
                            <span class="ss-archive-assigned-meta">${needsReview ? 'Needs regeneration in source chat · Excluded from prompts' : needsBackboneReview(data) ? 'Edit and review the shared text to use it in prompts' : `${date}${date && preview ? ' · ' : ''}${escapeHtml(preview)}`}</span>
                            <button class="ss-btn-icon ss-archive-remove" title="Remove"><i class="fa-solid fa-xmark"></i></button>
                        </div>
                    `;}).join('')}
                </div>
                <div class="ss-setting-item" style="margin-top: 8px;">
                    <div class="ss-setting-info"><div class="ss-setting-title">Include Quotes</div></div>
                    <label class="ss-toggle"><input type="checkbox" id="ss-ca-quotes" ${caQuotes ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
                </div>
            </div>
            <div class="ss-divider"></div>
        ` : ''}
        <div class="ss-archives-section">
            <div class="ss-section-label">All Stored Summaries</div>
            ${entries.length > 0 ? `
                <div class="ss-archive-filters" id="ss-archive-filters">
                    <div class="ss-archive-filter-row">
                        <div class="ss-archive-search-wrap">
                            <i class="fa-solid fa-magnifying-glass"></i>
                            <input type="text" class="ss-archive-search" id="ss-archive-search"
                                   placeholder="Search text, characters, tags..."
                                   value="${escapeAttr(archiveSearchText)}">
                        </div>
                        <select class="ss-select ss-archive-char-select" id="ss-archive-char-select">
                            <option value="">All Characters</option>
                            ${charOptions}
                        </select>
                    </div>
                    <div class="ss-archive-results-info" id="ss-archive-results-info">
                        <span class="ss-archive-results-count">${resultText}</span>
                        ${isFiltered ? '<button class="ss-archive-clear-filters" id="ss-archive-clear-filters">Clear</button>' : ''}
                    </div>
                </div>
            ` : ''}
            <div class="ss-archives-list" id="ss-archives-list">
                ${filtered.length === 0
                    ? `<div class="ss-empty">${entries.length === 0
                        ? 'No comprehensive summaries stored yet'
                        : 'No summaries match your filters'}</div>`
                    : filtered.map(([filename, data]) => renderArchiveRow(filename, data, assignedSet, hasChat)).join('')}
            </div>
        </div>
    `;

    wireArchivesEvents(container);
}

function renderArchiveRow(filename, data, assignedSet, hasChat) {
    const isAssigned = assignedSet.has(filename);
    const needsReview = data.needsReview === true || isArchivePendingReview(filename);
    const charName = data.metadata?.character?.displayName || '';
    const date = data.lastGenerated ? new Date(data.lastGenerated).toLocaleDateString() : '';
    const preview = data.text?.length > 50 ? data.text.substring(0, 47) + '...' : (data.text || 'No text');
    const label = (data.chatFilename || filename).replace(/\.jsonl$/, '').replace(/_/g, ' ');

    return `
        <div class="ss-archive-row ${isAssigned ? 'ss-archive-assigned' : ''}" data-filename="${escapeAttr(filename)}">
            <div class="ss-archive-row-info">
                <div class="ss-archive-row-title">${escapeHtml(label)}</div>
                <div class="ss-archive-row-meta">
                    ${charName ? `<span>${escapeHtml(charName)}</span>` : ''}
                    ${date ? `<span>${date}</span>` : ''}
                    ${isAssigned ? '<span class="ss-archive-tag">assigned</span>' : ''}
                    ${needsReview ? '<span class="ss-archive-tag">needs regeneration · excluded from prompts</span>' : needsBackboneReview(data) ? '<span class="ss-archive-tag">shared text needs review</span>' : ''}
                </div>
                <div class="ss-archive-row-preview">${escapeHtml(preview)}</div>
            </div>
            <div class="ss-archive-row-actions">
                <button class="ss-btn-icon ss-archive-edit" title="Edit summary contents"><i class="fa-solid fa-pen"></i></button>
                ${hasChat && !isAssigned ? `<button class="ss-btn-icon ss-archive-assign" title="Assign to current chat"><i class="fa-solid fa-plus"></i></button>` : ''}
                <button class="ss-btn-icon ss-archive-delete" title="Delete stored summary"><i class="fa-solid fa-trash"></i></button>
            </div>
        </div>
    `;
}

function wireArchivesEvents(container) {
    // Context Archives assigned list: move/remove
    container.querySelector('#ss-archives-assigned')?.addEventListener('click', (e) => {
        const row = e.target.closest('.ss-archive-assigned-row');
        if (!row) return;
        const filename = row.dataset.filename;

        if (e.target.closest('.ss-archive-move')) {
            const dir = e.target.closest('.ss-archive-move').dataset.dir;
            moveArchive(filename, dir);
            updateContextArchivesPromptContent();
            renderContent();
            return;
        }

        if (e.target.closest('.ss-archive-remove')) {
            removeArchive(filename);
            updateContextArchivesPromptContent();
            renderContent();
        }
    });

    // Context Archives: include quotes toggle (per-chat)
    container.querySelector('#ss-ca-quotes')?.addEventListener('change', (e) => {
        setContextArchivesQuotesEnabled(e.target.checked);
        updateContextArchivesPromptContent();
    });

    // ── Filter: search input ──
    container.querySelector('#ss-archive-search')?.addEventListener('input', (e) => {
        archiveSearchText = e.target.value;
        refreshArchiveList(container);
    });

    // ── Filter: character dropdown ──
    container.querySelector('#ss-archive-char-select')?.addEventListener('change', (e) => {
        archiveCharFilter = e.target.value;
        refreshArchiveList(container);
    });

    // ── Filter: clear button (delegated on filters container) ──
    container.querySelector('#ss-archive-filters')?.addEventListener('click', (e) => {
        if (e.target.closest('#ss-archive-clear-filters')) {
            archiveSearchText = '';
            archiveCharFilter = '';
            const searchInput = container.querySelector('#ss-archive-search');
            const charSelect = container.querySelector('#ss-archive-char-select');
            if (searchInput) searchInput.value = '';
            if (charSelect) charSelect.value = '';
            refreshArchiveList(container);
        }
    });

    // ── All summaries list actions (delegated — survives list refreshes) ──
    container.querySelector('#ss-archives-list')?.addEventListener('click', async (e) => {
        const deleteBtn = e.target.closest('.ss-archive-delete');
        if (deleteBtn) {
            const row = deleteBtn.closest('.ss-archive-row');
            const filename = row?.dataset?.filename;
            if (!filename) return;

            const label = row.querySelector('.ss-archive-row-title')?.textContent || filename;
            const confirmed = await getContext().callGenericPopup(
                `Delete the stored comprehensive summary for <strong>${escapeHtml(label)}</strong>?<br><br>This will remove the summary from Archives, but will not delete the original chat or its batch summaries.`,
                'confirm', '', { okButton: 'Delete Summary', cancelButton: 'Cancel' },
            );
            if (!confirmed) return;

            try {
                await deleteSummary(filename);
                await flushStore(filename);
                removeArchive(filename);
                updateContextArchivesPromptContent();
                toastr.success('Comprehensive summary deleted');
                renderContent();
            } catch (error) {
                console.error('[Summarizer] Failed to delete archived summary:', error);
                toastr.error('Failed to delete comprehensive summary');
            }
            return;
        }

        // Edit summary contents
        const editBtn = e.target.closest('.ss-archive-edit');
        if (editBtn) {
            const row = editBtn.closest('.ss-archive-row');
            const filename = row?.dataset?.filename;
            if (filename) showEditArchiveDialog(filename);
            return;
        }

        const assignBtn = e.target.closest('.ss-archive-assign');
        if (!assignBtn) return;
        const row = assignBtn.closest('.ss-archive-row');
        const filename = row?.dataset?.filename;
        if (!filename) return;
        const label = row.querySelector('.ss-archive-row-title')?.textContent || filename;
        if (assignArchive(filename, label)) {
            toastr.success('Archive assigned');
            updateContextArchivesPromptContent();
            renderContent();
        }
    });
}

/**
 * Edit an archived comprehensive summary's base data directly, without needing
 * to open that chat. Reads from the file store by filename, writes back via
 * updateSummary + flushStore. Also refreshes the injected context archives so
 * assigned archives reflect edits immediately.
 */
async function showEditArchiveDialog(filename) {
    const ctx = getContext();
    const entry = await getSummary(filename);
    if (!entry) {
        toastr.error('Summary not found');
        return;
    }

    const quotes = Array.isArray(entry.quotes) ? entry.quotes : [];
    const preview = (await getStore()).summaries[filename];
    const label = (preview?.chatFilename || filename).replace(/\.jsonl$/i, '').replace(/_/g, ' ');

    // Build editor DOM
    const wrap = document.createElement('div');
    wrap.className = 'ss-archive-edit-dialog';
    wrap.innerHTML = `
        <div class="ss-archive-edit-title">${escapeHtml(label)}</div>
        <label class="ss-field-label">Summary</label>
        <textarea class="ss-textarea ss-archive-edit-text" rows="14"></textarea>
        ${needsBackboneReview(entry) && !entry.needsReview ? `<label class="ss-field-label">Shared story backbone</label>
            <textarea class="ss-textarea ss-archive-edit-backbone" rows="7"></textarea>
            ${backboneReviewControl()}` : ''}
        <label class="ss-field-label" style="margin-top:10px;">Quotes (${quotes.length})</label>
        <div class="ss-archive-edit-quotes"></div>
    `;
    // Set values via .value to avoid HTML-escaping issues in the textarea
    wrap.querySelector('.ss-archive-edit-text').value = entry.text || '';
    const backbone = wrap.querySelector('.ss-archive-edit-backbone');
    if (backbone) backbone.value = entry.contextText || '';

    const quotesWrap = wrap.querySelector('.ss-archive-edit-quotes');
    if (quotes.length === 0) {
        quotesWrap.innerHTML = '<div class="ss-empty-sm">No quotes</div>';
    } else {
        quotes.forEach((q, i) => {
            const row = document.createElement('div');
            row.className = 'ss-archive-edit-quote';
            row.dataset.index = String(i);
            row.innerHTML = `
                <input type="text" class="ss-input ss-aeq-speaker" placeholder="Speaker">
                <textarea class="ss-textarea ss-aeq-text" rows="2" placeholder="Quote text"></textarea>
                <textarea class="ss-textarea ss-aeq-ctx" rows="1" placeholder="Context (optional)"></textarea>
            `;
            row.querySelector('.ss-aeq-speaker').value = q.speaker || '';
            row.querySelector('.ss-aeq-text').value = q.text || '';
            row.querySelector('.ss-aeq-ctx').value = q.context || '';
            quotesWrap.appendChild(row);
        });
    }

    const confirmed = await ctx.callGenericPopup(wrap, 'confirm', '', {
        okButton: 'Save',
        cancelButton: 'Cancel',
        wide: true,
    });

    if (!confirmed) return;

    // Collect edited values
    const newText = wrap.querySelector('.ss-archive-edit-text')?.value ?? '';
    const newQuotes = [...wrap.querySelectorAll('.ss-archive-edit-quote')].map(row => {
        const speaker = row.querySelector('.ss-aeq-speaker')?.value?.trim() || '';
        const text = row.querySelector('.ss-aeq-text')?.value?.trim() || '';
        const context = row.querySelector('.ss-aeq-ctx')?.value?.trim() || '';
        const out = { speaker, text };
        if (context) out.context = context;
        return out;
    }).filter(q => q.text || q.speaker);

    const updates = { text: newText, edited: true };
    if (backbone) {
        updates.contextText = backbone.value.trim();
        if (wrap.querySelector('.ss-backbone-reviewed').checked) updates.memoryPolicyVersion = 2;
    }
    if (quotes.length > 0 || newQuotes.length > 0) updates.quotes = newQuotes;

    const isCurrentChat = filename === getActiveArchiveId();
    const result = isCurrentChat ? await updateComprehensiveSummary(updates) : await updateSummary(filename, updates);
    if (!result) {
        toastr.error('Failed to save — summary no longer exists');
        return;
    }

    if (!isCurrentChat) await flushStore();
    updateContextArchivesPromptContent(); // reflect edits in any assigned injection
    toastr.success('Archive updated');
    renderContent();
}

// ============================================================
// Tab: Pinned Quotes
// ============================================================

const pinnedQuoteKey = quote => JSON.stringify([
    quote.batchId, quote.characterMemoryId || '', quote.quoteIndex, quote.speaker, quote.text,
]);

function renderPinnedTab(container) {
    const context = getContext();
    if (!context?.chatId) {
        container.innerHTML = `<div class="ss-empty-state"><i class="fa-solid fa-comments"></i><p>Open a chat to view pinned quotes</p></div>`;
        return;
    }

    const pinned = getPinnedQuotes();
    const batches = getBatches();
    if (context.chatId !== pinnedSelectionChatId) {
        pinnedSelectionChatId = context.chatId;
        selectedPinnedKeys.clear();
    }
    const availableKeys = new Set(pinned.map(pinnedQuoteKey));
    for (const key of selectedPinnedKeys) if (!availableKeys.has(key)) selectedPinnedKeys.delete(key);

    if (pinned.length === 0) {
        container.innerHTML = `
            <div class="ss-tab-header">
                <span class="ss-tab-title">Pinned Quotes</span>
                <div class="ss-tab-actions">
                    <button class="ss-btn ss-btn-accent" id="ss-browse-quotes"><i class="fa-solid fa-magnifying-glass"></i> Browse All Quotes</button>
                </div>
            </div>
            <div class="ss-empty-state">
                <i class="fa-solid fa-thumbtack"></i>
                <p>No pinned quotes</p>
                <p class="ss-empty-hint">Browse quotes from every existing batch and pin the ones you want to keep in context.</p>
            </div>
        `;
        wirePinnedEvents(container);
        return;
    }

    container.innerHTML = `
        <div class="ss-tab-header">
            <div><span class="ss-tab-title">Pinned Quotes</span>
                <span class="ss-tab-subtitle">${pinned.length} quote${pinned.length !== 1 ? 's' : ''} — ${getSetting('sharedMemoryBudgetTokens') > 0 ? 'high priority within the shared allowance' : 'always in context'}</span></div>
            <div class="ss-tab-actions">
                <button class="ss-btn ss-btn-accent" id="ss-browse-quotes"><i class="fa-solid fa-magnifying-glass"></i> Browse All Quotes</button>
            </div>
        </div>
        <div class="ss-pinned-bulk"><label><input type="checkbox" id="ss-pinned-select-all" ${selectedPinnedKeys.size === pinned.length ? 'checked' : ''}> Select all</label>
            <button class="ss-btn ss-btn-ghost" id="ss-pinned-unpin-selected" ${selectedPinnedKeys.size ? '' : 'disabled'}>Unpin selected (${selectedPinnedKeys.size})</button>
            <button class="ss-btn ss-btn-ghost ss-btn-danger-text" id="ss-pinned-delete-selected" ${selectedPinnedKeys.size ? '' : 'disabled'}>Delete selected (${selectedPinnedKeys.size})</button></div>
        <div class="ss-pinned-list" id="ss-pinned-list">
            ${pinned.map(pq => {
                const batch = batches[pq.batchIndex];
                const rangeLabel = batch ? `msgs ${batch.startIndex + 1}–${batch.endIndex + 1}` : '';
                const key = pinnedQuoteKey(pq);
                return `
                <div class="ss-pinned-item" data-batch-id="${pq.batchId}" data-quote-index="${pq.quoteIndex}" data-character-memory-id="${pq.characterMemoryId || ''}" data-key="${escapeHtml(key)}">
                    <div class="ss-pinned-item-header">
                        <label class="ss-pinned-select" title="Select quote"><input type="checkbox" class="ss-pinned-item-select" ${selectedPinnedKeys.has(key) ? 'checked' : ''} aria-label="Select pinned quote"></label>
                        <span class="ss-pinned-speaker">${escapeHtml(pq.speaker)}</span>
                        <span class="ss-pinned-batch" title="${rangeLabel}">Batch ${pq.batchIndex + 1}${pq.characterMemoryId ? ' · character memory' : ''}</span>
                    </div>
                    <div class="ss-pinned-text">"${escapeHtml(pq.text)}"</div>
                    ${pq.context ? `<div class="ss-pinned-context">${escapeHtml(pq.context)}</div>` : ''}
                    <div class="ss-pinned-item-actions">
                        <button class="ss-btn-icon ss-pinned-unpin" title="Unpin"><i class="fa-solid fa-thumbtack"></i></button>
                    </div>
                </div>`;
            }).join('')}
        </div>
    `;

    wirePinnedEvents(container);
}

function wirePinnedEvents(container) {
    container.querySelector('#ss-browse-quotes')?.addEventListener('click', () => openQuoteBrowser(renderContent));
    const refreshSelection = () => {
        const count = selectedPinnedKeys.size;
        const unpin = container.querySelector('#ss-pinned-unpin-selected');
        const remove = container.querySelector('#ss-pinned-delete-selected');
        if (unpin) { unpin.disabled = count === 0; unpin.textContent = `Unpin selected (${count})`; }
        if (remove) { remove.disabled = count === 0; remove.textContent = `Delete selected (${count})`; }
        const all = container.querySelector('#ss-pinned-select-all');
        if (all) all.checked = count > 0 && count === container.querySelectorAll('.ss-pinned-item').length;
    };
    container.querySelector('#ss-pinned-select-all')?.addEventListener('change', (e) => {
        for (const quote of getPinnedQuotes()) {
            const key = pinnedQuoteKey(quote);
            if (e.target.checked) selectedPinnedKeys.add(key);
            else selectedPinnedKeys.delete(key);
        }
        container.querySelectorAll('.ss-pinned-item-select').forEach(input => { input.checked = e.target.checked; });
        refreshSelection();
    });
    container.querySelector('#ss-pinned-list')?.addEventListener('change', (e) => {
        if (!e.target.matches('.ss-pinned-item-select')) return;
        const key = e.target.closest('.ss-pinned-item')?.dataset.key;
        if (!key) return;
        if (e.target.checked) selectedPinnedKeys.add(key);
        else selectedPinnedKeys.delete(key);
        refreshSelection();
    });
    const applyBulkQuoteAction = remove => {
        const quotes = getPinnedQuotes().filter(quote => selectedPinnedKeys.has(pinnedQuoteKey(quote)));
        if (!quotes.length) return;
        if (!confirm(`${remove ? 'Delete' : 'Unpin'} ${quotes.length} selected quote(s) across batches?`)) return;
        updatePinnedQuotes(quotes, { remove });
        selectedPinnedKeys.clear();
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
        updateBatchVisuals();
        renderContent();
    };
    container.querySelector('#ss-pinned-unpin-selected')?.addEventListener('click', () => applyBulkQuoteAction(false));
    container.querySelector('#ss-pinned-delete-selected')?.addEventListener('click', () => applyBulkQuoteAction(true));
    container.querySelector('#ss-pinned-list')?.addEventListener('click', async (e) => {
        const item = e.target.closest('.ss-pinned-item');
        if (!item) return;
        if (e.target.closest('.ss-pinned-select')) return;
        const batchId = item.dataset.batchId;
        const quoteIndex = parseInt(item.dataset.quoteIndex, 10);
        const characterMemoryId = item.dataset.characterMemoryId || null;

        // Unpin
        if (e.target.closest('.ss-pinned-unpin')) {
            toggleQuotePin(batchId, quoteIndex, characterMemoryId);
            invalidateSummarizerPromptCache();
            updateSummarizerPromptContent();
            updateBatchVisuals();
            renderContent();
            return;
        }

        // Click anywhere else on the item → open batch editor
        const { showEditBatchDialog } = await import('./ui.js');
        showEditBatchDialog(batchId, renderContent);
    });
}

// ============================================================
// Tab: Settings
// ============================================================

function renderSettingsTab(container) {
    const context = getContext();
    const hasChat = !!(context?.chatId);
    const enabled = isEnabled();
    const auto = getSetting('auto');
    const autoBuffer = getSetting('autoBuffer');
    const batchSize = getBatchSize();
    const lookBack = getSetting('lookBackBatches');
    const autoTagKeywords = getSetting('autoTagKeywords');
    const autoCharacterMemories = getSetting('autoCharacterMemories');
    const emotionalRecallEnabled = getSetting('emotionalRecallEnabled');
    const keywordActivatedByDefault = getSetting('keywordActivatedByDefault');
    const enableCharacterRestrictions = getSetting('enableCharacterRestrictions');
    const maxSummaries = getSetting('maxSummariesInContext');
    const alwaysFirst = getSetting('alwaysKeepFirstNBatches');
    const alwaysLast = getSetting('alwaysKeepLastNBatches');
    const exclusionMode = getSetting('messageExclusionMode');
    const exclusionBatches = getSetting('messageExclusionBatches');
    const exclusionMessages = getSetting('messageExclusionMessages');
    const showInChat = getSetting('showSummariesInChat');
    const displayStyle = getSetting('summaryDisplayStyle');
    const placement = getPromptSettings();
    const caPlacement = getCAPlacement();
    const caConfig = getCAConfig();
    const sharedMemoryBudget = getSetting('sharedMemoryBudgetTokens');

    const dropdownWidth = '170px';

    container.innerHTML = `
        <div class="ss-tab-header">
            <span class="ss-tab-title">Settings</span>
        </div>
        <div class="ss-settings">
            <!-- ===== GENERAL ===== -->
            <div class="ss-section-label"><i class="fa-solid fa-gears"></i> General</div>

            ${hasChat ? `
                <div class="ss-setting-item">
                    <div class="ss-setting-info"><div class="ss-setting-title">Enable Summarizer</div></div>
                    <label class="ss-toggle"><input type="checkbox" id="ss-enabled" ${enabled ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
                </div>
                <div class="ss-divider"></div>
            ` : `<div class="ss-no-chat-msg"><i class="fa-solid fa-info-circle"></i> Open a chat to enable chat-specific settings</div>`}

            <div class="ss-setting-item">
                <div class="ss-setting-info"><div class="ss-setting-title">Auto-Process Mode</div></div>
                <label class="ss-toggle"><input type="checkbox" id="ss-auto" ${auto ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info"><div class="ss-setting-title">Show Summaries in Chat</div></div>
                <label class="ss-toggle"><input type="checkbox" id="ss-show-chat" ${showInChat ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info"><div class="ss-setting-title">Display Style</div></div>
                <select class="ss-select" id="ss-display-style" style="width: ${dropdownWidth};">
                    <option value="minimal" ${displayStyle === 'minimal' ? 'selected' : ''}>Minimal (truncated)</option>
                    <option value="full" ${displayStyle === 'full' ? 'selected' : ''}>Full text</option>
                </select>
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info"><div class="ss-setting-title">Connection Profile</div></div>
                <select class="ss-select" id="ss-conn-profile" style="width: ${dropdownWidth};">
                    <option value="">Use current connection</option>
                </select>
            </div>

            <div class="ss-divider-section"></div>

            <!-- ===== BATCHES ===== -->
            <div class="ss-section-label"><i class="fa-solid fa-layer-group"></i> Batches</div>

            <div class="ss-grid-2col">
                <div class="ss-setting-item ss-grid-cell">
                    <div class="ss-setting-info"><div class="ss-setting-title">Batch Size</div></div>
                    <input type="number" class="ss-input-num" id="ss-batch-size" min="1" max="20" value="${batchSize}">
                </div>
                <div class="ss-setting-item ss-grid-cell ss-grid-cell-right">
                    <div class="ss-setting-info"><div class="ss-setting-title">Message Buffer</div></div>
                    <input type="number" class="ss-input-num" id="ss-buffer" min="0" max="10" value="${autoBuffer}">
                </div>
                <div class="ss-setting-item ss-grid-cell ss-grid-cell-bottom">
                    <div class="ss-setting-info"><div class="ss-setting-title">Context Look-back</div></div>
                    <input type="number" class="ss-input-num" id="ss-lookback" min="0" max="5" value="${lookBack}">
                </div>
                <div class="ss-setting-item ss-grid-cell ss-grid-cell-right ss-grid-cell-bottom">
                    <div class="ss-setting-info"><div class="ss-setting-title">Max in Context</div></div>
                    <input type="number" class="ss-input-num" id="ss-max-sum" min="3" max="50" value="${maxSummaries}">
                </div>
            </div>

            <div class="ss-divider-section"></div>

            <!-- ===== SMART MEMORY ===== -->
            <div class="ss-section-label"><i class="fa-solid fa-brain"></i> Smart Memory</div>

            <div class="ss-setting-item">
                <div class="ss-setting-info">
                    <div class="ss-setting-title">Auto-Generate Character Memories</div>
                    <div class="ss-setting-desc">Extracts private knowledge and limited perspectives in the same batch-summary response.</div>
                </div>
                <label class="ss-toggle"><input type="checkbox" id="ss-auto-character-memories" ${autoCharacterMemories !== false ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info">
                    <div class="ss-setting-title">Emotional Recall</div>
                    <div class="ss-setting-desc">Scores new batches during summarization and may recall one similar past reaction as subtext.</div>
                </div>
                <label class="ss-toggle"><input type="checkbox" id="ss-emotional-recall" ${emotionalRecallEnabled !== false ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info">
                    <div class="ss-setting-title">Auto-Generate Keywords</div>
                    <div class="ss-setting-desc">Requests recall keywords in the same summary-generation response.</div>
                </div>
                <label class="ss-toggle"><input type="checkbox" id="ss-auto-keywords" ${autoTagKeywords ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info">
                    <div class="ss-setting-title">Keyword-Activate New Batches</div>
                    <div class="ss-setting-desc">Only new, nonessential batches (importance 1–4). Setup, history, and important memories stay normally recalled.</div>
                </div>
                <label class="ss-toggle"><input type="checkbox" id="ss-keywords-default" ${keywordActivatedByDefault ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info">
                    <div class="ss-setting-title">Enforce Delivery Boundaries</div>
                    <div class="ss-setting-desc">When off, hard card/tag delivery is ignored; character-knowledge instructions remain.</div>
                </div>
                <label class="ss-toggle"><input type="checkbox" id="ss-character-restrictions" ${enableCharacterRestrictions !== false ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>

            <div class="ss-divider-section"></div>

            <!-- ===== MESSAGE TRIMMING ===== -->
            <div class="ss-section-label"><i class="fa-solid fa-scissors"></i> Message Trimming</div>

            <div class="ss-setting-item-col">
                <div class="ss-setting-info"><div class="ss-setting-title">Start Trimming After</div></div>
                <div class="ss-exclusion-row">
                    <label class="ss-radio-label">
                        <input type="radio" name="ss-excl-mode" value="batches" ${exclusionMode === 'batches' ? 'checked' : ''}>
                        <input type="number" class="ss-input-sm" id="ss-excl-batches" min="1" max="100" value="${exclusionBatches}"> batches
                    </label>
                    <label class="ss-radio-label">
                        <input type="radio" name="ss-excl-mode" value="messages" ${exclusionMode === 'messages' ? 'checked' : ''}>
                        <input type="number" class="ss-input-sm" id="ss-excl-messages" min="1" max="1000" value="${exclusionMessages}"> messages
                    </label>
                </div>
            </div>

            <div class="ss-divider-section"></div>

            <!-- ===== PROMPT INJECTION ===== -->
            <div class="ss-section-label"><i class="fa-solid fa-syringe"></i> Prompt Injection</div>

            <div class="ss-setting-item">
                <div class="ss-setting-info"><div class="ss-setting-title">Shared Memory Allowance</div>
                    <div class="ss-setting-desc">Approximate cap for batches, character memories, pinned quotes, Lore, and Context Archives. Set to 0 to use their existing separate limits.</div></div>
                <input type="number" class="ss-input-num" id="ss-shared-memory-budget" min="0" max="20000" step="500" value="${sharedMemoryBudget}">
            </div>
            <div class="ss-divider"></div>

            <div class="ss-setting-item">
                <div class="ss-setting-info"><div class="ss-setting-title">Include Batch Summaries</div></div>
                <label class="ss-toggle"><input type="checkbox" id="ss-include-prompts" ${placement.includeInPrompts !== false ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>

            <div id="ss-injection-details" ${placement.includeInPrompts !== false ? '' : 'style="display:none"'}>
                <div class="ss-grid-2col" style="margin-top: 6px;">
                    <div class="ss-setting-item ss-grid-cell">
                        <div class="ss-setting-info"><div class="ss-setting-title">Always Keep First</div></div>
                        <input type="number" class="ss-input-num" id="ss-first-n" min="1" max="10" value="${alwaysFirst}">
                    </div>
                    <div class="ss-setting-item ss-grid-cell ss-grid-cell-right">
                        <div class="ss-setting-info"><div class="ss-setting-title">Always Keep Last</div></div>
                        <input type="number" class="ss-input-num" id="ss-last-n" min="1" max="10" value="${alwaysLast}">
                    </div>
                </div>
            </div>

            <div class="ss-divider-section"></div>

            <!-- ===== CONTEXT ARCHIVES ===== -->
            <div class="ss-section-label"><i class="fa-solid fa-box-archive"></i> Context Archives</div>

            <div class="ss-setting-item">
                <div class="ss-setting-info"><div class="ss-setting-title">Inject Context Archives</div></div>
                <label class="ss-toggle"><input type="checkbox" id="ss-ca-enabled" ${caPlacement.includeInPrompts ? 'checked' : ''}><span class="ss-toggle-slider"></span></label>
            </div>

            <div id="ss-ca-details" ${caPlacement.includeInPrompts ? '' : 'style="display:none"'}>
                <div class="ss-divider"></div>
                <div class="ss-grid-2col" style="margin-top: 6px;">
                    <div class="ss-setting-item ss-grid-cell">
                        <div class="ss-setting-info"><div class="ss-setting-title">Max Tokens</div></div>
                        <input type="number" class="ss-input-num" id="ss-ca-tokens" min="500" max="10000" value="${caConfig.maxTokens}">
                    </div>
                    <div class="ss-setting-item ss-grid-cell ss-grid-cell-right">
                        <div class="ss-setting-info"><div class="ss-setting-title">Overflow Strategy</div></div>
                        <select class="ss-select" id="ss-ca-overflow" style="width: ${dropdownWidth};">
                            <option value="priority" ${caConfig.overflowStrategy === 'priority' ? 'selected' : ''}>Priority (top first)</option>
                            <option value="balanced" ${caConfig.overflowStrategy === 'balanced' ? 'selected' : ''}>Balanced (equal trim)</option>
                            <option value="contextWeighted" ${caConfig.overflowStrategy === 'contextWeighted' ? 'selected' : ''}>Context-weighted</option>
                        </select>
                    </div>
                </div>
            </div>
        </div>
    `;

    wireSettingsEvents(container);
    populateConnectionProfiles();
}

function wireSettingsEvents(container) {
    const $ = (sel) => container.querySelector(sel);

    // Toggles
    $('#ss-enabled')?.addEventListener('change', (e) => {
        toggleEnabled(e.target.checked);
        updateSummarizerPromptContent();
        updateBatchVisuals();
    });
    $('#ss-auto')?.addEventListener('change', (e) => setSetting('auto', e.target.checked));
    $('#ss-auto-character-memories')?.addEventListener('change', (e) => setSetting('autoCharacterMemories', e.target.checked));
    $('#ss-emotional-recall')?.addEventListener('change', (e) => {
        setSetting('emotionalRecallEnabled', e.target.checked);
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
    });
    $('#ss-auto-keywords')?.addEventListener('change', (e) => setSetting('autoTagKeywords', e.target.checked));
    $('#ss-keywords-default')?.addEventListener('change', (e) => setSetting('keywordActivatedByDefault', e.target.checked));
    $('#ss-character-restrictions')?.addEventListener('change', (e) => {
        setSetting('enableCharacterRestrictions', e.target.checked);
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
        updateBatchVisuals();
    });

    // Numbers
    const numHandler = (id, key, min, max, refreshSelection = false) => {
        $(id)?.addEventListener('change', (e) => {
            const v = Math.max(min, Math.min(max, parseInt(e.target.value) || min));
            setSetting(key, v); e.target.value = v;
            if (refreshSelection) {
                updateSummarizerPromptContent();
                updateBatchVisuals();
            }
        });
    };
    numHandler('#ss-buffer', 'autoBuffer', 0, 10);
    numHandler('#ss-lookback', 'lookBackBatches', 0, 5);
    numHandler('#ss-max-sum', 'maxSummariesInContext', 3, 50, true);
    numHandler('#ss-first-n', 'alwaysKeepFirstNBatches', 1, 10, true);
    numHandler('#ss-last-n', 'alwaysKeepLastNBatches', 1, 10, true);

    $('#ss-batch-size')?.addEventListener('change', async (e) => {
        const previous = getBatchSize();
        const next = Math.max(1, Math.min(20, parseInt(e.target.value) || 1));
        if (next === previous) {
            e.target.value = previous;
            return;
        }

        const hasBatches = getBatches().length > 0;
        if (hasBatches) {
            const confirmed = await getContext().callGenericPopup(
                'Changing batch size will clear this chat\'s existing batch and comprehensive summaries so their message ranges do not overlap.',
                'confirm', '', { okButton: 'Change & Rebuild', cancelButton: 'Cancel' },
            );
            if (!confirmed) {
                e.target.value = previous;
                return;
            }
        }

        setBatchSize(next, { clearExisting: hasBatches });
        if (hasBatches) await clearComprehensiveSummary();
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
        updateBatchVisuals();
        toastr.info(hasBatches
            ? 'Batch size changed. Process the chat again to rebuild summaries.'
            : 'Batch size changed.');
        renderContent();
    });

    // Exclusion mode
    container.querySelectorAll('input[name="ss-excl-mode"]').forEach(r => {
        r.addEventListener('change', () => setSetting('messageExclusionMode', r.value));
    });
    $('#ss-excl-batches')?.addEventListener('change', (e) => {
        const v = Math.max(1, Math.min(100, parseInt(e.target.value) || 4));
        setSetting('messageExclusionBatches', v); e.target.value = v;
    });
    $('#ss-excl-messages')?.addEventListener('change', (e) => {
        const v = Math.max(1, Math.min(1000, parseInt(e.target.value) || 24));
        setSetting('messageExclusionMessages', v); e.target.value = v;
    });

    // Prompt injection toggle
    $('#ss-shared-memory-budget')?.addEventListener('change', (e) => {
        const raw = parseInt(e.target.value, 10) || 0;
        const value = raw <= 0 ? 0 : Math.max(1200, Math.min(20000, raw));
        setSetting('sharedMemoryBudgetTokens', value);
        e.target.value = value;
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
        updateContextArchivesPromptContent();
        updateBatchVisuals();
    });
    $('#ss-include-prompts')?.addEventListener('change', async (e) => {
        setPromptSetting('includeInPrompts', e.target.checked);
        const details = container.querySelector('#ss-injection-details');
        if (details) details.style.display = e.target.checked ? '' : 'none';
        await refreshSummarizerPrompt();
        updateBatchVisuals();
    });

    // Display
    $('#ss-show-chat')?.addEventListener('change', (e) => {
        setSetting('showSummariesInChat', e.target.checked);
        updateBatchVisuals();
    });
    $('#ss-display-style')?.addEventListener('change', (e) => {
        setSetting('summaryDisplayStyle', e.target.value);
        updateBatchVisuals();
    });

    // Context Archives
    $('#ss-ca-enabled')?.addEventListener('change', (e) => {
        setCAPlacement('includeInPrompts', e.target.checked);
        const details = container.querySelector('#ss-ca-details');
        if (details) details.style.display = e.target.checked ? '' : 'none';
        updateContextArchivesPromptContent();
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
    });
    $('#ss-ca-tokens')?.addEventListener('change', (e) => {
        const v = Math.max(500, Math.min(10000, parseInt(e.target.value) || 2000));
        setCAConfig('maxTokens', v); e.target.value = v;
        updateContextArchivesPromptContent();
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
    });
    $('#ss-ca-overflow')?.addEventListener('change', (e) => {
        setCAConfig('overflowStrategy', e.target.value);
        updateContextArchivesPromptContent();
    });

    // Connection profile
    $('#ss-conn-profile')?.addEventListener('change', (e) => setSetting('connectionProfile', e.target.value));
}

async function populateConnectionProfiles() {
    const select = document.getElementById('ss-conn-profile');
    if (!select) return;
    const ctx = getContext();
    const current = getSetting('connectionProfile');
    try {
        const result = await ctx.executeSlashCommandsWithOptions('/profile-list');
        const profiles = JSON.parse(result.pipe);
        profiles.forEach(name => {
            const opt = document.createElement('option');
            opt.value = name; opt.textContent = name;
            if (name === current) opt.selected = true;
            select.appendChild(opt);
        });
    } catch { /* profiles not available */ }
    appendModelOnlyOptions(select, ctx, current);
}

// ============================================================
// Utilities
// ============================================================

function escapeAttr(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
