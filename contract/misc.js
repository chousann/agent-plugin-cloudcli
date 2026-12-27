// ============================================================
// misc —— Phase 5 杂项契约（调度消息/插件面板/MCP/资产/用户/系统）
//
// 覆盖 CloudCLI 辅助面板的核心子集；无对应后端的一律 501（前端报错降级）：
//   voice transcribe/tts、settings apiKeys/credentials、system update、
//   taskmaster/browser-use/worktrees、commands、plugins manifest/rpc/assets。
// 数据落点：stateRoot/cloudcli/{scheduled.json,user.json,settings.json} 与
// stateRoot/assets/（.myagent 正典位或包内 .state 兜底，与 auth 同根）。
// ============================================================

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseMultipart } from './multipart.js';

const NOT_IMPLEMENTED = (label) => async ({ fail }) => fail(501, `${label} 无对应后端（降级）`);

/** JSON 小仓库（cloudcli 私有状态） */
function jsonStore(io, fileFor) {
    async function read(def) {
        const f = fileFor();
        if (!f) return def;
        try { return JSON.parse(await io.readFile(f, 'utf8')); } catch { return def; }
    }
    async function write(data) {
        const f = fileFor();
        if (!f) throw new Error('状态根不可达');
        try { await io.writeFile(f, JSON.stringify(data, null, '\t')); }
        catch (e) {
            if (e.code === 'ENOENT') { await io.mkdir(dirname(f), { recursive: true }); await io.writeFile(f, JSON.stringify(data, null, '\t')); }
            else throw e;
        }
    }
    return { read, write };
}

export function createMisc({ stateRoot, projectRoot, runManager, broadcast, io = { readFile, writeFile, mkdir, readdir }, pluginManager = null } = {}) {
    const dir = (name) => (stateRoot ? join(stateRoot, name) : null);
    const userStore = jsonStore(io, () => dir('user.json'));
    const settingsStore = jsonStore(io, () => dir('settings.json'));
    const schedStore = jsonStore(io, () => dir('scheduled.json'));

    /* ---------- 调度消息：自管轻调度器（30s tick → 到期即 runManager.send） ---------- */
    let timer = null;
    function tickScheduled() {
        void (async () => {
            const data = await schedStore.read({ messages: [] });
            let changed = false;
            const touched = new Set();
            const now = Date.now();
            for (const msg of data.messages ?? []) {
                if (msg.status !== 'pending') continue;
                if (new Date(msg.scheduledFor).getTime() <= now) {
                    try {
                        runManager?.send(msg.sessionId, msg.content);
                        msg.status = 'sent';
                    } catch {
                        msg.status = 'failed';
                        msg.failureReason = 'dispatch failed';
                    }
                    touched.add(msg.sessionId);
                    changed = true;
                }
            }
            if (changed) {
                await schedStore.write(data);
                for (const sessionId of touched) {
                    broadcast?.({ kind: 'scheduled_messages_changed', sessionId, timestamp: new Date().toISOString() });
                }
            }
        })();
    }
    function startScheduler() {
        if (!timer) {
            timer = setInterval(tickScheduled, 30000);
            timer.unref();   // 唤醒源不拖事件循环（单测可退；daemon 有常驻句柄）
        }
    }
    function stopScheduler() {
        if (timer) { clearInterval(timer); timer = null; }
    }

    /* ---------- 资产：multipart 上传 → stateRoot/assets ---------- */
    const MIME = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
        '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
        '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
        '.json': 'application/json; charset=utf-8', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
    };
    const extOf = (n) => '.' + (n.split('.').pop() ?? '').toLowerCase();

    async function saveUploads(files, sub) {
        const out = [];
        const base = dir('assets');
        if (base) await io.mkdir(join(base, sub), { recursive: true }).catch(() => {});
        for (const f of files) {
            const storedName = `${randomUUID()}${extOf(f.filename)}`;
            const target = base ? join(base, sub, storedName) : null;
            if (target) {
                await io.mkdir(dirname(target), { recursive: true }).catch(() => {});
                await io.writeFile(target, f.data);
            }
            out.push({ storedName, name: f.filename, mimeType: f.contentType, size: f.data.length });
        }
        return out;
    }

    async function serveAsset(res, sub, name, fail) {
        if (!/^[\w.-]+$/.test(String(name ?? ''))) return fail(400, 'invalid name');
        const base = dir('assets');
        if (!base) return fail(404, 'no state root');
        try {
            const buf = await io.readFile(join(base, sub, name));
            res.writeHead(200, { 'Content-Type': MIME[extOf(name)] ?? 'application/octet-stream' });
            res.end(buf);
        } catch {
            return fail(404, 'asset not found');
        }
    }

    const routes = [
        // ---- 调度消息 ----
        ['GET', '/api/scheduled-messages', async ({ query, ok }) => {
            const data = await schedStore.read({ messages: [] });
            const sid = query.get('sessionId');
            // data 直接是数组——useScheduledMessages 判 Array.isArray(payload.data)
            return ok((data.messages ?? []).filter((m) => !sid || m.sessionId === sid));
        }],
        ['POST', '/api/scheduled-messages', async ({ body, ok, fail }) => {
            if (!body?.sessionId || !body?.content || !body?.scheduledFor) return fail(400, 'sessionId/content/scheduledFor required');
            const data = await schedStore.read({ messages: [] });
            const msg = {
                id: randomUUID(),
                sessionId: String(body.sessionId),
                content: String(body.content),
                options: body.options ?? {},
                scheduledFor: String(body.scheduledFor),
                status: 'pending',
                failureReason: null,
                createdAt: new Date().toISOString(),
            };
            data.messages.push(msg);
            await schedStore.write(data);
            broadcast?.({ kind: 'scheduled_messages_changed', sessionId: msg.sessionId, timestamp: new Date().toISOString() });
            return ok(msg);
        }],
        ['DELETE', '/api/scheduled-messages/:id', async ({ params, ok, fail }) => {
            const data = await schedStore.read({ messages: [] });
            const msg = (data.messages ?? []).find((m) => m.id === params.id);
            if (!msg) return fail(404, 'not found');
            msg.status = 'cancelled';
            await schedStore.write(data);
            broadcast?.({ kind: 'scheduled_messages_changed', sessionId: msg.sessionId, timestamp: new Date().toISOString() });
            return ok({ cancelled: params.id });
        }],

        // ---- 插件面板（agent 插件管理经 plugin.manager 服务） ----
        // 裸载荷——PluginsContext 直读 data.plugins（顶层）
        ['GET', '/api/plugins', async ({ jsonRaw, fail }) => {
            if (!pluginManager) return jsonRaw({ plugins: [] });
            try {
                const { enabled = [], disabled = [] } = await pluginManager.list();
                const item = (name, enabledFlag) => ({ name, enabled: enabledFlag, version: '1.0.0', description: '' });
                return jsonRaw({ plugins: [...enabled.map((n) => item(n, true)), ...disabled.map((n) => item(n, false))] });
            } catch (e) {
                return fail(500, e.message);
            }
        }],
        ['POST', '/api/plugins/install', async ({ body, ok, fail }) => {
            if (!pluginManager) return fail(501, 'plugin.manager 服务不可用');
            try {
                const meta = await pluginManager.install(String(body?.url ?? ''));
                return ok({ installed: meta?.id ?? 'unknown' });
            } catch (e) {
                return fail(400, e.message);
            }
        }],
        ['DELETE', '/api/plugins/:name', async ({ params, ok, fail }) => {
            if (!pluginManager) return fail(501, 'plugin.manager 服务不可用');
            try { await pluginManager.uninstall(params.name); return ok({ removed: params.name }); }
            catch (e) { return fail(400, e.message); }
        }],
        ['PUT', '/api/plugins/:name/enable', async ({ params, body, ok, fail }) => {
            if (!pluginManager) return fail(501, 'plugin.manager 服务不可用');
            try {
                if (body?.enabled) await pluginManager.enable(params.name);
                else await pluginManager.disable(params.name);
                return ok({ name: params.name, enabled: Boolean(body?.enabled) });
            } catch (e) { return fail(400, e.message); }
        }],
        ['POST', '/api/plugins/:name/update', NOT_IMPLEMENTED('plugins.update')],
        ['GET', '/api/plugins/:name/manifest', NOT_IMPLEMENTED('plugins.manifest')],
        ['GET', '/api/plugins/:name/rpc/*', NOT_IMPLEMENTED('plugins.rpc')],

        // ---- MCP：只读列表（ServerConfigs.js 静态导入） ----
        ['GET', '/api/providers/:provider/mcp/servers', async ({ ok }) => {
            let servers = [];
            try {
                const memRoot = stateRoot;   // .../.myagent/.memory/cloudcli → ../config
                const cfgPath = join(memRoot, '..', 'config', 'ServerConfigs.js');
                const mod = await import(new URL(`file://${cfgPath}`).href);
                servers = Object.entries(mod.mcpServers ?? mod.default?.mcpServers ?? {}).map(([name, def]) => ({ name, ...def }));
            } catch { /* 无配置/不可达 → 空表 */ }
            return ok({ servers });
        }],
        ['POST', '/api/providers/:provider/mcp/servers', NOT_IMPLEMENTED('MCP 写入')],
        ['DELETE', '/api/providers/:provider/mcp/servers/:name', NOT_IMPLEMENTED('MCP 删除')],
        ['GET', '/api/providers/mcp/servers/global', async ({ ok }) => ok({ servers: [] })],
        ['POST', '/api/providers/mcp/servers/global', NOT_IMPLEMENTED('MCP 全局写入')],

        // ---- 资产（聊天附件 + 文件树上传共用） ----
        ['POST', '/api/assets/files', async ({ req, res, ok, fail }) => {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const parsed = parseMultipart(req.headers['content-type'], Buffer.concat(chunks));
            if (!parsed?.files.length) return fail(400, 'no files');
            const attachments = await saveUploads(parsed.files, 'files');
            const requestId = req.headers['x-upload-request-id'];
            res.setHeader('X-Upload-Request-ID', requestId ?? '');
            return ok({ attachments });
        }],
        ['POST', '/api/assets/images', async ({ req, ok, fail }) => {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const parsed = parseMultipart(req.headers['content-type'], Buffer.concat(chunks));
            if (!parsed?.files.length) return fail(400, 'no files');
            const images = await saveUploads(parsed.files, 'images');
            return ok({ images });
        }],
        ['GET', '/api/assets/files/:name', async ({ params, res, fail }) => serveAsset(res, 'files', params.name, fail)],
        ['GET', '/api/assets/images/:name', async ({ params, res, fail }) => serveAsset(res, 'images', params.name, fail)],

        // ---- 用户：preferences / drafts / onboarding / git-config ----
        ['GET', '/api/user/preferences', async ({ ok }) => ok((await userStore.read({})).preferences ?? {})],
        ['PATCH', '/api/user/preferences', async ({ body, ok }) => {
            const data = await userStore.read({});
            data.preferences = { ...(data.preferences ?? {}), ...(body ?? {}) };
            await userStore.write(data);
            return ok(data.preferences);
        }],
        ['GET', '/api/user/drafts', async ({ ok }) => ok((await userStore.read({})).drafts ?? {})],
        ['PUT', '/api/user/drafts', async ({ body, ok }) => {
            const data = await userStore.read({});
            data.drafts = data.drafts ?? {};
            data.drafts[String(body?.scope ?? '')] = { text: String(body?.text ?? ''), queuedMessage: body?.queuedMessage };
            await userStore.write(data);
            return ok(data.drafts);
        }],
        ['POST', '/api/user/drafts/queued-message', async ({ body, ok }) => {
            const data = await userStore.read({});
            data.drafts = data.drafts ?? {};
            const scope = String(body?.scope ?? '');
            const cur = data.drafts[scope] ?? { text: '' };
            data.drafts[scope] = { ...cur, queuedMessage: body?.queuedMessage };
            await userStore.write(data);
            return ok(data.drafts[scope]);
        }],
        ['DELETE', '/api/user/drafts/queued-message', async ({ query, ok }) => {
            const data = await userStore.read({});
            const scope = query.get('scope') ?? '';
            if (data.drafts?.[scope]) { delete data.drafts[scope].queuedMessage; await userStore.write(data); }
            return ok({ cleared: scope });
        }],
        // 裸载荷：AuthContext 经 parseJsonSafely 直读顶层 hasCompletedOnboarding
        // （信封/错字段都会锁死在 Onboarding 向导——2026-12-26 UI 无法展示事故）
        ['GET', '/api/user/onboarding-status', async ({ jsonRaw }) => jsonRaw({ hasCompletedOnboarding: true })],
        ['POST', '/api/user/complete-onboarding', async ({ ok }) => ok({ completed: true })],
        ['GET', '/api/user/git-config', async ({ ok }) => ok({ gitName: null, gitEmail: null })],
        ['POST', '/api/user/git-config', async ({ ok }) => ok({ saved: true })],

        // ---- 设置 / 系统 / voice ----
        ['GET', '/api/settings/notification-preferences', async ({ ok }) => ok((await settingsStore.read({})).notifications ?? {})],
        ['PUT', '/api/settings/notification-preferences', async ({ body, ok }) => {
            const data = await settingsStore.read({});
            data.notifications = { ...(data.notifications ?? {}), ...(body ?? {}) };
            await settingsStore.write(data);
            return ok(data.notifications);
        }],
        ['GET', '/api/settings/vapid-public-key', NOT_IMPLEMENTED('web-push')],
        ['POST', '/api/settings/subscribe', NOT_IMPLEMENTED('web-push')],
        ['POST', '/api/settings/unsubscribe', NOT_IMPLEMENTED('web-push')],
        ['GET', '/api/settings/api-keys', async ({ ok }) => ok({ apiKeys: [] })],
        ['POST', '/api/settings/api-keys', NOT_IMPLEMENTED('api-keys')],
        ['GET', '/api/settings/credentials', async ({ ok }) => ok({ credentials: [] })],
        ['POST', '/api/voice/health', NOT_IMPLEMENTED('voice')],
        ['GET', '/api/voice/health', async ({ ok }) => ok({ available: false, configured: false })],
        ['POST', '/api/voice/transcribe', NOT_IMPLEMENTED('voice.transcribe')],
        ['POST', '/api/voice/tts', NOT_IMPLEMENTED('voice.tts')],
        ['POST', '/api/system/update', NOT_IMPLEMENTED('system.update')],
        ['GET', '/api/system/keep-awake', async ({ ok }) => ok({ keepAwake: false })],
        ['PUT', '/api/system/keep-awake', async ({ ok }) => ok({ keepAwake: false })],
    ];

    return { routes, startScheduler, stopScheduler, tickNow: tickScheduled };
}
