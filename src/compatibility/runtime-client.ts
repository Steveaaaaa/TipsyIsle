import { showNotification } from '../store/notification-store';
import { compatibilityOrigin } from '../core/native-runtime';
import { compatibilityDiagnosticStates, diagnosticLabel, diagnosticOperation, recordDiagnostic } from '../core/diagnostics';
import { packSessionAssetText, packSessionMessages, sessionResources, sessionSnapshot, type SessionResources } from './session-resources';
import type { CompatibilityHost, CompatibilityLoadReport, CompatibilityScriptButton, CompatSnapshot, CompatSnapshotDelta, CompatibilityDeltaTiming, CompatibilityPromptDispatchTiming, CompatibilitySnapshotTiming, RuntimeResult } from './contracts';
import { initialTemplateHistory, templateAssetFields, templateAssetGroups, templateHistoryDelta, type TemplateAssets, type TemplateHistory, type TemplateHistoryDelta } from './template-transport';
import type { AssemblePromptInput } from '../pipeline/prompt-assembler';
import { compatibilityComposer } from './composer-bridge';
import { setStoryRuntimeLoading, noteSyncInteraction } from '../core/sync/activity';
import { mutatesStory, runBranchOperation } from '../store/branch-runtime';
import { isReadingBookmark, readReadingBookmark, writeReadingBookmark } from '../shell/reading-bookmark';
import { baibaiBundleIds } from './baibai-route';

let host: CompatibilityHost | undefined;
/** Expected cancellation when the UI replaces a chat's connection. */
export class CompatibilityConnectionChangedError extends Error {}
interface RuntimeEndpoint {
    lifetime: AbortController;
    session: string; window: Window; token: string; branchEpoch: number;
    startupComplete?: boolean;
    transport: Promise<void>; resolveTransport(): void; rejectTransport(error: Error): void;
    ready: Promise<void>; resolveReady?: () => void; rejectReady(error: Error): void;
    templateAssets?: TemplateAssets;
    templateHistory?: TemplateHistory;
    dispose?: () => void;
    removeListeners?: () => void;
    opening?: { id: string | null; bundles: string[]; committed?: boolean; committing?: boolean; write?: Promise<unknown>; timer: ReturnType<typeof setTimeout> };
    createdBundle?: { routeId: string; hash: string };
    switching?: boolean;
    snapshotTimings?: Map<number, CompatibilitySnapshotTiming>;
    promptCommit?: { requestId: string; branchEpoch: number };
    finalReply?: { id: string; branchEpoch: number; startedAt: number; painted: Promise<void>; release(): void };
    requestPort?: MessagePort;
}
let endpoint: RuntimeEndpoint | undefined;
const emptyScriptButtons: CompatibilityScriptButton[] = [];
let scriptButtons = emptyScriptButtons;
const scriptButtonSubscribers = new Set<() => void>();
export const getCompatibilityScriptButtons = () => scriptButtons;
const extensionMenuSubscribers = new Set<() => void>();
let extensionMenuButtons = emptyScriptButtons;
let illustrationAvailable = false;
export const getCompatibilityExtensionMenu = () => extensionMenuButtons;
export const getCompatibilityIllustrationAvailable = () => illustrationAvailable;
export function subscribeCompatibilityExtensionMenu(subscriber: () => void) {
    extensionMenuSubscribers.add(subscriber);
    return () => { extensionMenuSubscribers.delete(subscriber); };
}
function publishExtensionMenu(buttons: CompatibilityScriptButton[], hasIllustration = false) {
    if (illustrationAvailable === hasIllustration && buttons.length === extensionMenuButtons.length && buttons.every((item, index) => item.id === extensionMenuButtons[index].id && item.name === extensionMenuButtons[index].name)) return;
    illustrationAvailable = hasIllustration;
    extensionMenuButtons = buttons;
    extensionMenuSubscribers.forEach(subscriber => subscriber());
}
export function subscribeCompatibilityScriptButtons(subscriber: () => void) {
    scriptButtonSubscribers.add(subscriber);
    return () => { scriptButtonSubscribers.delete(subscriber); };
}
function publishScriptButtons(buttons: CompatibilityScriptButton[]) {
    if (buttons.length === scriptButtons.length && buttons.every((button, index) => button.id === scriptButtons[index].id && button.name === scriptButtons[index].name)) return;
    scriptButtons = buttons;
    scriptButtonSubscribers.forEach(subscriber => subscriber());
}
export function compatibilityStoryReady(session: string): boolean { return endpoint?.session === session && endpoint.startupComplete === true && !endpoint.opening && !endpoint.switching; }
function currentBranchEpoch(): number { return host?.branchEpoch?.() ?? host?.snapshot().branchEpoch ?? 0; }
export function requireCompatibilityRouteReady() {
    if (endpoint && (!endpoint.startupComplete || endpoint.opening || endpoint.switching || endpoint.session !== host?.session() || endpoint.branchEpoch !== currentBranchEpoch())) {
        throw new Error('剧情路线正在载入，请稍后再生成');
    }
}
const connections = new Set<{ session: string; resolve(value: RuntimeEndpoint): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
let sequence = 0;
const pending = new Map<number, { resolve(value: RuntimeResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; progress?(): void }>();
let lastSnapshot: CompatSnapshot | undefined;
const documentResources = new WeakMap<Window, { documentId: string; resources: SessionResources }>();
const messageOrders = new WeakMap<CompatSnapshot['messages'], string[]>();
function deltaSnapshot(forceVariables = false, next = host!.snapshot()): CompatSnapshotDelta {
    const previous = lastSnapshot;
    lastSnapshot = next;
    let order: string[] | undefined;
    const stableOrder = previous && previous.session === next.session && previous.branchEpoch === next.branchEpoch
        && (previous.messages === next.messages || previous.messages.length === next.messages.length
            && next.messages.every((row, index) => row.id === previous.messages[index].id && row.floor === index));
    if (forceVariables || !stableOrder) {
        order = messageOrders.get(next.messages);
        if (!order) {
            order = next.messages.map(message => message.id);
            messageOrders.set(next.messages, order);
        }
    }
    let messages: CompatSnapshot['messages'] = [];
    if (forceVariables) messages = next.messages;
    else if (previous?.messages !== next.messages) {
        if (stableOrder) messages = next.messages.filter((message, index) => previous.messages[index] !== message);
        else {
            const previousMessages = new Set(previous?.messages);
            messages = next.messages.filter(message => !previousMessages.has(message));
        }
    }
    return { session: next.session, revision: next.revision, character: next.character, userName: next.userName,
        generating: next.generating, branchEpoch: next.branchEpoch, routeId: next.routeId, routeReplacing: next.routeReplacing,
        ...(previous?.nativeMessageMenu === next.nativeMessageMenu ? {} : { nativeMessageMenu: next.nativeMessageMenu }),
        ...(previous?.chatMetadata === next.chatMetadata ? {} : { chatMetadata: next.chatMetadata ?? null }),
        modelSettings: next.modelSettings,
        mvuExtraAnalysisActive: next.mvuExtraAnalysisActive,
        helperRenderDepth: next.helperRenderDepth,
        mvuSettings: next.mvuSettings,
        ...(previous?.extensions === next.extensions ? {} : { extensions: next.extensions }),
        ...(previous?.assembledMessages === next.assembledMessages ? {} : { assembledMessages: next.assembledMessages }),
        ...(order && { order }), messages,
        scopes: Object.fromEntries(Object.entries(next.scopes).filter(([scope, value]) => forceVariables || previous?.scopes[scope as keyof CompatSnapshot['scopes']] !== value)),
        ...(forceVariables || previous?.scriptVariables !== next.scriptVariables ? { scriptVariables: next.scriptVariables } : {}),
        ...(forceVariables || previous?.extensionVariables !== next.extensionVariables ? { extensionVariables: next.extensionVariables } : {}),
        ...(previous?.worldbookBindings === next.worldbookBindings ? {} : { worldbookBindings: next.worldbookBindings }),
        ...(previous?.worldinfoSettings === next.worldinfoSettings ? {} : { worldinfoSettings: next.worldinfoSettings }),
        ...(previous?.regexCatalog === next.regexCatalog ? {} : { regexCatalog: next.regexCatalog }),
        ...(previous?.assetCatalog === next.assetCatalog && !forceVariables ? {} : { assetCatalog: {
            ...(previous?.assetCatalog.characters === next.assetCatalog.characters ? {} : { characters: next.assetCatalog.characters }),
            ...(previous?.assetCatalog.presets === next.assetCatalog.presets ? {} : { presets: next.assetCatalog.presets }),
            ...(previous?.assetCatalog.inUsePreset === next.assetCatalog.inUsePreset ? {} : { inUsePreset: next.assetCatalog.inUsePreset }),
            ...(forceVariables || previous?.assetCatalog.inUseNativePreset !== next.assetCatalog.inUseNativePreset ? { inUseNativePreset: next.assetCatalog.inUseNativePreset } : {}),
            loadedPresetName: next.assetCatalog.loadedPresetName,
        } }),
        ...(previous?.scriptTrees === next.scriptTrees ? {} : { scriptTrees: next.scriptTrees }),
        activePersonaId: next.activePersonaId,
        proxyPresets: next.proxyPresets,
        ...(previous?.personas === next.personas ? {} : { personas: next.personas }),
        ...(previous?.worldbooks === next.worldbooks ? {} : { worldbooks: next.worldbooks }) };
}

export function installCompatibilityHost(value: CompatibilityHost): void { host = value; }
export function refreshCompatibilityGallery(storyId: string): void {
    if (endpoint) endpoint.window.postMessage({ kind: 'compat:gallery', token: endpoint.token, storyId }, compatibilityOrigin);
}
export function stopCompatibilityRuntime(): void {
    disconnect(new CompatibilityConnectionChangedError('正在清空测试内容'));
    window.dispatchEvent(new Event('tipsy-compatibility-stop'));
}
export function resetCompatibilityBranch(): void {
    disconnect(new CompatibilityConnectionChangedError('故事路线已切换，旧任务已结束'));
    window.dispatchEvent(new Event('tipsy-compatibility-reload'));
}
export function saveCompatibilityBeforeRouteChange(): Promise<RuntimeResult> | undefined {
    if (endpoint?.startupComplete && endpoint.session === host?.session() && !endpoint.opening) {
        return commandCompatibilityRuntime('saveBeforeRouteChange');
    }
}
export function connectCompatibilityFrame(win: Window, session: string): () => void {
    if (endpoint?.window === win && (endpoint.switching || endpoint.session === session)) return endpoint.dispose ?? (() => {});
    if (endpoint?.window === win && lastSnapshot?.extensions.extensions.some(extension => extension.enabled && extension.generateInterceptor === 'bbs_generateInterceptor')) {
        resetCompatibilityBranch();
        return () => {};
    }
    disconnect(new CompatibilityConnectionChangedError('兼容会话已切换'));
    setStoryRuntimeLoading(true);
    let resolveTransport!: () => void;
    let rejectTransport!: (error: Error) => void;
    const transport = new Promise<void>((resolve, reject) => { resolveTransport = resolve; rejectTransport = reject; });
    void transport.catch(() => {});
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    void ready.catch(() => {});
    const binding: RuntimeEndpoint = { lifetime: new AbortController(), window: win, session, branchEpoch: currentBranchEpoch(), token: crypto.randomUUID(), transport, resolveTransport, rejectTransport, ready, resolveReady, rejectReady };
    endpoint = binding;
    for (const connection of connections) {
        clearTimeout(connection.timer);
        if (connection.session === session) connection.resolve(binding);
        else connection.reject(new CompatibilityConnectionChangedError('等待兼容环境期间会话已切换'));
    }
    connections.clear();
    let initialized = false;
    let startupComplete = false;
    let templateStartup: Promise<unknown> = Promise.resolve();
    let startupStage = '等待兼容服务连接';
    let logStage = '等待兼容服务连接';
    const startupMilestones = new Set<string>();
    const startupDeadline = performance.now() + 120000;
    let initialTransfer: { snapshotMs: number; floorsMs: number; checked: number; refreshed: number; reusedFormatting: number; packMs: number; sendMs: number;
        sendEnd: number; messages: number; resources: number; receivedAt?: number } | undefined;
    const logStartup = diagnosticOperation('兼容', '初始化作者运行环境');
    const stageTimes = new Map<string, number>();
    let stageStart = performance.now();
    const recordStage = (next?: string) => {
        if (next === logStage) return;
        const now = performance.now();
        stageTimes.set(logStage, (stageTimes.get(logStage) ?? 0) + now - stageStart);
        stageStart = now;
        if (next) logStage = next;
    };
    const stageDetail = () => {
        recordStage();
        return [...stageTimes].map(([name, ms]) => `${name} ${Math.round(ms)} ms`).join('；');
    };
    const reportStartupTimeout = () => {
        if (startupComplete || endpoint !== binding) return;
        const message = `角色初始化未完成：${startupStage}`;
        const error = new Error(message);
        binding.rejectTransport(error); binding.rejectReady(error);
        if (endpoint === binding) {
            logStartup('失败', { stage: logStage, code: 'TIMEOUT', detail: stageDetail() });
            host?.diagnostic({ name: '初始化', scriptId: '', level: 'error', message });
            disconnect(error);
            window.dispatchEvent(new CustomEvent('tipsy-compatibility-fault', { detail: { session, message } }));
        }
    };
    let timer: ReturnType<typeof setTimeout>;
    const renewStartupTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(reportStartupTimeout, Math.max(0, Math.min(30000, startupDeadline - performance.now())));
    };
    const startupMilestone = (stage: string) => {
        recordStage(stage);
        if (startupMilestones.has(stage)) return;
        startupMilestones.add(stage);
        renewStartupTimer();
    };
    renewStartupTimer();
    const handle = async (data: any, fromRequestPort = false) => {
        if (endpoint !== binding) return;
        if (data?.kind === 'compat:hello') {
            if (!host || host.session() !== session || initialized) return;
            initialized = true;
            startupMilestone('准备与传递初始状态');
            // StrictMode can reconnect the listener without reloading the child document.
            const channel = typeof MessageChannel === 'undefined' ? undefined : new MessageChannel();
            if (channel) {
                binding.requestPort = channel.port1;
                channel.port1.onmessage = ({ data }) => {
                    if (data?.kind === 'compat:request') void handle(data, true);
                };
            }
            win.postMessage({ kind: 'compat:binding', token: endpoint.token }, compatibilityOrigin, channel ? [channel.port2] : []);
            const timing = { floorsMs: 0, checked: 0, refreshed: 0, reusedFormatting: 0 };
            const snapshotAt = performance.now();
            lastSnapshot = host.snapshot(timing);
            const packAt = performance.now();
            const resources = sessionResources(lastSnapshot);
            const cached = documentResources.get(win);
            const previous = cached && cached.documentId === data.documentId ? cached.resources : undefined;
            const changed = Object.fromEntries(Object.entries(resources).filter(([key, value]) => !previous || previous[key as keyof SessionResources] !== value));
            const snapshot = sessionSnapshot(lastSnapshot);
            const { rows, copies } = packSessionMessages(snapshot.messages);
            // The flat script list shares its data buckets with scriptVariables
            // and the global tree can share nodes with extensionVariables.
            const initialAssets = { assetCatalog: snapshot.assetCatalog, scriptTrees: snapshot.scriptTrees, scriptVariables: snapshot.scriptVariables,
                extensionVariables: snapshot.extensionVariables, resources: changed, scripts: host.scripts() };
            const { assets, text } = data.sessionAssetText === true ? packSessionAssetText(initialAssets) : { assets: initialAssets, text: undefined };
            const { resources: packedResources, scripts, ...snapshotAssets } = assets;
            const packet = { kind: 'compat:init', token: endpoint.token, snapshot: { ...snapshot, ...snapshotAssets, messages: rows },
                messageTextCopies: copies, resources: packedResources, scripts, assetText: text?.size ? text : undefined, readingBookmark: readReadingBookmark(session) };
            const sendAt = performance.now();
            win.postMessage(packet, compatibilityOrigin);
            binding.templateHistory = initialTemplateHistory(lastSnapshot.messages);
            const sendEnd = performance.now();
            initialTransfer = { ...timing, snapshotMs: packAt - snapshotAt, packMs: sendAt - packAt, sendMs: sendEnd - sendAt, sendEnd,
                messages: lastSnapshot.messages.length, resources: Object.keys(changed).length };
            documentResources.set(win, { documentId: data.documentId, resources });
            return;
        }
        if (data?.token !== endpoint.token) return;
        if (data.kind === 'compat:init-received') {
            if (initialTransfer) initialTransfer.receivedAt ??= performance.now();
            return;
        }
        if (data.kind === 'compat:init-applied') {
            const transfer = initialTransfer;
            if (!transfer || !Number.isFinite(data.applyMs) || data.applyMs < 0) return;
            initialTransfer = undefined;
            const ms = Math.round;
            const delivery = transfer.receivedAt === undefined ? '' : `；传递与回执等待 ${ms(transfer.receivedAt - transfer.sendEnd)} ms`;
            recordDiagnostic('兼容', '初始状态传递分解', '成功', { elapsedMs: ms(performance.now() - transfer.sendEnd + transfer.sendMs + transfer.packMs + transfer.snapshotMs),
                detail: `宿主构建快照 ${ms(transfer.snapshotMs)} ms（楼层 ${ms(transfer.floorsMs)} ms，检查 ${transfer.checked} 楼次、重建 ${transfer.refreshed} 条楼层记录，其中复用正文格式 ${transfer.reusedFormatting} 楼次）；整理初始消息 ${ms(transfer.packMs)} ms；发送初始消息 ${ms(transfer.sendMs)} ms${delivery}；兼容页${data.deferred ? '入队' : '应用初始状态'} ${ms(data.applyMs)} ms；发送 ${transfer.messages} 条楼层记录、${transfer.resources} 个资料组` });
            return;
        }
        if (data.kind === 'compat:reading-bookmark') {
            if (data.session === binding.session && host?.session() === binding.session && isReadingBookmark(data.bookmark)
                && Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe')).some(frame => frame.contentWindow === win && frame.clientHeight > 0 && frame.clientWidth > 0)) writeReadingBookmark(binding.session, data.bookmark);
            return;
        }
        if (data.kind === 'compat:script-buttons') {
            if (data.session === binding.session && host?.session() === binding.session && Array.isArray(data.buttons)) {
                publishScriptButtons(data.buttons.filter(button => typeof button?.id === 'string' && typeof button?.name === 'string'));
            }
            return;
        }
        if (data.kind === 'compat:extension-menu') {
            if (data.session === binding.session && host?.session() === binding.session && Array.isArray(data.buttons)) {
                publishExtensionMenu(data.buttons.filter(button => typeof button?.id === 'string' && typeof button?.name === 'string'), data.illustrationAvailable === true);
            }
            return;
        }
        if (data.kind === 'compat:interaction') { noteSyncInteraction(); return; }
        if (data.kind === 'compat:startup-complete') {
            if (!startupComplete) logStartup('成功', { stage: '初始化完成', detail: stageDetail() });
            startupComplete = true; binding.startupComplete = true; clearTimeout(timer);
            setStoryRuntimeLoading(false);
            window.dispatchEvent(new CustomEvent('tipsy-compatibility-ready', { detail: session }));
            return;
        }
        if (data.kind === 'compat:fault') {
            if (!startupComplete) logStartup('失败', { stage: logStage, code: 'INITIALIZATION_ERROR', detail: stageDetail() });
            else recordDiagnostic('兼容', '作者运行环境', '失败', { stage: '运行中', code: 'RUNTIME_FAULT' });
            setStoryRuntimeLoading(false);
            const error = new Error(String(data.message ?? '作者运行环境已失效'));
            clearTimeout(timer); disconnect(error);
            window.dispatchEvent(new CustomEvent('tipsy-compatibility-fault', { detail: { session: binding.session, message: error.message } }));
            return;
        }
        if (data.kind === 'compat:bound') {
            startupMilestone('加载角色资源与脚本');
            startupStage = '读取角色状态'; binding.resolveTransport();
            win.postMessage({ kind: 'compat:composer', token: binding.token, text: compatibilityComposer() }, compatibilityOrigin);
            return;
        }
        if (data.kind === 'compat:stage') {
            if (startupComplete) return;
            startupStage = String(data.stage);
            if (['读取角色状态', '加载扩展', '作者脚本入口已完成', '初始化 MVU 变量', '生成角色消息界面', '确认故事状态已保存'].includes(startupStage)) startupMilestone(startupStage);
            else if (startupStage.startsWith('加载作者脚本：')) startupMilestone('加载作者脚本');
            else if (startupStage.startsWith('等待角色页面载入：')) startupMilestone('等待作者互动界面');
            else if (startupStage.startsWith('准备故事事件：')) startupMilestone('触发故事启动事件');
            else if (startupStage === '等待宿主接口：runtime.startup') startupMilestone('等待模板就绪');
            else if (startupStage === '等待宿主接口：story.seal') startupMilestone('封存并确认保存');
            window.dispatchEvent(new CustomEvent('tipsy-compatibility-stage', { detail: { session, stage: startupStage } }));
            return;
        }
        if (data.kind === 'compat:progress') {
            // Script catalogs also refresh after startup. Their progress must
            // never re-arm the completed session's initialization deadline.
            if (startupComplete) return;
            renewStartupTimer();
            return;
        }
        if (data.kind === 'compat:ready') {
            binding.resolveTransport();
            const firstReady = binding.resolveReady; binding.resolveReady = undefined;
            firstReady?.();
            if (firstReady) {
                templateStartup = Promise.resolve(host?.request('runtime.ready', { startupPass: 'prewarm' }, binding.lifetime.signal));
                void templateStartup.catch(() => {});
            }
            return;
        }
        if (data.kind === 'compat:notice') {
            const kind = ['success', 'warning', 'error'].includes(data.level) ? data.level as 'success' | 'warning' | 'error' : 'info';
            showNotification(String(data.message), { kind, id: `compat:${binding.session}:${String(data.message)}` }); return;
        }
        if (data.kind === 'compat:load-report') {
            const row = data.report as CompatibilityLoadReport | undefined;
            if (!row || (row.type !== 'extension' && row.type !== 'script') || typeof row.id !== 'string') return;
            const observed = compatibilityDiagnosticStates[row.type];
            if (row.state === 'removed') { observed.delete(row.id); return; }
            if (row.state !== 'ready' && row.state !== 'failed') return;
            observed.set(row.id, row.state);
            if (row.state === 'failed') recordDiagnostic('兼容', row.type === 'extension' ? '酒馆扩展' : '作者脚本', '失败', {
                stage: row.stage === 'runtime' ? '运行中' : '初始化',
                code: ['DEPENDENCY_MISSING', 'UNSUPPORTED_MODULE', 'CATALOG_ERROR', 'LOAD_ERROR', 'TIMEOUT', 'RUNTIME_ERROR'].includes(row.code ?? '') ? row.code : 'ERROR',
                component: diagnosticLabel(typeof row.name === 'string' && row.name ? row.name : row.id),
                componentVersion: typeof row.version === 'string' ? diagnosticLabel(row.version) : undefined,
            });
            return;
        }
        if (data.kind === 'compat:runtime-error') {
            recordDiagnostic('兼容', data.area === 'author' ? '作者互动界面' : '作者运行环境', '失败', { stage: '运行中',
                code: data.code === 'INVALID_ARRAY_LENGTH' ? 'INVALID_ARRAY_LENGTH' : 'RUNTIME_ERROR' });
            return;
        }
        if (data.kind === 'compat:snapshot-timing') {
            const timing = binding.snapshotTimings?.get(data.revision);
            if (!timing || typeof data.deferred !== 'boolean' || !Number.isFinite(data.applyMs) || data.applyMs < 0) return;
            binding.snapshotTimings!.delete(data.revision);
            recordSnapshotTiming(timing, data.applyMs, data.deferred);
            return;
        }
        if (data.kind === 'compat:diagnostic') { host?.diagnostic(data.diagnostic); return; }
        if (data.kind === 'compat:settle-start') { pending.get(data.id)?.progress?.(); return; }
        if (data.kind === 'compat:final-reply-render') {
            const reply = binding.finalReply;
            if (!reply || reply.branchEpoch !== binding.branchEpoch || data.messageId !== reply.id ||
                ![data.mountMs, data.readyMs, data.frames].every(value => Number.isFinite(value) && value >= 0) || data.readyMs < data.mountMs) return;
            binding.finalReply = undefined;
            reply.release();
            const parts = [`兼容页收到流式结束到正式楼层挂载 ${Math.round(data.mountMs)} ms；挂载到首次显示 ${Math.round(data.readyMs - data.mountMs)} ms；${data.frames} 个互动页`];
            if (Number.isInteger(data.created) && Number.isInteger(data.removed)) parts.push(`收尾期间本楼创建 ${data.created} 个、移除 ${data.removed} 个`);
            if (Array.isArray(data.frameTimings)) data.frameTimings.slice(0, 12).forEach((row, index) => {
                if (!row || ![row.startMs, row.loadMs, row.revealMs, row.domMs, row.resourcesMs, row.vueMs, row.vueBytes].every(Number.isFinite)) return;
                const navigation = row.domMs < 0 ? '' : `，导航到 DOM 就绪 ${row.domMs} ms、DOM 就绪到 load ${row.resourcesMs} ms`;
                const vue = row.vueMs < 0 ? '' : `，Vue 资源 ${row.vueMs} ms/${row.vueBytes} 字节`;
                const images = Number.isInteger(row.externalImages) && row.externalImages > 0 && Number.isFinite(row.lastImageEndMs)
                    ? `，load 前 ${row.externalImages} 次 HTTPS 图片请求，最后一次在导航后 ${row.lastImageEndMs} ms 结束` : '';
                parts.push(`页 ${index + 1}：流结束后 ${row.startMs} ms 创建，创建到 load ${row.loadMs} ms${navigation}${vue}${images}，load 到可交互 ${row.revealMs} ms`);
            });
            recordDiagnostic('兼容', '回复显示分解', '成功', { elapsedMs: Math.round(performance.now() - reply.startedAt),
                detail: parts.join('；') }, reply.id.slice(-8));
            return;
        }
        if (data.kind === 'compat:settle-timing') {
            const metrics = data.metrics;
            if (metrics && ['elapsed', 'backup', 'copy', 'diff', 'rpc', 'save', 'calls'].every(key => Number.isFinite(metrics[key]) && metrics[key] >= 0) && metrics.elapsed >= 250) {
                const ms = (key: string) => Math.round(metrics[key]);
                if (metrics.changedUpdates > 0 && ['prepareMs', 'publishMs', 'replyMs'].every(key => Number.isFinite(metrics[key]) && metrics[key] >= 0)) {
                    recordDiagnostic('生成', '世界书实际写入', data.failed ? '失败' : '成功', { stage: data.sent ? '用户楼层' : '回复楼层', elapsedMs: ms('changedUpdateMs'), detail: `条目转换 ${ms('prepareMs')} ms；同步发布及订阅者 ${ms('publishMs')} ms；等待保存 ${ms('save')} ms；返回差异 ${ms('replyMs')} ms` });
                }
                if (metrics.changedUpdates > 0 && metrics.profiledWrites === metrics.changedUpdates && ['beforeWriteMs', 'queueMs', 'handlerMs', 'writeTailMs', 'snapshotMs'].every(key => Number.isFinite(metrics[key]) && metrics[key] >= 0)) {
                    const breakdown = ['floorsMs', 'checked', 'refreshed', 'deltaMs'].every(key => Number.isFinite(metrics[key]) && metrics[key] >= 0) ? `（其中楼层检查 ${ms('floorsMs')} ms，检查 ${ms('checked')} 楼次、重算 ${ms('refreshed')} 楼次；差量整理 ${ms('deltaMs')} ms）` : '';
                    recordDiagnostic('生成', '世界书宿主分段', data.failed ? '失败' : '成功', { stage: data.sent ? '用户楼层' : '回复楼层', elapsedMs: ms('changedUpdateMs'), detail: `进入写入前 ${ms('beforeWriteMs')} ms；排队 ${ms('queueMs')} ms；处理（含保存）${ms('handlerMs')} ms；调度与收尾 ${ms('writeTailMs')} ms；返回快照与差量 ${ms('snapshotMs')} ms${breakdown}` });
                }
                if (['cachedReads', 'cachedReadMs', 'emptyUpdates', 'emptyUpdateMs', 'changedUpdates', 'changedUpdateMs', 'hostMs'].every(key => Number.isFinite(metrics[key]) && metrics[key] >= 0)) {
                    recordDiagnostic('生成', '世界书请求分解', data.failed ? '失败' : '成功', { stage: data.sent ? '用户楼层' : '回复楼层', elapsedMs: ms('rpc'), detail: `版本命中 ${ms('cachedReads')} 次/${ms('cachedReadMs')} ms；空更新 ${ms('emptyUpdates')} 次/${ms('emptyUpdateMs')} ms；非空更新 ${ms('changedUpdates')} 次/${ms('changedUpdateMs')} ms；宿主收件至发送前 ${ms('hostMs')} ms（含保存）` });
                }
                recordDiagnostic('生成', 'MVU 结算分解', data.failed ? '失败' : '成功', { stage: data.sent ? '用户楼层' : '回复楼层', elapsedMs: ms('elapsed'), detail: `历史备份 ${ms('backup')} ms；世界书复制 ${ms('copy')} ms、比较 ${ms('diff')} ms、往返累计 ${ms('rpc')} ms（含保存 ${ms('save')} ms）；${ms('calls')} 次请求` });
            }
            return;
        }
        if (data.kind === 'compat:result') {
            const job = pending.get(data.id);
            if (!job) return;
            clearTimeout(job.timer); pending.delete(data.id);
            if (data.error) job.reject(Object.assign(new Error(data.error), { name: data.errorName ?? 'Error' })); else job.resolve(data.result ?? {});
            return;
        }
        if (data.kind !== 'compat:request' || !host || host.session() !== binding.session || binding.switching) return;
        const target = endpoint;
        const requestSession = binding.session;
        const helperBookRequest = data.method === 'worldbook.read' || data.method === 'worldbook.update';
        const reply = (fields: Record<string, unknown>) => {
            const packet = { kind: 'compat:reply', token: binding.token, id: data.id, ...fields };
            // Keep state updates on the same ordered channel as commands and snapshots.
            if (fromRequestPort && helperBookRequest && !('delta' in fields) && binding.requestPort) binding.requestPort.postMessage(packet);
            else win.postMessage(packet, compatibilityOrigin);
        };
        const bookStart = data.measureBook && helperBookRequest ? performance.now() : undefined;
        const streaming = data.method === 'extension.completion.read' || data.method === 'extension.completion.cancel';
        try {
            if (!streaming && (currentBranchEpoch() !== binding.branchEpoch || data.branchEpoch !== binding.branchEpoch)) throw new CompatibilityConnectionChangedError('操作所属故事路线已切换');
            if (data.session !== requestSession) return;
            const settleJob = pending.get(data.settleId);
            settleJob?.progress?.();
            if (endpoint !== binding) return;
            if (binding.opening && !['legacy.commitOpening', 'legacy.finishOpening', 'runtime.refresh', 'runtime.sync'].includes(data.method)) throw new Error('新会话的开场正在交接');
            if (data.method === 'legacy.newChat') {
                if (!binding.startupComplete || pending.size) throw new Error('请等待当前操作结束后再创建聊天');
                const source = host.snapshot();
                const bundles = baibaiBundleIds(source.chatMetadata);
                if (binding.createdBundle?.routeId === source.routeId) bundles.push(binding.createdBundle.hash);
                binding.switching = true;
                try { await runBranchOperation(() => host!.request(data.method, data.params ?? {})); }
                finally { binding.switching = false; }
                if (endpoint !== binding) return;
                const next = host.snapshot();
                const delta = deltaSnapshot(false, next);
                binding.session = next.session; binding.branchEpoch = next.branchEpoch ?? 0;
                binding.templateAssets = undefined;
                binding.templateHistory = undefined;
                binding.opening = { id: next.messages[0]?.id ?? null, bundles, timer: setTimeout(() => {
                    if (endpoint !== binding) return;
                    if (binding.opening?.committing) {
                        void binding.opening.write?.finally(() => { if (endpoint === binding) resetCompatibilityBranch(); }).catch(() => {});
                    } else resetCompatibilityBranch();
                }, 10000) };
                win.postMessage({ kind: 'compat:reply', token: binding.token, id: data.id, handoff: delta }, compatibilityOrigin);
                return;
            }
            const opening = data.method === 'legacy.commitOpening' ? binding.opening : undefined;
            if (data.method === 'legacy.commitOpening' && (!opening || opening.committed || opening.committing)) throw new Error('没有可替换的会话开场');
            if (data.method === 'legacy.finishOpening') {
                if (!binding.opening || binding.opening.committing) throw new Error('开场写入尚未完成');
                win.postMessage({ kind: 'compat:reply', token: binding.token, id: data.id }, compatibilityOrigin);
                setTimeout(() => { if (endpoint === binding) resetCompatibilityBranch(); }, 0);
                return;
            }
            if (data.method === 'runtime.startup') {
                await templateStartup;
                if (endpoint !== binding || host?.session() !== requestSession) return;
                if (currentBranchEpoch() !== binding.branchEpoch) throw new CompatibilityConnectionChangedError('模板初始化所属故事路线已切换');
            }
            const vectorRoute = data.method === 'extension.memoryVector' && data.params?.action === 'vec/bundle/create' ? host.snapshot().routeId : undefined;
            const call = () => host!.request(data.method === 'runtime.startup' ? 'runtime.ready' : data.method,
                opening ? { ...data.params, opening: opening.id, allowedBundles: opening.bundles }
                    : data.method === 'runtime.startup' ? { startupPass: 'confirm' } : data.params ?? {}, binding.lifetime.signal);
            if (opening) opening.committing = true;
            const writeAt = bookStart !== undefined && data.method === 'worldbook.update' && data.params?.changes?.length ? performance.now() : undefined;
            // An empty update still goes through the serialized worldbook handler
            // for option and version validation. It cannot publish a story write.
            const emptyBookUpdate = !!settleJob?.progress && data.method === 'worldbook.update' && Array.isArray(data.params?.changes) && data.params.changes.length === 0;
            const write = Promise.resolve(!emptyBookUpdate && mutatesStory(data.method) && data.method !== 'legacy.save' ? runBranchOperation(call) : call());
            if (opening) opening.write = write;
            const result = await write.finally(() => { if (opening) opening.committing = false; });
            const returnedAt = writeAt === undefined ? undefined : performance.now();
            if (opening) opening.committed = true;
            if (endpoint === target && binding.session === requestSession && !binding.switching) {
                if (settleJob && pending.get(data.settleId) === settleJob) settleJob.progress?.();
                const hash = (result as { body?: { data?: { hash?: unknown } } } | undefined)?.body?.data?.hash;
                if (vectorRoute && typeof hash === 'string') binding.createdBundle = { routeId: vectorRoute, hash };
                const projection = writeAt === undefined ? undefined : { floorsMs: 0, checked: 0, refreshed: 0 };
                const snapshot = host.snapshot(projection);
                const changed = (snapshot.branchEpoch ?? 0) !== binding.branchEpoch;
                const unchangedBookRequest = helperBookRequest && snapshot === lastSnapshot;
                const deltaAt = projection ? performance.now() : 0;
                const delta = !streaming && !changed && !unchangedBookRequest ? deltaSnapshot(data.method === 'runtime.sync', snapshot) : undefined;
                const readyAt = bookStart === undefined ? undefined : performance.now();
                const bookDispatch = writeAt === undefined || returnedAt === undefined ? undefined : { beforeWriteMs: writeAt - bookStart!, writeMs: returnedAt - writeAt, snapshotMs: readyAt! - returnedAt, ...projection, deltaMs: readyAt! - deltaAt };
                reply({ result, ...(delta && { delta }), ...(readyAt !== undefined && { bookHostMs: readyAt - bookStart! }), ...(bookDispatch && { bookDispatch }) });
                if (changed) setTimeout(() => { if (endpoint === target) resetCompatibilityBranch(); }, 0);
            }
        } catch (error) {
            if (endpoint === target && binding.session === requestSession) reply({ error: error instanceof Error ? error.message : String(error), errorName: error instanceof Error ? error.name : 'Error',
                ...(currentBranchEpoch() === binding.branchEpoch && { delta: deltaSnapshot(true) }) });
            if (data.method === 'legacy.commitOpening') setTimeout(() => { if (endpoint === binding) resetCompatibilityBranch(); }, 0);
        }
    };
    const handleWindowMessage = (event: MessageEvent) => {
        if (event.source === win && event.origin === compatibilityOrigin) void handle(event.data);
    };
    window.addEventListener('message', handleWindowMessage);
    const syncComposer = (event: Event) => {
        if (endpoint === binding) win.postMessage({ kind: 'compat:composer', token: binding.token,
            text: (event as CustomEvent<string>).detail }, compatibilityOrigin);
    };
    window.addEventListener('tipsy-composer-value', syncComposer);
    win.postMessage({ kind: 'compat:ping' }, compatibilityOrigin);
    binding.dispose = () => { if (endpoint === binding) disconnect(new CompatibilityConnectionChangedError('兼容界面已关闭')); };
    binding.removeListeners = () => { clearTimeout(timer); binding.requestPort?.close(); window.removeEventListener('message', handleWindowMessage); window.removeEventListener('tipsy-composer-value', syncComposer); };
    return binding.dispose;
}
function disconnect(error: Error) {
    endpoint?.lifetime.abort(error);
    endpoint?.finalReply?.release();
    if (endpoint?.opening) clearTimeout(endpoint.opening.timer);
    endpoint?.removeListeners?.();
    if (endpoint) void Promise.resolve(host?.request('runtime.disconnect', { session: endpoint.session })).catch(error => console.warn('兼容会话关闭失败', error));
    endpoint?.rejectTransport(error);
    endpoint?.rejectReady(error);
    endpoint = undefined; lastSnapshot = undefined;
    compatibilityDiagnosticStates.extension.clear(); compatibilityDiagnosticStates.script.clear();
    publishScriptButtons(emptyScriptButtons);
    publishExtensionMenu(emptyScriptButtons);
    for (const job of pending.values()) { clearTimeout(job.timer); job.reject(error); }
    pending.clear();
    setStoryRuntimeLoading(false);
}
function waitForConnection(session: string): Promise<RuntimeEndpoint> {
    if (endpoint?.session === session) return Promise.resolve(endpoint);
    return new Promise((resolve, reject) => {
        const connection = { session, resolve, reject, timer: setTimeout(() => {
            connections.delete(connection); reject(new Error('兼容通信通道未能建立，请重新载入角色运行环境'));
        }, 30000) };
        connections.add(connection);
    });
}
export function publishCompatibilityGenerationProgress(id: string, text: string, reasoning: string): void {
    if (endpoint) endpoint.window.postMessage({ kind: 'compat:generation-progress', token: endpoint.token, id, text, reasoning }, compatibilityOrigin);
}
export function publishNativeGenerationProgress(messageId: string, floor: number, text: string, reasoning: string, done = false): void {
    if (!endpoint) return;
    if (done) {
        endpoint.finalReply?.release();
        let release!: () => void;
        const painted = new Promise<void>(resolve => { release = resolve; });
        endpoint.finalReply = { id: messageId, branchEpoch: endpoint.branchEpoch, startedAt: performance.now(), painted, release };
    }
    endpoint.window.postMessage({ kind: 'compat:native-progress', token: endpoint.token, messageId, floor, text, reasoning, done }, compatibilityOrigin);
}
export function waitForReplyPaint(): Promise<void> | undefined {
    const reply = endpoint?.finalReply;
    if (!reply || reply.branchEpoch !== currentBranchEpoch() || document.hidden) return;
    // A hidden reader or an author iframe waiting for a remote asset must not
    // prevent automatic template maintenance from running.
    return new Promise(resolve => {
        const timeout = setTimeout(resolve, 2500);
        void reply.painted.then(() => { clearTimeout(timeout); resolve(); });
    });
}
export function createCompatibilityDeltaTiming(): CompatibilityDeltaTiming {
    return { prepareDeltaMs: 0, postMs: 0, floorsMs: 0, checked: 0, refreshed: 0, messages: 0, scopes: 0 };
}

export function observeCompatibilityPromptCommit(requestId: string): () => void {
    const target = endpoint;
    if (!target || host?.session() !== target.session) return () => {};
    const commit = { requestId: requestId.slice(0, 8), branchEpoch: target.branchEpoch };
    target.promptCommit = commit;
    return () => { if (target.promptCommit === commit) target.promptCommit = undefined; };
}

function recordDeltaCounts(timing: CompatibilityDeltaTiming, delta: CompatSnapshotDelta) {
    timing.messages = delta.messages.length;
    timing.scopes = Object.keys(delta.scopes ?? {}).length;
}

function recordSnapshotTiming(timing: CompatibilitySnapshotTiming, applyMs: number, deferred: boolean) {
    const ms = Math.round;
    recordDiagnostic('兼容', '定时快照同步', '成功', { elapsedMs: ms(timing.prepareDeltaMs + timing.postMs + applyMs),
        detail: `宿主准备差量 ${ms(timing.prepareDeltaMs)} ms（楼层 ${ms(timing.floorsMs)} ms，检查 ${timing.checked} 楼次、重算 ${timing.refreshed} 楼次）；提交消息 ${ms(timing.postMs)} ms；${deferred ? '差量入队' : '兼容页应用差量'} ${ms(applyMs)} ms；发送 ${timing.messages} 条楼层记录、${timing.scopes} 个变量作用域` }, timing.requestId);
}

export function syncCompatibilityFrame(scheduled = false): void {
    const target = endpoint;
    if (!target || target.switching || target.opening || !lastSnapshot || !host || host.session() !== target.session) return;
    const timing = scheduled ? createCompatibilityDeltaTiming() : undefined;
    const startedAt = timing ? performance.now() : 0;
    const snapshot = host.snapshot(timing);
    if ((snapshot.branchEpoch ?? 0) !== target.branchEpoch || snapshot === lastSnapshot) return;
    const delta = deltaSnapshot(false, snapshot);
    if (!timing) {
        target.window.postMessage({ kind: 'compat:snapshot', token: target.token, delta }, compatibilityOrigin);
        return;
    }
    const postAt = performance.now();
    timing.prepareDeltaMs = postAt - startedAt;
    recordDeltaCounts(timing, delta);
    const requestId = target.promptCommit?.branchEpoch === target.branchEpoch ? target.promptCommit.requestId : undefined;
    const measure = !!requestId || timing.prepareDeltaMs >= 100 || timing.messages >= 8;
    target.window.postMessage({ kind: 'compat:snapshot', token: target.token, delta, measure }, compatibilityOrigin);
    timing.postMs = performance.now() - postAt;
    if (!measure) return;
    const timings = target.snapshotTimings ??= new Map();
    if (timings.size >= 32) timings.delete(timings.keys().next().value!);
    timings.set(snapshot.revision, { ...timing, revision: snapshot.revision, requestId });
}

export async function commandCompatibilityRuntime(command: string, args: unknown[] = [], required = false, reuseTemplateAssets = false, signal?: AbortSignal, timing?: CompatibilityDeltaTiming | CompatibilityPromptDispatchTiming): Promise<RuntimeResult> {
    signal?.throwIfAborted();
    const promptDispatch = timing && 'readyMs' in timing ? timing : undefined;
    const readyAt = promptDispatch ? performance.now() : 0;
    const session = host?.session();
    if (!session || (!required && (!endpoint || endpoint.session !== session))) {
        if (required) throw new Error('角色兼容宿主尚未安装');
        return {};
    }
    const target = await waitForConnection(session);
    // Host pipeline tasks consume initialized scripts/MVU. Exported EJS APIs used
    // during startup run inside the author realm and do not pass through this gate.
    await target.transport;
    if (!['claimTemplateTask', 'finishTemplateTask'].includes(command)) await target.ready;
    if (promptDispatch) promptDispatch.readyMs = performance.now() - readyAt;
    signal?.throwIfAborted();
    if (endpoint !== target || host?.session() !== session) throw new CompatibilityConnectionChangedError('兼容会话在执行前已切换');
    const id = ++sequence;
    let abort: (() => void) | undefined;
    return new Promise<RuntimeResult>((resolve, reject) => {
        const settlement = command === 'settle';
        const deadline = performance.now() + 600000;
        const expire = () => {
            pending.delete(id);
            const error = new Error(`兼容环境执行超时：${command}`);
            error.name = 'TimeoutError';
            reject(error);
            const input = args[0] as { templatePreview?: boolean } | undefined;
            if ((settlement || command === 'assemblePrompt' && !input?.templatePreview) && endpoint === target) {
                // A resident async function cannot be safely raced and then reused:
                // it may resume later against another task's variables. Drop the
                // whole author document and require an explicit retry instead.
                disconnect(error);
                window.dispatchEvent(new CustomEvent('tipsy-compatibility-fault', { detail: { session, message: error.message } }));
            }
        };
        const timer = setTimeout(expire, command === 'saveBeforeRouteChange' ? 5000 : settlement || ['event', 'settledMessageReceived', 'beforeGeneration', 'runSPresetFinalRequest', 'extensionIllustration', 'slash', 'quickReply', 'quickReplyContext', 'scriptButton', 'prepareHelperGeneration', 'finishHelperGeneration'].includes(command) ? 600000 : 30000);
        const job = { resolve, reject, timer, progress: settlement ? () => {
            clearTimeout(job.timer);
            const remaining = deadline - performance.now();
            if (remaining <= 0) expire(); else job.timer = setTimeout(expire, Math.min(90000, remaining));
        } : undefined };
        pending.set(id, job);
        if (signal) {
            abort = () => {
                if (endpoint !== target || !pending.has(id)) return;
                disconnect(signal.reason instanceof Error ? signal.reason : new Error('结算已取消'));
                window.dispatchEvent(new CustomEvent('tipsy-compatibility-fault', { detail: { session, message: '结算已取消，重新载入后可继续。' } }));
            };
            signal.addEventListener('abort', abort, { once: true });
        }
        try {
            let templateAssets: Partial<TemplateAssets> | undefined;
            let nextAssets: TemplateAssets | undefined;
            let templateHistory: TemplateHistoryDelta | undefined;
            let nextHistory: TemplateHistory | undefined;
            const prepareAssetsAt = promptDispatch ? performance.now() : 0;
            if (command === 'assemblePrompt' && reuseTemplateAssets) {
                const input = { ...(args[0] as AssemblePromptInput) };
                templateAssets = {};
                const retained: Partial<TemplateAssets> = {};
                for (const group of templateAssetGroups) {
                    const changed = group.some(field => !target.templateAssets || target.templateAssets[field] !== input[field]);
                    for (const field of group) {
                        Object.assign(retained, { [field]: input[field] });
                        if (changed) Object.assign(templateAssets, { [field]: input[field] });
                        delete (input as Partial<TemplateAssets>)[field];
                    }
                }
                nextAssets = retained as TemplateAssets;
                const { messages, initialMessageVariables, ...body } = input;
                const transfer = templateHistoryDelta(input, target.templateHistory);
                templateHistory = transfer.history;
                nextHistory = transfer.next;
                args = [body, ...args.slice(1)];
            }
            if (promptDispatch) {
                promptDispatch.prepareAssetsMs = performance.now() - prepareAssetsAt;
                promptDispatch.assetFields = templateAssets ? Object.keys(templateAssets).length : templateAssetFields.length;
            }
            const deltaAt = timing ? performance.now() : 0;
            // Claim only reserves the lease. Its receiver never consumes a delta, so stop
            // advancing the last-sent snapshot until a command or update can apply it.
            const delta = command === 'claimTemplateTask' ? undefined : deltaSnapshot(false, host!.snapshot(timing));
            const postAt = timing ? performance.now() : 0;
            if (timing) {
                timing.prepareDeltaMs = postAt - deltaAt;
                if (delta) recordDeltaCounts(timing, delta);
            }
            target.window.postMessage({ kind: 'compat:command', token: target.token, id, command, args, templateAssets, templateHistory, delta }, compatibilityOrigin);
            if (timing) timing.postMs = performance.now() - postAt;
            if (nextAssets) target.templateAssets = nextAssets;
            if (nextHistory) target.templateHistory = nextHistory;
        }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))); }
    }).finally(() => { if (abort) signal?.removeEventListener('abort', abort); });
}
