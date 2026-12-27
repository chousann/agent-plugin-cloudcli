// ============================================================
// 聊天交互 e2e：ask_user 面板作答闭环 / abort 停止 / 串行队列 /
// 断线重连增量重放
// ============================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, startStack, registerAndEnterWorkspace, newSession, chunk, VIS } from './helpers.mjs';

test('交互：ask_user 闭环 / abort / 串行队列 / 断线重连重放', async () => {
    // 回合脚本：1=ask_user；2=工具回报后正常收尾；3=hang（永不完，供 abort）；4/5=gated（闸住供队列/重连）
    let mode = 'ask';
    let releaseGate;
    let gateClosed;
    const armGate = () => { gateClosed = new Promise((r) => (releaseGate = r)); };
    armGate();
    const stack = await startStack({
        onTurn: async (n, { sse, chunk, done }) => {
            const usage = () => sse({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'glm-5.3', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
            if (mode === 'ask') {
                // 真实引擎 ask 轮远长于首消息导航重挂载窗口——给 400ms 建模现实
                // （<50ms 应答会让 permission 帧落在 activeViewSessionId 换轨期被丢）
                await new Promise((r) => setTimeout(r, 400));
                sse(chunk({
                    content: '你叫什么？',
                    tool_calls: [{ index: 0, id: 'call-42', type: 'function', function: { name: 'ask_user', arguments: '{"question":"你叫什么？"}' } }],
                }, 'tool_calls', 'glm-5.3'));
                mode = 'answer-done';
            } else if (mode === 'answer-done') {
                sse(chunk({ content: '记住了，你叫小助手' }, 'stop', 'glm-5.3'));
                usage(); done();
            } else if (mode === 'hang') {
                sse(chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '长考' }) }));
                return new Promise(() => { });   // 永不结束——等 abort 掐断 fetch
            } else if (mode === 'gated') {
                sse(chunk({ reasoning_content: JSON.stringify({ kind: 'thinking', content: '闸内思考' }) }));
                sse(chunk({ reasoning_content: JSON.stringify({ kind: 'tool_call', toolName: 'Shell', toolArgs: { cmd: 'ls' } }) }));
                sse(chunk({ reasoning_content: JSON.stringify({ kind: 'tool_result', toolName: 'Shell', result: 'ok' }) }));
                return gateClosed.then(() => { sse(chunk({ content: `闸后答案${n}` }, 'stop', 'glm-5.3')); usage(); done(); });
            } else {
                sse(chunk({ content: `答案${n}` }, 'stop', 'glm-5.3'));
                usage(); done();
            }
        },
    });
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));
    const wsRecv = [];
    page.on('websocket', (ws) => {
        if (!ws.url().includes('/ws')) return;
        ws.on('framereceived', (f) => { if (String(f.payload).includes('permission')) wsRecv.push(String(f.payload).slice(0, 200)); });
    });

    try {
        await registerAndEnterWorkspace(page, stack.base);
        // 预置会话（store 落元数据）→ 直接路由进入：避开「首消息导航重挂载」
        // 窗口——ask 帧落在换轨期会被 activeViewSessionId 门控丢弃（竞态实证）
        await stack.store.update('asksess', { summary: '问答会话' });
        await page.goto(stack.base + '/session/asksess');
        const composer = page.getByPlaceholder(/提问|输入您的消息/).first();
        await composer.waitFor(VIS);

        // ---- 1. ask_user：面板渲染 → 选「继续」→ Submit → tool 回报新回合 ----
        await composer.fill('问我的名字');
        await composer.press('Enter');
        await page.getByText('你叫什么？').first().waitFor(VIS);
        try {
            await page.getByRole('button', { name: /继续/ }).first().waitFor({ state: 'visible', timeout: 8000 });
        } catch {
            const sid = page.url().match(/session\/([^/?#]+)/)?.[1] ?? '';
            console.log('[diag] frames =', stack.runManager.framesAfter(sid, 0).map((f) => `${f.kind}(${f.id?.slice(0, 24)})`).join(', '));
            console.log('[diag] wsRecv =', wsRecv.join(' | ') || '(浏览器未收到 permission 帧)');
            console.log('[diag] body =', (await page.evaluate(() => document.body.innerText)).split('\n').filter(Boolean).join(' | '));
            // 探针：reload 后 ack（pendingPermissions）能否恢复面板——区分帧处理坏 vs 时序竞态
            await page.reload();
            try {
                await page.getByRole('button', { name: /继续/ }).first().waitFor({ state: 'visible', timeout: 6000 });
                console.log('[diag] reload 后面板出现 → 时序竞态');
            } catch {
                console.log('[diag] reload 后仍无面板 → 帧处理路径坏');
                // React fiber 直探：pendingPermissionRequests state 是否有值
                const fiberProbe = await page.evaluate(() => {
                    const rootEl = document.getElementById('root');
                    const ckey = Object.keys(rootEl).find((k) => k.startsWith('__reactContainer'));
                    const hits = [];
                    const visit = (fiber, depth) => {
                        if (!fiber || depth > 400) return;
                        let h = fiber.memoizedState;
                        for (let i = 0; h && i < 40; h = h.next, i++) {
                            const v = h.memoizedState;
                            if (Array.isArray(v) && v.length && v[0] && typeof v[0] === 'object' && 'requestId' in v[0]) {
                                hits.push([`len=${v.length}`, `tool=${v[0].toolName}`, `q=${v[0].input?.questions?.[0]?.question ?? '-'}`]);
                            }
                        }
                        visit(fiber.child, depth + 1);
                        visit(fiber.sibling, depth + 1);
                    };
                    visit(rootEl[ckey], 0);
                    return hits;
                });
                console.log('[diag] fiber pendingPermissionRequests =', JSON.stringify(fiberProbe));
            }
            throw new Error('ask 面板未出现');
        }
        await page.getByRole('button', { name: /继续/ }).first().click();
        await page.getByRole('button', { name: /Submit/ }).click();
        await page.getByText('记住了，你叫小助手').first().waitFor(VIS);
        assert.equal(stack.received[1].messages[0].role, 'tool', '回答以 tool 回报');
        assert.equal(stack.received[1].messages[0].tool_call_id, 'call-42');

        // ---- 2. abort：hang 回合 → 指示器 → 点停止 → 指示器消失 + 可再发 ----
        mode = 'hang';
        await composer.fill('长任务');
        await composer.press('Enter');
        await page.getByRole('button', { name: '停止' }).first().waitFor(VIS);
        await page.getByRole('button', { name: '停止' }).first().click();
        await page.waitForFunction(() => !document.querySelector('.chat-activity-tab'), null, { timeout: 10_000 });
        assert.equal(await page.getByText('已中断').count(), 1, '中断错误行');
        const hangFrames = stack.runManager.framesAfter((await sidOf(page)), 0);
        assert.ok(hangFrames.some((f) => f.kind === 'complete' && f.aborted === true), 'complete.aborted=true');

        // ---- 3. 连续多回合：gated A 完成后再发 B（服务端串行队列由 node 测试覆盖；
        //      浏览器层运行中 Enter 会进客户端排队草稿，不自动发出——前端自有测试辖）----
        mode = 'gated';
        await composer.fill('排队A');
        await composer.press('Enter');
        await page.getByRole('button', { name: '停止' }).first().waitFor(VIS);
        releaseGate();
        await page.getByText('闸后答案4').first().waitFor(VIS);
        await composer.fill('排队B');
        await composer.press('Enter');
        await page.getByText('闸后答案5').first().waitFor(VIS);
        assert.deepEqual(stack.received.slice(3).map((r) => r.messages.at(-1)?.content), ['排队A', '排队B'], '串行依序发出');

        // ---- 4. 断线重连增量重放：gated 运行中离线 → 闸放行（帧缓冲）→ 上线续传 ----
        mode = 'gated';
        armGate();
        await composer.fill('断线测试');
        await composer.press('Enter');
        await page.getByRole('button', { name: '停止' }).first().waitFor(VIS);
        await page.context().setOffline(true);
        await page.waitForTimeout(300);
        releaseGate();          // 离线期间回合收尾——帧只进缓冲
        await page.waitForTimeout(1500);
        await page.context().setOffline(false);
        await page.getByText('闸后答案6').first().waitFor(VIS);   // 重连重放送达
        await page.waitForFunction(() => !document.querySelector('.chat-activity-tab'), null, { timeout: 10_000 });

        assert.deepEqual(pageErrors, [], `页面未捕获异常：\n${pageErrors.join('\n---\n')}`);
    } finally {
        await browser.close().catch(() => {});
        await stack.stop();
    }
}, 180_000);

async function sidOf(page) {
    return page.url().match(/session\/([^/?#]+)/)?.[1] ?? '';
}
