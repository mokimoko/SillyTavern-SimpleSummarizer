/** Approximate partition for the extension's optional shared prompt allowance. */
export function allocateMemoryBudget(requested, {
    archivesEnabled = false,
    archiveLimit = 2000,
    loreEnabled = false,
    loreLimit = 400,
} = {}) {
    const value = Number(requested);
    if (!Number.isFinite(value) || value <= 0) return null;
    const total = Math.max(1200, Math.min(20000, Math.round(value)));
    // Rendering adds wrappers and knowledge instructions beyond item estimates.
    const spendable = Math.floor(total * 0.85);
    const archive = archivesEnabled
        ? Math.min(Math.max(0, Number(archiveLimit) || 0), Math.floor(spendable * 0.35))
        : 0;
    const lore = loreEnabled
        ? Math.min(Math.max(0, Number(loreLimit) || 0), Math.floor(spendable * 0.2))
        : 0;
    return { total, archive, lore, batch: spendable - archive - lore };
}
