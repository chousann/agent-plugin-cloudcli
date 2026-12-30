// ============================================================
// commands —— CloudCLI 斜杠命令契约（命令面板清单 + 内建命令执行）
//
// 前端两处消费，均为裸载荷（useProjectSlashCommands 直读
// data.builtIn/data.custom；executeCommand 直读 type/action/data）：
//   · POST /api/commands/list     composer "/" 菜单 + 设置 Commands 页的清单源
//   · POST /api/commands/execute   内建命令分发，回 CommandExecutionResult——
//     help/models/cost/status/memory 带 data 由命令弹窗渲染；config/clear
//     仅带 action 由前端本地动作消费（设置面板 / 清场降级提示）。
//
// 对应物：内建命令 = 前端 handleBuiltInCommand 的 7 动作全集。描述文用
// en 文案（与 locale 默认值一致——菜单经 chat:composer.commands.<name>
// 本地化，服务端不重复存多语言）。无自定义命令机制（skill 命令走
// /api/providers/:provider/skills，非本契约），custom 恒为空数组。
//
// 各命令的数据来源：
//   /models   config.model（agent 缺省模型）；无模型目录端点 → availableModels 仅当前一员
//   /cost     无服务端用量记账 → 零值（弹窗 breakdown 缺席渲染 Unavailable）
//   /status   本包版本 + 进程遥测（node/platform/pid/RSS）+ 启动至今 uptime
//   /memory   AGENT.md（本系统 CLAUDE.md 对应物）——路径经会话存储正典根推导
// ============================================================

import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDER } from './providers.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8'));

/** 内建命令目录（顺序 = 菜单展示序；描述文与前端 en locale 默认值逐字一致） */
const BUILTIN_COMMANDS = [
    { name: '/help', description: 'Show help documentation for Claude Code' },
    { name: '/models', description: 'View available models for the current provider' },
    { name: '/clear', description: "Clear this session's context and keep its history" },
    { name: '/cost', description: 'Display token usage information' },
    { name: '/memory', description: 'Open CLAUDE.md memory file for editing' },
    { name: '/config', description: 'Open settings and configuration' },
    { name: '/status', description: 'Show system status and version information' },
];

/** uptime 文案（h/m/s）；assemble 时刻起算 = 服务进程寿命近似 */
function uptimeSince(startedAt) {
    const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}m ${s % 60}s`;
}

export function createCommands({ store, config = {} }) {
    const startedAt = Date.now();
    const model = typeof config?.model === 'string' && config.model.trim() ? config.model.trim() : null;

    const mb = (n) => Math.round(n / 1024 / 1024);

    /** /memory：AGENT.md 路径 + 在场性（store.configPath：.memory 的姊妹 config 目录） */
    async function memoryData() {
        const path = await store.configPath();
        let exists = false;
        if (path) {
            try { exists = (await stat(path)).isFile(); } catch { /* 不在场 */ }
        }
        return { message: 'Agent 记忆文件（AGENT.md）', path: path ?? '', exists };
    }

    const routes = [
        // 裸载荷 {builtIn, custom, count}（count = custom 数，与上游形状对齐）
        ['POST', '/api/commands/list', async ({ jsonRaw }) => jsonRaw({
            builtIn: BUILTIN_COMMANDS.map((c) => ({
                name: c.name,
                description: c.description,
                namespace: 'builtin',
                metadata: { type: 'builtin' },
            })),
            custom: [],
            count: 0,
        })],

        // 裸载荷 CommandExecutionResult：builtin 七动作分发；未知命令 404（可读消息经前端 readApiErrorMessage 渲染）
        ['POST', '/api/commands/execute', async ({ body, fail, jsonRaw }) => {
            const name = typeof body?.commandName === 'string' ? body.commandName.trim() : '';
            if (!name.startsWith('/')) {
                return fail(400, 'commandName must name a slash command');
            }
            if (!BUILTIN_COMMANDS.some((c) => c.name === name)) {
                return fail(404, `unknown command: ${name}`);
            }

            if (name === '/help') {
                // commands 缺席 → 弹窗回落 FALLBACK_COMMANDS（locale 感知，不与服务端重复存文案）
                return jsonRaw({ type: 'builtin', action: 'help', data: {} });
            }
            if (name === '/models') {
                return jsonRaw({
                    type: 'builtin',
                    action: 'models',
                    data: model
                        ? { current: { provider: PROVIDER, providerLabel: 'MyAgent', model }, availableModels: [model], defaultModel: model }
                        : {},
                });
            }
            if (name === '/clear') {
                // capabilities 声明 supportsContextClearing:false → 前端本地降级提示（不发起服务端清场）
                return jsonRaw({ type: 'builtin', action: 'clear' });
            }
            if (name === '/cost') {
                return jsonRaw({ type: 'builtin', action: 'cost', data: { provider: PROVIDER, model } });
            }
            if (name === '/memory') {
                return jsonRaw({ type: 'builtin', action: 'memory', data: await memoryData() });
            }
            if (name === '/config') {
                return jsonRaw({ type: 'builtin', action: 'config' });
            }
            // /status
            const mem = process.memoryUsage();
            return jsonRaw({
                type: 'builtin',
                action: 'status',
                data: {
                    version: pkg.version,
                    packageName: pkg.name,
                    uptime: uptimeSince(startedAt),
                    model,
                    provider: PROVIDER,
                    nodeVersion: process.version,
                    platform: process.platform,
                    pid: process.pid,
                    memoryUsage: { rssMb: mb(mem.rss), heapUsedMb: mb(mem.heapUsed), heapTotalMb: mb(mem.heapTotal) },
                },
            });
        }],
    ];

    return { routes, BUILTIN_COMMANDS };
}