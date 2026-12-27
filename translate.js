// ============================================================
// translate —— OpenAI chunk/completion → CloudCLI NormalizedMessage 翻译层
//
// 有状态翻译器（每 run 一个）：把 webhook 的分类帧流译为 CloudCLI 的扁平
// kind 帧。映射表（与前端渲染对位）：
//   reasoning{thinking}   → 段内缓冲；段界（下一异种事件/flush）发一帧
//                           {kind:'thinking', content=整段全文, id=…-think<n>}
//                           （契约：每帧=一段完整推理、独占一行——前端无同 id
//                            归并，累计重发会渲染成重复行，2026-12-27 e2e 实证）
//   reasoning{tool_call}  → {kind:'tool_use', toolName, toolInput, toolId}
//   reasoning{tool_result}→ {kind:'tool_result', toolId 配对, toolResult}
//   final                 → 暂存；usage 到达（或 flush）后发
//                           {kind:'text', role:'assistant', content, model, tokens}
//   error                 → {kind:'error', error: message}（complete 由 run 层发）
// ask_user 不经此层——run 层在 final 检出后走 permission_request 通道。
// ============================================================

import { randomUUID } from 'node:crypto';

/**
 * @param {{ sessionId: string, provider?: string }} opts
 * @returns {{ translate: (ev: object) => Array<object>, flush: () => Array<object> }}
 */
export function createTranslator({ sessionId, provider = 'myagent', anchor = 0 } = {}) {
    // 回合锚定 id：与历史投影同源（user 行序号为锚）——跨源去重的前提：
    // final = `${sid}-${anchor}-final`、toolId = `${sid}-${anchor}-t<回合内序号>`
    const now = () => new Date().toISOString();
    const base = (over) => ({
        id: randomUUID(),
        sessionId,
        timestamp: now(),
        provider,
        ...over,
    });

    let thinkingText = '';
    let thinkingStartMs = null;   // 段首时刻（ms）——thinking 帧时间戳锚点
    let thinkSeq = 0;
    let toolSeq = 0;
    const openCalls = [];   // { name, toolId, matched }
    let pendingFinal = null;   // { content, model }
    let pendingUsage = null;

    /** 段界：冲出缓冲中的 thinking 整段（空段不发）。
     *  时间戳 = 段首 − 2s：引擎 thinking 走 model-call post 钩子——reasoning
     *  在该次 LLM 调用完成后才上 wire，段首 ≈ 调用完成时刻 ≈ 引擎落盘同轮
     *  行的时刻，而引擎行时间截断到秒 → 墙钟上段首恒 ≥ 同轮服务端行（正文/
     *  工具卡），归并排序会把思考排到其后（2026-12-27「思考总在后面」事故）。
     *  回拨 2s 使 thinking 恒排同轮服务端行之前；回合时长 ≫ 2s，不会越过上一轮。 */
    function drainThinking() {
        const text = thinkingText;
        const startedAt = thinkingStartMs;
        thinkingText = '';
        thinkingStartMs = null;
        if (!text.trim()) return [];
        return [base({
            id: `${sessionId}-${anchor}-think${thinkSeq++}`,
            kind: 'thinking',
            timestamp: startedAt != null ? new Date(startedAt - 2000).toISOString() : now(),
            // content 承载（渲染端 normalizedToChatMessages 读 msg.content）
            content: text,
        })];
    }

    function matchResult(toolName) {
        for (let i = openCalls.length - 1; i >= 0; i--) {
            if (!openCalls[i].matched && openCalls[i].name === toolName) {
                openCalls[i].matched = true;
                return openCalls[i].toolId;
            }
        }
        return null;
    }

    return {
        /** 一帧分类事件 → 0..n 个 NormalizedMessage 帧 */
        translate(ev) {
            if (!ev || typeof ev !== 'object') return [];
            if (ev.type === 'reasoning') {
                const e = ev.event;
                if (e.kind === 'thinking') {
                    // 段内缓冲——段界一次性发整段（见头部契约注）
                    thinkingText += e.content ?? '';
                    thinkingStartMs ??= Date.now();
                    return [];
                }
                if (e.kind === 'tool_call') {
                    const toolId = `${sessionId}-${anchor}-t${toolSeq}`;
                    toolSeq += 1;
                    const name = e.toolName ?? 'tool';
                    openCalls.push({ name, toolId, matched: false });
                    // 子代理委派（agent_*）挂 subagent 元数据——前端判容器渲染独立
                    // 整卡（头像/状态/结果），不折入相邻工具组（2026-12-26 头像被折叠事故）
                    const subagent = /^agent[_-]/.test(name)
                        ? { id: toolId, name: name.replace(/^agent[_-]/, ''), status: 'running' }
                        : undefined;
                    return [...drainThinking(), base({ kind: 'tool_use', toolName: name, toolInput: e.toolArgs ?? {}, toolId, subagent })];
                }
                if (e.kind === 'tool_result') {
                    const toolId = matchResult(e.toolName) ?? `${sessionId}-${anchor}-t${toolSeq}-orphan`;
                    const content = stringifyResult(e.result);
                    // 顶层 content 必须在场——前端把 tool_result 消息本体作为
                    // toolResultSource 读 tr.content（无此字段 → undefined.trim 崩）
                    return [...drainThinking(), base({
                        kind: 'tool_result',
                        toolId,
                        content,
                        isError: false,
                        toolResult: { content, isError: false },
                    })];
                }
                return [];
            }
            if (ev.type === 'final') {
                pendingFinal = { content: ev.content ?? '', model: ev.model ?? null };
                return drainThinking();
            }
            if (ev.type === 'usage') {
                pendingUsage = ev.usage;
                return [];
            }
            if (ev.type === 'error') {
                return [...drainThinking(), base({ kind: 'error', error: ev.error?.message ?? 'unknown error', content: ev.error?.message ?? 'unknown error' })];
            }
            return [];   // delta/other：协议不产正文流，忽略
        },

        /** 流终结（[DONE]/网络结束/error 后）→ 冲出暂存的终态 text 帧 */
        flush() {
            const out = drainThinking();
            if (pendingFinal) {
                out.push(base({
                    id: `${sessionId}-${anchor}-final`,
                    transcriptAnchorId: `${sessionId}-${anchor}-final`,
                    kind: 'text',
                    role: 'assistant',
                    content: pendingFinal.content,
                    model: pendingFinal.model ?? undefined,
                    tokens: pendingUsage?.total_tokens ?? undefined,
                }));
                pendingFinal = null;
                pendingUsage = null;
            }
            return out;
        },
    };
}

function stringifyResult(result) {
    if (result == null) return '';
    if (typeof result === 'string') return result;
    try { return JSON.stringify(result, null, 2); } catch { return String(result); }
}
