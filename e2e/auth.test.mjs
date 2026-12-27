// ============================================================
// 认证生命周期 e2e：注册 → 破坏 token 自愈弹回登录 → 错误密码拒绝
// → 正确密码重登 → refresh 轮换（node 侧）→ 清 token 登出等价
// ============================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, startStack, registerAndEnterWorkspace, login, VIS } from './helpers.mjs';

test('auth：自愈弹回 / 错误密码 / 重登 / refresh 轮换 / 清 token', async () => {
    const stack = await startStack();
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));

    try {
        // 注册 → 工作区，抓取 token
        await registerAndEnterWorkspace(page, stack.base);
        const token = await page.evaluate(() => localStorage.getItem('auth-token'));
        assert.ok(token && token.split('.').length === 3, 'token 为 JWT 三段形状');

        // 破坏 token → 自愈弹回登录页（401 + X-Auth-Error → expireAuthSession）
        await page.evaluate(() => localStorage.setItem('auth-token', 'corrupted.not.jwt'));
        await page.reload();
        await page.locator('#username').waitFor(VIS);
        assert.equal(await page.locator('#confirmPassword').count(), 0, '回登录而非注册（needsSetup=false）');

        // 错误密码 → 拒绝（停留在登录，出现错误提示）
        await page.locator('#username').fill('e2e');
        await page.locator('#password').fill('wrong-password');
        await page.getByRole('button', { name: '登录', exact: true }).click();
        await page.getByText(/登录失败|密码|凭证/).first().waitFor(VIS);
        assert.equal(await page.getByText(/新建会话|新会话/).count(), 0, '错误密码不得进入工作区');

        // 正确密码 → 重登工作区
        await page.locator('#password').fill('e2e-pass-123');
        await page.getByRole('button', { name: '登录', exact: true }).click();
        await page.getByText(/新建会话|新会话/).first().waitFor(VIS);

        // refresh 轮换（node 侧）：旧 token 换新 token，新 token 可用
        const refreshed = await fetch(stack.base + '/api/auth/refresh', {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        });
        assert.equal(refreshed.status, 200, 'refresh 200');
        const { token: token2 } = await refreshed.json();
        assert.ok(token2 && token2 !== token, '轮换出新 token');
        const me = await fetch(stack.base + '/api/auth/user', { headers: { Authorization: `Bearer ${token2}` } });
        assert.equal(me.status, 200, '新 token 可用');

        // 清 token（登出等价——UI 无登出按钮）→ 回登录
        await page.evaluate(() => localStorage.removeItem('auth-token'));
        await page.reload();
        await page.locator('#username').waitFor(VIS);

        assert.deepEqual(pageErrors, [], `页面未捕获异常：\n${pageErrors.join('\n---\n')}`);
    } finally {
        await browser.close().catch(() => {});
        await stack.stop();
    }
}, 120_000);
