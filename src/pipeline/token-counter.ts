export type TokenizerSelection = 'auto' | 'cl100k_base' | 'o200k_base' | 'estimate';
export interface TokenCounterTiming {
    initializeMs: number;
    cached: number;
    computed: number;
    computeMs: number;
}
type Counter = (text: string, timing?: TokenCounterTiming) => number;
type TextCounter = (text: string) => number;
type PromptTokenCounter = TextCounter & { createIncremental?: () => TextCounter };
const counters = new Map<string, Promise<{ count: Counter; createIncremental: () => TextCounter; plain: PromptTokenCounter }>>();

export function estimateTokenCount(text: string): number {
    let cjk = 0;
    for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) >= 0x2e80 && text.charCodeAt(index) <= 0x9fff) cjk++;
    return Math.ceil(cjk * 1.4 + (text.length - cjk) / 3.8);
}

/** Dictionary imports are lazy; unchanged prompt fragments share a bounded count cache. */
export async function prepareTokenCounter(model = '', selection: TokenizerSelection = 'auto', timing?: TokenCounterTiming): Promise<PromptTokenCounter> {
    if (selection === 'estimate') return timing ? text => measureCount(estimateTokenCount, text, timing) : estimateTokenCount;
    const startedAt = timing ? performance.now() : 0;
    const encoding = selection === 'auto'
        ? /^(?:gpt-3\.5|gpt-4(?!(?:o|\.\d)))(?:[-.]|$)/i.test(model) ? 'cl100k_base' : 'o200k_base'
        : selection;
    if (!counters.has(encoding)) counters.set(encoding, (async () => {
        const tokenizer = encoding === 'o200k_base' ? await import('gpt-tokenizer/encoding/o200k_base') : await import('gpt-tokenizer/encoding/cl100k_base');
        const counts = new Map<string, number>();
        let cachedCharacters = 0;
        const options = { disallowedSpecial: new Set<string>() };
        const count: Counter = (text, timing) => {
            if (!text) return 0;
            const cached = counts.get(text);
            if (cached !== undefined) {
                if (timing) timing.cached++;
                return cached;
            }
            const computeAt = timing ? performance.now() : 0;
            const count = tokenizer.countTokens(text, options);
            if (timing) {
                timing.computed++;
                timing.computeMs += performance.now() - computeAt;
            }
            if (text.length < 250000) {
                while (counts.size >= 2048 || cachedCharacters + text.length > 2000000) {
                    const first = counts.keys().next().value!; counts.delete(first); cachedCharacters -= first.length;
                }
                counts.set(text, count); cachedCharacters += text.length;
            }
            return count;
        };
        const createIncremental = () => tokenizer.createIncrementalCounter(options).update;
        return { count, createIncremental, plain: Object.assign((text: string) => count(text), { createIncremental }) };
    })());
    const { count, createIncremental, plain } = await counters.get(encoding)!;
    if (!timing) return plain;
    timing.initializeMs += performance.now() - startedAt;
    return Object.assign((text: string) => count(text, timing), {
        createIncremental: () => {
            const update = createIncremental();
            return (text: string) => measureCount(update, text, timing);
        },
    });
}

function measureCount(count: (text: string) => number, text: string, timing: TokenCounterTiming): number {
    if (!text) return 0;
    const startedAt = performance.now();
    const tokens = count(text);
    timing.computed++;
    timing.computeMs += performance.now() - startedAt;
    return tokens;
}
