// ============================================================
// chat-client —— webhook 聊天客户端（SSE）+ 协议解析层
//
// 解析层（parseSse/classifyFrame/askUserOf）自 vanilla webui 的
// public/api.js 复制（自包含纪律——两包零相互依赖），对齐
// agent/protocol 词汇源：进度块 delta.reasoning_content = ReasoningEvent
// JSON；终块 finish_reason 非 null（ask_user 时携带 tool_calls）；usage
// 帧 choices 空 + usage；[DONE] 收尾；{error} 帧。
// ============================================================

export function parseSse(buffer) {
    const events = [];
    const text = buffer.replace(/\r\n/g, '\n');
    let start = 0;
    for (;;) {
        const idx = text.indexOf('\n\n', start);
        if (idx === -1) break;
        const block = text.slice(start, idx);
        start = idx + 2;
        const data = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).replace(/^ /, ''))
            .join('\n');
        if (!data) continue;
        if (data === '[DONE]') { events.push({ done: true }); continue; }
        try { events.push({ frame: JSON.parse(data) }); } catch { /* 畸形帧跳过 */ }
    }
    return { events, rest: text.slice(start) };
}

export function classifyFrame(frame) {
    if (!frame || typeof frame !== 'object') return { type: 'other' };
    if (frame.error) return { type: 'error', error: frame.error };
    const choice = Array.isArray(frame.choices) ? frame.choices[0] : null;
    if (choice) {
        if (choice.finish_reason != null) {
            return {
                type: 'final',
                content: typeof choice.delta?.content === 'string' ? choice.delta.content : '',
                toolCalls: Array.isArray(choice.delta?.tool_calls) ? choice.delta.tool_calls : null,
                finishReason: choice.finish_reason,
                model: typeof frame.model === 'string' && frame.model ? frame.model : null,
            };
        }
        const rc = choice.delta?.reasoning_content;
        if (typeof rc === 'string' && rc) {
            try {
                const event = JSON.parse(rc);
                if (event && typeof event.kind === 'string') return { type: 'reasoning', event };
            } catch { /* 非 JSON 思考文本按原文 */ }
            return { type: 'reasoning', event: { kind: 'thinking', content: rc } };
        }
        if (typeof choice.delta?.content === 'string' && choice.delta.content) {
            return { type: 'delta', content: choice.delta.content };
        }
        return { type: 'other' };
    }
    if (frame.usage != null) return { type: 'usage', usage: frame.usage };
    return { type: 'other' };
}

export function askUserOf(toolCalls) {
    if (!Array.isArray(toolCalls)) return null;
    for (const tc of toolCalls) {
        if (tc?.function?.name !== 'ask_user') continue;
        let question = '';
        try { question = JSON.parse(tc.function.arguments || '{}')?.question ?? ''; } catch { /* 容忍 */ }
        return { toolCallId: tc.id ?? null, question: typeof question === 'string' ? question : '' };
    }
    return null;
}

/**
 * 回合：POST /v1/chat/completions（stream:true）→ 逐帧 onEvent(classifyFrame 输出)。
 * @param {{ apiBase: string, token?: string|null, sessionId: string,
 *           messages: Array, signal?: AbortSignal, onEvent: Function }} opts
 */
export async function chatCompletion({ apiBase, token, sessionId, messages, signal, onEvent }) {
    const headers = { 'Content-Type': 'application/json', 'X-Session-Id': sessionId };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${apiBase.replace(/\/+$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({ messages, stream: true }),
    });
    if (!res.ok) {
        let message = `HTTP ${res.status}`;
        try { message = (await res.json())?.error?.message ?? message; } catch { /* 保留状态码 */ }
        const err = new Error(message);
        err.status = res.status;
        throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = parseSse(buffer);
        buffer = rest;
        for (const ev of events) {
            if (ev.done) return;
            const cls = classifyFrame(ev.frame);
            onEvent(cls);
            if (cls.type === 'error') return;
        }
    }
}
