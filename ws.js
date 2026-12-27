// ============================================================
// ws —— /ws 网关（CloudCLI 帧协议核心）
//
// 连接（?token= 鉴权）→ 订阅制下行（chat.subscribe 的 sessionId 集）
// + lastSeq 重放 → chat.send / chat.abort / chat.permission-response
// 路由到 runManager。帧一律 kind 锚定（NormalizedMessage + 网关事件）。
// /shell 等其它 upgrade 留给后续 Phase。
// ============================================================

import { WebSocketServer } from 'ws';

export function createWsGateway({ verifyToken, runManager } = {}) {
    const clients = new Set();
    let wss = null;

    function send(ws, frame) {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    }

    /** 订阅制下行：只发给订阅了该会话的连接（session_upserted 类广播走 broadcast） */
    function sendToSubscribers(sessionId, frame) {
        for (const ws of clients) {
            if (ws.subs?.has(sessionId)) send(ws, frame);
        }
    }

    function broadcast(frame) {
        for (const ws of clients) send(ws, frame);
    }

    function attach(httpServer) {
        wss = new WebSocketServer({ noServer: true });
        httpServer.on('upgrade', async (req, socket, head) => {
            let url;
            try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
            if (url.pathname !== '/ws') return;
            if (!(await verifyToken(url.searchParams.get('token')))) {
                socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                socket.destroy();
                return;
            }
            wss.handleUpgrade(req, socket, head, (ws) => {
                clients.add(ws);
                ws.subs = new Set();
                ws.on('close', () => clients.delete(ws));
                wss.emit('connection', ws, req);
            });
        });

        wss.on('connection', (ws) => {
            ws.on('message', async (data) => {
                let frame;
                try { frame = JSON.parse(data.toString()); } catch { return; }
                const type = frame?.type;

                if (type === 'chat.subscribe') {
                    for (const { sessionId, lastSeq } of frame.sessions ?? []) {
                        if (typeof sessionId !== 'string' || !sessionId) continue;
                        ws.subs.add(sessionId);
                        const st = runManager ? runManager.state(sessionId) : { isProcessing: false, lastSeq: 0, pendingPermissions: [] };
                        send(ws, {
                            kind: 'chat_subscribed',
                            sessionId,
                            isProcessing: Boolean(st.isProcessing),
                            lastSeq: st.lastSeq ?? 0,
                            pendingPermissions: st.pendingPermissions ?? [],
                            timestamp: new Date().toISOString(),
                        });
                        // 重放：run 缓冲中 seq > lastSeq 的帧（断线重连）
                        const since = Number(lastSeq) || 0;
                        for (const f of runManager?.framesAfter(sessionId, since) ?? []) send(ws, f);
                    }
                    return;
                }

                if (!runManager) {
                    send(ws, { kind: 'protocol_error', code: 'NO_RUN_MANAGER', error: 'run manager 未装配' });
                    return;
                }
                if (type === 'chat.send') {
                    runManager.send(frame.sessionId, frame.content);
                    return;
                }
                if (type === 'chat.abort') {
                    runManager.abort(frame.sessionId);
                    return;
                }
                if (type === 'chat.permission-response') {
                    // 前端 response 帧不带 sessionId——按 requestId 反查所属会话
                    const sid = typeof frame.sessionId === 'string' && frame.sessionId
                        ? frame.sessionId
                        : runManager.sessionOfRequest?.(frame.requestId);
                    const ok = runManager.respond(sid, frame.requestId, {
                        allow: frame.allow, updatedInput: frame.updatedInput,
                    });
                    if (!ok) send(ws, { kind: 'protocol_error', code: 'PERMISSION_NOT_FOUND', error: '无待答提问', sessionId: sid });
                    return;
                }
                send(ws, { kind: 'protocol_error', code: 'UNKNOWN_TYPE', error: `${type ?? 'unknown'} 未实现` });
            });
        });
    }

    function close() {
        return new Promise((resolve) => {
            for (const ws of clients) ws.terminate();
            clients.clear();
            if (wss) wss.close(() => resolve());
            else resolve();
        });
    }

    return { attach, broadcast, sendToSubscribers, close };
}
