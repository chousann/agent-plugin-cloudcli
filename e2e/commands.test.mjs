// ============================================================
// 命令 e2e：斜杠命令契约（面板清单 + 内建命令执行）
//
// 覆盖 /help 报错事故的两层回归：
//   ① POST /api/commands/list → "/" 菜单内建清单（服务端来 + 本地化文案）
//   ② POST /api/commands/execute → /help 帮助弹窗（FALLBACK 命令卡）、
//      /models 模型弹窗（config.model 快照）、"help" 别名同走 /help
// 此前两端点均缺位：前端把 404 信封的 error 对象当消息渲染成
// "Error executing command: [object Object]"（2026-12-29 事故）。
// ============================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, startStack, registerAndEnterWorkspace, newSession, VIS } from './helpers.mjs';

test('命令：菜单内建清单 + /help 弹窗 + /models 弹窗 + help 别名', async () => {
    const stack = await startStack({ config: { model: 'glm-e2e' } });
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));
    const httpErrs = [];
    page.on('response', (r) => { if (r.status() >= 400) httpErrs.push(`HTTP ${r.status()} ${r.url()}`); });

    try {
        await registerAndEnterWorkspace(page, stack.base);
        const composer = await newSession(page);

        // ---- ① "/" 菜单：内建清单来自服务端 list，描述经 locale 本地化 ----
        await composer.fill('/');
        await page.getByText('显示 Claude Code 的帮助文档').first().waitFor(VIS);
        await page.keyboard.press('Escape');

        // ---- ② /help → 帮助弹窗（FALLBACK 命令卡 + 筛选框）+ 输入清空 ----
        // 点菜单条目（鼠标用户路径）：键盘 Enter 取索引 0 条目，未过滤态下
        // 与 150ms 过滤防抖赛跑（fill/快速打字都会击中未过滤首条 /help）。
        await composer.pressSequentially('/help', { delay: 60 });
        await page.getByRole('option', { name: /\/help/ }).first().waitFor(VIS);
        await page.getByRole('option', { name: /\/help/ }).first().click();
        await page.getByText('帮助与快捷键').first().waitFor(VIS);
        await page.getByPlaceholder('筛选命令...').waitFor(VIS);
        await page.getByText('/models', { exact: true }).first().waitFor(VIS);
        assert.equal(await composer.inputValue(), '', '执行后输入清空');
        await page.getByRole('button', { name: '关闭', exact: true }).last().click();
        await page.getByText('帮助与快捷键').first().waitFor({ ...VIS, state: 'hidden' });

        // ---- ③ /models → 模型弹窗（config.model 快照作可选项）----
        await composer.pressSequentially('/models', { delay: 60 });
        await page.getByRole('option', { name: /\/models/ }).first().waitFor(VIS);
        await page.getByRole('option', { name: /\/models/ }).first().click();
        await page.getByText('选择模型').first().waitFor(VIS);
        await page.getByText('glm-e2e', { exact: true }).first().waitFor(VIS);
        await page.keyboard.press('Escape');
        await page.getByText('选择模型').first().waitFor({ ...VIS, state: 'hidden' });

        // ---- ④ "help" 别名同走 /help ----
        await composer.fill('help');
        await composer.press('Enter');
        await page.getByPlaceholder('筛选命令...').waitFor(VIS);

        assert.deepEqual(pageErrors, [], '无页面错误');
        assert.equal(httpErrs.filter((e) => e.includes('/api/commands')).length, 0, '命令端点无 4xx/5xx');
    } finally {
        await browser.close();
        await stack.stop();
    }
});