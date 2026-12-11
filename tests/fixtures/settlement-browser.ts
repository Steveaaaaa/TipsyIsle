import { installWorkspaceCompatibility } from '../../src/compatibility/workspace-host';
import { getActiveLorebooks } from '../../src/store/workspace/library';
import { compatibilityStoryReady, connectCompatibilityFrame, commandCompatibilityRuntime, createCompatibilityDeltaTiming } from '../../src/compatibility/runtime-client';
import { normalizeCharacterCard } from '../../src/pipeline/normalizer';
import { workspaceStore } from '../../src/store/workspace/state';
import { getActiveChatMessages } from '../../src/store/workspace/queries';
import { sealBranchPoint, retryStoryFrom, selectChatBranch } from '../../src/store/workspace/branches';
import { readScopedVariables, scopedVariableStore } from '../../src/store/scoped-variable-store';
import { schemaRegistryStore } from '../../src/registry/schema-registry';
import { sendUserMessageAndGenerate, stopActiveGeneration } from '../../src/store/workspace/generation';
import { diagnosticsStore } from '../../src/core/diagnostics';
import { createPromptAssemblyInput } from '../../src/store/workspace/prompt';
import { readNativeChat, restoreArchivedChat } from '../../src/store/workspace/sessions';
import { saveChatArchive } from '../../src/store/chat-archives';

const script = `eventOn(Mvu.events.VARIABLE_UPDATE_ENDED, async variables => {
    const last = getChatMessages(-1)[0];
    if (last?.role !== 'assistant') {
        if (last?.message === 'stop before model') {
            await getWorldbook('chapters');
            await new Promise(resolve => setTimeout(resolve, 1000));
            await updateWorldbookWith('chapters', entries => entries.map(entry => ({...entry, enabled:false})));
        }
        return;
    }
    await new Promise(resolve => setTimeout(resolve, 16500));
    await getWorldbook('chapters');
    await new Promise(resolve => setTimeout(resolve, 16500));
    for (let index = 0; index < 86; index++) {
        await updateWorldbookWith('chapters', entries => entries.map(entry => entry.uid === index ? {...entry, enabled:index >= 4} : entry));
    }
    variables.stat_data.count++;
});`;
const phoneScript = `
function loadFontAwesome() {
    if ($('link[href*="font-awesome"]').length) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/fixture-font-awesome.css';
    document.head.appendChild(link);
}
function initializeMobilePhone() {
    loadFontAwesome();
    $('head').append('<style id="mobile-phone-styles">#fixture-phone { position: fixed; top: 0; right: 0; }</style>');
    $('body').append('<button id="fixture-phone"><i class="fas fa-info"></i></button>');
    $(document).on('click', '#fixture-phone', function () { this.dataset.open = 'true'; });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') delete document.getElementById('fixture-phone').dataset.open;
    });
}
eventOn(tavern_events.CHAT_CHANGED, () => {
    const first = getChatMessages(0, { include_swipes: true })[0];
    parent.document.body.dataset.fixtureStart = JSON.stringify({ floors: getLastMessageId() + 1, variables: first.swipes_data, extras: first.swipes_info });
});
$(initializeMobilePhone);`;
const card = normalizeCharacterCard({ name: 'Settlement fixture', first_mes: 'Opening', character_book: { name: 'chapters', entries: Array.from({ length: 153 }, (_, index) => ({ id: index, comment: `chapter ${index}`, content: `chapter ${index}`, enabled: true, keys: [] })) }, extensions: { tavern_helper: { scripts: [
    { type: 'script', id: 'test-chapter', name: 'test chapter', enabled: true, content: script },
    { type: 'script', id: 'test-phone', name: 'test phone', enabled: true, content: phoneScript },
] } } });
const messages = Array.from({ length: 101 }, (_, floor) => ({ id: `floor-${floor}`, messageId: `floor-${floor}`, chatId: 'fixture', floor, parentId: floor ? `floor-${floor - 1}` : null, activeSwipeIndex: 0, role: floor % 2 ? 'user' as const : 'assistant' as const, speakerName: floor % 2 ? 'user' : card.name, content: `floor ${floor}`, swipes: [`floor ${floor}`], reasoning: '', createdAt: floor, updatedAt: floor }));
Object.assign(messages[0]!, { swipes: ['floor 0', 'Alternate opening'], extra: { swipeVariables: { 0: { stale: true }, 1: { alternate: true } },
    helperSwipeInfo: { 0: { authorExtra: 'opening' }, 1: { authorExtra: 'alternate' } }, swipeChatVariables: { 0: { checkpointOnly: true } } } });
workspaceStore.setState({ activeChatId: 'fixture', activeCharacterId: card.id, characters: [card], storyCharacter: card, storyWorldbooks: [card.embeddedLorebook!], messages, activeLeafId: 'floor-100' });
scopedVariableStore.setState({ message: Object.fromEntries(messages.map(node => [node.id, { stat_data: { count: node.floor }, initialized_lorebooks: { chapters: [] } }])), extension: { EjsTemplate: { enabled: false } } });
schemaRegistryStore.setState(draft => { draft.values['api.custom_url'] = 'http://127.0.0.1:5193/model'; draft.values['api.stream'] = false; });
sealBranchPoint(true);
let frame: HTMLIFrameElement;
function mount() {
    frame?.remove();
    frame = document.createElement('iframe');
    frame.src = 'http://127.0.0.1:5181/compat.html';
    frame.onload = () => connectCompatibilityFrame(frame.contentWindow!, 'fixture');
    document.body.append(frame);
}
installWorkspaceCompatibility();
window.addEventListener('tipsy-compatibility-reload', mount);
window.addEventListener('tipsy-compatibility-fault', () => frame.remove());
mount();
Object.assign(window, { fixture: {
    ready: () => compatibilityStoryReady('fixture'), fork: () => retryStoryFrom('floor-100'), original: () => selectChatBranch('floor-100'),
    send: (text = 'continue') => sendUserMessageAndGenerate(text), stop: stopActiveGeneration, mount,
    settle: (signal: AbortSignal) => commandCompatibilityRuntime('settle', ['mock reply', {stat_data:{count:100}}], true, false, signal),
    reopen: async () => {
        const initial = readNativeChat('fixture')!;
        await saveChatArchive({ ...initial, id: 'fixture-reopened' }, true);
        await restoreArchivedChat('fixture-reopened');
        connectCompatibilityFrame(frame.contentWindow!, 'fixture-reopened');
    },
    restoreOriginal: async () => {
        await restoreArchivedChat('fixture');
        connectCompatibilityFrame(frame.contentWindow!, 'fixture');
    },
    reopened: () => compatibilityStoryReady('fixture-reopened'),
    comparePromptTransport: async () => {
        const run = async (reuse: boolean) => {
            const input = createPromptAssemblyInput([], reuse ? 'share-assets' : true);
            const timing = { ...createCompatibilityDeltaTiming(), readyMs: 0, prepareAssetsMs: 0, assetFields: 0 };
            const { assembled, promptTiming } = await commandCompatibilityRuntime('assemblePrompt', [input, 'transport-check'], true, reuse, undefined, timing);
            if (!assembled?.templateTransactionId) throw new Error('Missing prompt transaction');
            const { templateTransactionId, ...prompt } = assembled;
            await commandCompatibilityRuntime('finishTemplateTask', [templateTransactionId, false], true);
            // The runtime advances this debug counter even when a transaction is rolled back.
            if (prompt.finalVariables) delete prompt.finalVariables._trace_id;
            return { prompt, fields: timing.assetFields, history: promptTiming?.history };
        };
        const before = await run(false);
        const reused = await run(true);
        const warm = await run(true);
        const original = workspaceStore.getState();
        try {
            workspaceStore.setState(draft => {
                draft.storyWorldbooks![0].entries[0].content = 'updated worldbook entry';
                draft.storyWorldbooks![0].entries[0].constant = true;
            });
            const changed = await run(true);
            const changedFull = await run(false);
            return { before, reused, warm, changed, changedFull };
        } finally { workspaceStore.setState(original); }
    },
    state: () => { const path = getActiveChatMessages(), node = path.at(-1)!;
        return { id: node.id, count: (readScopedVariables('message', { messageId: node.id }).stat_data as any)?.count, oldCount: (readScopedVariables('message', { messageId: 'floor-100' }).stat_data as any)?.count,
            complete: !node.extra?.tipsy_generation_incomplete, error: node.extra?.tipsy_generation_terminal, disabled: !!getActiveLorebooks()[0].entries[0].disabled,
            bookTimings: diagnosticsStore.getState().entries.filter(entry => entry.action === '世界书请求分解').map(entry => entry.detail),
            startupTimings: diagnosticsStore.getState().entries.filter(entry => entry.action === '初始化作者运行环境' && entry.result === '成功').map(entry => entry.detail),
            transferTimings: diagnosticsStore.getState().entries.filter(entry => entry.action === '初始状态传递分解').map(entry => entry.detail),
            templateTimings: diagnosticsStore.getState().entries.filter(entry => entry.action === '开档模板分解').map(entry => ({ stage: entry.stage, detail: entry.detail })),
            archiveTimings: diagnosticsStore.getState().entries.filter(entry => entry.action === '存档打开分解').map(entry => entry.detail),
            writeTimings: diagnosticsStore.getState().entries.filter(entry => entry.action === '世界书宿主分段').map(entry => entry.detail),
            promptTimings: diagnosticsStore.getState().entries.filter(entry => ['提示词组装分解', '提示词提交分解'].includes(entry.action)),
            replyTimings: diagnosticsStore.getState().entries.filter(entry => ['回复收尾分解', '回复显示分解'].includes(entry.action)),
            timings: diagnosticsStore.getState().entries.filter(entry => entry.action === 'MVU 结算分解').map(entry => [entry.stage, entry.elapsedMs, entry.detail]) }; },
} });
