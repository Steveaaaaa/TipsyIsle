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

type AssetText = { text: string };

/** Catalogs and script trees can contain separate copies of the same source.
 * Structured clone preserves shared object references, including these wrappers. */
export function packSessionAssetText<T>(assets: T): { assets: T; text: Set<AssetText> } {
    const references = new Map<string, AssetText>();
    const seen = new WeakMap<object, object>();
    let containsNonJsonObjects = false;
    const pack = (value: unknown): unknown => {
        if (typeof value === 'string' && value.length >= 4096) {
            let reference = references.get(value);
            if (!reference) references.set(value, reference = { text: value });
            return reference;
        }
        if (!isAssetContainer(value)) {
            if (value && typeof value === 'object') containsNonJsonObjects = true;
            return value;
        }
        const existing = seen.get(value);
        if (existing) return existing;
        const result = (Array.isArray(value) ? new Array(value.length) : {}) as Record<string, unknown>;
        seen.set(value, result);
        for (const key of Object.keys(value)) {
            const next = pack(value[key]);
            if (key === '__proto__') Object.defineProperty(result, key, { value: next, enumerable: true, writable: true, configurable: true });
            else result[key] = next;
        }
        return result;
    };
    const packed = pack(assets) as T;
    // Leave graphs with Maps, Sets or other structured-clone types intact so
    // references from those objects to a catalog object keep their identity.
    if (containsNonJsonObjects) return { assets, text: new Set() };
    return { assets: packed, text: new Set(references.values()) };
}

export function restoreSessionAssetText(assets: unknown, text: Set<AssetText>): void {
    const seen = new WeakSet<object>();
    const restore = (value: unknown) => {
        if (!isAssetContainer(value) || seen.has(value)) return;
        seen.add(value);
        for (const key of Object.keys(value)) {
            const child = value[key];
            if (text.has(child as AssetText)) value[key] = (child as AssetText).text;
            else restore(child);
        }
    };
    restore(assets);
}

function isAssetContainer(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null || Array.isArray(value);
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
