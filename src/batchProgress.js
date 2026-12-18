import { showProgressDialog } from './ui.js';

let activeRun = null;

function openProgressDialog() {
    if (!activeRun) return false;

    activeRun.dialog?.close();
    let dialog = null;
    dialog = showProgressDialog({
        canContinueInBackground: activeRun.canContinueInBackground,
        onContinueInBackground: () => {
            if (!activeRun) return;
            if (activeRun.dialog === dialog) activeRun.dialog = null;
            activeRun.backgrounded = true;
            activeRun.onContinueInBackground?.();
        },
        onCancel: () => {
            if (!activeRun) return;
            activeRun.cancelRequested = true;
        },
    });
    activeRun.dialog = dialog;
    activeRun.backgrounded = false;
    if (activeRun.current > 0) {
        dialog.updateProgress(activeRun.current, activeRun.total, activeRun.type);
    }
    return true;
}

export function startBatchProgress({ canContinueInBackground = false, onContinueInBackground = null, showDialog = true } = {}) {
    if (activeRun) return false;
    activeRun = {
        current: 0,
        total: 0,
        type: '',
        cancelRequested: false,
        backgrounded: !showDialog,
        canContinueInBackground,
        onContinueInBackground,
        dialog: null,
    };
    if (showDialog) openProgressDialog();
    return true;
}

export function updateBatchProgress({ current, total, type }) {
    if (!activeRun) return;
    activeRun.current = current;
    activeRun.total = total;
    activeRun.type = type;
    activeRun.dialog?.updateProgress(current, total, type);
}

export function isBatchProgressCancelled() {
    return activeRun?.cancelRequested === true;
}

export function showBatchProgress() {
    return openProgressDialog();
}

export function getBatchProgressStatus() {
    if (!activeRun) return null;
    return {
        current: activeRun.current,
        total: activeRun.total,
        type: activeRun.type,
        cancelRequested: activeRun.cancelRequested,
        backgrounded: activeRun.backgrounded,
        canContinueInBackground: activeRun.canContinueInBackground,
    };
}

export function finishBatchProgress() {
    activeRun?.dialog?.close();
    activeRun = null;
}
