// ============================================================
// sessions —— cloudcli 会话数据（元数据 CRUD + memory.json 投影）
//
// 两层数据：
//   · 会话本体：.myagent/.memory/sessions/<agent>/<sid>/memory.json
//     （memory 插件落盘的对话历史——与所有平台共享的真相源）
//   · UI 元数据：.myagent/.memory/cloudcli/sessions.json（本插件私有）
//     —— CloudCLI 概念的改名/归档/pin/创建时间/消息计数等，纯展示层
//     增补，不触碰会话本体（删除会话 = 本体目录 + 元数据一并清）。
//
// 根锚定：与 vanilla webui 同法（向上步行找含 .myagent 的目录），
// 可注入 root 供单测。
// ============================================================

import { readdir, readFile, stat, writeFile, mkdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export function validSid(sid) {
    return typeof sid === 'string' && /^[\w.@-]+$/.test(sid) && sid !== '.' && sid !== '..';
}

let cachedRoot;
/** 状态根：.myagent/.memory 优先；不可达（开发位运行等）→ 包内 .state 兜底
 *  ——dev 位天然与真实会话隔离；installed 位恒走正典路径 */
export async function stateRoot() {
    return (await locateMemoryRoot()) ?? join(here, '.state');
}

export async function locateMemoryRoot(startDir = here) {
    if (cachedRoot !== undefined) return cachedRoot;
    let dir = startDir;
    for (let i = 0; i < 12; i++) {
        try {
            await stat(join(dir, '.myagent'));
            cachedRoot = join(dir, '.myagent', '.memory');
            return cachedRoot;
        } catch { /* 上行 */ }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    cachedRoot = null;
    return null;
}

/**
 * 会话存储工厂。
 * @param {{ root?: string|null, agent?: string, io?: object }} opts
 */
export function createSessionStore({ root = null, agent = 'master', io = { readdir, readFile, writeFile, mkdir, rm, stat } } = {}) {
    let resolved = root;

    async function memRoot() {
        if (!resolved) resolved = await stateRoot();
        return resolved;
    }
    async function metaFile() {
        const r = await memRoot();
        return r ? join(r, 'cloudcli', 'sessions.json') : null;
    }

    async function readMeta() {
        const f = await metaFile();
        if (!f) return { sessions: {} };
        try {
            const raw = JSON.parse(await io.readFile(f, 'utf8'));
            return { sessions: raw?.sessions ?? {} };
        } catch {
            return { sessions: {} };
        }
    }

    async function writeMeta(meta) {
        const f = await metaFile();
        if (!f) throw new Error('cloudcli: .myagent 根不可达，无法持久化会话元数据');
        try {
            await io.writeFile(f, JSON.stringify(meta, null, '\t'));
        } catch (e) {
            if (e.code === 'ENOENT') {
                await io.mkdir(dirname(f), { recursive: true });
                await io.writeFile(f, JSON.stringify(meta, null, '\t'));
            } else throw e;
        }
    }

    return {
        /** 会话本体目录清单（mtime 倒序）；根不可达 → { degraded: true } */
        async listOnDisk() {
            const r = await memRoot();
            if (!r) return { degraded: true, sessions: [] };
            const dir = join(r, 'sessions', agent);
            let entries;
            try {
                entries = await io.readdir(dir, { withFileTypes: true });
            } catch (e) {
                if (e.code === 'ENOENT') return { degraded: false, sessions: [] };
                throw e;
            }
            const out = [];
            for (const e of entries) {
                if (!e.isDirectory()) continue;
                try {
                    const st = await io.stat(join(dir, e.name));
                    out.push({ id: e.name, mtime: st.mtimeMs });
                } catch { /* 竞态消失 */ }
            }
            out.sort((a, b) => b.mtime - a.mtime);
            return { degraded: false, sessions: out };
        },

        /** 合并视图：磁盘会话 ∪ 仅存元数据的会话（已删档/异机）+ UI 元数据 */
        async list() {
            const [{ degraded, sessions: disk }, meta] = await Promise.all([this.listOnDisk(), readMeta()]);
            const byId = new Map();
            for (const d of disk) {
                byId.set(d.id, {
                    id: d.id,
                    updatedAt: new Date(d.mtime).toISOString(),
                    exists: true,
                    ...(meta.sessions[d.id] ?? {}),
                });
            }
            for (const [id, m] of Object.entries(meta.sessions)) {
                if (!byId.has(id)) byId.set(id, { id, updatedAt: m.updatedAt ?? null, exists: false, ...m });
            }
            return { degraded, sessions: [...byId.values()] };
        },

        async get(sid) {
            if (!validSid(sid)) return null;
            const meta = await readMeta();
            return meta.sessions[sid] ?? null;
        },

        /** 元数据局部更新（upsert） */
        async update(sid, patch) {
            if (!validSid(sid)) throw new Error('invalid session id');
            const meta = await readMeta();
            const cur = meta.sessions[sid] ?? {};
            meta.sessions[sid] = { ...cur, ...patch, updatedAt: new Date().toISOString() };
            await writeMeta(meta);
            return meta.sessions[sid];
        },

        async remove(sid) {
            if (!validSid(sid)) throw new Error('invalid session id');
            const meta = await readMeta();
            delete meta.sessions[sid];
            await writeMeta(meta);
        },

        /** 删除会话（本体目录 + 元数据）；本体不存在也幂等成功 */
        async deleteDeep(sid) {
            if (!validSid(sid)) throw new Error('invalid session id');
            const r = await memRoot();
            if (r) {
                await io.rm(join(r, 'sessions', agent, sid), { recursive: true, force: true }).catch(() => {});
            }
            await this.remove(sid);
        },

        /** AGENT.md 配置路径（.myagent/config——.memory 的姊妹目录）；根不可达 → null */
        async configPath() {
            const r = await memRoot();
            return r ? join(dirname(r), 'config', 'AGENT.md') : null;
        },

        /** memory.json 原始投影（role/content/time 数组）；不存在 → null */
        async readMemory(sid) {
            if (!validSid(sid)) return null;
            const r = await memRoot();
            if (!r) return null;
            let raw;
            try {
                raw = JSON.parse(await io.readFile(join(r, 'sessions', agent, sid, 'memory.json'), 'utf8'));
            } catch {
                return null;
            }
            if (!Array.isArray(raw)) return null;
            return raw.map((m) => ({
                role: m?.role ?? 'assistant',
                content: typeof m?.content === 'string' ? m.content : '',
                time: typeof m?.time === 'string' ? m.time : null,
            }));
        },
    };
}
