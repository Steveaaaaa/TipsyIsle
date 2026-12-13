import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createGateway } from '../server/gateway.mjs';

const {outputFiles} = await build({entryPoints:['src/core/sync/transport.ts'],bundle:true,format:'esm',platform:'node',write:false,plugins:[{
    name:'loopback',setup(builder){
        builder.onResolve({filter:/^\.\.\/(native-runtime|platform-bridge)$/},args=>({path:args.path,namespace:'fixture'}));
        builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const isNativeRuntime=()=>true,platformFetch=fetch,detectRuntimeFlavor=()=>"native";'}));
    },
}]});
const {requestPeer,publishLanPacket,readLanPacket}=await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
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
