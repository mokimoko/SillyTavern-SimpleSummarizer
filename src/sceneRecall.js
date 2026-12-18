const MESSAGE_ALLOWANCES = [800, 550, 400, 250];
const MESSAGE_WEIGHTS = [1, 0.75, 0.5, 0.25];
const QUERY_LIMIT = 2000;
const isWord = character => /[\p{L}\p{N}]/u.test(character || '');

function excerpt(text, limit) {
    if (text.length <= limit) return text;
    const headLength = Math.floor((limit - 1) / 3);
    const tailStart = text.length - (limit - headLength - 1);
    let head = text.slice(0, headLength);
    let tail = text.slice(tailStart);
    // Keep whole boundary words; the newline separates nonadjacent passages.
    if (isWord(text[headLength - 1]) && isWord(text[headLength])) head = head.replace(/[\p{L}\p{N}]+$/u, '');
    if (isWord(text[tailStart - 1]) && isWord(text[tailStart])) tail = tail.replace(/^[\p{L}\p{N}]+/u, '');
    return `${head}\n${tail}`;
}

/** Bounded, weighted excerpts for ranking only; delivery gates use their existing query. */
export function buildSceneRecallQuery(chat) {
    const messages = [];
    for (let i = (chat?.length || 0) - 1; i >= 0 && messages.length < 4; i--) {
        const message = chat[i];
        if (!message || message.is_system || message.is_disabled) continue;
        if (typeof message.mes === 'string' && message.mes.trim()) messages.push(message.mes);
    }
    const allowances = messages.map((text, index) => Math.min(text.length, MESSAGE_ALLOWANCES[index]));
    let spare = QUERY_LIMIT - allowances.reduce((sum, value) => sum + value, 0);
    for (let i = 0; i < messages.length && spare > 0; i++) {
        const extra = Math.min(spare, messages[i].length - allowances[i]);
        allowances[i] += extra;
        spare -= extra;
    }
    return messages.map((text, index) => ({ text: excerpt(text, allowances[index]), weight: MESSAGE_WEIGHTS[index] }));
}
