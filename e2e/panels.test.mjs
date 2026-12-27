// ============================================================
// 面板 e2e：文件树+编辑器（读/改/存）/ git（更改→暂存→提交→历史）/
// 终端（PTY 回显）/ 调度（列表+取消）/ 设置（外观持久化 + MCP/插件区）
// 工作区 = startStack 的 tmp 根（ccfg.root 锚定，git init 后即面板根）
// ============================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchBrowser, startStack, registerAndEnterWorkspace, newSession, scripts, installHangWatchdog, VIS } from './helpers.mjs';

installHangWatchdog(240_000);

const run = promisify(execFile);

test('面板：文件/编辑器/git/调度/设置', async () => {
    const stack = await startStack({ onTurn: scripts.thinkingToolFinal('好的') });
    const root = stack.root;

    // 工作区文件 + git 仓库（.gitignore 遮运行时目录，别污染更改视图）
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, '.gitignore'), 'sessions/\ncloudcli/\n');
    await writeFile(join(root, 'readme.md'), '# e2e 工作区\n原文内容行');
    await writeFile(join(root, 'src', 'app.js'), 'console.log("app");\n');
    await run('git', ['init', '-q'], { cwd: root });
    await run('git', ['config', 'user.email', 'e2e@test'], { cwd: root });
    await run('git', ['config', 'user.name', 'e2e'], { cwd: root });
    await run('git', ['add', '.'], { cwd: root });
    await run('git', ['commit', '-qm', 'init'], { cwd: root });

    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));
    const consoleErrs = [];
    const schedWsFrames = [];
    page.on('websocket', (ws) => {
        if (!ws.url().includes('/ws')) return;
        ws.on('framereceived', (f) => { if (String(f.payload).includes('scheduled')) schedWsFrames.push(String(f.payload).slice(0, 140)); });
    });
    page.on('console', (m) => { if (m.type() === 'error') consoleErrs.push(m.text()); });
    page.on('response', (r) => { if (r.status() >= 400) consoleErrs.push(`HTTP ${r.status()} ${r.url()}`); });
    const fileReqs = [];
    page.on('request', (r) => { if (r.url().includes('file-tree')) fileReqs.push(r.method() + ' ' + r.url()); });
    page.on('response', async (r) => {
        if (r.url().includes('/file') && !r.url().includes('file-tree')) return;
        if (r.url().includes('file-tree') && r.request().method() === 'GET' && r.url().includes('file')) {
            try { consoleErrs.push(`FILE RESP ${r.status()} ${r.url()} → ${(await r.text()).slice(0, 120)}`); } catch { /* body 已消费 */ }
        }
    });

    try {
        await registerAndEnterWorkspace(page, stack.base);
        console.log('[step] registered');
        const composer = await newSession(page);
        console.log('[step] session');
        // 新建会话是客户端乐观对象——发一条消息让会话落服务端（URL 变 /session/:id）
        await composer.fill('预备');
        await composer.press('Enter');
        await page.getByText('好的').first().waitFor(VIS);

        // ---- 文件面板：树 + 读文件 + 编辑保存落盘 ----
        console.log('[step] files tab');
        await page.getByRole('tab', { name: '文件' }).click();
        await page.getByText('readme.md').first().waitFor(VIS);
        await page.getByText('readme.md').first().click();
        try {
            await page.getByText('原文内容行').first().waitFor({ state: 'visible', timeout: 8000 });
        } catch {
            console.log('[diag] files DOM =', (await page.evaluate(() => document.body.innerText)).split('\n').filter(Boolean).slice(0, 50).join(' | '));
            console.log('[diag] cm-editor =', await page.evaluate(() => document.querySelectorAll('.cm-editor, .cm-content, [contenteditable="true"]').length));
            console.log('[diag] pageErrors =', pageErrors.join('\n'));
            console.log('[diag] fileReqs =', fileReqs.join('\n'));
            console.log('[diag] console/HTTP =', consoleErrs.join('\n'));
            throw new Error('编辑器内容未出现');
        }
        const cm = page.locator('.cm-content');
        await cm.first().waitFor(VIS);
        await cm.first().click();
        await page.keyboard.press('Control+End');
        await page.keyboard.type('\n追加的新行');
        await page.locator('button[title="保存"]').click();
        await page.waitForTimeout(600);
        const saved = await readFile(join(root, 'readme.md'), 'utf8');
        assert.ok(saved.includes('追加的新行'), '编辑落盘');

        // ---- git 面板：更改可见 → 选中文件 → 提交（确认）→ 历史可见 ----
        console.log('[step] git tab');
        await page.getByRole('tab', { name: '源代码管理' }).click();
        await page.getByText('readme.md').first().waitFor(VIS);
        // 选中更改文件（可见的 readme.md 行内复选框——文件树同名节点在隐藏 tab）
        const visibleName = page.getByText('readme.md', { exact: true }).and(page.locator(':visible')).first();
        const check = visibleName.locator('xpath=preceding::input[@type="checkbox"][1]');
        await check.waitFor(VIS);
        if (!(await check.isChecked())) await check.click();
        await page.getByPlaceholder(/提交信息/).fill('e2e 提交');
        await page.getByRole('button', { name: '提交', exact: true }).click();
        await page.getByText('确认操作').first().waitFor(VIS);
        await page.getByRole('button', { name: '确认', exact: true }).click();
        await page.getByText('确认操作').waitFor({ state: 'detached', timeout: 10_000 });
        await page.getByRole('tab', { name: '提交', exact: true }).click();
        try {
            await page.getByText('e2e 提交').first().waitFor(VIS);
        } catch (e) {
            const log = await run('git', ['log', '--oneline'], { cwd: root }).then((r) => r.stdout).catch((err) => String(err.message));
            const status = await run('git', ['status', '--short'], { cwd: root }).then((r) => r.stdout).catch((err) => String(err.message));
            console.log('[diag] git log =', log);
            console.log('[diag] git status =', status);
            console.log('[diag] console/HTTP =', consoleErrs.filter((l) => l.includes('git') || l.includes('HTTP 5')).join('\n'));
            console.log('[diag] DOM =', (await page.evaluate(() => document.body.innerText)).split('\n').filter(Boolean).slice(0, 90).join(' | '));
            throw e instanceof Error ? e : new Error('历史不见新提交');
        }
        const log = await run('git', ['log', '--oneline', '-1'], { cwd: root });
        assert.ok(log.stdout.includes('e2e 提交'), 'git log 含新提交');

        // ---- 调度：种子一条 → composer 列表可见 → 取消 ----
        console.log('[step] scheduler');
        const token = await page.evaluate(() => localStorage.getItem('auth-token'));
        const sid = page.url().match(/session\/([^/?#]+)/)?.[1];
        const created = await (await fetch(stack.base + '/api/scheduled-messages', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, content: '定时巡检消息', scheduledFor: new Date(Date.now() + 3600_000).toISOString() }),
        })).json();
        assert.ok(created.data?.id ?? created.id, `创建成功（sid=${sid} resp=${JSON.stringify(created).slice(0, 160)}）`);
        await page.getByRole('tab', { name: '聊天' }).click();
        try {
            await page.getByText('定时巡检消息').first().waitFor(VIS);
        } catch {
            const listInPage = await page.evaluate(async (s) => {
                const t = localStorage.getItem('auth-token');
                const r = await fetch(`/api/scheduled-messages?sessionId=${s}`, { headers: { Authorization: `Bearer ${t}` } });
                return { status: r.status, body: (await r.text()).slice(0, 200), url: location.pathname };
            }, sid);
            console.log('[diag] sched list in page =', JSON.stringify(listInPage));
            console.log('[diag] sched ws frames =', schedWsFrames.join(' | ') || '(无)');
            throw new Error('调度列表未见条目');
        }
        await page.getByRole('button', { name: '取消定时消息' }).first().click();
        await page.getByText('定时巡检消息').waitFor({ state: 'detached', timeout: 10_000 });

        // ---- 设置：外观深色切换持久化 + MCP/插件区渲染 ----
        console.log('[step] settings');
        await page.getByRole('button', { name: /^设置$/ }).first().click();
        const settingsDialog = page.getByRole('dialog');
        await settingsDialog.getByText('外观').first().waitFor(VIS);
        await settingsDialog.getByText('外观').first().click();
        const darkToggle = settingsDialog.getByRole('switch', { name: /深色模式|Dark mode/i }).first();
        if (await darkToggle.count()) {
            await darkToggle.click();
            await page.waitForTimeout(400);
            const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
            await page.keyboard.press('Escape');
            await page.reload();
            await page.getByText(/新建会话|新会话/).first().waitFor(VIS);
            assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), isDark, '主题持久化');
        } else {
            await page.keyboard.press('Escape');
        }
        await page.getByRole('button', { name: /^设置$/ }).first().click();
        await page.getByText('MCP 服务器').first().waitFor(VIS);
        await page.getByText('插件').first().waitFor(VIS);

        assert.deepEqual(pageErrors, [], `页面未捕获异常：\n${pageErrors.join('\n---\n')}`);
    } finally {
        await browser.close().catch(() => {});
        await stack.stop();
    }
}, 300_000);
