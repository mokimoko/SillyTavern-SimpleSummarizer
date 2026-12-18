import { getAllQuotes, pinQuotes } from './storage.js';
import { invalidateSummarizerPromptCache, updateSummarizerPromptContent } from './promptInjection.js';
import { createModal, updateBatchVisuals } from './ui.js';

const quoteKey = quote => JSON.stringify([
    quote.batchId, quote.characterMemoryId || '', quote.quoteIndex, quote.speaker, quote.text,
]);

function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = value == null ? '' : String(value);
    return div.innerHTML;
}

function escapeAttribute(value) {
    return escapeHtml(value).replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function searchableText(quote) {
    return [quote.speaker, quote.text, quote.context, `batch ${quote.batchIndex + 1}`]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase();
}

export function openQuoteBrowser(onChange) {
    let quotes = getAllQuotes();
    const selectedKeys = new Set();
    const speakers = [...new Set(quotes.map(quote => quote.speaker).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b));

    const overlay = createModal(
        '<i class="fa-solid fa-thumbtack"></i> Browse All Quotes',
        `<div class="ss-quote-browser-toolbar">
            <div class="ss-quote-browser-search-wrap">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input class="text_pole" id="ss-quote-browser-search" type="search" placeholder="Search speaker, quote, context, or batch">
            </div>
            <select class="text_pole" id="ss-quote-browser-speaker" aria-label="Filter by speaker">
                <option value="">All speakers</option>
                ${speakers.map(speaker => `<option value="${escapeAttribute(speaker)}">${escapeHtml(speaker)}</option>`).join('')}
            </select>
            <label class="ss-quote-browser-toggle"><input id="ss-quote-browser-show-pinned" type="checkbox"> Show pinned</label>
        </div>
        <div class="ss-quote-browser-status" id="ss-quote-browser-status"></div>
        <div class="ss-quote-browser-list" id="ss-quote-browser-list"></div>`,
        [
            { label: '<i class="fa-solid fa-thumbtack"></i> Pin selected (0)', class: 'summarizer-modal-save ss-quote-browser-pin-selected' },
            { style: 'flex:1' },
            { label: 'Close', class: 'summarizer-modal-cancel' },
        ],
        'ss-quote-browser-modal',
    );

    const search = overlay.querySelector('#ss-quote-browser-search');
    const speakerFilter = overlay.querySelector('#ss-quote-browser-speaker');
    const showPinned = overlay.querySelector('#ss-quote-browser-show-pinned');
    const status = overlay.querySelector('#ss-quote-browser-status');
    const list = overlay.querySelector('#ss-quote-browser-list');
    const pinSelected = overlay.querySelector('.ss-quote-browser-pin-selected');

    const refreshSelection = () => {
        const count = selectedKeys.size;
        pinSelected.disabled = count === 0;
        pinSelected.innerHTML = `<i class="fa-solid fa-thumbtack"></i> Pin selected (${count})`;
    };

    const renderList = () => {
        const query = search.value.trim().toLocaleLowerCase();
        const speaker = speakerFilter.value;
        const filtered = quotes.filter(quote => {
            if (!showPinned.checked && quote.pinned) return false;
            if (speaker && quote.speaker !== speaker) return false;
            return !query || searchableText(quote).includes(query);
        });
        const available = quotes.filter(quote => !quote.pinned).length;
        status.textContent = `${filtered.length} shown · ${available} unpinned quote${available === 1 ? '' : 's'} available`;
        list.innerHTML = filtered.length ? filtered.map(quote => {
            const key = quoteKey(quote);
            const privateLabel = quote.characterMemoryId
                ? '<span class="ss-quote-browser-private"><i class="fa-solid fa-user-shield"></i> Character memory</span>'
                : '';
            return `<div class="ss-quote-browser-item ${quote.pinned ? 'is-pinned' : ''}" data-key="${escapeAttribute(key)}">
                <label class="ss-quote-browser-select" title="${quote.pinned ? 'Already pinned' : 'Select quote'}">
                    <input type="checkbox" ${quote.pinned ? 'disabled' : ''} ${selectedKeys.has(key) ? 'checked' : ''} aria-label="Select quote by ${escapeAttribute(quote.speaker)}">
                </label>
                <div class="ss-quote-browser-copy">
                    <div class="ss-quote-browser-meta"><strong>${escapeHtml(quote.speaker)}</strong>
                        <span>Batch ${quote.batchIndex + 1}</span>${privateLabel}</div>
                    <div class="ss-quote-browser-text">“${escapeHtml(quote.text)}”</div>
                    ${quote.context ? `<div class="ss-quote-browser-context">${escapeHtml(quote.context)}</div>` : ''}
                </div>
                <button class="menu_button ss-quote-browser-pin" ${quote.pinned ? 'disabled' : ''} title="${quote.pinned ? 'Already pinned' : 'Pin this quote'}">
                    <i class="fa-solid fa-thumbtack"></i> ${quote.pinned ? 'Pinned' : 'Pin'}
                </button>
            </div>`;
        }).join('') : '<div class="ss-quote-browser-empty">No quotes match these filters.</div>';
        refreshSelection();
    };

    const finishPinning = changed => {
        if (!changed) return;
        invalidateSummarizerPromptCache();
        updateSummarizerPromptContent();
        updateBatchVisuals();
        quotes = getAllQuotes();
        onChange?.();
        renderList();
    };

    search.addEventListener('input', renderList);
    speakerFilter.addEventListener('change', renderList);
    showPinned.addEventListener('change', renderList);
    list.addEventListener('change', event => {
        const checkbox = event.target.closest('.ss-quote-browser-select input');
        if (!checkbox) return;
        const key = checkbox.closest('.ss-quote-browser-item')?.dataset.key;
        if (!key) return;
        if (checkbox.checked) selectedKeys.add(key);
        else selectedKeys.delete(key);
        refreshSelection();
    });
    list.addEventListener('click', event => {
        const button = event.target.closest('.ss-quote-browser-pin');
        if (!button || button.disabled) return;
        const key = button.closest('.ss-quote-browser-item')?.dataset.key;
        const quote = quotes.find(item => quoteKey(item) === key);
        if (!quote) return;
        selectedKeys.delete(key);
        finishPinning(pinQuotes([quote]));
    });
    pinSelected.addEventListener('click', () => {
        const selected = quotes.filter(quote => !quote.pinned && selectedKeys.has(quoteKey(quote)));
        if (!selected.length) return;
        const changed = pinQuotes(selected);
        selectedKeys.clear();
        finishPinning(changed);
    });
    overlay.querySelector('.summarizer-modal-cancel')?.addEventListener('click', () => overlay.remove());

    renderList();
    search.focus();
}
