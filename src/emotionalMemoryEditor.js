import { normalizeEmotionalMemory, normalizeEmotionalMemories } from './emotionalMemory.js';

const escapeHtml = value => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const axisLabel = (axis, value) => {
    const score = Number(value) || 0;
    if (axis === 'valence') return score <= -34 ? 'unpleasant' : score >= 34 ? 'pleasant' : 'neutral';
    if (axis === 'arousal') return score <= -34 ? 'calm' : score >= 34 ? 'activated' : 'moderate';
    return score <= -34 ? 'powerless' : score >= 34 ? 'in control' : 'balanced';
};

function buildAxis(axis, label, value) {
    return `
        <label class="summarizer-emotional-axis">
            <span>${label} <output data-axis-output="${axis}">${value} · ${axisLabel(axis, value)}</output></span>
            <input type="range" data-axis="${axis}" min="-100" max="100" step="1" value="${value}">
        </label>`;
}

function buildMemory(memory) {
    return `
        <article class="summarizer-emotional-memory"
            data-memory-id="${escapeHtml(memory.id)}"
            data-subject-name="${escapeHtml(memory.subject.name)}"
            data-subject-card="${escapeHtml(memory.subject.card)}"
            data-source="${escapeHtml(memory.source)}">
            <header class="summarizer-emotional-memory-header">
                <span><i class="fa-solid fa-heart-pulse"></i> ${escapeHtml(memory.subject.name)}</span>
                <button type="button" class="summarizer-emotional-memory-delete" title="Delete emotional memory"><i class="fa-solid fa-trash"></i></button>
            </header>
            <div class="summarizer-emotional-axes">
                ${buildAxis('valence', 'Valence', memory.valence)}
                ${buildAxis('arousal', 'Arousal', memory.arousal)}
                ${buildAxis('dominance', 'Dominance', memory.dominance)}
            </div>
            <div class="summarizer-emotional-metrics">
                <label>Intensity
                    <input class="text_pole summarizer-emotional-intensity" type="number" min="0" max="100" value="${memory.intensity}">
                </label>
                <label>Confidence
                    <input class="text_pole summarizer-emotional-confidence" type="number" min="0" max="100" value="${memory.confidence}">
                </label>
            </div>
            <label class="summarizer-emotional-text-field">Experience
                <textarea class="text_pole summarizer-emotional-experience" rows="2">${escapeHtml(memory.experience)}</textarea>
            </label>
            <label class="summarizer-emotional-text-field">Response
                <textarea class="text_pole summarizer-emotional-response" rows="2">${escapeHtml(memory.response)}</textarea>
            </label>
        </article>`;
}

export function renderEmotionalMemoryEditor() {
    return `
        <section class="summarizer-emotional-memories-section">
            <div class="summarizer-editor-section-header">
                <label><strong>Emotional Memories</strong></label>
            </div>
            <div class="summarizer-memory-hint">Per-character PAD scores used only to find a similar older reaction.</div>
            <div id="summarizer-emotional-memories"></div>
        </section>`;
}

export function setupEmotionalMemoryEditor(overlay, memories) {
    const container = overlay.querySelector('#summarizer-emotional-memories');
    const normalized = normalizeEmotionalMemories(memories);
    container.innerHTML = normalized.length
        ? normalized.map(buildMemory).join('')
        : '<div class="summarizer-emotional-memory-empty">No emotional memories in this batch. Regenerate it with Emotional Recall enabled.</div>';

    container.addEventListener('input', event => {
        const axis = event.target.dataset.axis;
        if (!axis) return;
        const item = event.target.closest('.summarizer-emotional-memory');
        const output = item.querySelector(`[data-axis-output="${axis}"]`);
        output.value = `${event.target.value} · ${axisLabel(axis, event.target.value)}`;
    });
    container.addEventListener('click', event => {
        const button = event.target.closest('.summarizer-emotional-memory-delete');
        if (!button) return;
        button.closest('.summarizer-emotional-memory').remove();
        if (!container.querySelector('.summarizer-emotional-memory')) {
            container.innerHTML = '<div class="summarizer-emotional-memory-empty">No emotional memories in this batch.</div>';
        }
    });

    const clampPercent = value => Math.max(0, Math.min(100, Number.parseInt(value, 10) || 0));
    return {
        collect: () => normalizeEmotionalMemories([...container.querySelectorAll('.summarizer-emotional-memory')].map((item, index) => normalizeEmotionalMemory({
            id: item.dataset.memoryId || `em_${index}`,
            subject: {
                name: item.dataset.subjectName,
                card: item.dataset.subjectCard,
            },
            valence: item.querySelector('[data-axis="valence"]').value,
            arousal: item.querySelector('[data-axis="arousal"]').value,
            dominance: item.querySelector('[data-axis="dominance"]').value,
            intensity: clampPercent(item.querySelector('.summarizer-emotional-intensity').value),
            confidence: clampPercent(item.querySelector('.summarizer-emotional-confidence').value),
            experience: item.querySelector('.summarizer-emotional-experience').value.trim(),
            response: item.querySelector('.summarizer-emotional-response').value.trim(),
            source: item.dataset.source,
        }, index))),
    };
}
