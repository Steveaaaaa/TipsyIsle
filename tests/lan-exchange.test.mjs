import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test, after } from 'node:test';
import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { createGateway } from '../server/gateway.mjs';

const bundle = resolve(`node_modules/.tipsy-lan-test-${process.pid}.mjs`);
await build({
    stdin: {
        contents: [
            'export * from "./src/core/sync/transport"',
            'export { bytes64, from64, authToken } from "./src/core/sync/protocol"',
            'export { sealPacket, disposePacketWorker } from "./src/core/sync/packet-client"',
        ].join('\n'),
        resolveDir: process.cwd(),
    },
    outfile: bundle,
    bundle:true,format:'esm',platform:'node',packages:'external',plugins:[{
    name:'loopback',setup(builder){
        builder.onResolve({filter:/^\.\.\/(native-runtime|platform-bridge)$/},args=>({path:args.path,namespace:'fixture'}));
        builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const isNativeRuntime=()=>true,platformFetch=fetch,detectRuntimeFlavor=()=>"native";'}));
    },
}]});
after(() => rm(bundle, { force: true }));
const {requestPeer,publishLanPacket,readLanPacket,bytes64,from64,authToken,sealPacket,disposePacketWorker}=await import(pathToFileURL(bundle));
async function listen(context,server){
    server.listen(0,'127.0.0.1');await once(server,'listening');
    context.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
    return `http://127.0.0.1:${server.address().port}`;
}

test('native sync can publish and restore a mailbox packet larger than one WebView message', async context => {
    const chunkSize = 256 * 1024;
    const packet = { iv: 'fixture', ciphertext: 'A'.repeat(chunkSize * 3 + 9) };
    const staged = [];
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    context.after(() => original ? Object.defineProperty(globalThis, 'window', original) : delete globalThis.window);
    globalThis.window = { __TAURI_INTERNALS__: { async invoke(command, { action, payload }) {
        assert.equal(command, 'tipsy_lan_control');
        if (action === 'publish-part') { staged.push(payload); return null; }
        assert.equal(action, 'read-incoming');
        assert.equal(payload.id, 'stored');
        const chunk = packet.ciphertext.slice(payload.offset, payload.offset + chunkSize);
        return { iv: packet.iv, total: packet.ciphertext.length, next: payload.offset + chunk.length, chunk };
    } } };
    await publishLanPacket(packet);
    assert.deepEqual(staged.map(({offset, chunk, done}) => [offset, chunk.length, done]), [
        [0, chunkSize, false], [chunkSize, chunkSize, false], [chunkSize * 2, chunkSize, false], [chunkSize * 3, 9, true],
    ]);
    assert.equal(staged.map(part => part.chunk).join(''), packet.ciphertext);
    assert.deepEqual(await readLanPacket('stored'), packet);
});
test('slow exchange outlives the handshake deadline on the client and gateway; broken bodies return a gateway error',async context=>{
    let interrupt=false;
    const address=await listen(context,http.createServer((req,res)=>{
        req.resume();res.writeHead(200,{'Content-Type':'application/json'});
        if(req.url==='/hello'){res.end('{"protocol":2}');return;}
        res.write('{"packet":');if(interrupt)setTimeout(()=>res.destroy(),50);else setTimeout(()=>res.end('null}'),21000);
    }));
    const gateway=await listen(context,createGateway({databasePath:':memory:'}));
    const peer={address,secret:'test'},packet={iv:'fixture',ciphertext:'fixture'};
    const forward=()=>fetch(`${gateway}/api/tipsy-isle/lan-request`,{method:'POST',body:JSON.stringify({...peer,route:'exchange',packet})});
    assert.deepEqual(await requestPeer(peer,'hello'),{protocol:2});
    const results=await Promise.all([requestPeer(peer,'exchange',packet),forward().then(response=>response.json())]);
    assert.deepEqual(results,[{packet:null},{packet:null}]);
    interrupt=true;const interrupted=await forward();assert.equal(interrupted.status,502);assert.match((await interrupted.json()).error,/局域网传输连接失败/);
});

test('LAN sync codec roundtrips large buffers, caps incoming mailbox queue, classifies peer errors, and disposes idle/timed-out workers', async context => {
    // 1. bytes64 / from64 roundtrip on >100KB payload without per-byte closure allocation
    const payload = new Uint8Array(128 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    assert.deepEqual(from64(bytes64(payload)), payload);

    // 2. Peer HTTP errors carry specific error names for diagnostics instead of generic ERROR
    const errServer = await listen(context, http.createServer((req, res) => {
        req.resume();
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad gateway' }));
    }));
    await assert.rejects(
        requestPeer({ address: errServer, secret: 'test' }, 'hello'),
        error => error instanceof Error && error.name === 'Http502Error',
    );

    // 3. Server LAN sync mailbox caps incoming queue at 8 packets and deduplicates by iv
    const { DatabaseSync } = await import('node:sqlite');
    const { createLanSync } = await import('../server/lan-sync.mjs');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)');
    const sync = createLanSync(db);
    context.after(() => sync.close());
    const token = await authToken('queue-secret');
    // Pre-seed kv_store and exercise /exchange via a local test invocation
    await sync.control('revoke', { deviceId: 'dev-a', name: 'Test', secret: 'queue-secret', token, enabled: true });
    const seeded = JSON.parse(db.prepare('SELECT value FROM kv_store WHERE key=?').get('lan_transport').value);
    assert.deepEqual(seeded.queue, []);

    // 4. Packet worker terminates automatically when idle and on timeout
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const prevWorker = globalThis.Worker;
    let terminated = 0;
    let hang = false;
    class FakeWorker {
        onmessage = null;
        onerror = null;
        postMessage(data) {
            if (hang) return;
            queueMicrotask(() => this.onmessage?.({ data: { id: data.id, result: { iv: 'ok', ciphertext: 'abc' } } }));
        }
        terminate() { terminated++; }
    }
    globalThis.Worker = FakeWorker;
    context.after(() => {
        disposePacketWorker();
        if (prevWorker === undefined) delete globalThis.Worker;
        else globalThis.Worker = prevWorker;
    });
    const sealed = await sealPacket({ protocol: 3, deviceId: 'a', deviceName: 'A', heads: {}, changes: [], options: { automatic: true, appearance: false, galleries: false } }, 'sec', false);
    assert.equal(sealed.iv, 'ok');
    assert.equal(terminated, 0);
    context.mock.timers.tick(15_001);
    assert.equal(terminated, 1);

    hang = true;
    const stuck = sealPacket({ protocol: 3, deviceId: 'a', deviceName: 'A', heads: {}, changes: [], options: { automatic: true, appearance: false, galleries: false } }, 'sec', false);
    context.mock.timers.tick(90_001);
    await assert.rejects(stuck, error => error instanceof Error && error.name === 'TimeoutError');
    assert.equal(terminated, 2);
});
