// ============================================================
// projects —— CloudCLI 项目快照契约（单默认项目）
//
// 我们无多项目概念：单一默认项目承载全部会话。注意 CloudCLI 的
// GET /api/projects 是裸数组（无信封），archived/:id/sessions 各有
// 自己的形状——逐位对齐。
// ============================================================

import { PROVIDER } from './providers.js';

export function createProjects({ store, defaultProjectId = 'default', defaultProjectName = 'Agent', projectPath = '' }) {
    const summary = (s) => ({
        id: s.id,
        provider: PROVIDER,
        summary: s.summary || s.id,
        messageCount: 0,
        lastActivity: s.updatedAt ?? new Date().toISOString(),
        forkedFromSessionId: null,
        forkAncestors: [],
    });

    const routes = [
        // 裸数组（契约例外——CloudCLI 前端直接 res.json(projects)）
        ['GET', '/api/projects', async ({ jsonRaw }) => {
            const { sessions } = await store.list();
            const active = sessions.filter((s) => !s.isArchived).map(summary);
            return jsonRaw([{
                projectId: defaultProjectId,
                path: projectPath,
                displayName: defaultProjectName,
                fullPath: projectPath,
                isStarred: false,
                sessions: active,
                sessionMeta: { hasMore: false, total: active.length },
            }]);
        }],
        ['GET', '/api/projects/archived', async ({ ok }) => {
            const { sessions } = await store.list();
            return ok({
                projects: [{
                    projectId: defaultProjectId,
                    path: projectPath,
                    displayName: defaultProjectName,
                    fullPath: projectPath,
                    isStarred: false,
                    isArchived: true,
                    sessions: sessions.filter((s) => s.isArchived).map(summary),
                    sessionMeta: { hasMore: false, total: 0 },
                }],
            });
        }],
        ['GET', '/api/projects/:projectId/sessions', async ({ params, query, jsonRaw }) => {
            const limit = Math.min(Number(query.get('limit')) || 20, 200);
            const offset = Math.max(Number(query.get('offset')) || 0, 0);
            const { sessions } = await store.list();
            const active = sessions.filter((s) => !s.isArchived).map(summary);
            return jsonRaw({
                projectId: params.projectId === defaultProjectId ? defaultProjectId : params.projectId,
                sessions: active.slice(offset, offset + limit),
                sessionMeta: { hasMore: offset + limit < active.length, total: active.length },
            });
        }],
    ];

    return { routes };
}
