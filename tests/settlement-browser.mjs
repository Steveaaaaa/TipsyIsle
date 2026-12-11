import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'vite';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const bundle = await build({ configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' }, worker: { format: 'es' }, build: { write: false, target: 'es2022', minify: false, rollupOptions: { input: 'tests/fixtures/settlement-browser.ts' } } });
const files = new Map(bundle.output.map(item => ['/' + item.fileName, item.code ?? item.source]));
const frameBundle = await build({ logLevel: 'error', build: { write: false, minify: false, rollupOptions: { input: 'compat.html' } } });
const frameFiles = new Map(frameBundle.output.map(item => ['/' + item.fileName, item.code ?? item.source]));
const entry = bundle.output.find(item => item.isEntry && item.facadeModuleId?.endsWith('settlement-browser.ts')).fileName;
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge', headless: true });
try {
    const context = await browser.newContext();
    let modelCalls = 0;
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.hostname !== '127.0.0.1') return route.abort();
        if (url.pathname.startsWith('/model/')) {
            modelCalls++;
            return route.fulfill({ json: { choices: [{ index: 0, message: { role: 'assistant', content: 'Mock reply complete.' } }] } });
        }
        if (url.pathname === '/fixture-font-awesome.css') return route.fulfill({ contentType: 'text/css', body: '.fas.fa-info::before { content: "i"; }' });
        if (url.port === '5193' && url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<body><script type="module" src="/${entry}"></script>` });
        const data = (url.port === '5193' ? files : frameFiles).get(url.pathname);
        if (!data) return route.fulfill({ status: 404, body: '' });
        return route.fulfill({ contentType: ({ '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.wasm': 'application/wasm' })[path.extname(url.pathname)] || 'application/octet-stream', body: data });
    });
    const page = await context.newPage();
    page.on('pageerror', error => console.error(error.stack));
    page.on('console', msg => { if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) console.error(msg.text().slice(0, 500)); });
    await page.addInitScript(() => {
        if (window === top) {
            window.settleReads = 0;
            window.bookReads = 0;
            window.addEventListener('message', ({ data }) => {
                if (data?.kind !== 'compat:request' || data.method !== 'worldbook.read') return;
                window.bookReads++;
                if (data.settleId) window.settleReads++;
            });
        } else {
            const post = MessagePort.prototype.postMessage;
            MessagePort.prototype.postMessage = function (data, ...options) {
                if (data?.kind === 'compat:request' && data.method === 'worldbook.read') {
                    top.postMessage({ kind: data.kind, method: data.method, settleId: data.settleId }, '*');
                }
                return post.call(this, data, ...options);
            };
        }
    });
    await page.goto('http://127.0.0.1:5193/');
    const ready = () => page.waitForFunction(() => window.fixture?.ready(), null, { timeout: 45000 });
    await ready();
    console.log('Original route ready');
    const originalReader = page.frames().find(frame => frame.url().includes('5181/compat.html'));
    const readStartup = () => originalReader.evaluate(() => JSON.parse(document.body.dataset.fixtureStart));
    const startup = await readStartup();
    assert.equal(startup.floors, 101);
    assert.equal(startup.variables[0].stat_data.count, 0);
    assert.equal(startup.variables[0].stale, undefined);
    assert.deepEqual(startup.variables[1], { alternate: true });
    assert.deepEqual(startup.extras, [{ authorExtra: 'opening' }, { authorExtra: 'alternate' }]);
    await page.evaluate(() => window.fixture.reopen());
    await page.waitForFunction(() => window.fixture.reopened(), null, { timeout: 45000 });
    assert.deepEqual(await readStartup(), startup);
    await page.evaluate(() => window.fixture.restoreOriginal());
    await ready();
    assert.deepEqual(await readStartup(), startup);
    const startupDetails = await page.evaluate(() => window.fixture.state());
    assert.equal(startupDetails.archiveTimings.length, 2);
    assert.ok(startupDetails.archiveTimings.every(detail => /读取存档 \d+ ms.*构建恢复状态 \d+ ms.*确认保存 \d+ ms.*101 条消息/.test(detail)));
    assert.equal(startupDetails.transferTimings.length, 3);
    assert.deepEqual(startupDetails.templateTimings.map(entry => entry.stage), Array.from({ length: 3 }, () => ['兼容页就绪后预载', '启动事件后确认']).flat());
    assert.ok(startupDetails.templateTimings.every(entry => /预载总计 \d+ ms.*楼层模板渲染 \d+ ms；宿主同步 \d+ ms/.test(entry.detail)));
    assert.match(startupDetails.transferTimings.at(-1), /宿主构建快照 \d+ ms.*复用正文格式 101 楼次.*传递与回执等待 \d+ ms.*兼容页应用初始状态 \d+ ms.*101 条楼层记录、0 个资料组/);
    console.log('Passed: reopened archive, startup script history and alternate variables, and startup transfer timings.');
    const checkPhone = async reader => {
        assert.equal(await reader.locator('#fixture-phone').count(), 0, 'Phone must stay with its own stylesheet and event listeners');
        const phoneFrame = reader.frameLocator('iframe[id$="--test-phone"]');
        const phone = phoneFrame.locator('#fixture-phone');
        await phone.waitFor();
        assert.equal(await phone.locator('i').evaluate(icon => getComputedStyle(icon, '::before').content), '"i"');
        await phone.click();
        assert.equal(await phone.getAttribute('data-open'), 'true');
        await phone.press('Escape');
        assert.equal(await phone.getAttribute('data-open'), null);
    };
    await checkPhone(originalReader);
    const targets = await originalReader.evaluate(async () => {
        const script = document.querySelector('iframe.compat-script').contentWindow;
        const message = document.createElement('iframe');
        document.body.append(message);
        try {
            window.__compatInstall(message.contentWindow, 0, '');
            const floor = message.contentWindow;
            script.$('<style>').attr('id', 'fixture-panel-style').html('.fixture-tabs { color: red }').appendTo('head');
            script.$('<div id="fixture-mode"></div>').appendTo('body');
            const mode = script.parent.document.getElementById('fixture-mode');
            if (mode) mode.textContent = '观察模式';
            await Promise.resolve();
            script.$('<section id="fixture-workshop"><button class="fixture-tabs">切换</button></section>').appendTo('body');
            const tab = script.parent.document.getElementById('fixture-workshop')?.querySelector('.fixture-tabs');
            let clicked = false;
            script.$('#fixture-workshop .fixture-tabs').one('click', () => { clicked = true; });
            tab?.click();
            script.$(script.document.body).append('<span id="fixture-local"></span>');
            floor.$('<div id="fixture-mode">楼层内部</div>').appendTo('body');
            return { mode: mode?.textContent, clicked, style: !!document.head.querySelector('#fixture-panel-style'),
                explicitLocal: script.$('#fixture-local', script.document).length === 1 && !document.getElementById('fixture-local'),
                floorMode: floor.$('#fixture-mode').text(), floorSeesWorkshop: floor.$('#fixture-workshop').length };
        } finally {
            script.$('#fixture-panel-style, #fixture-mode, #fixture-workshop').remove();
            script.$('#fixture-local', script.document).remove();
            message.remove();
        }
    });
    assert.deepEqual(targets, { mode: '观察模式', clicked: true, style: true, explicitLocal: true, floorMode: '楼层内部', floorSeesWorkshop: 0 });
    console.log('Passed: shared role-script panels and isolated message DOM.');
    await page.evaluate(() => window.fixture.fork());
    await ready();
    console.log('Fork ready');
    const forked = await page.evaluate(() => window.fixture.state());
    assert.notEqual(forked.id, 'floor-100');
    assert.equal(forked.count, 100);
    assert.equal(forked.disabled, false);
    assert.ok(forked.startupTimings.length >= 2 && forked.startupTimings.every(detail => detail.includes('封存并确认保存') && !detail.includes('test chapter')));
    await checkPhone(page.frames().find(frame => frame.url().includes('5181/compat.html')));
    console.log('Passed: phone icons and controls on original and forked routes.');
    const transport = await page.evaluate(() => window.fixture.comparePromptTransport());
    assert.deepEqual(transport.reused.prompt, transport.before.prompt);
    assert.deepEqual(transport.warm.prompt, transport.before.prompt);
    assert.equal(transport.warm.fields, 0);
    assert.ok(transport.warm.history.cached > 0 && transport.warm.history.prepared >= 100);
    assert.equal(transport.changed.fields, 2);
    assert.deepEqual(transport.changed.prompt, transport.changedFull.prompt);
    assert.ok(transport.changed.prompt.messages.some(message => message.content.includes('updated worldbook entry')));
    console.log('Passed: full and cached prompt transport produce the same model messages, counts and variables after a worldbook edit.');
    await page.evaluate(() => { window.reply = window.fixture.send(); });
    await page.waitForFunction(() => window.fixture.state().id !== 'floor-100' && !window.fixture.state().complete);
    const reader = page.frames().find(frame => frame.url().includes('5181/compat.html'));
    await reader.locator('[mesid="42"]').evaluate(row => { window.dispatchEvent(new Event('pointerdown')); row.scrollIntoView({block:'start'}); });
    const savedKey = 'tipsy:reading-bookmark:fixture';
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.messageId === 'floor-42', savedKey);
    const view = async active => page.evaluate(active => {
        const frame = document.querySelector('iframe'); frame.style.display = active ? '' : 'none';
        frame.contentWindow.postMessage({kind:'compat:view',session:'fixture',visible:true,readingActive:active,readingBookmark:JSON.parse(localStorage.getItem('tipsy:reading-bookmark:fixture'))}, 'http://127.0.0.1:5181');
    }, active);
    await view(false);
    await reader.evaluate(() => window.scrollTo(0,0));
    await view(true);
    await reader.waitForFunction(() => Math.abs(document.querySelector('[mesid="42"]').getBoundingClientRect().top) < 3);
    await page.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({kind:'compat:reading-jump',session:'fixture',mode:'latest-bottom'},'http://127.0.0.1:5181'));
    const atLast = () => Math.abs(document.querySelector('#chat > article:last-of-type').getBoundingClientRect().bottom - innerHeight) < 3;
    await reader.waitForFunction(atLast);
    await reader.locator('[mesid="43"]').evaluate(row => row.style.minHeight = '2800px');
    await reader.waitForFunction(atLast);
    console.log('Passed: background-tab bookmark restoration and latest-floor jump during generation and after layout growth.');
    const reply = await page.evaluate(() => window.reply);
    const completed = await page.evaluate(() => window.fixture.state());
    console.log('reply', reply.slice(0, 40), completed);
    assert.match(reply, /Mock reply complete/);
    assert.equal(modelCalls, 1);
    assert.equal(completed.complete, true);
    assert.equal(completed.count, 101);
    assert.equal(completed.disabled, true);
    assert.equal(completed.oldCount, 100);
    assert.ok(completed.bookTimings.some(detail => detail.includes('空更新 82 次') && detail.includes('非空更新 4 次')));
    assert.ok(completed.writeTimings.some(detail => /排队 \d+ ms；处理（含保存）\d+ ms；调度与收尾 \d+ ms；返回快照与差量 \d+ ms（其中楼层检查 \d+ ms，检查 \d+ 楼次、重算 \d+ 楼次；差量整理 \d+ ms）/.test(detail)));
    const assemblyTiming = completed.promptTimings.find(entry => entry.action === '提示词组装分解');
    const commitTiming = completed.promptTimings.find(entry => entry.action === '提示词提交分解');
    assert.match(assemblyTiming.detail, /兼容层；组装输入 \d+ ms；向量准备 \d+ ms；宿主等待就绪 \d+ ms；整理资料 \d+ ms；准备差量 \d+ ms.*发送命令 \d+ ms（\d+ 个资料字段）；传输与未归类等待 \d+ ms；兼容页接收差量 \d+ ms；复制资料 \d+ ms.*实际执行 \d+ ms.*历史准备 \d+ 条.*预算处理 \d+ ms；全流程分词（初始化 \d+ ms，计算 \d+ ms、\d+ 次，缓存命中 \d+ 次）/);
    assert.match(commitTiming.detail, /等待事务队列 \d+ ms；领取模板事务 \d+ ms；等候已有保存 \d+ ms；校验及发布变量 \d+ ms；快照编码与保存 \d+ ms（准备 \d+ ms，存储队列 \d+ ms，编码 \d+ ms，写入阶段 \d+ ms，\d+ 条记录）；兼容层完成确认 \d+ ms（宿主准备差量 \d+ ms，楼层 \d+ ms，检查 \d+ 楼次、重算 \d+ 楼次，发送 \d+ 条楼层记录、\d+ 个变量作用域，提交消息 \d+ ms，兼容页提交 \d+ ms，应用差量 \d+ ms，其他等待与往返 \d+ ms）/);
    assert.match(assemblyTiming.operation, /^[a-f0-9]{8}$/);
    assert.equal(assemblyTiming.operation, commitTiming.operation);
    await page.waitForFunction(() => window.fixture.state().replyTimings.some(entry => entry.action === '回复显示分解'));
    const replyTimings = await page.evaluate(() => window.fixture.state().replyTimings);
    const settlement = replyTimings.find(entry => entry.action === '回复收尾分解');
    const display = replyTimings.find(entry => entry.action === '回复显示分解');
    assert.equal(settlement.operation, completed.id.slice(-8));
    assert.equal(display.operation, settlement.operation);
    assert.match(display.detail, /正式楼层挂载 \d+ ms；挂载到首次显示 \d+ ms；\d+ 个互动页/);
    assert.ok(completed.timings.some(([stage, ms]) => stage === '回复楼层' && ms >= 30000));
    await page.evaluate(() => window.fixture.original());
    await ready();
    const original = await page.evaluate(() => window.fixture.state());
    assert.equal(original.count, 100);
    assert.equal(original.disabled, false);
    await page.evaluate(() => { window.settleReads = 0; window.pendingSettle = window.fixture.settle((window.cancel = new AbortController()).signal).then(() => 'unexpected', error => error.name); });
    await page.waitForFunction(() => window.settleReads > 0, null, { timeout: 30000 });
    assert.equal(await page.evaluate(() => { window.cancel.abort(); return window.pendingSettle; }), 'AbortError');
    await page.waitForTimeout(17000);
    assert.equal((await page.evaluate(() => window.fixture.state())).disabled, false);
    await page.evaluate(() => window.fixture.mount());
    await ready();
    await page.evaluate(() => { window.bookReads = 0; window.stoppedSend = window.fixture.send('stop before model').then(() => 'completed', error => error.name); });
    await page.waitForFunction(() => window.bookReads > 0);
    assert.equal(await page.evaluate(() => { window.fixture.stop(); return window.stoppedSend; }), 'AbortError');
    await page.waitForTimeout(1500);
    assert.equal(modelCalls, 1);
    assert.equal((await page.evaluate(() => window.fixture.state())).disabled, false);
    console.log('Passed: slow settlement, branch isolation, cancellation, late write rejection.');
} finally { await browser.close(); }
