import { normalizeKnowledge } from './memoryPolicy.js';

const avatarStem = value => String(value || '').replace(/\.[^/.]+$/, '').toLocaleLowerCase();

/** Story names define knowledge; card bindings only route its delivery. */
export function resolveKnowledgeNames(source, cards = []) {
    const knowledge = normalizeKnowledge(source);
    if (knowledge.names.length) return knowledge.names;
    // Older/manual card-only records still need a readable audience label.
    return [...new Set(knowledge.characters.map(avatar => {
        const card = cards.find(item => avatarStem(item.avatar) === avatarStem(avatar));
        return card?.name || String(avatar).replace(/\.[^/.]+$/, '');
    }).filter(Boolean))];
}
