import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { build } from 'esbuild';

async function bundle(entry) {
    const result = await build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
    return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

const { routesAt, storyRoutes, routeCountAt, storyRouteCount } = await bundle('src/store/chat-tree.ts');
const streamSource = fs.readFileSync('src/shell/VirtualChatStream.tsx', 'utf8');
const readingSource = fs.readFileSync('src/shell/ConversationReading.tsx', 'utf8');
const composerSource = fs.readFileSync('src/shell/useConversationComposer.ts', 'utf8');

function node(id, floor, parentId) {
    return { id, parentId, floor, role: 'assistant', speakerName: 'x', content: `c-${id}`, swipes: [`c-${id}`], activeSwipeIndex: 0 };
}

function chain(count) {
    return Array.from({ length: count }, (_, index) => node(`m${index}`, index, index ? `m${index - 1}` : null));
}

function rowBody() {
    const start = streamSource.indexOf('const MessageRow = memo(');
    const end = streamSource.indexOf('export function VirtualChatStream(');
    assert.ok(start > 0, 'MessageRow not found');
    assert.ok(end > start, 'VirtualChatStream not found after MessageRow');
    return streamSource.slice(start, end);
}

test('routeCount survives messages identity churn, which is why the row takes a number', () => {
    const nodes = chain(6);
    const before = routesAt(nodes, 'm3').length;

    // Every store write hands the row a new array, so passing allMessages would invalidate every memo.
    const rebuilt = chain(6);
    assert.notEqual(rebuilt, nodes);
    assert.equal(routesAt(rebuilt, 'm3').length, before);
    assert.equal(before, 1);

    // The underlying route list is cached per array identity, so the lookup itself stays cheap.
    assert.equal(routesAt(nodes, 'm3'), routesAt(nodes, 'm3'));
    assert.equal(routesAt(nodes, 'm0').length, 0);
});

test('row counts match the route picker with shared ancestry, swipes and repeated branch families', () => {
    const nodes = chain(45);
    for (let i = 2; i < 40; i += 2) {
        const base = nodes[i];
        base.swipes.push('alternate');
        nodes.push({ ...node(`fork${i}`, i + 1, base.id), branchOrigin: 'm1', parentSwipeId: `${base.id}:1` });
    }
    nodes.push(node('orphan', 1, 'removed'));
    for (const graph of [nodes, [...nodes, node('cycle', 1, 'cycle')]]) {
        assert.equal(storyRouteCount(graph), storyRoutes(graph).length);
        for (const node of graph) assert.equal(routeCountAt(graph, node.id), routesAt(graph, node.id).length, node.id);
    }
});

test('the chat row is memoized', () => {
    assert.match(streamSource, /const MessageRow = memo\(function MessageRow\(/);
});

test('the row keeps a stable ref callback instead of an inline arrow', () => {
    const body = rowBody();
    assert.match(body, /const rowRef = useCallback\(\(element: HTMLElement \| null\) => measureRow\(node\.id, element\), \[node\.id, measureRow\]\)/);
    assert.equal(/ref=\{\(/.test(body), false, 'inline ref callback reintroduced on the row');
});

test('nothing the row renders is derived from store state inside its body', () => {
    const body = rowBody();
    // A memoized row never re-runs these, so a store change would leave the row rendering stale values.
    for (const call of ['renderFormattedContent(', 'getMessageStreamPreview(', 'getMessageComponentTargets(', 'routesAt(']) {
        assert.equal(body.includes(call), false, `${call} must be computed by the parent and passed as a prop`);
    }
});

test('the parent still computes every row prop the row needs', () => {
    const parent = streamSource.slice(streamSource.indexOf('export function VirtualChatStream('));
    for (const prop of ['formatted={renderFormattedContent(node)}', 'streaming={freeChat ? undefined : getMessageStreamPreview(node)}',
        'componentTargets={getMessageComponentTargets(node)}']) {
        assert.ok(parent.includes(prop), `${prop} missing from the row call site`);
    }
});

test('the parent skips the story-route lookup for rows that cannot show the route button', () => {
    const parent = streamSource.slice(streamSource.indexOf('export function VirtualChatStream('));
    // The button only renders for `!freeChat && node.floor > 0`, so the lookup must be gated the same way.
    assert.ok(parent.includes('routeCount={freeChat || node.floor === 0 ? 0 : routeCountAt(allMessages, node.id)}'),
        'routesAt runs for free chat and for floor 0, where the route button never renders');
});

test('the growing reasoning text never reaches the stream or a row prop', () => {
    const row = rowBody();
    const stream = streamSource.slice(streamSource.indexOf('export function VirtualChatStream('));
    // Every token appends to state.streamingReasoning. A stream that subscribes to it re-renders
    // and hands each row a changed prop, which repaints every historical floor.
    assert.equal(/state\.streamingReasoning/.test(stream), false, 'the stream must not subscribe to the reasoning text');
    assert.equal(row.includes('streamingReasoning'), false, 'the row must not take a reasoning-derived prop');
    assert.equal(/streamingReasoning:\s*string/.test(streamSource), false, 'MessageRowProps must not carry the reasoning text');

    const activity = streamSource.slice(0, streamSource.indexOf('const MessageRow = memo('));
    assert.match(activity, /function ThinkingActivity\(\)[\s\S]*workspaceStore\.useStore\(state => !!state\.streamingReasoning\)/,
        'only the component that shows the activity may read the reasoning text');
});

test('ConversationReading hands VirtualChatStream stable callbacks', () => {
    for (const [name, prop] of [['getChatMessages', 'onGetChatMessages'], ['setChatMessage', 'onSetChatMessage'],
        ['getWorldbook', 'onGetWorldbook'], ['replaceWorldbook', 'onReplaceWorldbook']]) {
        assert.match(readingSource, new RegExp(`const ${name} = useCallback\\(`), `${name} must be a useCallback`);
        assert.ok(readingSource.includes(`${prop}={${name}}`), `${prop} must be bound to ${name}`);
    }
    assert.equal(/onGetChatMessages=\{\(\) =>/.test(readingSource), false, 'inline arrow reintroduced');
    assert.equal(/onSetChatMessage=\{\(/.test(readingSource), false, 'inline arrow reintroduced');
    assert.equal(/onGetWorldbook=\{\(\) =>/.test(readingSource), false, 'inline arrow reintroduced');
    assert.equal(/onReplaceWorldbook=\{\(/.test(readingSource), false, 'inline arrow reintroduced');
});

test('the composer callbacks that reach the rows are stable', () => {
    assert.match(composerSource, /const runSlashCommand = useCallback\(/);
    assert.match(composerSource, /const requestGenerate = useCallback\(/);
});
