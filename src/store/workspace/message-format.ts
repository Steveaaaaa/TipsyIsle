import { applyRegexScripts, evaluateMacros, orderedRegexScripts, regexRuleApplies } from '../../pipeline/macro-regex-engine';
import { resolveMergedVariables, getScopedVariables } from '../scoped-variable-store';
import type { ChatMessageNode, RegexScriptRule } from '../../types';
import { globalRegexes } from '../global-regex-store';
import { workspaceStore } from './state';
import { getActivePreset, getActiveCharacter } from './library';
import { getActiveChatMessages } from './queries';
import _ from 'lodash';

type FormatRow = Pick<ChatMessageNode, 'content' | 'role'> & { depthBand: number; formatted: string };
type RuleSources = Parameters<typeof orderedRegexScripts>;
const formatSessions = new Map<string, {
    userName: string; charName: string; sources: RuleSources; rules: RegexScriptRule[];
    boundaries: number[]; rows: Map<string, FormatRow>; characters: number;
}>();
const formatCharacterLimit = 8_000_000;

export function formatMessageWithoutTemplate(node: ChatMessageNode, onRenderMacro?: () => void, onReuse?: () => void): string {
    const state = workspaceStore.getState();
    const card = getActiveCharacter(state);
    const preset = getActivePreset(state);
    const depth = Math.max(0, getActiveChatMessages(state).length - 1 - node.floor);
    const sources: RuleSources = [globalRegexes(), preset.regexScripts, card.regexScripts];
    let cache = formatSessions.get(state.activeChatId);
    if (!cache || cache.userName !== state.userName || cache.charName !== card.name ||
        sources.some((source, index) => source !== cache!.sources[index] && !_.isEqual(source, cache!.sources[index]))) {
        const rules = orderedRegexScripts(...sources);
        const boundaries = [...new Set(rules.filter(rule => (['assistant', 'user', 'system'] as const).some(role =>
            regexRuleApplies(rule, { stage: 'render', role, ignoreDepth: true })))
            .flatMap(rule => [Math.ceil(rule.minDepth ?? 0), rule.maxDepth != null && rule.maxDepth >= 0 ? Math.floor(rule.maxDepth) + 1 : 0])
            .filter(value => Number.isFinite(value) && value > 0))].sort((left, right) => left - right);
        cache = { userName: state.userName, charName: card.name, sources, rules, boundaries, rows: new Map(), characters: 0 };
    } else cache.sources = sources;
    // Keep the current and previous chats. Reopened archives have new object
    // identities, so check the actual inputs before reusing any formatted text.
    formatSessions.delete(state.activeChatId);
    formatSessions.set(state.activeChatId, cache);
    if (formatSessions.size > 2) formatSessions.delete(formatSessions.keys().next().value!);
    const depthBand = Number.isSafeInteger(depth) ? cache.boundaries.findIndex(boundary => depth < boundary) : NaN;
    const old = cache.rows.get(node.id);
    if (old?.content === node.content && old.role === node.role && old.depthBand === depthBand) {
        onReuse?.();
        return old.formatted;
    }
    if (old) {
        cache.rows.delete(node.id);
        cache.characters -= old.content.length + old.formatted.length;
    }
    const variableContext = { presetId: preset.id, characterId: card.id, chatId: state.activeChatId, messageId: node.id, floor: node.floor };
    const scopes = () => {
        const scopedMessage = getScopedVariables('message', variableContext);
        const swipeMessage = (node.extra?.swipeVariables as Record<number, Record<string, unknown>> | undefined)?.[node.activeSwipeIndex];
        return { global: getScopedVariables('global'), chat: getScopedVariables('chat', variableContext), message: Object.keys(scopedMessage).length ? scopedMessage : swipeMessage ?? {},
            character: getScopedVariables('character', variableContext), preset: getScopedVariables('preset', variableContext) };
    };
    let merged: ReturnType<typeof resolveMergedVariables> | undefined, globals: ReturnType<typeof getScopedVariables> | undefined, scoped: ReturnType<typeof scopes> | undefined;
    let usedMacro = false;
    const macroContext = {
        onRenderMacro: () => { usedMacro = true; onRenderMacro?.(); },
        userName: state.userName,
        charName: card.name,
        get variables() { return merged ??= resolveMergedVariables(variableContext); },
        get globalVariables() { return globals ??= getScopedVariables('global'); },
        get variableScopes() { return scoped ??= scopes(); },
        variableContext,
    };
    const macroExpanded = node.content.split(/(<%[\s\S]*?%>)/g).map(part => part.startsWith('<%') ? part : evaluateMacros(part, macroContext)).join('');
    const formatted = applyRegexScripts(macroExpanded, cache.rules, {
        stage: 'render', role: node.role, depth, macroContext,
    });
    // This signal also covers macros reached through regex patterns, trims and replacements.
    // EJS and stream previews are handled separately by the display pipeline.
    const characters = node.content.length + formatted.length;
    if (!usedMacro && Number.isFinite(depthBand) && characters <= formatCharacterLimit) {
        while (cache.rows.size >= 2048 || cache.characters + characters > formatCharacterLimit) {
            const first = cache.rows.keys().next().value!;
            const row = cache.rows.get(first)!;
            cache.rows.delete(first);
            cache.characters -= row.content.length + row.formatted.length;
        }
        cache.rows.set(node.id, { content: node.content, role: node.role, depthBand, formatted });
        cache.characters += characters;
    }
    return formatted;
}
