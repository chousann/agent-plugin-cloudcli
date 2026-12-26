// ============================================================
// server —— cloudcli HTTP 服务（Phase 0：静态 + 健康检查 + 契约占位）
//
// CloudCLI 前端（vendored 构建产物 public/）的同源宿主。后续 Phase 在
// 本骨架上长出 REST 契约（contract/）与 /ws 网关——聊天流经
// chat-client.js 复用 webhook 适配器，本服务零引擎知识。
//
// 鉴权：gateway.cloudcli.token；在场则 /api/* 要求 Bearer（静态/健康放行）。
// 端口：gateway.cloudcli.port ?? env CLOUDCLI_PORT ?? 3002。
// ============================================================

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, 'public');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.webp': 'image/webp',
};

/** CloudCLI REST 信封：{ success, data } / { success:false, error } */
export function createCloudCliServer({ config = {}, agent = 'master', publicDir = PUBLIC_DIR, api } = {}) {
    const ccfg = config.gateway?.cloudcli ?? {};
    // 鉴权归契约层（contract/auth.js 的单用户注册流）——服务级静态 token 门
    // 与前端单一 Authorization 头冲突，弃用（README 已记）。

    const json = (res, code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
    };
    const ok = (res, data = null) => json(res, 200, { success: true, data, error: null });
    const fail = (res, code, message) =>
        json(res, code, { success: false, data: null, error: { code: `HTTP_${code}`, message, details: null } });
    const jsonRaw = (res, data) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
    };

    async function serveStatic(res, pathname) {
        const rel = safeDecode(pathname);
        if (rel == null || rel.includes('..')) return fail(res, 404, 'not found');
        let file = normalize(join(publicDir, rel));
        if (file !== publicDir && !file.startsWith(publicDir + sep)) return fail(res, 404, 'not found');
        try {
            const st = await stat(file);
            if (st.isDirectory()) file = join(file, 'index.html');
        } catch { /* 落到 SPA 回落 */ }
        let data;
        try {
            data = await readFile(file);
        } catch {
            try {
                file = join(publicDir, 'index.html');
                data = await readFile(file);
            } catch {
                return fail(res, 404, 'not found');
            }
        }
        res.writeHead(200, {
            'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
            'Cache-Control': 'no-cache',
        });
        res.end(data);
    }

    const server = createServer(async (req, res) => {
        try {
            const pathname = new URL(req.url, 'http://localhost').pathname;

            if (req.method === 'GET' && pathname === '/health') {
                return json(res, 200, { status: 'ok', timestamp: Date.now() });
            }

            if (pathname.startsWith('/api/')) {
                // 契约路由（index.js 组装）：api(ctx) 返回 true = 已应答
                if (api) {
                    const handled = await api(req, res, { ok: (d) => ok(res, d), fail: (c, m) => fail(res, c, m), json: (c, b) => json(res, c, b), jsonRaw: (d) => jsonRaw(res, d) });
                    if (handled) return;
                }
                return fail(res, 404, `not implemented: ${req.method} ${pathname}`);
            }

            if (req.method !== 'GET' && req.method !== 'HEAD') {
                return fail(res, 405, 'method not allowed');
            }
            return serveStatic(res, pathname);
        } catch (e) {
            if (!res.headersSent) return json(res, 500, { success: false, error: { code: 'HTTP_500', message: e.message } });
            res.end();
        }
    });

    return {
        /** 原始 httpServer（ws 网关挂 upgrade 面用） */
        httpServer: server,
        start(port = ccfg.port ?? process.env.CLOUDCLI_PORT ?? 3002) {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, () => resolve(server.address()));
            });
        },
        stop() {
            return new Promise((resolve) => server.close(() => resolve()));
        },
    };
}

function safeDecode(s) {
    try { return decodeURIComponent(s); } catch { return null; }
}
