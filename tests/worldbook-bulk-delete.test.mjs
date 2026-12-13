import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { build } from 'esbuild';
import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const bundle = resolve(`node_modules/.tipsy-wb-bulk-test-${process.pid}.mjs`);
await build({
    stdin: {
        contents: [
            'export * from "./src/store/workspace/library-actions"',
            'export * from "./src/store/workspace/library"',
            'export * from "./src/store/workspace/state"',
            'export * from "./src/core/platform-bridge"',
        ].join('\n'),
        resolveDir: process.cwd(),
    },
    outfile: bundle,
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    plugins: [{
        name: 'raw-fixtures',
        setup(builder) {
            builder.onResolve({ filter: /\?raw$/ }, args => ({ path: args.path, namespace: 'fixture' }));
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export default ""' }));
        },
    }],
});
after(() => rm(bundle, { force: true }));

const {
    deleteWorkspaceWorldbooks,
    getAvailableWorldbooks,
    workspaceStore,
    platformStorage,
} = await import(pathToFileURL(bundle));

const makeBook = (id, name) => ({
    id,
    name,
    entries: [{ uid: 1, comment: '词条1', keys: ['测试'], secondaryKeys: [], content: '内容', order: 1, position: 'before_char', disabled: false }],
});

test('deleteWorkspaceWorldbooks removes multiple worldbooks in one pass and cleans bindings cleanly', async t => {
    const before = workspaceStore.getState();
    t.after(() => workspaceStore.setState(before));

    let persistCalls = 0;
    t.mock.method(platformStorage, 'saveSnapshots', async () => { persistCalls++; });

    const orphanA = makeBook('wb_orphan_a', '遗留世界书A');
    const orphanB = makeBook('wb_orphan_b', '遗留世界书B');
    const dupCopy1 = makeBook('wb_dup_1', '同名设定');
    const dupCopy2 = makeBook('wb_dup_2', '同名设定');
    const embedded = makeBook('wb_embedded', '角色内嵌书');
    const keepBook = makeBook('wb_keep', '保留世界书');

    workspaceStore.setState({
        isGenerating: false,
        helperGenerationCount: 0,
        lorebooks: [orphanA, orphanB, dupCopy1, dupCopy2, keepBook],
        activeLorebookIds: [orphanA.id, keepBook.id],
        characters: [{
            id: 'char_1',
            name: '测试角色',
            description: '',
            personality: '',
            scenario: '',
            mesExample: '',
            extensions: { world: orphanA.name, extra_worlds: [orphanB.name, dupCopy1.name] },
            tags: [],
            primaryWorldbook: orphanA.name,
            additionalWorldbooks: [orphanB.name, dupCopy1.name, keepBook.name],
            characterBook: embedded,
            embeddedLorebook: null,
            rawData: { data: { character_book: { name: embedded.name } } },
        }],
        characterWorldbookBindings: {
            char_1: { primary: orphanA.name, additional: [orphanB.name, dupCopy1.name, keepBook.name] },
        },
        chatWorldbookBindings: { chat_1: orphanA.name, chat_2: keepBook.name },
        personas: [{ avatar_id: 'p1', name: '玩家', avatar: 'p1', description: '', lorebook: orphanB.name, connections: [], is_default: true }],
    });

    assert.equal(await deleteWorkspaceWorldbooks([]), 0);
    assert.equal(persistCalls, 0);

    const removed = await deleteWorkspaceWorldbooks([orphanA.id, orphanB.id, dupCopy1.id, embedded.id, orphanA.id, 'missing_id']);
    assert.equal(removed, 4);
    assert.equal(persistCalls, 1);

    const next = workspaceStore.getState();
    assert.deepEqual(getAvailableWorldbooks(next).map(book => book.id).sort(), [dupCopy2.id, keepBook.id].sort());
    assert.deepEqual(next.activeLorebookIds, [keepBook.id]);
    assert.equal(next.characters[0].characterBook, null);
    assert.equal(next.characters[0].primaryWorldbook, null);
    // dupCopy2 still shares '同名设定', so binding to that name must be preserved while orphanB is cleaned.
    assert.deepEqual(next.characterWorldbookBindings.char_1, { primary: null, additional: ['同名设定', keepBook.name] });
    assert.equal(next.chatWorldbookBindings.chat_1, null);
    assert.equal(next.chatWorldbookBindings.chat_2, keepBook.name);
    assert.equal(next.personas[0].lorebook, '');

    workspaceStore.setState({ isGenerating: true });
    await assert.rejects(() => deleteWorkspaceWorldbooks([keepBook.id]), /生成结束后删除世界书/);
});
