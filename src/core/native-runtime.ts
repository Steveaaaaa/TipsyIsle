/** Installed clients own an embedded author host; web keeps its existing service. */
export let compatibilityOrigin = 'http://127.0.0.1:5181';
export let nativeAppUpdates = false;
export let nativeTriviumDatabase = false;
export let nativeTriviumIndex = false;
let initialization: Promise<void> | undefined;
export function isNativeRuntime(): boolean {
    return typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__?.invoke;
}
let localNetworkRequest: Promise<boolean> | undefined;
export async function requireLocalNetwork(request = false): Promise<void> {
    if (!isNativeRuntime()) return;
    const invoke = window.__TAURI_INTERNALS__!.invoke;
    if (request) localNetworkRequest ??= invoke<boolean>('tipsy_local_network_permission', { request: true })
        .finally(() => { localNetworkRequest = undefined; });
    const granted = await (localNetworkRequest ?? invoke<boolean>('tipsy_local_network_permission', { request: false }));
    if (!granted) throw new Error('未授权局域网访问。可在系统设置 → 微醺屿 → 权限中允许局域网访问，然后重试。');
}

let lastImmersiveStatusBar: boolean | undefined;
export async function setImmersiveStatusBar(hidden: boolean): Promise<void> {
    if (!isNativeRuntime() || !/Android/i.test(navigator.userAgent)) return;
    if (lastImmersiveStatusBar === hidden) return;
    lastImmersiveStatusBar = hidden;
    try {
        await window.__TAURI_INTERNALS__!.invoke('tipsy_set_immersive_status_bar', { hidden });
    } catch {
        lastImmersiveStatusBar = undefined;
    }
}

export function isLocalNetworkAddress(input: string): boolean {
    let host: string;
    try { host = new URL(input).hostname.toLowerCase().replace(/\.$/, ''); }
    catch { return false; }
    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    if (host.endsWith('.local')) return true;
    const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(host);
    if (mapped) host = `${parseInt(mapped[1], 16) >> 8}.${parseInt(mapped[1], 16) & 255}.${parseInt(mapped[2], 16) >> 8}.${parseInt(mapped[2], 16) & 255}`;
    if (host.startsWith('[')) return /^\[(?:f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/.test(host);
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
    const [first, second] = host.split('.').map(Number);
    return first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31 || first === 169 && second === 254;
}
export function initializeNativeRuntime(): Promise<void> {
    if (!isNativeRuntime()) return Promise.resolve();
    return initialization ??= window.__TAURI_INTERNALS__!.invoke<{ compatibilityOrigin: string; appUpdates?: boolean; triviumIndex?: boolean; triviumDatabase?: boolean }>('tipsy_runtime_info')
        .then(info => {
            compatibilityOrigin = info.compatibilityOrigin;
            nativeAppUpdates = info.appUpdates === true;
            nativeTriviumDatabase = info.triviumDatabase === true;
            nativeTriviumIndex = info.triviumIndex === true;
            document.documentElement.dataset.native = 'true';
        })
        .catch(error => { initialization = undefined; throw error; });
}
/** Keep the existing streaming parser and cancellation semantics across platforms. */
export async function platformFetch(input: string, init?: RequestInit, requestLocalAccess = false, modelStream = false, prepareDraft?: import('./android-generation').PrepareDraft, onDispatch?: () => void): Promise<Response> {
    if (!isNativeRuntime()) { onDispatch?.(); return fetch(input, init); }
    init?.signal?.throwIfAborted();
    if (isLocalNetworkAddress(input)) await requireLocalNetwork(requestLocalAccess);
    init?.signal?.throwIfAborted();
    if (modelStream && init && /Android/i.test(navigator.userAgent)) return (await import('./android-generation')).bufferedModelFetch(input, init, prepareDraft, onDispatch);
    const native = await import('@tauri-apps/plugin-http');
    onDispatch?.();
    return native.fetch(input, init);
}
