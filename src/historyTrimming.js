export const MIN_RECENT_MESSAGES = 10;

function matchesSource(message, source) {
    return message === source || (message.name === source.name
        && message.send_date === source.send_date
        && Boolean(message.is_user) === Boolean(source.is_user)
        && Boolean(message.is_system) === Boolean(source.is_system)
        && (message.original_mes ?? message.mes) === source.mes);
}

export function trimCoveredHistory(promptChat, sourceChat, coveredEnd, ignoreSymbol) {
    if (!coveredEnd || !ignoreSymbol || promptChat.length <= MIN_RECENT_MESSAGES) return;
    // The host filters hidden lines and can omit the latest swipe. Match backwards
    // so even identical repeated lines get the latest possible source position.
    let sourceIndex = sourceChat.length - 1;
    for (let i = promptChat.length - 1; i >= 0; i--) {
        const message = promptChat[i];
        while (sourceIndex >= 0 && !matchesSource(message, sourceChat[sourceIndex])) sourceIndex--;
        if (sourceIndex < 0) break;
        if (sourceIndex < coveredEnd && i < promptChat.length - MIN_RECENT_MESSAGES) {
            promptChat[i] = { ...message, extra: { ...message.extra, [ignoreSymbol]: true } };
        }
        sourceIndex--;
    }
}
