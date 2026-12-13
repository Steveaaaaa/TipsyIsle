import type { ChatMessageNode } from '../types';
import { recordDiagnostic } from '../core/diagnostics';
import { archiveText } from './archive-batch';
import type { SceneArc } from './scene-arcs';
import { categories, endings, type TemporalFact } from './temporal-ledger';

type PreviousScene = Pick<SceneArc, 'time' | 'location'>;
type Category = typeof categories[number];
type Ending = typeof endings[number];

const categoryAliases: Record<string, Category> = {
    promise: 'promise', promises: 'promise', vow: 'promise', oath: 'promise', commitment: 'promise', agreement: 'promise',
    '承诺': 'promise', '约定': 'promise', '誓言': 'promise', '契约': 'promise', '保证': 'promise',
    relationship: 'relationship', relationships: 'relationship', relation: 'relationship', bond: 'relationship',
    '关系': 'relationship', '情感': 'relationship', '羁绊': 'relationship', '好感': 'relationship', '立场': 'relationship',
    possession: 'possession', possessions: 'possession', item: 'possession', items: 'possession', inventory: 'possession', belonging: 'possession',
    '物品': 'possession', '道具': 'possession', '持有': 'possession', '持有物': 'possession', '装备': 'possession', '财物': 'possession',
    secret: 'secret', secrets: 'secret', mystery: 'secret', truth: 'secret', hidden: 'secret',
    '秘密': 'secret', '隐情': 'secret', '真相': 'secret', '线索': 'secret', '伏笔': 'secret',
    condition: 'condition', conditions: 'condition', status: 'condition', state: 'condition', injury: 'condition',
    '状态': 'condition', '条件': 'condition', '处境': 'condition', '伤势': 'condition', '限制': 'condition',
    milestone: 'milestone', milestones: 'milestone', event: 'milestone', turning_point: 'milestone', plot: 'milestone',
    '里程碑': 'milestone', '事件': 'milestone', '转折': 'milestone', '节点': 'milestone', '进展': 'milestone',
};

const endingAliases: Record<string, Ending> = {
    fulfilled: 'fulfilled', fulfill: 'fulfilled', completed: 'fulfilled', complete: 'fulfilled', done: 'fulfilled', resolved: 'fulfilled', achieved: 'fulfilled',
    '兑现': 'fulfilled', '已兑现': 'fulfilled', '完成': 'fulfilled', '已完成': 'fulfilled', '达成': 'fulfilled', '履行': 'fulfilled',
    superseded: 'superseded', supersede: 'superseded', replaced: 'superseded', replace: 'superseded', updated: 'superseded', overridden: 'superseded',
    '取代': 'superseded', '已取代': 'superseded', '替代': 'superseded', '已替代': 'superseded', '更新': 'superseded', '覆盖': 'superseded',
    invalidated: 'invalidated', invalidate: 'invalidated', cancelled: 'invalidated', canceled: 'invalidated', broken: 'invalidated', revoked: 'invalidated', failed: 'invalidated', void: 'invalidated',
    '推翻': 'invalidated', '已推翻': 'invalidated', '失效': 'invalidated', '已失效': 'invalidated', '作废': 'invalidated', '取消': 'invalidated', '打破': 'invalidated',
};

function parseFloor(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
    if (typeof value === 'string') {
        const match = value.trim().match(/^#?第?\s*(\d+)\s*楼?$/);
        if (match) {
            const parsed = Number(match[1]);
            if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
        }
    }
    return undefined;
}

function clampText(value: unknown, max: number): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (trimmed.length <= max) return trimmed;
    const sliced = trimmed.slice(0, max);
    const stop = Math.max(sliced.lastIndexOf('。'), sliced.lastIndexOf('！'), sliced.lastIndexOf('？'), sliced.lastIndexOf('.'), sliced.lastIndexOf('；'));
    if (stop >= Math.floor(max * 0.6)) return sliced.slice(0, stop + 1).trim();
    return sliced.trim();
}

function parseNameList(value: unknown, maxItems: number, maxLen: number): string[] {
    const rawItems: unknown[] = Array.isArray(value)
        ? value
        : typeof value === 'string'
            ? value.split(/[,，、;；/\n]+/)
            : [];
    const result: string[] = [];
    const seen = new Set<string>();
    for (const item of rawItems) {
        const text = typeof item === 'string'
            ? item
            : item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string'
                ? String((item as Record<string, unknown>).name)
                : '';
        const clean = clampText(text, maxLen);
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            result.push(clean);
            if (result.length >= maxItems) break;
        }
    }
    return result;
}

function normalizeForMatch(text: string): { norm: string; map: number[] } {
    const normChars: string[] = [];
    const map: number[] = [];
    for (let i = 0; i < text.length; i++) {
        let ch = text[i];
        if (/\s/u.test(ch)) continue;
        if ('“”「」『』‘’"\''.includes(ch)) ch = '"';
        else if (ch === '，') ch = ',';
        else if (ch === '。') ch = '.';
        else if (ch === '！') ch = '!';
        else if (ch === '？') ch = '?';
        else if (ch === '：') ch = ':';
        else if (ch === '；') ch = ';';
        else if (ch === '（') ch = '(';
        else if (ch === '）') ch = ')';
        else if (ch === '—' || ch === '–' || ch === '－') ch = '-';
        normChars.push(ch.toLowerCase());
        map.push(i);
    }
    return { norm: normChars.join(''), map };
}

function matchInNode(node: ChatMessageNode, rawQuote: string): string | undefined {
    const source = archiveText(node);
    if (!source) return undefined;
    const trimmed = rawQuote.trim();
    if (!trimmed) return undefined;

    const unwrapped = trimmed
        .replace(/^[“"「『‘'《【]+/, '')
        .replace(/[”"」』’'》】]+$/, '')
        .replace(/^(?:\.{3}|…+)+/, '')
        .replace(/(?:\.{3}|…+)+$/, '')
        .trim();
    const core = unwrapped.replace(/[。！？.!?,，；;:：]+$/, '').trim();
    const probes = [...new Set([trimmed, unwrapped, core].filter(Boolean))];

    for (const probe of probes) {
        if (probe.length < 2) continue;
        const idx = source.indexOf(probe);
        if (idx >= 0) {
            let end = idx + probe.length;
            if (probe === core && end < source.length && /[。！？.!?]/.test(source[end])) end++;
            const exact = source.slice(idx, end);
            return exact.length <= 240 ? exact : exact.slice(0, 240);
        }
    }

    const { norm: sourceNorm, map } = normalizeForMatch(source);
    for (const probe of probes) {
        const { norm: probeNorm } = normalizeForMatch(probe);
        if (probeNorm.length < 4) continue;
        const pos = sourceNorm.indexOf(probeNorm);
        if (pos >= 0) {
            const start = map[pos];
            let end = map[pos + probeNorm.length - 1] + 1;
            if (probe === core && end < source.length && /[。！？.!?]/.test(source[end])) end++;
            const exact = source.slice(start, end).trim();
            if (exact && source.includes(exact)) {
                return exact.length <= 240 ? exact : exact.slice(0, 240);
            }
        }
    }
    return undefined;
}

function fallbackQuotes(covered: ChatMessageNode[]): Array<{ speaker: string; floor: number; quote: string }> {
    const evidence = covered.flatMap(node => {
        const text = archiveText(node);
        return [...text.matchAll(/[^\n。！？!?]+[。！？!?]?/gu)]
            .map(([line]) => ({
                speaker: clampText(node.speakerName || '叙事者', 80) || '叙事者',
                floor: node.floor + 1,
                quote: Array.from(line.trim()).slice(0, 40).join(''),
            }))
            .filter(row => row.quote && text.includes(row.quote));
    });
    const first = evidence[0];
    if (!first) return [];
    const last = [...evidence].reverse().find(row => row.quote !== first.quote);
    return last ? [first, last] : [first];
}

function resolveCategory(value: unknown): Category | undefined {
    if (typeof value !== 'string') return undefined;
    const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
    return categoryAliases[key] ?? categoryAliases[value.trim()];
}

function resolveEndingStatus(value: unknown): Ending | undefined {
    if (typeof value !== 'string') return undefined;
    const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
    return endingAliases[key] ?? endingAliases[value.trim()];
}

function clampFloor(floor: number | undefined, minFloor: number, maxFloor: number, fallback: number): number {
    if (floor === undefined) return fallback;
    if (floor < minFloor) return minFloor;
    if (floor > maxFloor) return maxFloor;
    return floor;
}

/**
 * Tolerantly normalizes LLM archive output so minor formatting deviations
 * (extra fields, string numbers, slightly altered quote punctuation, localized
 * category names, or single bad fact items) do not abort an otherwise valid scene archive.
 */
export function normalizeArchivePayload(
    raw: unknown,
    candidates: ChatMessageNode[],
    active: TemporalFact[],
    previous?: PreviousScene,
    requireNextScene = true,
): unknown {
    if (raw === null || !raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    if (!candidates.length) return raw;

    const scene = raw as Record<string, unknown>;
    const summaryRaw = typeof scene.summary === 'string' ? scene.summary.trim() : '';
    const rawToFloor = parseFloor(scene.toFloor ?? scene.to_floor ?? scene.endFloor ?? scene.end_floor);

    // Do not fabricate a scene when the model returned a non-scene object (e.g. { factChanges: ... }).
    if (!summaryRaw && rawToFloor === undefined) return raw;

    const firstFloor = candidates[0].floor + 1;
    const maxIndex = requireNextScene ? candidates.length - 2 : candidates.length - 1;
    if (maxIndex < 0) return raw;
    const maxFloor = candidates[maxIndex].floor + 1;
    const lastCandidateFloor = candidates[candidates.length - 1].floor + 1;

    let toFloor = rawToFloor;
    let adjustments = 0;

    if (toFloor === undefined) {
        if (!summaryRaw) return raw;
        toFloor = maxFloor;
        adjustments++;
    } else if (toFloor > maxFloor && toFloor <= lastCandidateFloor) {
        toFloor = maxFloor;
        adjustments++;
    } else if (toFloor > lastCandidateFloor) {
        toFloor = maxFloor;
        adjustments++;
    }

    const end = candidates.findIndex(node => node.floor + 1 === toFloor);
    if (end < 0 || (requireNextScene && end >= candidates.length - 1)) return raw;
    const covered = candidates.slice(0, end + 1);

    const summary = clampText(summaryRaw, 500);
    if (!summary) return raw;
    if (summary !== summaryRaw) adjustments++;

    const storyTime = clampText(scene.storyTime ?? scene.story_time ?? scene.time, 120)
        || previous?.time.storyTime
        || `第${firstFloor}–${toFloor}楼期间（时间未载明）`;
    const location = clampText(scene.location ?? scene.place ?? scene.setting, 120)
        || previous?.location
        || '地点未载明';

    let participants = parseNameList(scene.participants ?? scene.characters ?? scene.speakers, 24, 80);
    if (!participants.length) {
        participants = [...new Set(covered.map(node => clampText(node.speakerName || '叙事者', 80)).filter(Boolean))].slice(0, 24);
        if (!participants.length) participants = ['叙事者'];
        adjustments++;
    }

    const rawQuotesSource = scene.verbatimQuotes ?? scene.verbatim_quotes ?? scene.quotes;
    const rawQuotes = Array.isArray(rawQuotesSource)
        ? rawQuotesSource
        : rawQuotesSource && typeof rawQuotesSource === 'object'
            ? [rawQuotesSource]
            : [];

    const quotes: Array<{ speaker: string; floor: number; quote: string }> = [];
    const seenQuotes = new Set<string>();
    for (const item of rawQuotes) {
        if (!item || typeof item !== 'object') { adjustments++; continue; }
        const row = item as Record<string, unknown>;
        const rawQuote = typeof row.quote === 'string'
            ? row.quote
            : typeof row.text === 'string'
                ? row.text
                : typeof row.content === 'string'
                    ? row.content
                    : '';
        if (!rawQuote.trim()) { adjustments++; continue; }

        const preferredFloor = parseFloor(row.floor);
        const preferredNode = preferredFloor !== undefined ? covered.find(node => node.floor + 1 === preferredFloor) : undefined;
        let matchedNode: ChatMessageNode | undefined;
        let matchedQuote: string | undefined;

        if (preferredNode) {
            matchedQuote = matchInNode(preferredNode, rawQuote);
            if (matchedQuote) matchedNode = preferredNode;
        }
        if (!matchedNode) {
            for (const node of covered) {
                if (node === preferredNode) continue;
                const found = matchInNode(node, rawQuote);
                if (found) {
                    matchedNode = node;
                    matchedQuote = found;
                    break;
                }
            }
        }
        if (!matchedNode || !matchedQuote || seenQuotes.has(matchedQuote)) {
            adjustments++;
            continue;
        }
        seenQuotes.add(matchedQuote);
        const speaker = clampText(row.speaker ?? row.name, 80) || clampText(matchedNode.speakerName || '叙事者', 80) || '叙事者';
        if (matchedQuote !== rawQuote.trim() || matchedNode.floor + 1 !== preferredFloor) adjustments++;
        quotes.push({ speaker, floor: matchedNode.floor + 1, quote: matchedQuote });
        if (quotes.length >= 3) break;
    }

    if (!quotes.length) {
        quotes.push(...fallbackQuotes(covered));
        if (quotes.length) adjustments++;
    }

    const rawChanges = scene.factChanges ?? scene.fact_changes;
    const changeObj = rawChanges && typeof rawChanges === 'object' && !Array.isArray(rawChanges)
        ? rawChanges as Record<string, unknown>
        : {};
    const rawClose = Array.isArray(changeObj.close) ? changeObj.close : [];
    const rawAdd = Array.isArray(changeObj.add) ? changeObj.add : [];

    const activeById = new Map(active.filter(fact => fact.status === 'active').map(fact => [fact.id, fact]));
    const closedIds = new Set<string>();
    const normalizedClose: Array<{ id: string; status: Ending; floor: number; storyTime: string; reason: string }> = [];

    for (const item of rawClose) {
        if (normalizedClose.length >= 24) break;
        if (!item || typeof item !== 'object') { adjustments++; continue; }
        const row = item as Record<string, unknown>;
        const id = clampText(row.id, 160);
        const old = activeById.get(id);
        const status = resolveEndingStatus(row.status);
        if (!old || closedIds.has(id) || !status) { adjustments++; continue; }
        const floor = clampFloor(parseFloor(row.floor), Math.max(firstFloor, old.validFrom.floor), toFloor, toFloor);
        if (floor < old.validFrom.floor || floor < firstFloor || floor > toFloor) { adjustments++; continue; }
        const closeTime = clampText(row.storyTime ?? row.story_time, 120) || storyTime;
        const reason = clampText(row.reason, 200) || '剧情状态更新';
        closedIds.add(id);
        normalizedClose.push({ id, status, floor, storyTime: closeTime, reason });
    }

    const supersededMap = new Map(normalizedClose.filter(item => item.status === 'superseded').map(item => [item.id, item.floor]));
    const normalizedAdd: Array<{
        category: Category;
        entities: string[];
        statement: string;
        floor: number;
        storyTime: string;
        end?: { status: Ending; floor: number; storyTime: string; reason: string };
        supersedes?: string;
    }> = [];

    for (const item of rawAdd) {
        if (normalizedAdd.length >= 24) break;
        if (!item || typeof item !== 'object') { adjustments++; continue; }
        const row = item as Record<string, unknown>;
        const category = resolveCategory(row.category ?? row.type);
        const statement = clampText(row.statement ?? row.summary ?? row.content, 320);
        if (!category || !statement) { adjustments++; continue; }
        let entities = parseNameList(row.entities ?? row.characters ?? row.participants, 12, 80);
        if (!entities.length) {
            entities = participants.slice(0, 4);
            adjustments++;
        }
        const floor = clampFloor(parseFloor(row.floor), firstFloor, toFloor, toFloor);
        const factTime = clampText(row.storyTime ?? row.story_time, 120) || storyTime;

        const next: typeof normalizedAdd[number] = { category, entities, statement, floor, storyTime: factTime };

        if (row.end && typeof row.end === 'object' && !Array.isArray(row.end)) {
            const endObj = row.end as Record<string, unknown>;
            const endStatus = resolveEndingStatus(endObj.status);
            if (endStatus) {
                const endFloor = clampFloor(parseFloor(endObj.floor), floor, toFloor, toFloor);
                const endTime = clampText(endObj.storyTime ?? endObj.story_time, 120) || factTime;
                const endReason = clampText(endObj.reason, 200) || '同场景内已变化';
                next.end = { status: endStatus, floor: endFloor, storyTime: endTime, reason: endReason };
            } else {
                adjustments++;
            }
        }

        const supersedes = clampText(row.supersedes, 160);
        if (supersedes && supersededMap.has(supersedes)) {
            next.supersedes = supersedes;
        }

        normalizedAdd.push(next);
    }

    if (adjustments > 0) {
        recordDiagnostic('生成', '场景归档', '成功', {
            stage: '规范化',
            detail: `自动修正 ${adjustments} 处模型输出格式偏差（覆盖至第 ${toFloor} 楼，保留 ${quotes.length} 条原话、${normalizedAdd.length} 条新增事实、${normalizedClose.length} 条状态变更）`,
        });
    }

    return {
        toFloor,
        storyTime,
        location,
        participants,
        summary,
        verbatimQuotes: quotes,
        factChanges: { add: normalizedAdd, close: normalizedClose },
    };
}
