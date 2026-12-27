// ============================================================
// runs —— 每会话 run 注册表（CloudCLI chat-run-registry 的对位实现）
//
// 职责：chat.send 的串行队列（避开 webhook latest-wins 抢占）、
// seq 单调 + 帧缓冲（chat.subscribe lastSeq 重放）、ask_user 的
// permission 生命周期（requestId = tool_call_id；回答 → tool 回报
// 新回合）、abort（断我们自己的 webhook fetch——引擎侧自然收束）。
// 翻译层产出 NormalizedMessage 帧；complete 恒为每 run 最后一帧。
// ============================================================

import { createTranslator } from './translate.js';
import { askUserOf } from './chat-client.js';

export function createRunManager({ chat, onFrame, onSessionState, historyLengthOf } = {}) {
    /** sessionId → run 状态 */
    const runs = new Map();

    function ensure(sid) {
        if (!runs.has(sid)) {
            runs.set(sid, {
                seq: 0,
                frames: [],            // 重放缓冲（保留最近 500 帧）
                running: false,
                queue: [],             // 待发 messages（串行纪律）
                abort: null,
                pendingPerm: null,     // { requestId, question }
            });
        }
        return runs.get(sid);
    }

    function emit(sid, frame) {
        const run = ensure(sid);
        run.seq += 1;
        const withSeq = { ...frame, sessionId: sid, seq: run.seq };
        run.frames.push(withSeq);
        if (run.frames.length > 500) run.frames.splice(0, run.frames.length - 500);
        onFrame?.(sid, withSeq);
        return withSeq;
    }

    function state(sid) {
        const run = runs.get(sid);
        return {
            isProcessing: Boolean(run?.running),
            lastSeq: run?.seq ?? 0,
            pendingPermissions: run?.pendingPerm ? [permFrame(sid, run.pendingPerm)] : [],
        };
    }

    function permFrame(sid, perm) {
        return {
            kind: 'permission_request',
            sessionId: sid,
            requestId: perm.requestId,
            toolName: 'AskUserQuestion',
            input: {
                questions: [{
                    question: perm.question || '（agent 提问）',
                    header: 'Agent',
                    multiSelect: false,
                    options: [
                        { label: '继续', description: '按默认继续' },
                    ],
                }],
            },
            context: {},
            timestamp: new Date().toISOString(),
        };
    }

    /** 开跑一个回合（messages 已定） */
    async function execute(sid, messages) {
        const run = ensure(sid);
        run.running = true;
        onSessionState?.(sid, state(sid));
        // 基址 = 发送时会话历史长度：assistant 终态行的 id 与历史投影
        // （memory.json → `${sid}-${i}`）同源，稳定锚点供编辑/引用
        const base = historyLengthOf ? (await historyLengthOf(sid)) ?? 0 : 0;
        // 起手 status 帧：前端仅在收到 status 时（重）断言「处理中」——乐观置位
        // 之外的唯一维持信号；队列衔接的第二回合尤其依赖它（否则指示器不回来）
        emit(sid, { id: `status-${Date.now()}`, kind: 'status', text: '运行中', canInterrupt: true, timestamp: new Date().toISOString() });

        const translator = createTranslator({ sessionId: sid, anchor: base });

        run.abort = new AbortController();
        let failure = null;
        let aborted = false;
        let ask = null;
        try {
            await chat({
                sessionId: sid,
                messages,
                signal: run.abort.signal,
                onEvent: (ev) => {
                    for (const frame of translator.translate(ev)) emit(sid, frame);
                    if (ev.type === 'final') ask = askUserOf(ev.toolCalls);
                },
            });
            for (const frame of translator.flush()) emit(sid, frame);
        } catch (e) {
            if (e.name === 'AbortError') {
                aborted = true;
                emit(sid, { id: `abort-${Date.now()}`, kind: 'error', error: '已中断', content: '已中断' });
            } else {
                failure = e;
                emit(sid, { id: `err-${Date.now()}`, kind: 'error', error: e.message, content: e.message });
            }
        }

        if (ask) {
            run.pendingPerm = { requestId: ask.toolCallId ?? `ask-${Date.now()}`, question: ask.question };
            emit(sid, permFrame(sid, run.pendingPerm));
        }

        run.running = false;
        run.abort = null;
        onSessionState?.(sid, state(sid));
        // ask 挂起期间不发 complete——前端 complete 处理会清空 permission 面板
        // （上游约定：ask 回合在作答前保持「未终结」，作答的 tool 回报回合才
        // 以自己的 complete 收口；2026-12-27 浏览器 e2e「面板即现即清」事故）
        if (!ask) {
            emit(sid, {
                id: `complete-${Date.now()}`,
                kind: 'complete',
                actualSessionId: sid,
                exitCode: failure ? 1 : 0,
                success: !failure,
                aborted,
                timestamp: new Date().toISOString(),
            });
        }

        // 队列衔接（串行纪律）
        const next = run.queue.shift();
        if (next) execute(sid, next);
    }

    return {
        state,

        /** requestId → sessionId 反查（前端 permission-response 不带 sessionId） */
        sessionOfRequest(requestId) {
            for (const [sid, run] of runs) {
                if (run.pendingPerm?.requestId === requestId) return sid;
            }
            return null;
        },
        framesAfter(sid, lastSeq) {
            const run = runs.get(sid);
            if (!run) return [];
            return run.frames.filter((f) => f.seq > lastSeq);
        },

        /** chat.send：运行中 → 入队 */
        send(sid, content) {
            const run = ensure(sid);
            const messages = [{ role: 'user', content: String(content ?? '') }];
            if (run.running) run.queue.push(messages);
            else execute(sid, messages);
        },

        /** chat.permission-response：ask_user 回答 → tool 回报新回合 */
        respond(sid, requestId, { allow, updatedInput } = {}) {
            const run = ensure(sid);
            if (!run.pendingPerm || run.pendingPerm.requestId !== requestId) return false;
            const question = run.pendingPerm.question;
            run.pendingPerm = null;
            emit(sid, {
                id: `pres-${Date.now()}`, kind: 'permission_resolved',
                requestId, timestamp: new Date().toISOString(),
            });

            let answer;
            if (allow === false) {
                answer = '（用户跳过了提问）';
            } else {
                const answers = updatedInput?.answers;
                answer = answers && typeof answers === 'object'
                    ? Object.values(answers).flat().join('\n') || '（空回答）'
                    : '（空回答）';
            }
            // 不回显 user 行——前端自有乐观回显 + 指纹对账（服务端发 user 行
            // 会与本地回显双存 → 「你好显示两次」事故）
            const messages = question
                ? [{ role: 'tool', tool_call_id: requestId, content: answer }]
                : [{ role: 'user', content: answer }];
            if (run.running) run.queue.push(messages);
            else execute(sid, messages);
            return true;
        },

        /** chat.abort：断我们的 webhook fetch；run 以 aborted complete 收口 */
        abort(sid) {
            const run = runs.get(sid);
            run?.abort?.abort();
        },
    };
}
