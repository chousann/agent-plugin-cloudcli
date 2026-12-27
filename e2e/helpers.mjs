// ============================================================
// 浏览器 e2e 公共设施：假 webhook + 契约服务器栈 + 浏览器 + 注册/登录
//
// 各测试文件：makeFakeWebhook({ onTurn }) 定义回合脚本（可闸门），
// startStack 起服务器与 ws，register/login 驱动真前端。
// ============================================================

import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

import { assemble } from '../index.js';
import { createCloudCliServer } from '../server.js';
import { createSessionStore } from '../sessions.js';
import { chatCompletion } from '../chat-client.js';

export const chunk = (delta, finish = null, model = 'm') => ({
    id: 'x', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
});
export const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

/** 缓存浏览器定位（env 覆写 > ms-playwright 缓存 > 系统 chromium） */
export function findChromium() {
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

export async function launchBrowser() {
    const executablePath = findChromium();
    if (!executablePath) throw new Error('未找到 chromium——先 npx playwright install chromium 或设 CLOUDCLI_E2E_CHROME');
    return chromium.launch({ headless: true, executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
}

/**
 * 假 webhook：每回合调 onTurn(n, tools)——n 从 1 计数。
 * tools = { parsed, sse, chunk, done }；done() 结束响应（[DONE]）。
 */
export function makeFakeWebhook({ onTurn } = {}) {
    const received = [];
    const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
            const parsed = JSON.parse(body);
            received.push(parsed);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.flushHeaders?.();
            sse(res, chunk({ role: 'assistant', content: '' }));
            let ended = false;
            const safeSse = (obj) => {
                if (ended || res.writableEnded || res.destroyed) return;
                res.write(`data: ${JSON.stringify(obj)}\n\n`);
            };
            const done = () => {
                if (ended || res.writableEnded || res.destroyed) return;
                ended = true;
                res.write('data: [DONE]\n\n');
                res.end();
            };
            const tools = { parsed, sse: safeSse, chunk, done };
            try {
                await (onTurn?.(received.length, tools) ?? done());
                done();
            } catch { /* 闸门 Promise 拒绝/连接早闭：尽力收口 */ }
        });
    });
    return {
        received,
        async start() { await new Promise((r) => server.listen(0, '127.0.0.1', r)); return server.address().port; },
        stop() { return new Promise((r) => server.close(r)); },
    };
}

/** 契约服务器栈（真静态前端 + ws 网关 + 假 webhook 聊天客户端）。
 * ccfg.root 锚定 tmp 根——文件树/git/终端面板与 memory 同根（panels 测试往里放工作区文件）。 */
export async function startStack({ onTurn, config = {} } = {}) {
    const webhook = makeFakeWebhook({ onTurn });
    const gwPort = await webhook.start();
    const root = await mkdtemp(join(tmpdir(), 'cc-e2e-'));
    const store = createSessionStore({ root, agent: 'master' });
    const { api, ws, runManager, attachShellGate } = await assemble({
        config: { gateway: { cloudcli: { root } }, ...config },
        sessionStore: store, metaRoot: root + '/cloudcli',
        chatClient: ({ sessionId, messages, signal, onEvent }) =>
            chatCompletion({ apiBase: `http://127.0.0.1:${gwPort}`, sessionId, messages, signal, onEvent }),
    });
    const server = createCloudCliServer({ api });
    const addr = await server.start(0);
    ws.attach(server.httpServer);
    const shell = attachShellGate ? await attachShellGate(server.httpServer) : null;
    return {
        base: `http://127.0.0.1:${addr.port}`,
        root, store, runManager, received: webhook.received,
        async stop() {
            await shell?.close?.().catch?.(() => {});
            await ws.close();
            await server.stop();
            await webhook.stop();
            await rm(root, { recursive: true, force: true });
        },
    };
}

/** 挂死看门狗：浏览器进程中途死亡会让 playwright 命令永不回归，
 *  node:test 的 timeout 掐不断挂死的 await——进程级强杀兜底。 */
export function installHangWatchdog(ms = 240_000) {
    const t = setTimeout(() => {
        console.error(`[watchdog] ${ms}ms 未完成——强杀挂死测试进程`);
        process.exit(9);
    }, ms);
    t.unref?.();
    return () => clearTimeout(t);
}

export const VIS = { state: 'visible', timeout: 20_000 };

/** 首次设置（注册）→ 工作区。返回 { page, stack } 由调用方持有 */
export async function registerAndEnterWorkspace(page, base) {
    await page.goto(base + '/');
    await page.locator('#username').waitFor(VIS);
    await page.locator('#username').fill('e2e');
    await page.locator('#password').fill('e2e-pass-123');
    await page.locator('#confirmPassword').fill('e2e-pass-123');
    await page.getByRole('button', { name: '创建账户' }).click();
    await page.getByText(/新建会话|新会话/).first().waitFor(VIS);
}

/** 登录表单（已有账户）→ 工作区 */
export async function login(page, base, { username = 'e2e', password = 'e2e-pass-123' } = {}) {
    await page.goto(base + '/');
    await page.locator('#username').waitFor(VIS);
    await page.locator('#username').fill(username);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByText(/新建会话|新会话/).first().waitFor(VIS);
}

/** 新建会话 → 返回 composer locator */
export async function newSession(page) {
    await page.getByText(/新建会话|新会话/).first().click();
    const composer = page.getByPlaceholder(/提问|输入您的消息/).first();
    await composer.waitFor(VIS);
    return composer;
}

/** 常用回合脚本件 */
export const scripts = {
    thinkingToolFinal(text = '最终答案') {
        return (n, { sse, chunk, done }) => {
            sse(chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '思考' + n }) }));
            sse(chunk({ reasoning_content: JSON.stringify({ kind: 'tool_call', toolName: 'Shell', toolArgs: { cmd: 'ls' } }) }));
            sse(chunk({ reasoning_content: JSON.stringify({ kind: 'tool_result', toolName: 'Shell', result: 'ok' }) }));
            sse(chunk({ content: text }, 'stop', 'glm-5.3'));
            sse({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'glm-5.3', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
            done();
        };
    },
};
