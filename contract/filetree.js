// ============================================================
// filetree —— CloudCLI 文件树/编辑器契约（12 端点子集）
//
// 单项目世界：projectId 参数忽略，根 = daemon cwd（gateway.cloudcli.root
// 可覆写）。安全：一切项目内路径 resolve 后必须仍在根内（沙箱）；
// browse-filesystem/create-folder 面向项目选择器，按设计走绝对路径，
// 限定在 HOME 与项目根之下。
// 树构建：递归 readdir（深度/数量上限防大仓爆炸），忽略 node_modules/.git
// + .gitignore 顶层名字（粗粒度——无目录级 gitignore 语义，够 UI 用）。
// upload 端点占位 501——Phase 5 与 assets 共用一个 multipart 解析器。
// ============================================================

import { readdir, readFile, writeFile, stat, mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve, dirname, basename, relative, extname, sep } from 'node:path';
import { homedir } from 'node:os';

const MAX_DEPTH = 12;
const MAX_ENTRIES = 20000;
const ALWAYS_IGNORE = new Set(['node_modules', '.git', 'dist', '.next', '.cache', '__pycache__', '.state']);

const BLOB_MIME = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
    '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
    '.mp4': 'video/mp4', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

/** 沙箱 join：相对根解析 + 越界拒绝（返回 null） */
function safeJoin(root, rel) {
    if (typeof rel !== 'string' || rel === '') return root;
    const clean = rel.replace(/^[/\\]+/, '');
    const abs = resolve(root, clean);
    if (abs !== root && !abs.startsWith(root + sep)) return null;
    return abs;
}

async function loadIgnoreNames(root) {
    try {
        const text = await readFile(join(root, '.gitignore'), 'utf8');
        return new Set(text.split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('#') && !l.startsWith('!') && !l.includes('/'))
            .map((l) => l.replace(/^\*/, '')));
    } catch {
        return new Set();
    }
}

async function buildTree(dir, root, ignore, depth, counter) {
    const out = [];
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        if (counter.n >= MAX_ENTRIES) break;
        if (ALWAYS_IGNORE.has(e.name) || ignore.has(e.name)) continue;
        counter.n += 1;
        const abs = join(dir, e.name);
        const rel = relative(root, abs) || e.name;
        if (e.isDirectory()) {
            out.push({
                name: e.name,
                type: 'directory',
                path: rel,
                children: depth < MAX_DEPTH ? await buildTree(abs, root, ignore, depth + 1, counter) : [],
            });
        } else if (e.isFile()) {
            let size, modified;
            try { const st = await stat(abs); size = st.size; modified = st.mtime.toISOString(); } catch { /* 竞态 */ }
            out.push({ name: e.name, type: 'file', path: rel, size, modified });
        }
    }
    out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
    return out;
}

export function createFileTree({ rootDir, io = { readdir, readFile, writeFile, stat, mkdir, rename, rm } } = {}) {
    const root = resolve(rootDir);

    const routes = [
        // 裸数组——useFileTreeData/useFileMentions 直接 response.json() as FileTreeNode[]（信封会被当树 → .map 崩）
        ['GET', '/api/file-tree/projects/:projectId/files', async ({ jsonRaw }) => {
            const ignore = await loadIgnoreNames(root);
            const tree = await buildTree(root, root, ignore, 0, { n: 0 });
            return jsonRaw(tree);
        }],
        ['GET', '/api/file-tree/projects/:projectId/file', async ({ query, jsonRaw, fail }) => {
            const abs = safeJoin(root, query.get('filePath') ?? '');
            if (!abs) return fail(400, 'path escapes project root');
            try {
                const content = await io.readFile(abs, 'utf8');
                const st = await io.stat(abs);
                // 裸载荷：前端 readApiJson 不剥信封，编辑器直读 body.content
                // （套信封 → content undefined → normalizeLineEndings 白屏，
                //  2026-12-27 浏览器 e2e「文件面板打开即崩」事故）
                return jsonRaw({ filePath: query.get('filePath'), content, lastModified: st.mtime.toISOString() });
            } catch {
                return fail(404, 'file not found');
            }
        }],
        ['PUT', '/api/file-tree/projects/:projectId/file', async ({ body, ok, fail }) => {
            const abs = safeJoin(root, body?.filePath ?? '');
            if (!abs) return fail(400, 'path escapes project root');
            if (typeof body?.content !== 'string') return fail(400, 'content required');
            try {
                await io.mkdir(dirname(abs), { recursive: true });
                await io.writeFile(abs, body.content);
                return ok({ filePath: body.filePath, saved: true });
            } catch (e) {
                return fail(500, e.message);
            }
        }],
        // 原始字节（图片预览等）：绕信封直写
        ['GET', '/api/file-tree/projects/:projectId/files/content', async ({ query, res, fail }) => {
            const abs = safeJoin(root, query.get('path') ?? '');
            if (!abs) return fail(400, 'path escapes project root');
            try {
                const buf = await io.readFile(abs);
                res.writeHead(200, {
                    'Content-Type': BLOB_MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream',
                    'Cache-Control': 'no-cache',
                });
                res.end(buf);
                return;
            } catch {
                return fail(404, 'file not found');
            }
        }],
        ['POST', '/api/file-tree/projects/:projectId/files/create', async ({ body, ok, fail }) => {
            const dir = safeJoin(root, body?.path ?? '');
            const name = basename(String(body?.name ?? ''));
            if (!dir || !name || name === '.' || name === '..') return fail(400, 'invalid path or name');
            if (!['file', 'directory'].includes(body?.type)) return fail(400, 'type must be file|directory');
            const abs = join(dir, name);
            if (abs !== root && !abs.startsWith(root + sep)) return fail(400, 'path escapes project root');
            try {
                if (body.type === 'directory') await io.mkdir(abs, { recursive: true });
                else { await io.mkdir(dirname(abs), { recursive: true }); await io.writeFile(abs, ''); }
                return ok({ path: relative(root, abs), type: body.type });
            } catch (e) {
                return fail(500, e.message);
            }
        }],
        ['PUT', '/api/file-tree/projects/:projectId/files/rename', async ({ body, ok, fail }) => {
            const oldAbs = safeJoin(root, body?.oldPath ?? '');
            const newName = basename(String(body?.newName ?? ''));
            if (!oldAbs || !newName || newName === '.' || newName === '..') return fail(400, 'invalid oldPath or newName');
            const newAbs = join(dirname(oldAbs), newName);
            if (!newAbs.startsWith(root + sep)) return fail(400, 'path escapes project root');
            try {
                await io.rename(oldAbs, newAbs);
                return ok({ path: relative(root, newAbs) });
            } catch (e) {
                return fail(500, e.message);
            }
        }],
        ['DELETE', '/api/file-tree/projects/:projectId/files', async ({ body, ok, fail }) => {
            const abs = safeJoin(root, body?.path ?? '');
            if (!abs || abs === root) return fail(400, 'invalid path');
            if (!['file', 'directory'].includes(body?.type)) return fail(400, 'type required');
            try {
                await io.rm(abs, { recursive: body.type === 'directory', force: true });
                return ok({ deleted: body.path });
            } catch (e) {
                return fail(500, e.message);
            }
        }],
        ['GET', '/api/file-tree/upload-limits', async ({ ok }) =>
            ok({ maximumFileSizeMegabytes: 200, maximumFileCount: 20 })],

        // ---- 项目选择器：绝对路径浏览（HOME 与项目根之下） ----
        ['GET', '/api/file-tree/browse-filesystem', async ({ query, ok }) => {
            const home = homedir();
            let dir = query.get('path') || home;
            dir = resolve(dir);
            const allowed = dir === home || dir.startsWith(home + sep) || dir === root || dir.startsWith(root + sep);
            if (!allowed) dir = home;
            const suggestions = [];
            try {
                for (const e of await io.readdir(dir, { withFileTypes: true })) {
                    if (!e.isDirectory() || e.name.startsWith('.')) continue;
                    suggestions.push({ name: e.name, path: join(dir, e.name), isDirectory: true });
                }
            } catch { /* 不可读目录 → 空建议 */ }
            suggestions.sort((a, b) => a.name.localeCompare(b.name));
            const parent = dirname(dir);
            return ok({ path: dir, parentPath: parent !== dir ? parent : null, suggestions });
        }],
        ['POST', '/api/file-tree/create-folder', async ({ body, ok, fail }) => {
            const p = resolve(String(body?.path ?? ''));
            const home = homedir();
            const allowed = p.startsWith(home + sep) || p.startsWith(root + sep);
            if (!allowed) return fail(400, 'path outside allowed roots');
            try {
                await io.mkdir(p, { recursive: true });
                return ok({ path: p, created: true });
            } catch (e) {
                return fail(500, e.message);
            }
        }],

        // multipart 上传：Phase 5 与 /api/assets 共用解析器后实现
        ['POST', '/api/file-tree/projects/:projectId/files/upload', async ({ fail }) =>
            fail(501, 'upload arrives with Phase 5 (shared multipart parser)')],
    ];

    return { routes };
}
