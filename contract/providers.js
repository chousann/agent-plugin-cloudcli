// ============================================================
// providers —— CloudCLI provider 契约（单 provider 'myagent'）
//
// 能力矩阵按实测裁定：ask_user → permission 面板（supportsPermissionRequests）
// 与 usage 计量开；steer/side-question/fork/编辑/effort 关——前端按矩阵
// 自动降级。会话 CRUD 映射 sessions.js 存储；历史 = memory.json 投影为
// NormalizedMessage（扁平 kind 载荷——text 行 = role+content）。
// ============================================================

import { randomUUID } from 'node:crypto';

export const PROVIDER = 'myagent';

export const CAPABILITIES = {
    provider: PROVIDER,
    permissionModes: ['default'],
    defaultPermissionMode: 'default',
    supportsImages: false,
    supportsFiles: false,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: false,
    effortLevels: [],
    supportsMessageEditing: false,
    supportsSessionForking: false,
    supportsSideQuestions: false,
    supportsSteering: false,
    supportsContextClearing: false,
};

/**
 * memory.json 行 → NormalizedMessage（历史投影）：
 *   user           → text/user
 *   tool           → tool_use + tool_result 对（解析引擎的
 *                    `[Tool <name> returned: "<JSON串>"]` 包装）
 *   assistant 中间轮（后随 tool 行）→ 跳过（引擎约定不展示）
 *   assistant 末轮 → text/assistant
 *   system/developer → 跳过（提示基线，非对话内容）
 */
function toNormalized(sid, rows) {
    const out = [];
    let anchor = -1;   // 回合锚 = 该回合 user 行序号（live 侧 base 同源——id 对齐才能跨源去重）
    let toolSeq = 0;   // 回合内工具序号（live translate 同步计数）
    (rows ?? []).forEach((m, i) => {
        const base = {
            sessionId: sid,
            timestamp: m.time ?? new Date().toISOString(),
            provider: PROVIDER,
        };
        if (m.role === 'user') {
            anchor = i;
            toolSeq = 0;
            out.push({ ...base, id: `${sid}-${anchor}`, transcriptAnchorId: `${sid}-${anchor}`, kind: 'text', role: 'user', content: m.content });
            return;
        }
        if (m.role === 'tool') {
            const parsed = parseToolMemoryRow(m.content);
            const toolId = anchor >= 0 ? `${sid}-${anchor}-t${toolSeq}` : `${sid}-${i}`;
            toolSeq += 1;
            // 子代理委派（agent_*）挂 subagent 元数据 → 前端渲染独立整卡（头像可见）
            const subagent = /^agent[_-]/.test(parsed.toolName)
                ? { id: toolId, name: parsed.toolName.replace(/^agent[_-]/, ''), status: 'completed' }
                : undefined;
            out.push({ ...base, id: `${toolId}-use`, kind: 'tool_use', toolName: parsed.toolName, toolInput: {}, toolId, subagent });
            // 顶层 content 必须在场（toolResultSource 读消息本体的 tr.content）
            out.push({ ...base, id: `${toolId}-res`, kind: 'tool_result', toolId, content: parsed.result, isError: false, toolResult: { content: parsed.result, isError: false } });
            return;
        }
        if (m.role === 'assistant') {
            // 中间轮（后随 tool 行）整行跳过——引擎约定「ReAct 中间轮产物不展示给用户」，
            // 对话记录只保留 user / 工具卡 / 最终回复（与 live 视图一致）
            if (rows[i + 1]?.role === 'tool') return;
            const id = anchor >= 0 ? `${sid}-${anchor}-final` : `${sid}-${i}`;
            out.push({ ...base, id, transcriptAnchorId: id, kind: 'text', role: 'assistant', content: m.content });
        }
        // system/developer：跳过
    });
    return out;
}

/** `[Tool name returned: "<escaped>"]` → { toolName, result }（解不开引号则整体为 result） */
function parseToolMemoryRow(content) {
    const m = String(content ?? '').match(/^\[Tool\s+(\S+)\s+returned:\s*"([\s\S]*)"\s*\]\s*$/);
    if (!m) return { toolName: 'tool', result: String(content ?? '') };
    let result = m[2];
    try { result = JSON.parse(`"${m[2]}"`); } catch { /* 保留原文 */ }
    return { toolName: m[1], result };
}

export function createProviders({ store, defaultProjectId, defaultProjectName }) {
    const conv = (s) => ({
        sessionId: s.id,
        provider: PROVIDER,
        projectId: defaultProjectId,
        projectDisplayName: defaultProjectName,
        sessionTitle: s.summary || s.id,
        lastActivity: s.updatedAt ?? null,
    });

    const routes = [
        ['GET', '/api/providers/capabilities', async ({ ok }) =>
            ok({ providers: [CAPABILITIES] })],
        ['GET', `/api/providers/${PROVIDER}/capabilities`, async ({ ok }) =>
            ok(CAPABILITIES)],
        ['GET', `/api/providers/${PROVIDER}/auth/status`, async ({ ok }) =>
            ok({ authenticated: true, canAuthenticate: false })],

        // ---- 会话生命周期 ----
        ['POST', '/api/providers/sessions', async ({ body, res, json, broadcast }) => {
            if (!body?.projectPath) {
                return json(400, { success: false, data: null, error: { code: 'PROJECT_PATH_REQUIRED', message: 'projectPath is required', details: null } });
            }
            const sid = randomUUID();
            const sessionName = String(body.initialMessage ?? '').trim().split(/\s+/).slice(0, 4).join(' ').slice(0, 60) || 'New chat';
            await store.update(sid, { summary: sessionName, createdAt: new Date().toISOString() });
            broadcast?.(sessionUpserted(sid, sessionName));
            return json(201, { success: true, data: { sessionId: sid, provider: PROVIDER, projectPath: body.projectPath, sessionName } });
        }],
        ['GET', '/api/providers/sessions/recent', async ({ query, ok }) => {
            const limit = Math.min(Number(query.get('limit')) || 40, 200);
            const offset = Math.max(Number(query.get('offset')) || 0, 0);
            const { sessions } = await store.list();
            const active = sessions.filter((s) => !s.isArchived);
            const page = active.slice(offset, offset + limit);
            return ok({ conversations: page.map(conv), total: active.length, hasMore: offset + limit < active.length });
        }],
        ['GET', '/api/providers/sessions/running', async ({ ok }) => ok([])],
        ['GET', '/api/providers/sessions/archived', async ({ ok }) => {
            const { sessions } = await store.list();
            return ok({
                sessions: sessions.filter((s) => s.isArchived).map((s) => ({
                    sessionId: s.id, provider: PROVIDER,
                    projectId: defaultProjectId, projectPath: null,
                    projectDisplayName: defaultProjectName,
                    sessionTitle: s.summary || s.id,
                    createdAt: s.createdAt ?? null, updatedAt: s.updatedAt ?? null, lastActivity: s.updatedAt ?? null,
                    isProjectArchived: false,
                })),
            });
        }],
        ['GET', '/api/providers/sessions/pinned', async ({ ok }) => {
            const { sessions } = await store.list();
            return ok({
                sessions: sessions.filter((s) => s.isPinned && !s.isArchived).map((s) => ({
                    ...conv(s), forkedFromSessionId: null, forkAncestors: [],
                })),
            });
        }],
        ['GET', '/api/providers/sessions/:sid', async ({ params, ok, fail }) => {
            const s = await store.get(params.sid);
            if (!s) return fail(404, 'session not found');
            return ok({
                sessionId: s.id, provider: PROVIDER, summary: s.summary || s.id,
                createdAt: s.createdAt ?? null, updatedAt: s.updatedAt ?? null,
                lastActivity: s.updatedAt ?? null, isArchived: Boolean(s.isArchived),
                project: { projectId: defaultProjectId, path: '', fullPath: '', displayName: defaultProjectName, isStarred: false, isArchived: false },
            });
        }],
        ['GET', '/api/providers/sessions/:sid/messages', async ({ params, query, ok, fail }) => {
            const rows = await store.readMemory(params.sid);
            if (rows == null && !(await store.get(params.sid))) return fail(404, 'session not found');
            const messages = toNormalized(params.sid, rows);
            const total = messages.length;
            // 尾锚分页（上游契约）：offset 从末尾数——offset:0+limit:N 返回最新
            // N 条，hasMore = 还有更旧；后续 offset 累加取更早窗口。头锚会让
            // 首屏载入最旧一页（2026-12-27 大历史 e2e 实证）
            const limit = query.has('limit') ? Math.max(Number(query.get('limit')) || 0, 0) : null;
            const offset = Math.max(Number(query.get('offset')) || 0, 0);
            const end = Math.max(0, total - offset);
            const start = limit == null ? 0 : Math.max(0, end - limit);
            const page = messages.slice(start, end);
            return ok({
                messages: page, total,
                hasMore: limit == null ? false : start > 0,
                offset, limit,
                tokenUsage: undefined, sideQuestions: [],
            });
        }],
        ['PUT', '/api/providers/sessions/:sid', async ({ params, body, ok, fail, broadcast }) => {
            const summary = String(body?.summary ?? '').trim();
            if (!summary || summary.length > 500) return fail(400, 'summary required (≤500 chars)');
            const s = await store.update(params.sid, { summary });
            broadcast?.(sessionUpserted(params.sid, summary));
            return ok({ sessionId: params.sid, summary });
        }],
        ['DELETE', '/api/providers/sessions/:sid', async ({ params, query, ok, fail, broadcast }) => {
            const force = query.get('force') === 'true' || query.get('force') === '1';
            if (force) {
                await store.deleteDeep(params.sid);
                broadcast?.({ kind: 'session_upserted_removed', sessionId: params.sid });
                return ok({ sessionId: params.sid, action: 'deleted', deletedFromDisk: true });
            }
            await store.update(params.sid, { isArchived: true });
            return ok({ sessionId: params.sid, action: 'archived', deletedFromDisk: false });
        }],
        ['POST', '/api/providers/sessions/:sid/restore', async ({ params, ok }) => {
            await store.update(params.sid, { isArchived: false });
            return ok({ sessionId: params.sid, isArchived: false });
        }],
        ['PUT', '/api/providers/sessions/:sid/pin', async ({ params, body, ok }) => {
            await store.update(params.sid, { isPinned: Boolean(body?.isPinned) }).catch(() => {});
            const { sessions } = await store.list();
            return ok({
                sessions: sessions.filter((s) => s.isPinned && !s.isArchived).map((s) => ({
                    ...conv(s), forkedFromSessionId: null, forkAncestors: [],
                })),
            });
        }],
    ];

    return { routes };
}

function sessionUpserted(sessionId, summary) {
    return {
        kind: 'session_upserted',
        sessionId,
        providerSessionId: null,
        provider: PROVIDER,
        session: { id: sessionId, summary, messageCount: 0, lastActivity: new Date().toISOString(), forkedFromSessionId: null, forkAncestors: [] },
        project: null,
        timestamp: new Date().toISOString(),
    };
}
