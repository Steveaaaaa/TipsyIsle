import { original } from 'immer';
import { claimPromptTemplateTask, finishPromptTemplateTask, type TemplateFinishTiming } from '../../pipeline/pipeline-worker-client';
import type { SnapshotSaveTiming } from '../../core/platform-bridge';
import { scopedVariableStore, readScopedVariables, insertOrAssignScopedVariables, deleteScopedVariableKey } from '../scoped-variable-store';
import { normalizeMvuVariableMap } from '../../pipeline/mvu-data';
import { readExtensionVariables } from '../../compatibility/extension-variables';
import type { AssembledPromptResult, ChatMessageNode } from '../../types';
import type { AssemblePromptInput } from '../../pipeline/prompt-assembler';
import { enqueuePersistentOperation } from '../persistence';
import { normalizeTemplateFeatures } from '../../pipeline/template-features';
import { workspaceStore } from './state';
import { getActiveLorebooks, getCharacterWorldbooks, getActiveCharacter, getAvailableWorldbooks, getWorldbookGroups } from './library';
import { currentPreparationKey, TemplateInputChangedError } from './prompt';
import { persistWorkspace, commitWorkspaceMutation } from './storage';
import { getActiveChatMessages } from './queries';
import { captureMessageSnapshot } from './branches';
import { validateHelperVariableWrite, saveHelperVariables } from './story-variables';
import { isGenerationPreparing } from './generation';
import { createCompatibilityDeltaTiming, observeCompatibilityPromptCommit } from '../../compatibility/runtime-client';

/** Shared commit for template-requested writes; return-only Helper generations use the same scope semantics. */
export function commitPromptVariableChanges(assembled: AssembledPromptResult, expected?: AssemblePromptInput): void {
    const state = workspaceStore.getState();
    const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
    const contentTask = expected?.templateTask?.type === 'render' ? expected.templateTask : undefined;
    if (assembled.templateMessageContent !== undefined && (typeof assembled.templateMessageContent !== 'string' || !contentTask || contentTask.dryRun)) throw new Error('模板原文改写必须来自有效的首次渲染任务');
    const changedContent = assembled.templateMessageContent !== undefined && contentTask;
    if (expected) {
        if (expected.templatePreparationKey && currentPreparationKey() !== expected.templatePreparationKey) throw new TemplateInputChangedError('模板执行期间角色、预设、快捷回复或世界书已改变，请重试操作');
        if (!same(normalizeTemplateFeatures(readExtensionVariables(scopedVariableStore.getState().extension, 'EjsTemplate')), normalizeTemplateFeatures(expected.templateFeatures))) throw new TemplateInputChangedError('模板执行期间插件设置已改变，请重试操作');
        if (!same(state.templateInjections, expected.templateInjections ?? [])) throw new TemplateInputChangedError('模板执行期间注入状态已变化，请重试操作');
        if (!same(state.templateActivations, expected.templateActivations ?? [])) throw new TemplateInputChangedError('模板执行期间世界书动态激活状态已变化，请重试操作');
        const allowInPlaceGenerationContent = !expected.templateTask && isGenerationPreparing();
        const path = getActiveChatMessages(state);
        if (state.activeChatId !== expected.chatId || state.activeCharacterId !== expected.character.id || state.activePresetId !== expected.preset.id ||
            path.length !== expected.messages.length || path.some((node, index) => {
                const before = expected.messages[index];
                return node.id !== before.id || node.activeSwipeIndex !== before.activeSwipeIndex
                    || (!allowInPlaceGenerationContent && node.content !== before.content)
                    || node.role !== before.role || node.speakerName !== before.speakerName || Boolean(node.isHidden) !== Boolean(before.isHidden);
            })) throw new TemplateInputChangedError('模板执行期间角色、预设、消息或分支已改变，请重试生成');
        const activeBooks = getActiveLorebooks(state), availableBooks = getAvailableWorldbooks(state);
        const sameItems = (left: typeof activeBooks, right: typeof activeBooks) => left === right || left.length === right.length && left.every((book, index) => book === right[index]);
        if (!sameItems(activeBooks, expected.lorebooks) && !same(activeBooks, expected.lorebooks) || expected.lorebookCatalog && !(sameItems(activeBooks, availableBooks) && sameItems(expected.lorebooks, expected.lorebookCatalog)) && !sameItems(availableBooks, expected.lorebookCatalog) && !same(availableBooks, expected.lorebookCatalog) ||
            expected.characterWorldbooks && !same(getCharacterWorldbooks(getActiveCharacter(state), state), expected.characterWorldbooks) ||
            expected.worldbookGroups && !same(getWorldbookGroups(state), expected.worldbookGroups)) {
            throw new TemplateInputChangedError('模板执行期间世界书内容或绑定已改变，请重试生成');
        }
        for (const [scope, changes, before] of [['chat', assembled.variableChanges, expected.initialLocalVariables], ['global', assembled.globalVariableChanges, expected.initialGlobalVariables]] as const) {
            const current = readScopedVariables(scope, { chatId: state.activeChatId });
            if (Object.keys(changes).some(key => !same(current[key], before?.[key]))) throw new TemplateInputChangedError('模板执行期间变量已被其他操作修改，请重试生成');
        }
        for (const messageId of Object.keys(assembled.messageVariableChanges ?? {})) {
            if (!same(readScopedVariables('message', { messageId }), expected.initialMessageVariables?.[messageId] ?? {})) throw new TemplateInputChangedError('模板执行期间消息变量已被其他操作修改，请重试生成');
        }
        for (const [messageId, swipes] of Object.entries(assembled.messageSwipeVariableChanges ?? {})) {
            const current = path.find(node => node.id === messageId);
            const before = expected.messages.find(node => node.id === messageId);
            if (!current || !before) throw new TemplateInputChangedError('模板变量对应的消息分支已经改变');
            for (const swipe of Object.keys(swipes)) {
                const read = (node: ChatMessageNode) => (node.extra?.swipeVariables as Record<string, unknown> | undefined)?.[swipe] ?? {};
                if (!same(read(current), read(before))) throw new TemplateInputChangedError('模板执行期间 swipe 变量已被其他操作修改，请重试生成');
            }
        }
    }
    const activeMessages = getActiveChatMessages(state);
    const activeById = new Map(activeMessages.map(message => [message.id, message]));
    for (const [messageId, swipes] of Object.entries(assembled.messageSwipeVariableChanges ?? {})) {
        const node = activeById.get(messageId);
        if (!node || Object.keys(swipes).some(swipe => !/^\d+$/.test(swipe) || Number(swipe) >= node.swipes.length)) throw new Error('模板变量对应的消息 swipe 已不存在');
    }
    for (const [messageId, variables] of Object.entries(assembled.messageVariableChanges ?? {})) {
        const node = activeById.get(messageId);
        if (!node) throw new Error('模板变量对应的消息分支已经改变');
        validateHelperVariableWrite(variables, { type: 'message', message_id: node.floor });
    }
    const injectionsChanged = assembled.templateInjections !== undefined && !same(state.templateInjections, assembled.templateInjections);
    const activationsChanged = assembled.templateActivations !== undefined && !same(state.templateActivations, assembled.templateActivations);
    if (![assembled.variableChanges, assembled.globalVariableChanges, assembled.messageVariableChanges, assembled.messageSwipeVariableChanges, assembled.messageVariableInitializationChanges].some(changes => changes && Object.keys(changes).length) && !injectionsChanged && !activationsChanged && !changedContent) return;
    if (changedContent) {
        workspaceStore.setState(draft => { draft.messages = original(draft)!.messages.map(node => {
            if (node.id !== contentTask.messageId) return node;
            const previous = node.swipes[node.activeSwipeIndex];
            const swipes = [...node.swipes];
            swipes[node.activeSwipeIndex] = typeof previous === 'string' ? assembled.templateMessageContent! : { ...previous, content: assembled.templateMessageContent! };
            return { ...node, content: assembled.templateMessageContent!, swipes, updatedAt: Date.now(),
                extra: { ...node.extra, tipsy_template_source: { ...(node.extra?.tipsy_template_source as object ?? {}), [node.activeSwipeIndex]: node.content } } };
        }); });
    }
    if (injectionsChanged) workspaceStore.setState(draft => { draft.templateInjections = structuredClone(assembled.templateInjections!); });
    if (activationsChanged) workspaceStore.setState(draft => { draft.templateActivations = structuredClone(assembled.templateActivations!); });
    for (const scope of ['chat', 'global'] as const) {
        const changes = scope === 'chat' ? assembled.variableChanges : assembled.globalVariableChanges;
        for (const [key, value] of Object.entries(changes)) {
            if (value === undefined) deleteScopedVariableKey(key, scope, { chatId: state.activeChatId });
            else insertOrAssignScopedVariables({ [key]: value }, scope, { chatId: state.activeChatId });
        }
    }
    for (const [messageId, variables] of Object.entries(assembled.messageVariableChanges ?? {})) {
        const node = activeById.get(messageId)!;
        saveHelperVariables(variables, { type: 'message', message_id: node.floor });
    }
    for (const [messageId, swipes] of Object.entries(assembled.messageSwipeVariableChanges ?? {})) {
        workspaceStore.setState(draft => {
            const messages = original(draft)!.messages;
            const index = messages.findIndex(message => message.id === messageId);
            if (index < 0) return;
            const target = messages[index];
            const swipeVariables = { ...(target.extra?.swipeVariables as object ?? {}), ...structuredClone(normalizeMvuVariableMap(swipes).variables) };
            const next = messages.slice();
            next[index] = { ...target, extra: { ...target.extra, swipeVariables } };
            draft.messages = next;
        });
    }
    const initialized = assembled.messageVariableInitializationChanges;
    if (initialized && Object.keys(initialized).length) workspaceStore.setState(draft => {
        draft.messages = original(draft)!.messages.map(node => {
            const swipes = initialized[node.id];
            if (!swipes?.length) return node;
            return { ...node, extra: { ...node.extra, tipsy_template_variables_initialized: {
                ...(node.extra?.tipsy_template_variables_initialized as object ?? {}), ...Object.fromEntries(swipes.map(swipe => [swipe, true])),
            } } };
        });
    });
    if ((injectionsChanged || activationsChanged) && state.activeLeafId) captureMessageSnapshot(state.activeLeafId);
    persistWorkspace();
}

/** Phase totals for one prompt commit. Reporting only; the transaction itself is unchanged. */
export interface PromptCommitTiming {
    requestId: string;
    queueMs: number;
    claimMs: number;
    pendingSaveMs: number;
    validatePublishMs: number;
    snapshotSaveMs: number;
    acknowledgeMs: number;
    snapshot: SnapshotSaveTiming;
    acknowledgement: TemplateFinishTiming;
}

export function createPromptCommitTiming(requestId: string): PromptCommitTiming {
    return { requestId, queueMs: 0, claimMs: 0, pendingSaveMs: 0, validatePublishMs: 0, snapshotSaveMs: 0, acknowledgeMs: 0,
        snapshot: { prepareMs: 0, queueMs: 0, encodeMs: 0, writeMs: 0, records: 0 }, acknowledgement: createCompatibilityDeltaTiming() };
}

export async function commitPromptTask(result: AssembledPromptResult, input: AssemblePromptInput, signal?: AbortSignal, timing?: PromptCommitTiming): Promise<void> {
    const queuedAt = timing ? performance.now() : 0;
    return enqueuePersistentOperation(() => {
        if (timing) timing.queueMs += performance.now() - queuedAt;
        return commitPromptTaskNow(result, input, signal, timing);
    });
}

async function commitPromptTaskNow(result: AssembledPromptResult, input: AssemblePromptInput, signal?: AbortSignal, timing?: PromptCommitTiming): Promise<void> {
    let saved = false;
    const stopObserving = timing ? observeCompatibilityPromptCommit(timing.requestId) : undefined;
    try {
        signal?.throwIfAborted();
        const claimAt = timing ? performance.now() : 0;
        await claimPromptTemplateTask(result);
        if (timing) timing.claimMs += performance.now() - claimAt;
        signal?.throwIfAborted();
        const transaction = timing ? { pendingWaitMs: 0, publishMs: 0, saveMs: 0, snapshot: timing.snapshot } : undefined;
        await commitWorkspaceMutation(() => { signal?.throwIfAborted(); commitPromptVariableChanges(result, input); }, undefined, false, transaction);
        if (timing && transaction) {
            timing.validatePublishMs += transaction.publishMs;
            timing.pendingSaveMs += transaction.pendingWaitMs;
            timing.snapshotSaveMs += transaction.saveMs;
        }
        saved = true;
        const acknowledgeAt = timing ? performance.now() : 0;
        await finishPromptTemplateTask(result, true, timing?.acknowledgement);
        if (timing) timing.acknowledgeMs += performance.now() - acknowledgeAt;
    } catch (error) {
        // Once storage accepted the values, a lost acknowledgement must not roll
        // the author runtime back to before those values. finish is idempotent.
        await finishPromptTemplateTask(result, saved).catch(() => {});
        throw error;
    } finally {
        stopObserving?.();
    }
}
