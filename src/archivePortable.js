export function sourceSignature(messages) {
    let hash = 2166136261;
    for (const message of messages || []) {
        const text = JSON.stringify([message.name, message.mes, Boolean(message.is_user), Boolean(message.is_system), Boolean(message.is_disabled)]);
        for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    }
    return `${messages?.length || 0}:${(hash >>> 0).toString(16)}`;
}

export function embedArchiveInChat(raw, payload, archiveId) {
    const newline = String(raw).includes('\r\n') ? '\r\n' : '\n';
    const lines = String(raw).split(/\r?\n/u);
    const header = JSON.parse(lines[0]);
    if (!header || !Object.hasOwn(header, 'chat_metadata')) throw new Error('Chat export has no metadata header.');
    if (!header.chat_metadata || typeof header.chat_metadata !== 'object') header.chat_metadata = {};
    header.chat_metadata.summarizer = { storageVersion: 2, archiveId, portable: payload };
    lines[0] = JSON.stringify(header);
    return lines.join(newline);
}

export function parsePortableArchive(raw) {
    try {
        const value = JSON.parse(raw);
        if (value?.version === 2) return value;
    } catch { /* JSONL contains multiple JSON objects. */ }
    const header = JSON.parse(String(raw).split(/\r?\n/u)[0]);
    const payload = header?.chat_metadata?.summarizer?.portable;
    if (!payload) throw new Error('No Summarizer memory snapshot was found in this file.');
    return payload;
}
