import type { CompatSnapshot } from './contracts';

/** Resource payloads survive a chat switch in the same document, not a page reload. */
export interface SessionResources {
    characters: CompatSnapshot['assetCatalog']['characters'];
    presets: CompatSnapshot['assetCatalog']['presets'];
    personas: CompatSnapshot['personas'];
    extensions: CompatSnapshot['extensions'];
}
export type SessionSnapshot = Omit<CompatSnapshot, 'assetCatalog' | 'personas' | 'extensions'> & {
    assetCatalog: Omit<CompatSnapshot['assetCatalog'], 'characters' | 'presets'>;
};
export function sessionResources(snapshot: CompatSnapshot): SessionResources {
    return { characters: snapshot.assetCatalog.characters, presets: snapshot.assetCatalog.presets,
        personas: snapshot.personas, extensions: snapshot.extensions };
}
export function sessionSnapshot(snapshot: CompatSnapshot): SessionSnapshot {
    const { personas, extensions, assetCatalog, ...state } = snapshot;
    const { characters, presets, ...selection } = assetCatalog;
    return { ...state, assetCatalog: selection };
}

// WebView's structured clone can serialize each occurrence of a long string.
// Keep the actual swipe array (including inactive choices and their metadata)
// and reconstruct only strings proven identical on this specific snapshot.
export function packSessionMessages(messages: CompatSnapshot['messages']) {
    const copies = new Uint8Array(messages.length);
    const rows = messages.map((row, index) => {
        if (typeof row.content !== 'string' || row.content.length < 64) return row;
        const swipe = row.swipes[row.activeSwipeIndex];
        const fromSwipe = row.content === (typeof swipe === 'string' ? swipe : swipe?.content);
        const fromContent = row.formatted === row.content;
        if (!fromSwipe && !fromContent) return row;
        copies[index] = Number(fromSwipe) | (Number(fromContent) << 1);
        return { ...row, content: fromSwipe ? '' : row.content, formatted: fromContent ? '' : row.formatted };
    });
    return { rows, copies };
}

export function restoreSessionMessages(messages: CompatSnapshot['messages'], copies: Uint8Array) {
    messages.forEach((row, index) => {
        if (copies[index] & 1) {
            const swipe = row.swipes[row.activeSwipeIndex];
            row.content = typeof swipe === 'string' ? swipe : swipe.content;
        }
        if (copies[index] & 2) row.formatted = row.content;
    });
}
