// ============================================================
// 终端面板 e2e：/shell PTY——tab 打开 → xterm 挂载 → 键入 echo →
// DOM 回显可见（xterm DOM 渲染器）
// ============================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, startStack, registerAndEnterWorkspace, newSession, scripts, installHangWatchdog, VIS } from './helpers.mjs';

installHangWatchdog(180_000);

test('终端：PTY 挂载 + 命令回显', async () => {
    const stack = await startStack({ onTurn: scripts.thinkingToolFinal('好的') });
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));
    const shellFrames = [];
    page.on('websocket', (ws) => {
        if (!ws.url().includes('/shell')) return;
        shellFrames.push(`OPEN ${ws.url().slice(0, 60)}`);
        ws.on('framesent', (f) => shellFrames.push(`→ ${String(f.payload).slice(0, 110)}`));
        ws.on('framereceived', (f) => shellFrames.push(`← ${String(f.payload).slice(0, 110)}`));
        ws.on('close', () => shellFrames.push('CLOSED'));
    });

    try {
        await registerAndEnterWorkspace(page, stack.base);
        await newSession(page);

        await page.getByRole('tab', { name: '终端' }).click();
        await page.locator('.xterm').waitFor(VIS);
        // xterm 用 webgl/canvas 渲染器（DOM 无文本）——渲染断言 = 挂载 + 焦点，
        // 数据断言 = /shell 输出帧含命令回显（PTY 全链路）
        await page.locator('.xterm textarea').waitFor(VIS);
        await page.locator('.xterm').click();
        await page.keyboard.type('echo e2e-term-ok');
        await page.keyboard.press('Enter');
        const deadline = Date.now() + 15_000;
        while (!shellFrames.some((f) => f.startsWith('←') && f.includes('e2e-term-ok'))) {
            if (Date.now() > deadline) {
                console.log('[diag] shellFrames =', shellFrames.join('\n'));
                throw new Error('终端输出帧未见命令回显');
            }
            await page.waitForTimeout(300);
        }
        assert.ok(shellFrames.some((f) => f.startsWith('→') && f.includes('"type":"init"')), 'init 帧已发');

        assert.deepEqual(pageErrors, [], `页面未捕获异常：\n${pageErrors.join('\n---\n')}`);
    } finally {
        await browser.close().catch(() => {});
        await stack.stop();
    }
}, 150_000);
