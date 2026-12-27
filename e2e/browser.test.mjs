// ============================================================
// 浏览器级 e2e（Playwright + 真前端 vendored public/）
// 运行：npm run test:e2e
//
// 覆盖链路：首次设置（注册）→ 工作区 → 新建会话 →
// gated 聊天流（中途断言：处理中指示器在场 / 思考内容渲染 /
// 工具卡独立渲染——2026-12 双修复的浏览器级回归）→
// 放行终态 → 第二回合指示器回归 → 刷新后历史重载。
// 同时哨兵：pageerror（未捕获异常 = 白屏类崩溃，trim 事故家族）。
//
// 浏览器：优先 ~/.cache/ms-playwright 缓存（executablePath 直指，
// 版本略异 CDP 兼容）；无缓存时给出 npx playwright install 提示。
// ============================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

import { assemble } from '../index.js';
import { createCloudCliServer } from '../server.js';
import { createSessionStore } from '../sessions.js';
import { chatCompletion } from '../chat-client.js';

const chunk = (delta, finish = null, model = 'm') => ({
    id: 'x', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
});
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

/** 缓存浏览器定位：chrome-linux64（新）/ chrome-linux（旧）/ env 覆写 */
function findChromium() {
    const revs = ['chromium-1260', 'chromium-1234', 'chromium-1223'];
    const dir = join(homedir(), '.cache', 'ms-playwright');
    const cands = [
        process.env.CLOUDCLI_E2E_CHROME,
        ...revs.flatMap((r) => [
            join(dir, r, 'chrome-linux64', 'chrome'),
            join(dir, r, 'chrome-linux', 'chrome'),
        ]),
        '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    ].filter(Boolean);
    return cands.find((p) => existsSync(p)) ?? null;
}

test('浏览器 e2e：注册 → 会话 → 流式回合（指示器/思考/工具卡）→ 第二回合 → 刷新重载', async () => {
    const executablePath = findChromium();
    assert.ok(executablePath, '未找到 chromium——先 npx playwright install chromium 或设 CLOUDCLI_E2E_CHROME');

    // ---- 假 webhook：turn1 = gated（思考+工具后闸住，测试中途断言再放行）----
    let script = 'turn1';
    let releaseGate;
    const gateClosed = new Promise((r) => (releaseGate = r));
    const received = [];
    const fakeWebhook = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
            received.push(JSON.parse(body));
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.flushHeaders?.();
            sse(res, chunk({ role: 'assistant', content: '' }));
            if (script === 'turn1') {
                // 建模调用时延（真实 LLM 首 chunk 数秒后到；也使 -2s 回拨不越过 user 行）
                await new Promise((r) => setTimeout(r, 2500));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '思考A' }) }));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '+B' }) }));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'tool_call', toolName: 'Shell', toolArgs: { cmd: 'ls' } }) }));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'tool_result', toolName: 'Shell', result: 'ok' }) }));
                await gateClosed;                       // 闸：中途断言窗口
                // 尾段思考与 final 同瞬上 wire——建模引擎 model-call post 语义
                // （reasoning 在调用完成后才发，段首 ≈ 正文行落盘时刻）；
                // 2.5s 建模调用 2 的工具执行 + LLM 时延
                await new Promise((r) => setTimeout(r, 2500));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '尾段思考' }) }));
                sse(res, chunk({ content: '最终答案' }, 'stop', 'glm-5.3'));
            } else {
                sse(res, chunk({ content: '第二轮答复' }, 'stop', 'glm-5.3'));
            }
            sse(res, { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'glm-5.3', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise((r) => fakeWebhook.listen(0, '127.0.0.1', r));
    const gwPort = fakeWebhook.address().port;

    // ---- 契约服务器（真静态前端 + ws 网关）----
    const root = await mkdtemp(join(tmpdir(), 'cc-browser-'));
    const store = createSessionStore({ root, agent: 'master' });
    const { api, ws, runManager } = await assemble({
        config: {}, sessionStore: store, metaRoot: root + '/cloudcli',
        chatClient: ({ sessionId, messages, signal, onEvent }) =>
            chatCompletion({ apiBase: `http://127.0.0.1:${gwPort}`, sessionId, messages, signal, onEvent }),
    });
    const server = createCloudCliServer({ api });
    const addr = await server.start(0);
    ws.attach(server.httpServer);
    const base = `http://127.0.0.1:${addr.port}`;

    const browser = await chromium.launch({
        headless: true,
        executablePath,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));

    const VIS = { state: 'visible', timeout: 20_000 };

    try {
        // ---- 1. 首次设置（needsSetup → SetupForm 注册）----
        await page.goto(base + '/');
        await page.locator('#username').waitFor(VIS);
        await page.locator('#username').fill('e2e');
        await page.locator('#password').fill('e2e-pass-123');
        await page.locator('#confirmPassword').fill('e2e-pass-123');
        await page.getByRole('button', { name: '创建账户' }).click();

        // ---- 2. 工作区 + 新建会话 ----
        await page.getByText(/新建会话|新会话/).first().waitFor(VIS);
        await page.getByText(/新建会话|新会话/).first().click();
        const composer = page.getByPlaceholder(/提问|输入您的消息/).first();
        await composer.waitFor(VIS);

        // ---- 3. gated 回合：发送后中途断言 ----
        const turnStart = new Date();
        await composer.fill('你好');
        await composer.press('Enter');

        const pane = page.locator('.chat-messages-pane');

        // 用户乐观回显（transcript 作用域；服务端不发 user 行——双显回归哨兵）
        await pane.getByText('你好', { exact: true }).first().waitFor(VIS);

        // 处理中指示器在场（起手 status 帧维持——「提示提前消失」回归）
        await page.getByText(/运行中/).first().waitFor(VIS);
        await page.getByRole('button', { name: '停止' }).first().waitFor(VIS);

        // 思考整段渲染（content 承载 + 段界单帧——「思考没有渲染/重复行」回归）
        await pane.getByText('思考A+B').first().waitFor(VIS);
        assert.equal(await pane.getByText('思考A', { exact: true }).count(), 0, '段内不产生部分行（累计重发=重复行回归）');

        // 工具卡独立渲染（tool_result 顶层 content——白屏回归）
        await page.getByText('Shell', { exact: true }).first().waitFor(VIS);

        // ---- 4. 放行 → 终态 ----
        releaseGate();
        await page.getByText('最终答案').first().waitFor(VIS);
        await page.waitForFunction(() => !document.querySelector('.chat-activity-tab'), null, { timeout: 10_000 });

        // ---- 5. 第二回合：指示器必须回来（队列衔接/新回合回归）----
        script = 'turn2';
        await composer.fill('再来一轮');
        await composer.press('Enter');
        await page.getByText(/运行中/).first().waitFor(VIS);
        await page.getByText('第二轮答复').first().waitFor(VIS);
        await page.waitForFunction(() => !document.querySelector('.chat-activity-tab'), null, { timeout: 10_000 });

        // ---- 6. 种入引擎格式 memory（截断到秒的本地时间串）→ 刷新 → 顺序断言 ----
        // 建模真实结构：历史行在场 + 引擎行时间秒级截断 + thinking 同瞬到达
        // ——正是「思考总在正文/工具卡后面」的翻序形态
        const liveSid = page.url().match(/session\/([^/?#]+)/)?.[1];
        const fmt = (d) => {
            const p = (n) => String(n).padStart(2, '0');
            return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
        };
        await mkdir(join(root, 'sessions', 'master', liveSid), { recursive: true });
        // 引擎行时刻模型：user=回合起点；中间轮/工具行=调用1完成（脚本 2.5s 时延后）
        // ；正文=调用2完成；第二轮同构
        const call1Done = fmt(new Date(turnStart.getTime() + 3000));
        const now2 = fmt(new Date());
        await writeFile(join(root, 'sessions', 'master', liveSid, 'memory.json'), JSON.stringify([
            { role: 'user', content: '你好', time: fmt(turnStart) },
            { role: 'assistant', content: '(中间轮)', time: call1Done },
            { role: 'tool', content: '[Tool Shell returned: "ok"]', time: call1Done },
            { role: 'assistant', content: '最终答案', time: now2 },
            { role: 'user', content: '再来一轮', time: now2 },
            { role: 'assistant', content: '第二轮答复', time: now2 },
        ], null, 2));
        await page.reload();
        await page.getByText('最终答案').first().waitFor(VIS);
        await page.getByText('第二轮答复').first().waitFor(VIS);
        await page.getByText('尾段思考').first().waitFor(VIS);
        assert.equal(await page.locator('.chat-messages-pane').getByText(/Thought for/).count(), 2, '重放后 thinking 两段各一行');
        // 顺序回归：你好 → 思考1 → Shell → 尾段思考 → 正文（服务端行在场的时间戳归并）
        const paneText = await page.locator('.chat-messages-pane').innerText();
        const order = ['你好', '思考A+B', 'Shell', '尾段思考', '最终答案']
            .map((s) => [s, paneText.indexOf(s)]);
        for (let i = 1; i < order.length; i++) {
            assert.ok(order[i - 1][1] >= 0 && order[i][1] > order[i - 1][1],
                `顺序应为 你好→思考1→Shell→尾段思考→正文（实际：${paneText.split('\n').filter(Boolean).slice(0, 14).join(' | ')}）`);
        }

        // ---- 6b. 种子历史会话：memory.json 投影（真引擎持久化路径）----
        await mkdir(join(root, 'sessions', 'master', 'seedhist'), { recursive: true });
        await writeFile(join(root, 'sessions', 'master', 'seedhist', 'memory.json'), JSON.stringify([
            { role: 'user', content: '查一下状态', time: new Date().toISOString() },
            { role: 'assistant', content: '(中间轮)', time: new Date().toISOString() },
            { role: 'tool', content: '[Tool Shell returned: "ok"]', time: new Date().toISOString() },
            { role: 'assistant', content: '一切正常', time: new Date().toISOString() },
        ], null, 2));
        await store.update('seedhist', { summary: '历史种子' });
        await page.goto(base + '/session/seedhist');
        const seedPane = page.locator('.chat-messages-pane');
        await seedPane.getByText('查一下状态').waitFor(VIS);
        await seedPane.getByText('Shell', { exact: true }).first().waitFor(VIS);
        await seedPane.getByText('一切正常').waitFor(VIS);
        assert.equal(await seedPane.getByText('(中间轮)').count(), 0, '中间轮 assistant 不展示');
        assert.equal(await seedPane.getByText(/Thought for/).count(), 0, '历史投影不发 thinking');

        // ---- 诊断：DOM / memory 投影 / 重放缓冲 三方对账 ----
        const sid = page.url().match(/session\/([^/?#]+)/)?.[1] ?? '(unknown)';
        const mainText = await page.evaluate(() => {
            const el = document.querySelector('main') ?? document.body;
            return el.innerText.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 60).join(' | ');
        });
        console.log('[diag] sid =', sid);
        console.log('[diag] DOM innerText =', mainText);
        console.log('[diag] prose 块数 =', await page.evaluate(() => document.querySelectorAll('.prose').length));
        const mem = await store.readMemory(sid);
        console.log('[diag] memory rows =', (mem ?? []).map((r) => `${r.role}(${String(r.content).slice(0, 30)})`));
        console.log('[diag] replay frames =', runManager.framesAfter(sid, 0).map((f) => `${f.kind}(${f.id})`));

        await page.screenshot({ path: '/tmp/cloudcli-e2e-final.png', fullPage: false });

        // ---- 7. 哨兵：全程无未捕获异常（白屏/trim 崩溃家族）----
        assert.deepEqual(pageErrors, [], `页面未捕获异常：\n${pageErrors.join('\n---\n')}`);
        assert.ok(received.length >= 2, `webhook 至少收到两回合请求（实际 ${received.length}）`);
    } finally {
        await browser.close().catch(() => {});
        await ws.close();
        await server.stop();
        await new Promise((r) => fakeWebhook.close(r));
        await rm(root, { recursive: true, force: true });
    }
}, 240_000);
