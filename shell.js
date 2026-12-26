// ============================================================
// shell —— /shell 终端网关（CloudCLI xterm 协议）
//
// 帧协议（src/modules/shell/utils/socket.ts）：
//   客户端 → {type:'init', projectPath, cols, rows, …} / {type:'input', data} / {type:'resize', cols, rows}
//   服务端 → {type:'output', data} / {type:'error', message}
// PTY 优先（node-pty 惰性 import），失败降级 child_process bash 管道
// （无 tty 语义——行缓冲、无交互 TUI；README 已记降级说明）。
// 会话生命周期 = WS 连接生命周期（断开即杀进程）。
// ============================================================

import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';

export function attachShell(httpServer, { verifyToken, getProjectPath } = {}) {
    const wss = new WebSocketServer({ noServer: true });
    const sockets = new Set();

    httpServer.on('upgrade', async (req, socket, head) => {
        let url;
        try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
        if (url.pathname !== '/shell') return;
        if (!(await verifyToken(url.searchParams.get('token')))) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });

    wss.on('connection', (ws) => {
        sockets.add(ws);
        ws.on('close', () => sockets.delete(ws));

        let proc = null;        // pty.IPty | ChildProcess
        let ptyMode = false;
        let killed = false;

        const kill = () => {
            killed = true;
            try { proc?.kill?.(); } catch { /* 已退 */ }
        };
        ws.on('close', kill);

        const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };

        ws.on('message', async (data) => {
            let frame;
            try { frame = JSON.parse(data.toString()); } catch { return; }
            const type = frame?.type;

            if (type === 'init') {
                const cwd = getProjectPath?.(frame.projectPath) ?? process.cwd();
                const cols = Math.max(2, Number(frame.cols) || 80);
                const rows = Math.max(2, Number(frame.rows) || 24);
                const env = {
                    ...process.env,
                    TERM: 'xterm-256color',
                    COLORTERM: 'truecolor',
                    COLUMNS: String(cols),
                    LINES: String(rows),
                };
                try {
                    const pty = await import('node-pty');
                    proc = pty.spawn(process.env.SHELL || 'bash', [], { name: 'xterm-256color', cwd, cols, rows, env });
                    ptyMode = true;
                    proc.onData((d) => send({ type: 'output', data: d }));
                    proc.onExit(() => { if (!killed) send({ type: 'error', message: 'shell exited' }); });
                } catch {
                    // 降级：无 tty 的 bash 管道（行缓冲；交互 TUI 不可用）
                    proc = spawn(process.env.SHELL || 'bash', [], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
                    proc.stdout.on('data', (d) => send({ type: 'output', data: d.toString('utf8') }));
                    proc.stderr.on('data', (d) => send({ type: 'output', data: d.toString('utf8') }));
                    proc.on('exit', () => { if (!killed) send({ type: 'error', message: 'shell exited' }); });
                    if (frame.isPlainShell === false) {
                        send({ type: 'output', data: '\r\n[cloudcli] 无 node-pty，终端以非交互管道模式运行（交互式 TUI 不可用）\r\n' });
                    }
                }
                return;
            }
            if (type === 'input') {
                if (ptyMode) proc?.write(String(frame.data ?? ''));
                else proc?.stdin?.write(String(frame.data ?? ''));
                return;
            }
            if (type === 'resize' && ptyMode) {
                try { proc?.resize?.(Math.max(2, Number(frame.cols) || 80), Math.max(2, Number(frame.rows) || 24)); } catch { /* 忽略 */ }
            }
        });
    });

    return {
        close() {
            for (const ws of sockets) ws.terminate();
            sockets.clear();
            return new Promise((resolve) => wss.close(() => resolve()));
        },
    };
}
