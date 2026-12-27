// ============================================================
// 会话管理 UI e2e：改名 / 置顶 / 多会话切换 / 删除 /
// 大历史分页加载（种子 memory.json）
// ============================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchBrowser, startStack, registerAndEnterWorkspace, newSession, scripts, VIS } from './helpers.mjs';

test('会话 UI：改名 / 置顶 / 切换 / 删除 / 大历史加载', async () => {
    const stack = await startStack({ onTurn: scripts.thinkingToolFinal('答复') });
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));

    const rowOf = (sid) => page.locator(`[data-session-id="${sid}"]`);

    try {
        await registerAndEnterWorkspace(page, stack.base);

        // ---- 会话 A：完成一回合（有内容可供切换断言）----
        const composer = await newSession(page);
        await composer.fill('第一问');
        await composer.press('Enter');
        await page.getByText('答复').first().waitFor(VIS);
        const sidA = page.url().match(/session\/([^/?#]+)/)?.[1];
        assert.ok(sidA, 'URL 含会话 id');

        // ---- 改名（⋯ → Rename session → 行内编辑 → Enter）----
        await rowOf(sidA).getByRole('button', { name: /^Session options/ }).click();
        await page.getByText('Rename session').click();
        const inlineInput = rowOf(sidA).locator('input[type="text"]').first();
        await inlineInput.waitFor(VIS);
        await inlineInput.fill('改名后的会话');
        await inlineInput.press('Enter');
        await page.getByText('改名后的会话').first().waitFor(VIS);
        assert.equal((await stack.store.get(sidA)).summary, '改名后的会话', '改名落盘');

        // ---- 置顶：按钮翻转为取消置顶；侧栏「对话」模式置顶区可见 ----
        await rowOf(sidA).getByRole('button', { name: /^置顶会话/ }).click();
        await rowOf(sidA).getByRole('button', { name: /^取消置顶/ }).waitFor(VIS);
        await page.getByRole('tab', { name: /对话/ }).first().click().catch(async () => {
            await page.getByText('对话', { exact: true }).first().click();
        });
        await page.getByText('改名后的会话').first().waitFor(VIS);
        // 切回项目模式（新建会话按钮在项目模式下）
        await page.getByRole('tab', { name: /项目/ }).first().click().catch(async () => {
            await page.getByText('项目', { exact: true }).first().click();
        });

        // ---- 会话 B：发消息落地（URL 变 /session/:id）→ 切换 A↔B 互换 ----
        const composerB = await newSession(page);
        assert.equal(await page.getByText('答复').count(), 0, '新会话不见旧内容');
        await composerB.fill('B 的问题');
        await composerB.press('Enter');
        await page.getByText('答复').first().waitFor(VIS);
        const sidB = page.url().match(/session\/([^/?#]+)/)?.[1];
        assert.ok(sidB && sidB !== sidA, 'URL 为 B 会话');
        await page.getByText('改名后的会话').first().click();
        await page.getByText('答复').first().waitFor(VIS);

        // ---- 删除 B（⋯ → Delete session → 永久删除确认）----
        await rowOf(sidB).getByRole('button', { name: /^Session options/ }).click();
        await page.getByText('Delete session').click();
        await page.getByRole('button', { name: '永久删除' }).click();
        await rowOf(sidB).waitFor({ state: 'detached', timeout: 10_000 });

        // ---- 大历史：种子 120 行 → 打开 → 最新可见 + 加载全部后最旧可见 ----
        const sidC = 'bighist';
        await mkdir(join(stack.root, 'sessions', 'master', sidC), { recursive: true });
        const rows = [];
        for (let i = 0; i < 60; i++) {
            rows.push({ role: 'user', content: `问题${i}号`, time: new Date(Date.now() - (60 - i) * 60_000).toISOString() });
            rows.push({ role: 'assistant', content: `回答${i}号`, time: new Date(Date.now() - (60 - i) * 60_000 + 1000).toISOString() });
        }
        await writeFile(join(stack.root, 'sessions', 'master', sidC, 'memory.json'), JSON.stringify(rows, null, 2));
        await stack.store.update(sidC, { summary: '大历史' });
        await page.goto(stack.base + '/session/' + sidC);
        try {
            await page.getByText('问题59号').first().waitFor(VIS);
        } catch {
            console.log('[diag] body =', (await page.evaluate(() => document.body.innerText)).split('\n').filter(Boolean).slice(12, 45).join(' | '));
            throw new Error('大历史最新行未见');
        }
        const oldestInitially = await page.getByText('问题0号').count();
        // 未全量时：滚到顶部唤出「加载全部消息」按钮 → 点击 → 最旧行可见
        if (oldestInitially === 0) {
            const loadAllBtn = page.getByRole('button', { name: /加载全部消息/ }).first();
            for (let i = 0; i < 10 && !(await loadAllBtn.count()); i++) {
                await page.mouse.wheel(0, -3000);
                await page.waitForTimeout(400);
            }
            await loadAllBtn.waitFor(VIS);
            await loadAllBtn.click();
            await page.getByText('全部消息已加载').first().waitFor(VIS).catch(() => {});
            // 懒渲染行虚拟化——滚回顶部让最旧行进视口
            for (let i = 0; i < 12; i++) {
                await page.mouse.wheel(0, -4000);
                await page.waitForTimeout(250);
                if (await page.getByText('问题0号').count()) break;
            }
            await page.getByText('问题0号').first().waitFor(VIS);
        }

        assert.deepEqual(pageErrors, [], `页面未捕获异常：\n${pageErrors.join('\n---\n')}`);
    } finally {
        await browser.close().catch(() => {});
        await stack.stop();
    }
}, 180_000);
