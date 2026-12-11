import { assemblePromptPipeline, createPromptExecutionTiming, type AssemblePromptInput, type PromptExecutionTiming } from './prompt-assembler';
import type { AssembledPromptResult } from '../types';
import { commandCompatibilityRuntime, createCompatibilityDeltaTiming } from '../compatibility/runtime-client';
import type { CompatibilityDeltaTiming, CompatibilityPromptDispatchTiming, RuntimeResult } from '../compatibility/contracts';
import { prepareWorldbookVectors } from '../core/worldbook-vectors';
import type { NativeScanHook } from './native-prompt-input';

let workerInstance: Worker | null = null;
let jobSeq = 1;
const pendingJobs = new Map<
    number,
    { resolve: (res: AssembledPromptResult) => void; reject: (err: unknown) => void; timer: ReturnType<typeof setTimeout>; timing?: PromptPipelineTiming }
>();

/** Host-side view of one prompt build. The execution phases come from whichever realm ran it. */
export interface PromptPipelineTiming {
    requestId: string;
    realm: 'compat' | 'worker' | 'local';
    /** Building the input snapshot on the host. */
    inputMs: number;
    vectorMs: number;
    /** Whole await on the other realm, including message delivery and queueing. */
    roundTripMs: number;
    dispatch?: CompatibilityPromptDispatchTiming;
    frame?: NonNullable<RuntimeResult['promptTiming']>;
    execution?: PromptExecutionTiming;
}

export function createPromptPipelineTiming(requestId: string): PromptPipelineTiming {
    return { requestId, realm: 'local', inputMs: 0, vectorMs: 0, roundTripMs: 0 };
}

function getOrSpawnWorker(): Worker | null {
    if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
    if (workerInstance) return workerInstance;
    try {
        workerInstance = new Worker(new URL('./prompt-pipeline.worker.ts', import.meta.url), {
            type: 'module',
        });
        workerInstance.onmessage = (
            ev: MessageEvent<{ id: number; result?: AssembledPromptResult; error?: string; timing?: PromptExecutionTiming }>,
        ) => {
            const { id, result, error, timing } = ev.data || {};
            const job = pendingJobs.get(id);
            if (!job) return;
            clearTimeout(job.timer);
            pendingJobs.delete(id);
            if (job.timing) job.timing.execution = timing;
            if (error || !result) job.reject(new Error(error || 'Worker pipeline error'));
            else job.resolve(result);
        };
        workerInstance.onerror = (event) => {
            workerInstance?.terminate();
            workerInstance = null;
            for (const job of pendingJobs.values()) { clearTimeout(job.timer); job.reject(new Error(event.message || '提示词计算线程意外停止')); }
            pendingJobs.clear();
        };
        return workerInstance;
    } catch {
        return null;
    }
}

export async function runPromptPipelineAsync(rawInput: AssemblePromptInput, signal?: AbortSignal, reuseTemplateAssets = false, afterNativeScan?: NativeScanHook, timing?: PromptPipelineTiming): Promise<AssembledPromptResult> {
    const hookedInput = rawInput;
    const vectorAt = timing ? performance.now() : 0;
    await prepareWorldbookVectors(hookedInput, signal);
    if (timing) timing.vectorMs = performance.now() - vectorAt;
    signal?.throwIfAborted();
    if (typeof window !== 'undefined' && (!hookedInput.templatePreview || /<%|@@if(?:\s|\\[trn])/.test(JSON.stringify([hookedInput.character, hookedInput.lorebooks, hookedInput.lorebookCatalog, hookedInput.preset, hookedInput.messages, hookedInput.injections, hookedInput.helperGeneration, hookedInput.templateTask])))) {
        const roundTripAt = timing ? performance.now() : 0;
        const dispatch = timing ? { ...createCompatibilityDeltaTiming(), readyMs: 0, prepareAssetsMs: 0, assetFields: 0 } : undefined;
        const result = await commandCompatibilityRuntime('assemblePrompt', timing ? [hookedInput, timing.requestId] : [hookedInput], true, reuseTemplateAssets, undefined, dispatch);
        if (!result.assembled) throw new Error('隔离模板环境没有返回提示词结果');
        if (timing) {
            timing.realm = 'compat';
            timing.roundTripMs = performance.now() - roundTripAt;
            timing.dispatch = dispatch;
            const measured = result.promptTiming;
            if (measured?.requestId === timing.requestId && measured.phases && measured.history && [measured.frameMs, measured.executionMs,
                measured.applyDeltaMs, measured.assembleInputMs, ...Object.values(measured.phases), ...Object.values(measured.history),
            ].every(value => Number.isFinite(value) && value >= 0)) {
                timing.frame = measured;
                timing.execution = measured;
            }
        }
        return result.assembled;
    }
    const worker = hookedInput.nativePrompt?.afterScan ? null : getOrSpawnWorker();
    const roundTripAt = timing ? performance.now() : 0;
    const localTiming = timing && !worker ? createPromptExecutionTiming() : undefined;

    const assembled = await new Promise<AssembledPromptResult>((resolve, reject) => {
        if (worker) {
            const id = jobSeq++;
            const timer = setTimeout(() => {
                worker.terminate(); workerInstance = null;
                for (const job of pendingJobs.values()) { clearTimeout(job.timer); job.reject(new Error('模板执行超过 20 秒，已停止本轮计算')); }
                pendingJobs.clear();
            }, 20000);
            pendingJobs.set(id, { resolve, reject, timer, timing });
            try {
                worker.postMessage({ id, input: hookedInput, measure: !!timing });
            } catch (error) {
                pendingJobs.delete(id); clearTimeout(timer);
                reject(error);
            }
            return;
        }
        assemblePromptPipeline(hookedInput, undefined, afterNativeScan, localTiming).then(resolve, reject);
    });
    if (timing) {
        timing.realm = worker ? 'worker' : 'local';
        timing.roundTripMs = performance.now() - roundTripAt;
        if (localTiming) {
            localTiming.executionMs = timing.roundTripMs;
            timing.execution = localTiming;
        }
    }

    return assembled;
}

export interface TemplateFinishTiming extends CompatibilityDeltaTiming {
    frame?: RuntimeResult['templateFinishTiming'];
}

export async function finishPromptTemplateTask(result: AssembledPromptResult, accept: boolean, timing?: TemplateFinishTiming): Promise<void> {
    if (!result.templateTransactionId) return;
    const reply = await commandCompatibilityRuntime('finishTemplateTask', [result.templateTransactionId, accept, !!timing], true, false, undefined, timing);
    const frame = reply.templateFinishTiming;
    if (timing && frame && [frame.finishMs, frame.applyDeltaMs].every(value => Number.isFinite(value) && value >= 0)) timing.frame = frame;
    delete result.templateTransactionId;
}

export async function claimPromptTemplateTask(result: AssembledPromptResult): Promise<void> {
    if (result.templateTransactionId) await commandCompatibilityRuntime('claimTemplateTask', [result.templateTransactionId], true);
}
