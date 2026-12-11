import { assemblePromptPipeline, createPromptExecutionTiming, type AssemblePromptInput } from './prompt-assembler';

self.onmessage = async (ev: MessageEvent<{ id: number; input: AssemblePromptInput; measure?: boolean }>) => {
    const { id, input, measure } = ev.data || {};
    try {
        const timing = measure ? createPromptExecutionTiming() : undefined;
        const startedAt = measure ? performance.now() : 0;
        const result = await assemblePromptPipeline(input, undefined, undefined, timing);
        if (timing) timing.executionMs = performance.now() - startedAt;
        self.postMessage({ id, result, timing });
    } catch (err) {
        self.postMessage({
            id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
};
