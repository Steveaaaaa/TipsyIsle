import { isNativeRuntime, platformFetch } from '../native-runtime';
import { detectRuntimeFlavor } from '../platform-bridge';
import { authToken, type LanStatus, type SealedPacket, type SyncPeer } from './protocol';
import { peerTimeoutMs, peerTimeoutMessage } from './lan-deadline.mjs';

const nativePacketChunkSize = 256 * 1024;

export async function lanControl(action: string, payload: Record<string, unknown> = {}): Promise<LanStatus> {
    if (isNativeRuntime()) return window.__TAURI_INTERNALS__!.invoke('tipsy_lan_control', { action, payload });
    if (await detectRuntimeFlavor() === 'browser-offline') throw new Error('局域网连接需要安装版，或通过 npm start 启动的网页版。');
    const response = await fetch('/api/tipsy-isle/lan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, payload }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? '局域网服务未启动，请重启本地网关');
    return result;
}

export async function publishLanPacket(packet: SealedPacket): Promise<void> {
    if (!isNativeRuntime()) { await lanControl('publish', { packet }); return; }
    for (let offset = 0; offset < packet.ciphertext.length; offset += nativePacketChunkSize) {
        const chunk = packet.ciphertext.slice(offset, offset + nativePacketChunkSize);
        await lanControl('publish-part', { iv: packet.iv, offset, chunk, done: offset + chunk.length === packet.ciphertext.length });
    }
}

export async function readLanPacket(id: string): Promise<SealedPacket> {
    const invoke = window.__TAURI_INTERNALS__!.invoke;
    const parts: string[] = [];
    let offset = 0;
    let first: { iv: string; total: number } | undefined;
    for (;;) {
        const page = await invoke<{ iv: string; total: number; next: number; chunk: string }>('tipsy_lan_control', { action: 'read-incoming', payload: { id, offset } });
        first ??= { iv: page.iv, total: page.total };
        if (!Number.isSafeInteger(page.total) || page.iv !== first.iv || page.total !== first.total ||
            typeof page.chunk !== 'string' || !page.chunk.length || page.chunk.length > nativePacketChunkSize ||
            page.next !== offset + page.chunk.length || page.next > page.total) throw new Error('同步包读取不完整，请重试同步。');
        parts.push(page.chunk);
        if (page.next === page.total) return { iv: first.iv, ciphertext: parts.join('') };
        offset = page.next;
    }
}

export async function requestPeer<T>(peer: Pick<SyncPeer, 'address' | 'secret'>, route: 'hello' | 'exchange', packet?: SealedPacket): Promise<T> {
    const token = await authToken(peer.secret);
    const native = isNativeRuntime();
    const signal = AbortSignal.timeout(peerTimeoutMs(route) + (native ? 0 : 5000));
    try {
        const response = native
        ? await platformFetch(`${peer.address}/${route}`, { method: route === 'hello' ? 'GET' : 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: packet ? JSON.stringify(packet) : undefined, signal })
        : await fetch('/api/tipsy-isle/lan-request', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ address: peer.address, secret: token, route, packet }), signal });
        const result = await response.json();
        if (!response.ok) {
            const err = new Error(result.error ?? `局域网请求失败（HTTP ${response.status}）`);
            err.name = `Http${response.status}Error`;
            throw err;
        }
        return result;
    } catch (error) {
        if (signal.aborted) {
            const err = new Error(peerTimeoutMessage(route), { cause: error });
            err.name = 'TimeoutError';
            throw err;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (/failed to fetch|fetch failed|networkerror|error sending request for url/i.test(message)) {
            const err = new Error(`局域网${route === 'hello' ? '握手' : '传输'}未完成。请确认对端已开启互通，两端处于同一局域网，并允许微醺屿通过防火墙。`, { cause: error });
            err.name = 'NetworkError';
            throw err;
        }
        throw error;
    }
}
