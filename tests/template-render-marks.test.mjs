import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// The batch loop, the store and the chat path are the real modules. Only the pipeline
// worker, the persistence edge and the message formatter are replaced, so the tests can
// drive a real save switch while a template pass is in flight.
const control = { renders: [], wait: undefined, persisted: 0 };
globalThis.__tipsyControl = control;

const stubs = {
    'pipeline-worker-client': `
        export async function runPromptPipelineAsync(input) {
            const task = input.templateTask ?? {};
            const id = task.messageId ?? 'preload';
            globalThis.__tipsyControl.renders.push({ id, dryRun: !!task.dryRun });
            await globalThis.__tipsyControl.wait?.(id);
            return { templateContent: 'rendered:' + id, compatibilityWarnings: [] };
        }`,
    'render-requirements': `
        export function requiresMessageTemplates() { return true; }
        export function renderFeatures() { return { depth_limit: -1 }; }`,
    'template-lifecycle': `export function templatePreparationKey() { return 'preparation'; }`,
    'message-format': `export function formatMessageWithoutTemplate(node) { return node.content; }`,
    notice: `export function setStatusBanner() {}`,
    storage: `export async function persistWorkspaceNow() { globalThis.__tipsyControl.persisted++; }`,
};

const stubPlugin = {
    name: 'prompt-stubs',
    setup(builder) {
        builder.onResolve({ filter: /^\./ }, args => {
            if (!args.importer.replace(/\\/g, '/').endsWith('store/workspace/prompt.ts')) return null;
            const name = args.path.split('/').pop();
            return name in stubs ? { path: name, namespace: 'prompt-stub' } : null;
        });
        builder.onLoad({ filter: /.*/, namespace: 'prompt-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }));
    },
};

const bundle = await build({
    stdin: {
        contents: `export * from './src/store/workspace/prompt';
            export { workspaceStore } from './src/store/workspace/state';
            export { authorMessageRevision } from './src/store/workspace/queries';`,
        resolveDir: process.cwd(),
        loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', plugins: [stubPlugin],
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(process.cwd() + '/package.json');" },
});
const { refreshMessageTemplates, connectTemplateCommit, invalidateTemplateEnvironment, workspaceStore, authorMessageRevision } =
    await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

connectTemplateCommit(async () => {});

function node(id, floor, parentId) {
    return { id, parentId, floor, role: 'assistant', speakerName: 'x', content: `c-${id}`, swipes: [`c-${id}`], activeSwipeIndex: 0, extra: {} };
}

function chain(prefix, count) {
    return Array.from({ length: count }, (_, index) => node(`${prefix}${index}`, index, index ? `${prefix}${index - 1}` : null));
}

function openChat(chatId, messages, leafId) {
    workspaceStore.setState({ sessionKind: 'character', activeChatId: chatId, activeCharacterId: 'card-a',
        messages, activeLeafId: leafId, isGenerating: false });
}

function reset() {
    invalidateTemplateEnvironment();
    control.renders = [];
    control.wait = undefined;
    control.persisted = 0;
    openChat('chat-a', chain('a', 4), 'a3');
}

const marksOf = node => node.extra?.tipsy_template_render ?? {};

test('a save switch mid-pass archives the markers the pass already produced', async () => {
    reset();
    let started;
    const reachedSecondFloor = new Promise(resolve => { started = resolve; });
    let releaseSecondFloor;
    const gate = new Promise(resolve => { releaseSecondFloor = resolve; });
    control.wait = async id => { if (id === 'a1') { started(); await gate; } };

    const pass = refreshMessageTemplates();
    await reachedSecondFloor;

    // applyArchivedChat reads the live tree before it swaps the session away.
    const archived = { messages: workspaceStore.getState().messages };
    openChat('chat-b', chain('b', 2), 'b1');

    releaseSecondFloor();
    await pass;

    assert.deepEqual(Object.keys(marksOf(archived.messages[0])), ['0'], 'floor 0 rendered before the switch keeps its marker');
    assert.equal(typeof marksOf(archived.messages[0])['0'], 'string');
    for (const node of archived.messages.slice(1)) assert.deepEqual(marksOf(node), {}, 'floors the pass never reached stay unmarked');
    for (const node of workspaceStore.getState().messages) assert.deepEqual(marksOf(node), {}, 'the new chat must not inherit the old chat markers');
});

test('reopening a save switched away mid-pass does not re-run its templates', async () => {
    reset();
    let started;
    const reachedSecondFloor = new Promise(resolve => { started = resolve; });
    let releaseSecondFloor;
    const gate = new Promise(resolve => { releaseSecondFloor = resolve; });
    control.wait = async id => { if (id === 'a1') { started(); await gate; } };

    const pass = refreshMessageTemplates();
    await reachedSecondFloor;
    const archived = { messages: workspaceStore.getState().messages };
    openChat('chat-b', chain('b', 2), 'b1');
    releaseSecondFloor();
    await pass;

    // Reopen from the archive the switch captured, as a fresh process would.
    invalidateTemplateEnvironment();
    openChat('chat-a', archived.messages, 'a3');
    control.renders = [];
    control.wait = undefined;
    await refreshMessageTemplates();

    const floor0 = control.renders.find(render => render.id === 'a0');
    assert.ok(floor0, 'floor 0 renders again after the reopen');
    assert.equal(floor0.dryRun, true, 'a marked floor must render dry, or the templates rewrite the plot variables');
});

test('an uninterrupted pass publishes its markers once instead of once per floor', async () => {
    reset();
    let notifications = 0;
    const unsubscribe = workspaceStore.subscribe(() => { notifications++; });
    try { await refreshMessageTemplates(); } finally { unsubscribe(); }

    assert.equal(control.renders.filter(render => render.id !== 'preload').length, 4);
    assert.equal(notifications, 1, `one pass over 4 floors notified ${notifications} times`);
    assert.equal(control.persisted, 1);
});

test('marker writes keep the author revision, so the compatibility host does not reschedule', async () => {
    reset();
    const before = authorMessageRevision(workspaceStore.getState().messages);
    await refreshMessageTemplates();
    assert.notEqual(workspaceStore.getState().messages, undefined);
    assert.equal(authorMessageRevision(workspaceStore.getState().messages), before,
        'a host-internal marker must not read as an author edit');
});

test('a floor whose marker already matches is not rewritten', async () => {
    reset();
    await refreshMessageTemplates();
    const first = workspaceStore.getState().messages.map(node => marksOf(node)['0']);

    invalidateTemplateEnvironment();
    control.renders = [];
    await refreshMessageTemplates();

    assert.deepEqual(workspaceStore.getState().messages.map(node => marksOf(node)['0']), first);
    assert.ok(control.renders.every(render => render.id === 'preload' || render.dryRun), 'a second pass over unchanged floors must stay dry');
});
