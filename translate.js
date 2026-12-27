// ============================================================
// translate —— OpenAI chunk/completion → CloudCLI NormalizedMessage 翻译层
//
// 有状态翻译器（每 run 一个）：把 webhook 的分类帧流译为 CloudCLI 的扁平
// kind 帧。映射表（与前端渲染对位）：
//   reasoning{thinking}   → {kind:'thinking', id 固定, text 全量累积}
//                           （同 id 全量重发 = 前端单行持续更新——
//                            CloudCLI 的 thinking 语义即独立消息行）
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
    let thinkingId = null;
    let toolSeq = 0;
    const openCalls = [];   // { name, toolId, matched }
    let pendingFinal = null;   // { content, model }
    let pendingUsage = null;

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
                    thinkingText += e.content ?? '';
                    thinkingId ??= randomUUID();
                    // content/text 双承载：NormalizedMessage 惯例在 text，但
                    // normalizedToChatMessages 的 thinking 分支读 msg.content?.trim()
                    // ——缺 content 整行被静默丢弃（2026-12-26「思考内容没有渲染」）
                    return [base({ id: thinkingId, kind: 'thinking', text: thinkingText, content: thinkingText })];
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
                    return [base({ kind: 'tool_use', toolName: name, toolInput: e.toolArgs ?? {}, toolId, subagent })];
                }
                if (e.kind === 'tool_result') {
                    const toolId = matchResult(e.toolName) ?? `${sessionId}-${anchor}-t${toolSeq}-orphan`;
                    const content = stringifyResult(e.result);
                    // 顶层 content 必须在场——前端把 tool_result 消息本体作为
                    // toolResultSource 读 tr.content（无此字段 → undefined.trim 崩）
                    return [base({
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
                return [];
            }
            if (ev.type === 'usage') {
                pendingUsage = ev.usage;
                return [];
            }
            if (ev.type === 'error') {
                return [base({ kind: 'error', error: ev.error?.message ?? 'unknown error' })];
            }
            return [];   // delta/other：协议不产正文流，忽略
        },

        /** 流终结（[DONE]/网络结束/error 后）→ 冲出暂存的终态 text 帧 */
        flush() {
            const out = [];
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
