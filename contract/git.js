// ============================================================
// git —— CloudCLI git 面板契约（核心子集）
//
// 覆盖：status/diff/branches/commits/remote-status + 全部写操作
// （stage/unstage/commit/checkout/branch 三件套/fetch/pull/push/
// publish/discard/deleteUntracked/revert/init/initialCommit）+
// generateCommitMessage（走本引擎 LLM，专用 helper 会话）。
// 降级 501：Compare 类（branch-diff/commit-diff/file-with-diff）与
// worktrees——前端对应标签页报错降级，README 已记。
// DTO 对齐前端 src/shared/types.ts（GitStatusResponse 等）。
// ============================================================

import { execFile } from 'node:child_process';

const GIT_TIMEOUT = 30000;

function runGit(root, args) {
    return new Promise((resolve) => {
        execFile('git', args, { cwd: root, timeout: GIT_TIMEOUT, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? '', code: err?.code });
        });
    });
}

export function createGit({ rootDir, chatRaw } = {}) {
    const root = rootDir;

    async function isRepo() {
        const r = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
        return r.ok && r.stdout.trim() === 'true';
    }

    async function statusPayload() {
        if (!(await isRepo())) {
            return { notGitRepository: true, error: 'not a git repository' };
        }
        const r = await runGit(root, ['status', '--porcelain=v1', '-b', '--untracked-files=all']);
        if (!r.ok) return { error: 'git status failed', details: r.stderr };
        const out = {
            branch: '', modified: [], added: [], deleted: [], untracked: [], staged: [],
        };
        const head = await runGit(root, ['rev-parse', '--verify', 'HEAD']);
        out.hasCommits = head.ok;
        for (const line of r.stdout.split('\n')) {
            if (!line) continue;
            if (line.startsWith('##')) {
                const hm = line.match(/^## (?:No commits yet on |)(\S+?)(?:\.\.\.(\S+))?(?: \[.*\])?$/);
                out.branch = line.includes('no branch') ? '(detached)' : (hm?.[1] ?? '(unknown)');
                continue;
            }
            const x = line[0], y = line[1];
            let path = line.slice(3);
            const arrow = path.indexOf(' -> ');
            if (arrow >= 0) path = path.slice(arrow + 4);   // rename 取新名
            if (x === '?' && y === '?') { out.untracked.push(path); continue; }
            if (x !== ' ' && x !== '?') out.staged.push(path);
            if (y === 'M' || (x === 'M' && y === ' ')) out.modified.push(path);
            if (x === 'A' || y === 'A') out.added.push(path);
            if (x === 'D' || y === 'D') out.deleted.push(path);
        }
        return out;
    }

    // 裸载荷（GitOperationResponse 形状）——useGitPanelController.readJson 直读不揭信封
    const op = (args) => async ({ jsonRaw }) => {
        const r = await runGit(root, args);
        return jsonRaw({ success: r.ok, output: (r.stdout + r.stderr).trim(), error: r.ok ? undefined : 'git failed', details: r.ok ? undefined : r.stderr.trim() });
    };

    const routes = [
        ['GET', '/api/git/status', async ({ jsonRaw }) => jsonRaw(await statusPayload())],
        ['GET', '/api/git/diff', async ({ query, jsonRaw, fail }) => {
            const file = query.get('file') ?? '';
            for (const args of [['diff', 'HEAD', '--', file], ['diff', '--', file], ['diff', '--cached', '--', file]]) {
                const r = await runGit(root, args);
                if (r.ok) return jsonRaw({ diff: r.stdout });
            }
            return fail(500, 'git diff failed');
        }],
        ['GET', '/api/git/branches', async ({ jsonRaw }) => {
            const r = await runGit(root, ['branch', '--format=%(refname:short)%09%(HEAD)']);
            if (!r.ok) return jsonRaw({ branches: [], error: 'git branch failed' });
            const branches = r.stdout.split('\n').filter(Boolean).map((l) => {
                const [name, head] = l.split('\t');
                return name;
            });
            return jsonRaw({ branches });
        }],
        ['GET', '/api/git/commits', async ({ query, jsonRaw }) => {
            const limit = Math.min(Number(query.get('limit')) || 50, 500);
            const r = await runGit(root, ['log', `-n`, String(limit), '--pretty=format:%H␟%an␟%ae␟%aI␟%s␟%D␟%P']);
            // { commits } 对象（useGitPanelController 读 data.commits）——裸数组
            // 会被当空历史（2026-12-27 浏览器 e2e「未找到提交」事故）
            if (!r.ok) return jsonRaw({ commits: [], error: 'git log failed' });
            const commits = r.stdout.split('\n').filter(Boolean).map((line) => {
                const [hash, author, email, date, message, refs, parents] = line.split('␟');
                // refs 必须 string[]（%D 逗号分隔）——前端 commit.refs.map，
                // 字符串无 .map → 历史视图白屏（2026-12-27 浏览器 e2e 事故）
                return { hash, author, email, date, message, refs: (refs || '').split(', ').map((s) => s.trim()).filter(Boolean), parents: (parents || '').split(' ').filter(Boolean) };
            });
            return jsonRaw({ commits });
        }],
        ['GET', '/api/git/remote-status', async ({ jsonRaw }) => {
            const remotes = await runGit(root, ['remote']);
            if (!remotes.ok || !remotes.stdout.trim()) return jsonRaw({ hasRemote: false });
            const r = await runGit(root, ['status', '--porcelain=v1', '-b']);
            const m = r.stdout.match(/^## (\S+?)(?:\.\.\.(\S+))?(?: \[ahead (\d+)(?:, behind (\d+))?\])?/);
            const out = {
                hasRemote: true,
                hasUpstream: Boolean(m?.[2]),
                branch: m?.[1] ?? null,
                remoteBranch: m?.[2] ?? null,
                remoteName: remotes.stdout.split('\n')[0] || null,
                ahead: Number(m?.[3] ?? 0),
                behind: Number(m?.[4] ?? 0),
                isUpToDate: !m?.[3] && !m?.[4],
            };
            return jsonRaw(out);
        }],
        ['POST', '/api/git/checkout', (ctx) => op(['checkout', String(ctx.body?.branch ?? '')])(ctx)],
        ['POST', '/api/git/create-branch', (ctx) => op(['checkout', '-b', String(ctx.body?.branch ?? '')])(ctx)],
        ['POST', '/api/git/delete-branch', (ctx) => op(['branch', '-D', String(ctx.body?.branch ?? '')])(ctx)],
        ['POST', '/api/git/fetch', (ctx) => op(['fetch', '--all'])(ctx)],
        ['POST', '/api/git/pull', (ctx) => op(['pull', '--ff-only'])(ctx)],
        ['POST', '/api/git/push', (ctx) => op(['push'])(ctx)],
        ['POST', '/api/git/publish', (ctx) => op(['push', '-u', 'origin', String(ctx.body?.branch ?? '')])(ctx)],
        ['POST', '/api/git/discard', (ctx) => op(['checkout', '--', String(ctx.body?.file ?? '')])(ctx)],
        ['POST', '/api/git/delete-untracked', (ctx) => op(['clean', '-f', '--', String(ctx.body?.file ?? '')])(ctx)],
        ['POST', '/api/git/revert-local-commit', (ctx) => op(['reset', '--mixed', 'HEAD~1'])(ctx)],
        ['POST', '/api/git/init', (ctx) => op(['init'])(ctx)],
        ['POST', '/api/git/initial-commit', (ctx) => op(['commit', '--allow-empty', '-m', 'Initial commit'])(ctx)],
        ['POST', '/api/git/stage', (ctx) => op(['add', '--', ...(Array.isArray(ctx.body?.files) ? ctx.body?.files.map(String) : [])])(ctx)],
        ['POST', '/api/git/unstage', (ctx) => op(['reset', 'HEAD', '--', ...(Array.isArray(ctx.body?.files) ? ctx.body?.files.map(String) : [])])(ctx)],
        ['POST', '/api/git/commit', (ctx) => op(['commit', '-m', String(ctx.body?.message ?? ''), ...(Array.isArray(ctx.body?.files) && ctx.body?.files.length ? ['--', ...ctx.body?.files.map(String)] : [])])(ctx)],

        // generateCommitMessage：diff 摘要 → 本引擎 LLM 单发（专用 helper 会话）
        ['POST', '/api/git/generate-commit-message', async ({ body, ok, fail }) => {
            if (!chatRaw) return fail(501, 'LLM 未配置');
            const files = Array.isArray(ctx.body?.files) ? ctx.body?.files.map(String) : [];
            const diff = await runGit(root, ['diff', 'HEAD', '--', ...files]);
            const prompt = `请为以下改动生成一条简洁的 conventional commit 消息（只输出消息本身，一行）：\n${(diff.stdout || '').slice(0, 8000)}`;
            try {
                const message = await chatRaw({ messages: [{ role: 'user', content: prompt }], sessionId: 'cloudcli-git-helper' });
                return ok({ message: String(message ?? '').trim().split('\n')[0] });
            } catch (e) {
                return fail(500, e.message);
            }
        }],

        // Compare 类：降级（前端标签页报错降级）
        ['GET', '/api/git/branch-diff', async ({ fail }) => fail(501, 'branch-diff 将在后续 Phase 提供')],
        ['GET', '/api/git/branch-diff/file', async ({ fail }) => fail(501, 'branch-diff/file 将在后续 Phase 提供')],
        ['GET', '/api/git/commit-diff', async ({ fail }) => fail(501, 'commit-diff 将在后续 Phase 提供')],
        ['GET', '/api/git/file-with-diff', async ({ fail }) => fail(501, 'file-with-diff 将在后续 Phase 提供')],
    ];

    return { routes };
}
