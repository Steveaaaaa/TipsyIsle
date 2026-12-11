import type { CompatSnapshot } from './contracts';
import type { AssemblePromptInput } from '../pipeline/prompt-assembler';
import { compatibilityMessageExtra } from './chat-message-codec';

/** Send related fields together so structured cloning preserves their shared objects. */
export const templateAssetGroups = [
    ['character', 'characterAvatar', 'characterCatalog'],
    ['preset'],
    ['lorebooks', 'lorebookCatalog'],
] as const;
export const templateAssetFields = templateAssetGroups.flat();
export type TemplateAssets = Pick<AssemblePromptInput, typeof templateAssetFields[number]>;

type Message = AssemblePromptInput['messages'][number];
type MessageScopes = NonNullable<AssemblePromptInput['initialMessageVariables']>;
export interface TemplateHistory {
    messages: Map<string, Message>;
    variables: Map<string, MessageScopes[string]>;
}
export interface TemplateHistoryDelta {
    order: string[];
    variableIds: string[];
    messages: Message[];
    variables: MessageScopes;
}

/** The init packet already carries the active message scopes. Retain their exact
 * identities for the first template request, independently of the live chat rows. */
export function initialTemplateHistory(messages: CompatSnapshot['messages']): TemplateHistory {
    return { messages: new Map(), variables: new Map(messages.map(node => [node.id, node.variables])) };
}

export function templateHistoryDelta(input: AssemblePromptInput, previous?: TemplateHistory): { history: TemplateHistoryDelta; next: TemplateHistory } {
    const messageScopes = input.initialMessageVariables ?? {};
    const next: TemplateHistory = { messages: new Map(input.messages.map(node => [node.id, node])), variables: new Map(Object.entries(messageScopes)) };
    const messages = input.messages.filter(node => previous?.messages.get(node.id) !== node
        || previous?.variables.has(node.id) !== next.variables.has(node.id));
    const history = { order: input.messages.map(node => node.id), variableIds: Object.keys(messageScopes),
        messages: templateTaskMessages(input, messages),
        variables: Object.fromEntries([...next.variables].filter(([id, value]) => previous?.variables.get(id) !== value)) };
    return { history, next };
}

export function applyTemplateHistory(history: TemplateHistoryDelta, previous?: TemplateHistory): TemplateHistory {
    const incoming = new Map(history.messages.map(node => [node.id, node]));
    const messages = new Map(history.order.map(id => {
        const node = incoming.get(id) ?? previous?.messages.get(id);
        if (!node) throw new Error('提示词历史同步不完整');
        return [id, node];
    }));
    const variables = new Map(history.variableIds.map(id => {
        const value = Object.hasOwn(history.variables, id) ? history.variables[id] : previous?.variables.get(id);
        if (value === undefined) throw new Error('提示词消息变量同步不完整');
        return [id, value];
    }));
    return { messages, variables };
}

/** Keep the full host input for commit validation. The frame builds the active
 * swipe from the explicit message scope, falling back to its saved swipe only
 * when that scope is absent. */
export function templateTaskMessages(input: AssemblePromptInput, messages = input.messages): AssemblePromptInput['messages'] {
    return messages.map(node => {
        const extra = compatibilityMessageExtra(node.extra);
        const saved = extra?.swipeVariables as Record<number, unknown> | undefined;
        if (!saved || !Object.hasOwn(input.initialMessageVariables ?? {}, node.id) || !Object.hasOwn(saved, node.activeSwipeIndex)) return { ...node, extra };
        const { [node.activeSwipeIndex]: activeVariables, ...otherSwipes } = saved;
        return { ...node, extra: { ...extra, swipeVariables: otherSwipes } };
    });
}
