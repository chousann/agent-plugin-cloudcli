// agent-plugin-cloudcli 单测（包根运行：npm test）
// Phase 0 面：插件 def 契约 + 静态宿主（vendored 前端）+ 信封形状。
// 契约模块（contract/）与翻译层随各 Phase 落地补测。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin from './index.js';
import { createCloudCliServer } from './server.js';

test('插件 def：default 导出 + name + inject 声明', () => {
    assert.equal(plugin.name, 'cloudcli');
    assert.deepEqual(plugin.inject, ['config', 'agentConfig']);
    assert.equal(typeof plugin.apply, 'function');
});

test('server：静态（vendored CloudCLI 前端）+ SPA 回落 + /health + 契约信封', async () => {
    const server = createCloudCliServer({});
    const addr = await server.start(0);
    const base = `http://127.0.0.1:${addr.port}`;
    try {
        const idx = await fetch(base + '/');
        assert.equal(idx.status, 200);
        assert.equal(idx.headers.get('content-type'), 'text/html; charset=utf-8');
        assert.ok((await idx.text()).includes('id="root"'), 'CloudCLI SPA 骨架在场');

        const spa = await fetch(base + '/session/whatever');
        assert.equal(spa.status, 200, '未知 GET → index.html 回落');

        const health = await fetch(base + '/health');
        assert.equal(health.status, 200);
        assert.equal((await health.json()).status, 'ok');

        const missing = await fetch(base + '/api/auth/status');
        assert.equal(missing.status, 404);
        assert.deepEqual(Object.keys(await missing.json()), ['success', 'data', 'error'], 'CloudCLI REST 信封三键');
    } finally {
        await server.stop();
    }
});

test('server：路径 traversal 拒绝（鉴权已归契约 auth 层——Phase 1 测试覆盖）', async () => {
    const server = createCloudCliServer({});
    const addr = await server.start(0);
    const base = `http://127.0.0.1:${addr.port}`;
    try {
        assert.equal((await fetch(base + '/..%2f..%2fetc%2fpasswd')).status, 404);
    } finally {
        await server.stop();
    }
});

// ---- Phase 1：契约核心（auth / providers / projects / WS） ----

import { createSessionStore } from './sessions.js';
import { assemble } from './index.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

test('auth：status → needsSetup；register → token；此后非 auth 路由须持 token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-auth-'));
    try {
        const store = createSessionStore({ root, agent: 'master' });
        const { api } = await assemble({ config: {}, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        try {
            const st0 = await (await fetch(base + '/api/auth/status')).json();
            assert.equal(st0.needsSetup, true, '裸载荷（无信封）');

            const reg = await fetch(base + '/api/auth/register', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'owner', password: 'pw' }),
            });
            assert.equal(reg.status, 201);
            const { token } = await reg.json();
            assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'JWT 三段形状（前端 storeAuthToken 的硬要求）');
            const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
            assert.equal(typeof claims.exp, 'number');
            assert.ok(claims.exp > Date.now() / 1000, '未过期');
            assert.ok(claims.exp - claims.iat >= 7 * 24 * 3600 - 5, '7 天有效期');

            const st1 = await (await fetch(base + '/api/auth/status')).json();
            assert.equal(st1.needsSetup, false);

            const me = await (await fetch(base + '/api/auth/user', { headers: { Authorization: 'Bearer ' + token } })).json();
            assert.ok(me.user?.username === 'owner', 'auth/user 裸载荷（顶层 user）');

            assert.equal((await fetch(base + '/api/projects')).status, 401, '未带 token 拒绝');
            const authed = { Authorization: `Bearer ${token}` };
            assert.equal((await fetch(base + '/api/projects', { headers: authed })).status, 200);

            const refreshed = await fetch(base + '/api/auth/refresh', { method: 'POST', headers: authed });
            const rj = await refreshed.json();
            assert.equal(refreshed.status, 200);
            assert.ok(typeof rj.token === 'string' && rj.token.split('.').length === 3, 'refresh 返回 JWT（同秒签发可与原 token 相同）');
            assert.equal((await fetch(base + '/api/projects', { headers: { Authorization: `Bearer ${rj.token}` } })).status, 200, '新 token 亦有效');
            assert.equal((await fetch(base + '/api/projects', { headers: { Authorization: 'Bearer fake.a.b' } })).status, 401, '伪签名拒绝');

            // 密码校验：错密码 401，对密码换新 token
            const bad = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'wrong' }) });
            assert.equal(bad.status, 401, '错密码拒绝');
            const good = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'pw' }) });
            assert.equal(good.status, 200, '对密码放行');
            assert.equal((await fetch(base + '/api/projects', { headers: { Authorization: `Bearer ${(await good.json()).token}` } })).status, 200);
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('providers：会话生命周期（create → recent → rename → archive → restore → delete）+ capabilities', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-prov-'));
    try {
        const store = createSessionStore({ root, agent: 'master' });
        const { api } = await assemble({ config: {}, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }),
        });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        try {
            const caps = await (await fetch(base + '/api/providers/capabilities', { headers: H })).json();
            assert.equal(caps.data.providers[0].provider, 'myagent');
            assert.equal(caps.data.providers[0].supportsSteering, false);

            const created = await fetch(base + '/api/providers/sessions', {
                method: 'POST', headers: H, body: JSON.stringify({ provider: 'myagent', projectPath: '/tmp', initialMessage: '你好 世界 测试' }),
            });
            assert.equal(created.status, 201);
            const sid = (await created.json()).data.sessionId;
            assert.match(sid, /^[0-9a-f-]{36}$/);

            const recent = await (await fetch(base + '/api/providers/sessions/recent', { headers: H })).json();
            assert.equal(recent.data.total, 1);
            assert.equal(recent.data.conversations[0].sessionTitle, '你好 世界 测试');

            const renamed = await fetch(base + `/api/providers/sessions/${sid}`, {
                method: 'PUT', headers: H, body: JSON.stringify({ summary: '改名了' }),
            });
            assert.equal((await renamed.json()).data.summary, '改名了');

            const archived = await fetch(base + `/api/providers/sessions/${sid}`, { method: 'DELETE', headers: H });
            assert.equal((await archived.json()).data.action, 'archived');
            const recent2 = await (await fetch(base + '/api/providers/sessions/recent', { headers: H })).json();
            assert.equal(recent2.data.total, 0, '归档后移出 recent');

            await fetch(base + `/api/providers/sessions/${sid}/restore`, { method: 'POST', headers: H });
            const recent3 = await (await fetch(base + '/api/providers/sessions/recent', { headers: H })).json();
            assert.equal(recent3.data.total, 1, '恢复回归');

            const del = await fetch(base + `/api/providers/sessions/${sid}?force=true`, { method: 'DELETE', headers: H });
            assert.equal((await del.json()).data.action, 'deleted');
            const recent4 = await (await fetch(base + '/api/providers/sessions/recent', { headers: H })).json();
            assert.equal(recent4.data.total, 0);
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('projects + messages：裸数组快照；memory.json → NormalizedMessage 投影', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-proj-'));
    try {
        const sidDir = join(root, 'sessions', 'master', '11111111-2222-3333-4444-555555555555');
        await mkdir(sidDir, { recursive: true });
        await writeFile(join(sidDir, 'memory.json'), JSON.stringify([
            { role: 'user', content: '问', time: '2026/12/26 10:00:00' },
            { role: 'assistant', content: '答', time: '2026/12/26 10:00:01' },
        ]));
        const store = createSessionStore({ root, agent: 'master' });
        await store.update('11111111-2222-3333-4444-555555555555', { summary: '既有会话' });
        const { api } = await assemble({ config: {}, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }),
        });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}` };
        try {
            const projects = await (await fetch(base + '/api/projects', { headers: H })).json();
            assert.ok(Array.isArray(projects), 'GET /api/projects 裸数组');
            assert.equal(projects[0].projectId, 'default');
            assert.equal(projects[0].sessions[0].summary, '既有会话');

            const msgs = await (await fetch(base + '/api/providers/sessions/11111111-2222-3333-4444-555555555555/messages', { headers: H })).json();
            assert.equal(msgs.data.total, 2);
            assert.deepEqual(
                msgs.data.messages.map((m) => [m.kind, m.role, m.content]),
                [['text', 'user', '问'], ['text', 'assistant', '答']],
            );
            // 尾锚分页：offset:0+limit:1 → 最新 1 条；offset:1 → 更早窗口
            const tail = await (await fetch(base + '/api/providers/sessions/11111111-2222-3333-4444-555555555555/messages?limit=1', { headers: H })).json();
            assert.deepEqual(tail.data.messages.map((m) => m.content), ['答'], '首页=最新尾部');
            assert.equal(tail.data.hasMore, true, '还有更旧');
            const older = await (await fetch(base + '/api/providers/sessions/11111111-2222-3333-4444-555555555555/messages?limit=1&offset=1', { headers: H })).json();
            assert.deepEqual(older.data.messages.map((m) => m.content), ['问'], 'offset 从末尾数');
            assert.equal(older.data.hasMore, false);
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('ws：?token= 鉴权 + chat.subscribe → chat_subscribed；无 token 拒握', async () => {
    const { WebSocket } = await import('ws');
    const root = await mkdtemp(join(tmpdir(), 'cc-ws-'));
    try {
        const store = createSessionStore({ root, agent: 'master' });
        const { api, ws } = await assemble({ config: {}, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        ws.attach(server.httpServer);
        const reg = await fetch(base + '/api/auth/register', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }),
        });
        const { token } = await reg.json();
        try {
            const first = await new Promise((resolve) => {
                const sock = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
                sock.on('open', () => sock.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: 's1', lastSeq: 0 }] })));
                sock.on('message', (d) => { resolve(JSON.parse(d.toString())); sock.close(); });
                sock.on('error', () => resolve(null));
                setTimeout(() => resolve(null), 2000);
            });
            assert.equal(first, null, '无 token → 握手被拒');

            const second = await new Promise((resolve) => {
                const sock = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?token=${token}`);
                sock.on('open', () => sock.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: 's1', lastSeq: 0 }] })));
                sock.on('message', (d) => { resolve(JSON.parse(d.toString())); sock.close(); });
                sock.on('error', () => resolve(null));
                setTimeout(() => resolve(null), 2000);
            });
            assert.equal(second?.kind, 'chat_subscribed');
            assert.equal(second?.sessionId, 's1');
            assert.equal(second?.isProcessing, false);
            assert.deepEqual(second?.pendingPermissions, []);
        } finally {
            await ws.close();
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

// ---- Phase 2：聊天实时流 ----

import { createTranslator } from './translate.js';
import { createRunManager } from './runs.js';
import { chatCompletion } from './chat-client.js';

// ---- translate：帧翻译（夹具对齐 agent/protocol 词汇源形状） ----

const chunk = (delta, finish = null, model = 'm') => ({
    id: 'x', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
});

test('translate：thinking 段内缓冲、段界整段一帧；tool_use/result 配对；final×usage 合并 flush', () => {
    const t = createTranslator({ sessionId: 's1' });
    // 段内：缓冲不发电磁（契约：每帧=一段完整推理独占一行，累计重发=重复行）
    assert.deepEqual(t.translate({ type: 'reasoning', event: { kind: 'thinking', content: '先想' } }), [], '段内缓冲');
    assert.deepEqual(t.translate({ type: 'reasoning', event: { kind: 'thinking', content: '再想' } }), [], '段内继续缓冲');

    const call = t.translate({ type: 'reasoning', event: { kind: 'tool_call', toolName: 'Shell', toolArgs: { cmd: 'ls' } } });
    assert.equal(call.length, 2, 'thinking 段帧 + tool_use 帧随段界一次发出');
    assert.equal(call[0].kind, 'thinking');
    assert.equal(call[0].content, '先想再想', '整段全文（渲染端读 content）');
    assert.match(call[0].id, /^s1-0-think0$/, '段 id 回合锚定');
    assert.equal(call[1].kind, 'tool_use');
    assert.match(call[1].toolId, /^s1-0-t0$/, '回合锚定 toolId');

    const res = t.translate({ type: 'reasoning', event: { kind: 'tool_result', toolName: 'Shell', result: 'ok' } });
    assert.equal(res[0].toolId, call[1].toolId, '按名配对');

    // final 前的尾段随 final 事件冲出；final 本体仍暂存
    const tail = t.translate({ type: 'reasoning', event: { kind: 'thinking', content: '收尾' } });
    assert.deepEqual(tail, [], '尾段缓冲');
    const drained = t.translate({ type: 'final', content: '答案', model: 'glm' });
    assert.equal(drained.length, 1);
    assert.equal(drained[0].kind, 'thinking');
    assert.equal(drained[0].content, '收尾', '尾段在 final 事件冲出');
    assert.deepEqual(t.translate({ type: 'usage', usage: { total_tokens: 42 } }), [], 'usage 先暂存');
    const fin = t.flush();
    assert.equal(fin.length, 1);
    assert.equal(fin[0].kind, 'text');
    assert.equal(fin[0].content, '答案');
    assert.equal(fin[0].model, 'glm');
    assert.equal(fin[0].tokens, 42);
});

// ---- 端到端：假 webhook SSE + 真 ws 客户端 → 全帧序 + ask_user 闭环 ----

import { createServer } from 'node:http';

function sse(res, obj) { res.write(`data: ${JSON.stringify(obj)}\n\n`); }

test('端到端：chat.send → thinking/tool/text/complete 帧序 + ask_user permission 闭环', async () => {
    // 假 webhook：记录收到的请求体；按脚本吐 SSE 帧
    const received = [];
    let script = 'normal';
    const fakeWebhook = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => body += c);
        req.on('end', () => {
            const parsed = JSON.parse(body);
            received.push(parsed);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.flushHeaders?.();
            sse(res, chunk({ role: 'assistant', content: '' }));
            if (script === 'normal') {
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '思考A' }) }));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '+B' }) }));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'tool_call', toolName: 'Shell', toolArgs: { cmd: 'ls' } }) }));
                sse(res, chunk({ reasoning_content: JSON.stringify({ kind: 'tool_result', toolName: 'Shell', result: 'ok' }) }));
                sse(res, chunk({ content: '最终答案' }, 'stop', 'glm-5.3'));
                sse(res, { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'glm-5.3', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
            } else {
                sse(res, chunk({
                    content: '你叫什么？',
                    tool_calls: [{ index: 0, id: 'call-42', type: 'function', function: { name: 'ask_user', arguments: '{"question":"你叫什么？"}' } }],
                }, 'tool_calls', 'glm-5.3'));
                script = 'normal';   // 第二轮（tool 回报）走正常收尾
            }
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise((r) => fakeWebhook.listen(0, '127.0.0.1', r));
    const gwPort = fakeWebhook.address().port;

    const root = await mkdtemp(join(tmpdir(), 'cc-e2e-'));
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
    const reg = await fetch(base + '/api/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }),
    });
    const { token } = await reg.json();

    const { WebSocket } = await import('ws');
    const sock = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?token=${token}`);
    const frames = [];
    const waiters = [];
    const waitFor = (pred) => Promise.race([
        new Promise((resolve) => waiters.push({ pred, resolve })),
        new Promise((_, reject) => setTimeout(() => reject(new Error('waitFor 超时（5s）——期望帧未到达')), 5000)),
    ]);
    sock.on('message', (d) => {
        const f = JSON.parse(d.toString());
        frames.push(f);
        for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(f)) { waiters[i].resolve(f); waiters.splice(i, 1); }
        }
    });
    await new Promise((r) => sock.on('open', r));

    try {
        sock.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: 's1', lastSeq: 0 }] }));
        await waitFor((f) => f.kind === 'chat_subscribed');

        sock.send(JSON.stringify({ type: 'chat.send', sessionId: 's1', content: '你好' }));
        const complete1 = await waitFor((f) => f.kind === 'complete' && f.success === true);
        const kinds = frames.filter((f) => f.seq).map((f) => f.kind);
        assert.ok(kinds.includes('thinking') && kinds.includes('tool_use') && kinds.includes('tool_result'));
        assert.ok(!kinds.some((k, i) => frames[i].kind === 'text' && frames[i].role === 'user'), '服务端不发 user 行（前端自有乐观回显）');
        const text = frames.find((f) => f.kind === 'text' && f.role === 'assistant');
        assert.equal(text.content, '最终答案');
        assert.equal(text.model, 'glm-5.3');
        assert.equal(text.tokens, 15);
        assert.ok(frames.filter((f) => f.seq).every((f) => f.seq <= complete1.seq), 'seq 单调一致（忽略非 run 帧）');

        // ask_user 闭环（切换假 webhook 脚本）
        script = 'ask';
        sock.send(JSON.stringify({ type: 'chat.send', sessionId: 's1', content: '问我的名字' }));
        const perm = await waitFor((f) => f.kind === 'permission_request');
        assert.equal(perm.toolName, 'AskUserQuestion');
        assert.equal(perm.input.questions[0].question, '你叫什么？');
        assert.equal(runManager.state('s1').pendingPermissions.length, 1);

        sock.send(JSON.stringify({
            type: 'chat.permission-response', sessionId: 's1', requestId: perm.requestId,
            allow: true, updatedInput: { answers: { '你叫什么？': '小助手' } },
        }));
        await waitFor((f) => f.kind === 'complete' && f.seq > complete1.seq);
        assert.equal(received[2].messages[0].role, 'tool', '回答以 tool 回报');
        assert.equal(received[2].messages[0].tool_call_id, 'call-42');
        assert.equal(received[2].messages[0].content, '小助手');

        // 断线重连重放
        const lastSeq = 3;
        const replay = runManager.framesAfter('s1', lastSeq);
        assert.ok(replay.length > 0 && replay.every((f) => f.seq > lastSeq), 'framesAfter 只回 seq>lastSeq');
    } finally {
        sock.close();
        await ws.close();
        await server.stop();
        fakeWebhook.close();
        await rm(root, { recursive: true, force: true });
    }
});

test('runManager：串行队列——运行中的第二次 send 排队，complete 后依序执行', async () => {
    const order = [];
    let release;
    const gate = new Promise((r) => (release = r));
    const chat = async ({ messages, onEvent }) => {
        order.push(`start:${messages[0].content}`);
        if (messages[0].content === '一') await gate;
        order.push(`end:${messages[0].content}`);
    };
    const rm2 = createRunManager({ chat, onFrame: () => {} });
    rm2.send('s', '一');
    rm2.send('s', '二');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(order, ['start:一'], '第二回合被串行挡住');
    release();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['start:一', 'end:一', 'start:二', 'end:二'], '衔接执行');
});

// ---- Phase 3：文件树 + 编辑器 ----


test('filetree：树/读/写/建/改名/删全回路 + 沙箱越界拒绝 + 原始字节', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-ft-'));
    try {
        await mkdir(join(root, 'src', 'sub'), { recursive: true });
        await writeFile(join(root, 'src', 'a.js'), 'console.log(1)');
        await writeFile(join(root, 'src', 'sub', 'b.md'), '# hi');
        await mkdir(join(root, 'node_modules', 'junk'), { recursive: true });
        await writeFile(join(root, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        const store = createSessionStore({ root, agent: 'master' });
        const { api } = await assemble({ config: { gateway: { cloudcli: { root } } }, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }) });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        try {
            const tree = await (await fetch(base + '/api/file-tree/projects/default/files', { headers: H })).json();
            assert.ok(Array.isArray(tree), '裸数组（信封会被当树渲染崩溃）');
            const flat = JSON.stringify(tree);
            assert.ok(flat.includes('a.js') && flat.includes('b.md'), '树含项目文件');
            assert.ok(!flat.includes('junk'), 'node_modules 被忽略');
            const srcDir = tree.find((n) => n.name === 'src');
            assert.equal(srcDir.type, 'directory');
            assert.ok(Array.isArray(srcDir.children));

            const read = await (await fetch(base + `/api/file-tree/projects/default/file?filePath=${encodeURIComponent('src/a.js')}`, { headers: H })).json();
            assert.equal(read.content, 'console.log(1)');
            assert.equal(read.success, undefined, 'GET /file 裸载荷（readApiJson 不剥信封）');

            const save = await fetch(base + '/api/file-tree/projects/default/file', { method: 'PUT', headers: H, body: JSON.stringify({ filePath: 'src/a.js', content: 'console.log(2)' }) });
            assert.equal(save.status, 200);
            const read2 = await (await fetch(base + `/api/file-tree/projects/default/file?filePath=${encodeURIComponent('src/a.js')}`, { headers: H })).json();
            assert.equal(read2.content, 'console.log(2)');

            await fetch(base + '/api/file-tree/projects/default/files/create', { method: 'POST', headers: H, body: JSON.stringify({ path: 'docs', type: 'directory', name: 'new' }) });
            await fetch(base + '/api/file-tree/projects/default/files/create', { method: 'POST', headers: H, body: JSON.stringify({ path: 'docs/new', type: 'file', name: 'c.txt' }) });
            const created = await (await fetch(base + `/api/file-tree/projects/default/file?filePath=${encodeURIComponent('docs/new/c.txt')}`, { headers: H })).json();
            assert.equal(created.content, '');

            await fetch(base + '/api/file-tree/projects/default/files/rename', { method: 'PUT', headers: H, body: JSON.stringify({ oldPath: 'docs/new/c.txt', newName: 'd.txt' }) });
            const renamed = await (await fetch(base + `/api/file-tree/projects/default/file?filePath=${encodeURIComponent('docs/new/d.txt')}`, { headers: H })).json();
            assert.equal(renamed.filePath, 'docs/new/d.txt');

            const blob = await fetch(base + `/api/file-tree/projects/default/files/content?path=${encodeURIComponent('img.png')}`, { headers: H });
            assert.equal(blob.status, 200);
            assert.equal(blob.headers.get('content-type'), 'image/png');
            assert.equal((await blob.arrayBuffer()).byteLength, 4);

            const escape = await fetch(base + `/api/file-tree/projects/default/file?filePath=${encodeURIComponent('../../etc/passwd')}`, { headers: H });
            assert.equal(escape.status, 400, '沙箱越界拒绝');

            const del = await fetch(base + '/api/file-tree/projects/default/files', { method: 'DELETE', headers: H, body: JSON.stringify({ path: 'docs', type: 'directory' }) });
            assert.equal(del.status, 200);
            const gone = await (await fetch(base + `/api/file-tree/projects/default/file?filePath=${encodeURIComponent('docs/new/d.txt')}`, { headers: H })).json();
            assert.equal(gone.success, false, '目录连删');
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

// ---- Phase 4：git 面板 + shell 终端 ----

import { execFile } from 'node:child_process';
const run = (cwd, cmd, args) => new Promise((r) => execFile(cmd, args, { cwd }, (e, out, err) => r({ ok: !e, out: out ?? '', err: err ?? '' })));

test('git：init → status/untracked → stage → commit → branches/commits/remote-status 全回路', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-git-'));
    try {
        await run(root, 'git', ['init', '-b', 'main']);
        await run(root, 'git', ['config', 'user.email', 't@t']);
        await run(root, 'git', ['config', 'user.name', 't']);
        await writeFile(join(root, 'a.txt'), 'v1');
        const store = createSessionStore({ root, agent: 'master' });
        const { api } = await assemble({ config: { gateway: { cloudcli: { root } } }, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }) });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        try {
            const st0 = await (await fetch(base + '/api/git/status', { headers: H })).json();
            assert.equal(st0.branch, 'main');
            assert.ok(st0.untracked.includes('a.txt'), 'a.txt 未跟踪');

            await fetch(base + '/api/git/stage', { method: 'POST', headers: H, body: JSON.stringify({ files: ['a.txt'] }) });
            const st1 = await (await fetch(base + '/api/git/status', { headers: H })).json();
            assert.deepEqual(st1.staged, ['a.txt'], '已暂存');
            assert.equal(st1.hasCommits, false);

            const commit = await (await fetch(base + '/api/git/commit', { method: 'POST', headers: H, body: JSON.stringify({ message: 'init: a', files: [] }) })).json();
            assert.equal(commit.success, true, 'op 裸载荷');

            await fetch(base + '/api/git/create-branch', { method: 'POST', headers: H, body: JSON.stringify({ branch: 'dev' }) });
            const br = await (await fetch(base + '/api/git/branches', { headers: H })).json();
            assert.deepEqual(br.branches.sort(), ['dev', 'main']);

            const commits = await (await fetch(base + '/api/git/commits', { headers: H })).json();
            assert.equal(commits.commits.length, 1, '{ commits } 对象（前端读 data.commits）');
            assert.equal(commits.commits[0].message, 'init: a');
            assert.equal(commits.commits[0].author, 't');

            const rem = await (await fetch(base + '/api/git/remote-status', { headers: H })).json();
            assert.equal(rem.hasRemote, false);

            await writeFile(join(root, 'a.txt'), 'v2');
            const diff = await (await fetch(base + `/api/git/diff?file=${encodeURIComponent('a.txt')}`, { headers: H })).json();
            assert.match(diff.diff, /-v1/, 'diff 含删除行');
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('shell：init → input 命令 → output 帧回传（管道降级亦可）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-sh-'));
    try {
        const store = createSessionStore({ root, agent: 'master' });
        const { api, attachShellGate } = await assemble({ config: { gateway: { cloudcli: { root } } }, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const shell = attachShellGate(server.httpServer);
        const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }) });
        const { token } = await reg.json();
        const _w = await import('ws');
        const WebSocket = _w.WebSocket ?? _w.default;
        const sock = new WebSocket(`ws://127.0.0.1:${addr.port}/shell?token=${token}`);
        await new Promise((r) => sock.on('open', r));
        let out = '';
        sock.on('message', (d) => {
            const f = JSON.parse(d.toString());
            if (f.type === 'output') out += f.data;
        });
        sock.send(JSON.stringify({ type: 'init', projectPath: root, sessionId: null, cols: 80, rows: 24, isPlainShell: true }));
        await new Promise((r) => setTimeout(r, 500));
        sock.send(JSON.stringify({ type: 'input', data: 'echo CC_SHELL_OK_7788\n' }));
        const t0 = Date.now();
        while (Date.now() - t0 < 8000 && !out.includes('CC_SHELL_OK_7788')) await new Promise((r) => setTimeout(r, 200));
        sock.close();
        await shell.close();
        await server.stop();
        assert.ok(out.includes('CC_SHELL_OK_7788'), `终端回显应含标记，实际: ${out.slice(0, 120)}`);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

// ---- Phase 5：调度消息 + 资产上传(multipart) + preferences/drafts ----

test('scheduled-messages：建/列/取消 + 到期派发（tick 立即触发）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-sm-'));
    try {
        const sent = [];
        const store = createSessionStore({ root, agent: 'master' });
        const fakeRm = { send: (sid, content) => sent.push([sid, content]) };
        const { api, misc } = await assemble({
            config: { gateway: { cloudcli: { root } } }, sessionStore: store,
            metaRoot: root + '/cloudcli', runManager: fakeRm,
        });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }) });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        try {
            const created = await (await fetch(base + '/api/scheduled-messages', { method: 'POST', headers: H, body: JSON.stringify({ sessionId: 's1', content: '定时内容', scheduledFor: new Date(Date.now() - 1000).toISOString() }) })).json();
            assert.equal(created.data.status, 'pending');
            await misc.tickNow();
            await new Promise((r) => setTimeout(r, 100));
            misc.stopScheduler();
            const list = await (await fetch(base + '/api/scheduled-messages?sessionId=s1', { headers: H })).json();
            assert.equal(list.data[0].status, 'sent', '到期已派发（data 即数组）');
            assert.deepEqual(sent, [['s1', '定时内容']], '经 runManager.send 派发');
            const cancel = await fetch(base + `/api/scheduled-messages/${created.data.id}`, { method: 'DELETE', headers: H });
            assert.equal(cancel.status, 200);
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('assets：multipart 上传 → attachments 形状 + 回读字节', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-as-'));
    try {
        const store = createSessionStore({ root, agent: 'master' });
        const { api } = await assemble({ config: { gateway: { cloudcli: { root } } }, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }) });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}` };
        try {
            const boundary = '----ccboundary42';
            const fileBody = Buffer.concat([
                Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\n`),
                Buffer.from('hello 资产'),
                Buffer.from(`\r\n--${boundary}--\r\n`),
            ]);
            const up = await fetch(base + '/api/assets/files', { method: 'POST', headers: { ...H, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'X-Upload-Request-ID': 'req-abc-123' }, body: fileBody });
            const upJson = await up.json();
            assert.equal(up.status, 200);
            assert.equal(upJson.data.attachments.length, 1);
            assert.equal(upJson.data.attachments[0].name, 'note.txt');
            assert.equal(up.headers.get('x-upload-request-id'), 'req-abc-123', '回显请求关联 ID');

            const stored = upJson.data.attachments[0].storedName;
            const got = await fetch(base + `/api/assets/files/${stored}`, { headers: H });
            assert.equal(got.status, 200);
            assert.equal(await got.text(), 'hello 资产');
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('user：preferences 合并补丁 + drafts 读写清', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-up-'));
    try {
        const store = createSessionStore({ root, agent: 'master' });
        const { api } = await assemble({ config: { gateway: { cloudcli: { root } } }, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }) });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        try {
            await fetch(base + '/api/user/preferences', { method: 'PATCH', headers: H, body: JSON.stringify({ theme: 'dark' }) });
            const pref = await (await fetch(base + '/api/user/preferences', { headers: H })).json();
            assert.equal(pref.data.theme, 'dark');

            await fetch(base + '/api/user/drafts', { method: 'PUT', headers: H, body: JSON.stringify({ scope: 's1', text: '草稿', queuedMessage: { m: 1 } }) });
            const drafts = await (await fetch(base + '/api/user/drafts', { headers: H })).json();
            assert.equal(drafts.data.s1.text, '草稿');
            await fetch(base + '/api/user/drafts/queued-message?scope=s1', { method: 'DELETE', headers: H });
            const drafts2 = await (await fetch(base + '/api/user/drafts', { headers: H })).json();
            assert.equal(drafts2.data.s1.queuedMessage, undefined, '排队消息已清');
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('历史投影：中间轮跳过、tool 行→工具对、末轮→正文、system 跳过', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-hist-'));
    try {
        const sidDir = join(root, 'sessions', 'master', 'hist-test');
        await mkdir(sidDir, { recursive: true });
        await writeFile(join(sidDir, 'memory.json'), JSON.stringify([
            { role: 'system', content: '系统提示', time: '2026/12/26 10:00:00' },
            { role: 'user', content: '查任务', time: '2026/12/26 10:00:01' },
            { role: 'assistant', content: '我来查。注意：中间轮产物', time: '2026/12/26 10:00:02' },
            { role: 'tool', content: '[Tool scheduler_manage_tool returned: "[\\n \\"id\\": \\"t1\\"\\n]"]', time: '2026/12/26 10:00:03' },
            { role: 'assistant', content: '共 1 个任务', time: '2026/12/26 10:00:04' },
        ]));
        const store = createSessionStore({ root, agent: 'master' });
        await store.update('hist-test', { summary: '历史投影' });
        const { api } = await assemble({ config: { gateway: { cloudcli: { root } } }, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u', password: 'pw' }) });
        const { token } = await reg.json();
        const H = { Authorization: `Bearer ${token}` };
        try {
            const msgs = await (await fetch(base + '/api/providers/sessions/hist-test/messages', { headers: H })).json();
            const shape = msgs.data.messages.map((m) => [m.kind, m.role ?? m.toolName ?? '']);
            assert.deepEqual(shape, [
                ['text', 'user'],
                ['tool_use', 'scheduler_manage_tool'],
                ['tool_result', ''],
                ['text', 'assistant'],
            ], 'system 与中间轮跳过（引擎约定不展示）；工具对展开');
            const res = msgs.data.messages[2].toolResult.content;
            assert.equal(res, '[\n "id": "t1"\n]', '引擎转义串已解包');
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('子代理容器：agent_* 工具行挂 subagent 元数据（头像独立卡，不折入工具组）', () => {
    const t = createTranslator({ sessionId: 's9', anchor: 0 });
    const call = t.translate({ type: 'reasoning', event: { kind: 'tool_call', toolName: 'agent_code-reviewer', toolArgs: { prompt: 'x' } } });
    assert.equal(call[0].subagent?.name, 'code-reviewer', '名称去前缀');
    assert.equal(call[0].subagent?.status, 'running');
    const plain = t.translate({ type: 'reasoning', event: { kind: 'tool_call', toolName: 'Shell', toolArgs: {} } });
    assert.equal(plain[0].subagent, undefined, '普通工具不挂');
});

// ---- commands：斜杠命令契约（面板清单 + 内建命令执行） ----

test('commands：list 裸载荷（7 内建 + custom 空）+ execute 七动作分发 + 未知命令可读 404', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-cmd-'));
    try {
        // /memory 在场断言用：在注入根的姊妹 config 目录放 AGENT.md（configPath 的推导约定）
        await mkdir(join(dirname(root), 'config'), { recursive: true });
        await writeFile(join(dirname(root), 'config', 'AGENT.md'), '# AGENT\n');
        const store = createSessionStore({ root, agent: 'master' });
        const { api } = await assemble({ config: { model: 'glm-test' }, sessionStore: store, metaRoot: root + '/cloudcli' });
        const server = createCloudCliServer({ api });
        const addr = await server.start(0);
        const base = `http://127.0.0.1:${addr.port}`;
        try {
            const reg = await fetch(base + '/api/auth/register', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'owner', password: 'pw' }),
            });
            const { token } = await reg.json();
            const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

            // list：裸载荷（useProjectSlashCommands 直读 builtIn/custom 键）
            const list = await fetch(base + '/api/commands/list', { method: 'POST', headers: H, body: '{}' });
            assert.equal(list.status, 200);
            const listed = await list.json();
            assert.ok(!('success' in listed), '裸载荷无信封');
            assert.deepEqual(listed.builtIn.map((c) => c.name), ['/help', '/models', '/clear', '/cost', '/memory', '/config', '/status'], '七内建（菜单展示序）');
            assert.ok(listed.builtIn.every((c) => c.namespace === 'builtin' && c.metadata?.type === 'builtin'));
            assert.deepEqual(listed.custom, []);

            // execute：裸载荷 CommandExecutionResult
            const run = async (commandName) => {
                const r = await fetch(base + '/api/commands/execute', {
                    method: 'POST', headers: H,
                    body: JSON.stringify({ commandName, commandPath: null, args: [], rawArgs: '', context: {} }),
                });
                return { status: r.status, body: await r.json() };
            };
            const help = await run('/help');
            assert.deepEqual(help.body, { type: 'builtin', action: 'help', data: {} }, 'help 无 commands → 弹窗回落 FALLBACK_COMMANDS');
            const models = await run('/models');
            assert.equal(models.body.action, 'models');
            assert.equal(models.body.data.current.model, 'glm-test', '当前模型 = config.model');
            const clear = await run('/clear');
            assert.deepEqual(clear.body, { type: 'builtin', action: 'clear' }, 'clear 仅动作（前端本地降级）');
            const cost = await run('/cost');
            assert.equal(cost.body.action, 'cost');
            assert.equal(cost.body.data.provider, 'myagent');
            const memory = await run('/memory');
            assert.equal(memory.body.action, 'memory');
            assert.ok(memory.body.data.path.endsWith(join('config', 'AGENT.md')), 'AGENT.md 正典位');
            assert.equal(memory.body.data.exists, true, '在场（测试已放置）');
            const config = await run('/config');
            assert.deepEqual(config.body, { type: 'builtin', action: 'config' });
            const status = await run('/status');
            const sd = status.body.data;
            assert.equal(sd.provider, 'myagent');
            assert.equal(sd.nodeVersion, process.version);
            assert.equal(sd.pid, process.pid);
            assert.ok(/^\d+h \d+m \d+s$/.test(sd.uptime), 'uptime 形状');
            assert.ok(sd.memoryUsage.rssMb >= 0);

            // 未知/畸形命令：可读消息（信封 error.message 字符串——前端 readApiErrorMessage 消费）
            const unknown = await run('/nope');
            assert.equal(unknown.status, 404);
            assert.equal(unknown.body.error.message, 'unknown command: /nope', '错误消息为字符串而非对象');
            const bad = await fetch(base + '/api/commands/execute', {
                method: 'POST', headers: H, body: JSON.stringify({ commandName: 'help' }),
            });
            assert.equal(bad.status, 400);
            assert.equal((await bad.json()).error.message, 'commandName must name a slash command');
        } finally {
            await server.stop();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
        await rm(join(dirname(root), 'config'), { recursive: true, force: true });
    }
});
