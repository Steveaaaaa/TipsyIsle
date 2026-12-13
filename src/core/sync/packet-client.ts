import type { SealedPacket, SyncPacket } from './protocol';

const WORKER_TASK_TIMEOUT_MS = 90_000;
const WORKER_IDLE_TTL_MS = 15_000;

interface PendingTask {
    resolve(value: any): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
}

let worker: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let sequence = 0;
const pending = new Map<number, PendingTask>();

function disposeWorker(reason?: Error) {
    if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
    if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
        worker = undefined;
    }
    if (reason) {
        const tasks = [...pending.values()];
        pending.clear();
        for (const task of tasks) {
            clearTimeout(task.timer);
            task.reject(reason);
        }
    }
}

function scheduleIdleDispose() {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (pending.size > 0 || !worker) return;
    // Terminating the idle Worker releases its entire V8 isolate heap after large sync packets.
    idleTimer = setTimeout(() => {
        idleTimer = undefined;
        if (pending.size === 0) disposeWorker();
    }, WORKER_IDLE_TTL_MS);
}

function makeWorkerError(name: string, message: string): Error {
    const error = new Error(message);
    error.name = name;
    return error;
}

function request<T>(operation: 'seal' | 'unseal', value: SyncPacket | SealedPacket, secret: string, images = false): Promise<T> {
    if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
    if (!worker) {
        worker = new Worker(new URL('./packet.worker.ts', import.meta.url), { type: 'module', name: 'tipsy-lan-packet' });
        worker.onmessage = ({ data }) => {
            const task = pending.get(data.id); if (!task) return;
            pending.delete(data.id);
            clearTimeout(task.timer);
            if (data.error) {
                task.reject(makeWorkerError(typeof data.errorName === 'string' && data.errorName ? data.errorName : 'SyncPacketError', data.error));
                if (pending.size === 0) disposeWorker();
            } else {
                task.resolve(data.result);
                scheduleIdleDispose();
            }
        };
        worker.onerror = () => {
            disposeWorker(makeWorkerError('WorkerError', '同步数据处理失败，请重试同步。'));
        };
    }
    const target = worker, id = ++sequence;
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            if (!pending.has(id)) return;
            disposeWorker(makeWorkerError('TimeoutError', '同步数据包处理超时，已重置同步工作线程。'));
        }, WORKER_TASK_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        try { target.postMessage({ id, operation, value, secret, images }); }
        catch (error) {
            pending.delete(id);
            clearTimeout(timer);
            scheduleIdleDispose();
            reject(error);
        }
    });
}
export const sealPacket = (value: SyncPacket, secret: string, images: boolean) => request<SealedPacket>('seal', value, secret, images);
export const unsealPacket = (value: SealedPacket, secret: string) => request<SyncPacket>('unseal', value, secret);
export function disposePacketWorker(): void { disposeWorker(); }
