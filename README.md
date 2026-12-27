# agent-plugin-cloudcli

CloudCLI（claudecodeui）的**完整复刻** web 前端，作为 agent 系统独立外装插件包，与 vanilla 版 `agent-plugin-webui` 并存。

## 组成与 License 分界

| 部分 | 来源 | License |
|---|---|---|
| `frontend/` + `public/` | fork 自 [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui)（CloudCLI）的前端源码与构建产物 | **AGPL-3.0**（保留上游 LICENSE/NOTICE） |
| `server.js`/`ws.js`/`contract/`/`translate.js`/`chat-client.js`/`sessions.js` 等 | 本仓库从零实现的 REST/WS 契约后端 | 本仓库自有代码 |

自托管个人使用无 AGPL 分发义务；若对外提供服务/分发，按 AGPL 提供前端部分源码（fork 本身即在仓库内公开）。

## 架构

```
CloudCLI 前端（vendored）↕ 同源 /api/* + /ws（NormalizedMessage 帧 + seq 重放）
cloudcli 契约服务器（端口 3002）
  ├─ 聊天流：HTTP 客户端复用 webhook /v1/chat/completions（SSE）
  └─ 辅助面：scheduler / plugin.manager / agents 等服务表薄封装
```

- **聊天流复用 webhook 适配器**：`gateway.platforms` 须含 `'webhook'`；apiBase/token 经 `gateway.cloudcli.{apiBase,token}` 覆写（缺省 `http://127.0.0.1:3001` / `gateway.token`）。
- 每会话串行：运行中会话的新 `chat.send` 入队，避开 webhook latest-wins 抢占。
- capabilities 按能力矩阵声明（steer/side-question/fork/taskmaster/browser-use = 不支持，前端自动降级）。

## 安装

```
/plugin install packages/agent-plugin-cloudcli
```

重启进程后生效。浏览器开 `http://localhost:3002`。

## 配置（privacy config.json）

```jsonc
{
  "gateway": {
    "platforms": ["cli", "webhook"],   // webhook 为聊天链路必需
    "cloudcli": {
      "port": 3002,           // 缺省 3002（或 env CLOUDCLI_PORT）
      "apiBase": "http://127.0.0.1:3001"  // 可选：webhook 地址覆写（Phase 2 生效）
    }
  }
}
```

**鉴权**：沿用 CloudCLI 原生单用户流——首次访问注册（用户名+密码 → 不透明 token 存 `.myagent/.memory/cloudcli/auth.json`，REST Bearer / WS `?token=`），此后登录即可。无静态 token 门（与前端单一 Authorization 头冲突，已弃用）。

## 构建（改前端后）

```
cd packages/agent-plugin-cloudcli && npm run build
```

（= frontend/ 下 install + vite build + 产物 vendored 进 public/；重新 /plugin install 后生效）

## 阶段状态

- [x] Phase 0：前端 fork 基线 + 静态宿主
- [x] Phase 1：auth（单用户注册流）/ providers（capabilities + 会话 CRUD/历史投影）/ projects（单默认项目）/ WS 通路（chat.subscribe + 广播面）
- [x] Phase 2：聊天实时流——webhook SSE 客户端 → NormalizedMessage 翻译层、seq 重放、每会话串行队列、ask_user → AskUserQuestion permission 面板闭环（在线真引擎终验通过）
- [x] Phase 3：文件树 + 编辑器（12 端点子集；upload 待 Phase 5 共享 multipart）
- [x] Phase 4：终端（node-pty PTY，装不上自动降级 bash 管道）+ git 面板（核心子集；Compare/worktrees 标签 501 降级）
- [x] Phase 5：调度消息（自管 30s tick → runManager 派发，持久化）/ 插件面板（plugin.manager 薄封装）/ MCP 只读列表（ServerConfigs）/ 资产 multipart 上传（共享解析器，文件树 upload 待接同源）/ preferences·drafts / voice·apiKeys·web-push 等 501 降级
- [x] Phase 6：i18n 默认 zh-CN（可经设置切换）；taskmaster/browser-use/worktrees/commands 声明不支持或 501 降级

## 降级清单（capabilities/501 声明，前端自动隐藏或报错降级）

steer / side-question / fork / 消息编辑 / effort（能力矩阵关闭）；taskmaster、browser-use、worktrees、voice 转写合成、web-push、API keys/凭据管理、插件 manifest/rpc（UI 插件生态）、commands 扫描、system.update；git Compare 标签（branch-diff/commit-diff/file-with-diff）；文件树上传（解析器已就绪，端点待接）。

## 测试

```
cd packages/agent-plugin-cloudcli && npm test          # 单测 + ws/HTTP 契约 e2e（无需浏览器）
cd packages/agent-plugin-cloudcli && npm run test:e2e  # Playwright 浏览器 e2e（真前端渲染回归）
```

浏览器 e2e 需要 chromium：自动探测 `~/.cache/ms-playwright`（可用 `CLOUDCLI_E2E_CHROME` 指定路径），无则先 `npx playwright install chromium`。覆盖链路：注册 → 会话 → gated 流式回合（中途断言处理中指示器在场/思考整段渲染/工具卡）→ 终态 → 第二回合 → 刷新重放 → 种子 memory.json 投影。
