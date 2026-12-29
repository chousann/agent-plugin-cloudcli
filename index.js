// ============================================================
// agent-plugin-cloudcli —— CloudCLI 完整复刻前端插件（独立外装包）
//
// 与 vanilla 版 agent-plugin-webui 并存（各占端口：webui 3000 / 本包 3002）。
// 组成：
//   · public/        CloudCLI 前端 fork 的构建产物（AGPL-3.0；frontend/ 为源码）
//   · server.js      同源宿主 + /api 契约路由骨架
//   · contract/      auth（单用户注册流）/ providers（capabilities + 会话全家桶）/
//                    projects（单默认项目快照）/ commands（斜杠命令面板 + 内建命令执行）
//   · ws.js          /ws 网关（chat.subscribe / 广播面；Phase 2 长聊天流）
//   · 聊天流         复用 webhook /v1/chat/completions（gateway.platforms 须含
//                    'webhook'；gateway.cloudcli.{apiBase,token} 可覆写）
//
// 启用：/plugin install packages/agent-plugin-cloudcli + 重启；
// 端口 gateway.cloudcli.port ?? env CLOUDCLI_PORT ?? 3002。
// ============================================================

import { createCloudCliServer } from './server.js';
import { createSessionStore, stateRoot } from './sessions.js';
import { createAuth } from './contract/auth.js';
import { createProviders, PROVIDER } from './contract/providers.js';
import { createProjects } from './contract/projects.js';
import { createFileTree } from './contract/filetree.js';
import { createGit } from './contract/git.js';
import { createCommands } from './contract/commands.js';
import { attachShell } from './shell.js';
import { createMisc } from './contract/misc.js';
import { createWsGateway } from './ws.js';
import { createRunManager } from './runs.js';
import { chatCompletion } from './chat-client.js';
import { matchRoute, readBody } from './contract/router.js';
import { join } from 'node:path';

// 默认项目路径 = 文件树/git 同根（projectPath 为空串会被前端建会话链原样
// 回传 → /api/providers/sessions 400 PROJECT_PATH_REQUIRED——2026-12-26 事故）

export async function assemble({ config = {}, agent = 'master', sessionStore, wsGateway, metaRoot, runManager: rmOverride, chatClient, pluginManager } = {}) {
    const ccfg = config.gateway?.cloudcli ?? {};
    const DEFAULT_PROJECT = { id: 'default', name: 'Agent', path: ccfg.root ?? process.cwd() };
    const store = sessionStore ?? createSessionStore({ agent });
    const root = metaRoot ?? (await stateRoot().then((r) => join(r, 'cloudcli')));

    const auth = createAuth({ metaRoot: root });
    const providers = createProviders({
        store,
        defaultProjectId: DEFAULT_PROJECT.id,
        defaultProjectName: DEFAULT_PROJECT.name,
    });
    const projects = createProjects({
        store,
        defaultProjectId: DEFAULT_PROJECT.id,
        defaultProjectName: DEFAULT_PROJECT.name,
        projectPath: DEFAULT_PROJECT.path,
    });
    const filetree = createFileTree({ rootDir: ccfg.root ?? process.cwd() });
    const projectRoot = ccfg.root ?? process.cwd();
    const chatRaw = chatClient ? async ({ messages, sessionId }) => {
        let out = '';
        await chat({ sessionId: sessionId ?? 'cloudcli-git-helper', messages, onEvent: (ev) => {
            if (ev.type === 'final') out = ev.content;
        } });
        return out;
    } : null;
    const git = createGit({ rootDir: projectRoot, chatRaw });

    // 聊天流（Phase 2）：webhook 客户端 + run 注册表 + ws 网关订阅制下行
    const apiBase = ccfg.apiBase ?? 'http://127.0.0.1:3001';
    const chatToken = ccfg.token ?? config.gateway?.token ?? null;
    const chat = chatClient ?? (({ sessionId, messages, signal, onEvent }) =>
        chatCompletion({ apiBase, token: chatToken, sessionId, messages, signal, onEvent }));

    let shell = null;
    let ws;
    const runManager = rmOverride ?? createRunManager({
        chat,
        onFrame: (sid, frame) => ws.sendToSubscribers(sid, frame),
        historyLengthOf: async (sid) => (await store.readMemory(sid))?.length ?? 0,
    });
    ws = wsGateway ?? createWsGateway({
        verifyToken: (t) => auth.state.validToken(t),
        runManager,
    });

    const misc = createMisc({
        stateRoot: root,
        projectRoot,
        runManager,
        broadcast: (f) => ws.broadcast(f),
        pluginManager: pluginManager ?? null,
    });

    const commands = createCommands({ store, config });

    const routes = [...auth.routes, ...providers.routes, ...projects.routes, ...filetree.routes, ...git.routes, ...commands.routes, ...misc.routes];

    /** /api/* 分发：鉴权门 → 路由匹配 → handler（helpers 直写应答） */
    const api = async (req, res, helpers) => {
        const url = new URL(req.url, 'http://localhost');
        if (!(await auth.requireAuth(req, url.pathname))) {
            // X-Auth-Error：前端 authenticatedFetch 识别后 expireAuthSession——
            // token 失配自动弹回登录页，而非乐观渲染工作区后白屏（2026-12-26 事故）
            const h = req.headers.authorization;
            console.log(`[cloudcli-auth] 401 ${req.method} ${url.pathname} header=${h ? JSON.stringify(h.slice(0, 20)) : '无'}`);
            res.setHeader('X-Auth-Error', 'invalid_token');
            helpers.fail(401, 'unauthorized');
            return true;
        }
        const m = matchRoute(routes, req.method, url.pathname);
        if (!m) return false;
        // multipart 由路由自行消费原始流（assets/上传类）——分发器不预读
        const isMultipart = String(req.headers['content-type'] ?? '').includes('multipart/form-data');
        const body = req.method === 'GET' || req.method === 'HEAD' || isMultipart ? {} : await readBody(req);
        if (body === null) {
            helpers.fail(400, 'invalid JSON body');
            return true;
        }
        await m.handler({
            req, res, body,
            params: m.params,
            query: url.searchParams,
            user: (await auth.state.user()) ?? { id: 0, username: '' },
            broadcast: ws.broadcast,
            ...helpers,
        });
        return true;
    };

    misc.startScheduler();
    return {
        api, ws, store, auth, runManager, providers: PROVIDER, misc,
        attachShellGate: (httpServer) => { shell = attachShell(httpServer, { verifyToken: (t) => auth.state.validToken(t) }); return shell; },
        get shell() { return shell; },
    };
}

export default {
    name: 'cloudcli',
    inject: ['config', 'agentConfig'],
    // plugin.manager 为可选协作服务（scheduler/plugin-manager 插件提供）——缺席时插件面板降级

    async apply(ctx) {
        const config = ctx.inject('config') ?? {};
        const agent = ctx.inject('agentConfig')?.name ?? 'master';

        const assembleResult = await assemble({ config, agent, pluginManager: ctx.inject('plugin.manager') ?? null });
        const { api, ws } = assembleResult;
        const server = createCloudCliServer({ config, agent, api });
        let addr;
        try {
            addr = await server.start();
        } catch (e) {
            const port = config.gateway?.cloudcli?.port ?? process.env.CLOUDCLI_PORT ?? 3002;
            if (e.code === 'EADDRINUSE') {
                throw new Error(`端口 ${port} 已被占用（cloudcli）——多半已有一个 agent 实例在跑；或经 gateway.cloudcli.port / CLOUDCLI_PORT 换端口`);
            }
            throw e;
        }
        ws.attach(server.httpServer);
        const shell = await assembleResult.attachShellGate(server.httpServer);
        console.log(`[cloudcli] listening on http://localhost:${addr.port} (agent=${agent})`);

        ctx.effect(() => () => {
            assembleResult.misc.stopScheduler();
            server.stop();
            ws.close();
            shell.close();
        });
    },
};
