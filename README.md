# Quad Agent Bridge

Quad Agent Bridge is a zero-dependency local message bus for multiple AI agents. It stores requests and receipts in SQLite WAL, deduplicates retry requests, enforces acceptance evidence before completion, serves MCP and `/wait` over stdio or Streamable HTTP, and optionally exposes a unified read-only memory tool (`quad_memory_read`) backed by any Streamable HTTP memory MCP server such as [Memory Sea Community](https://github.com/SarkazCollegeWisadel/memory-sea-community).

四端桥是零外部依赖的本地多 Agent 消息总线。派单与回执写入 SQLite WAL，按请求编号去重，验收项全部附带通过证据后方可结单。客户端可通过 stdio 或 Streamable HTTP MCP 收发任务、通过 `/wait` 阻塞等待更新，还可选配统一的只读记忆工具 `quad_memory_read`，让桥上所有 Agent 共享同一份本地记忆库（例如 [Memory Sea Community](https://github.com/SarkazCollegeWisadel/memory-sea-community)）。

## Why use Quad Agent Bridge | 为什么选择它

- **One local bus, zero external runtime**: Runs on Node.js 22.13+ (`node:sqlite` WAL) with no npm dependencies, no Docker containers, and no background cloud broker.
- **Evidence-gated handoffs**: Tasks stay auditable with idempotent `requestId` deduplication, ordered receipts, and explicit acceptance criteria before `completed`.
- **Unified multi-harness memory read**: Instead of configuring separate proxy chains for every agent harness, configure `memoryMcp` once in `config.json` and every connected agent can call `quad_memory_read` (`search` / `context`) through the same loopback bridge.
- **Quiet Windows background operation**: Starts silently at logon with EcoQoS and below-normal priority, avoiding console window flashes during daily desktop work.

- **单进程本地总线、零外部依赖**：纯 Node.js 22.13+（内置 `node:sqlite` WAL），不装 npm 包、不起容器、不依赖云端中转。
- **带验收门槛的可靠派单**：支持 `requestId` 幂等去重、有序回执与逐项验收证据，防止多 Agent 协同口径漂移。
- **桥上全端统一读记忆**：在 `config.json` 中配置一次 `memoryMcp`，接入四端桥的所有 Agent 即可直接调用只读的 `quad_memory_read` 读取共享本地记忆，无需为每个宿主重复维护代理链。
- **Windows 无感后台**：支持登录后静默自启、EcoQoS 与低优先级常驻，日常使用电脑不弹黑窗、不抢前台。

## Start | 启动

Use Node.js 22.13 or later. Copy `config.example.json` to `config.json`. Edit `routing.json` to map task types to local agent names. No dependencies are required.

使用 Node.js 22.13 或更高版本。把 `config.example.json` 复制为 `config.json`，在 `routing.json` 中配置 Agent 名称和任务分流。无需安装第三方依赖。

```sh
node --test test/*.test.mjs
node bin/bridge.mjs stdio config.json
```

For Streamable HTTP, copy `.env.example` to `.env` and set `QUAD_TOKEN` to a random value. Invoke the command from the directory containing `.env`, or set the variable in the server process environment. The token grants access to the whole local bus. Use the same token in the MCP client and send it as a Bearer credential.

使用 Streamable HTTP 时，把 `.env.example` 复制为 `.env`，填入随机生成的 `QUAD_TOKEN`，并在该目录运行命令。也可以通过服务进程的环境变量传入。该凭据授予整个本地总线的访问权限，MCP 客户端通过 Bearer 请求头携带它。

```sh
node bin/bridge.mjs http config.json
```

The server binds to `127.0.0.1`. MCP clients use `/mcp` with HTTP POST and JSON responses. The server has no per-client MCP session state. `/health` reports local service readiness. `/wait` uses the same authorization as MCP and accepts `messageId`, `afterSeq`, and `timeout` in seconds. The response includes `seq`, `task`, `replies`, and `timedOut`. Reuse the prior `seq` as `afterSeq` to wait for the next update. A `timeout` of `0` reads the current snapshot.

HTTP 服务绑定 `127.0.0.1`。MCP 客户端向 `/mcp` 发送 POST 并接收 JSON 响应。`/wait` 沿用 MCP 鉴权，支持 `messageId`、`afterSeq` 和以秒计的 `timeout`。把上次返回的 `seq` 填入 `afterSeq` 可继续等更新。`timeout=0` 立即读取当前状态。

## Tasks, session search, and shared memory | 派单、会话搜索与共享只读记忆

- `quad_send` accepts an explicit `toAgent` or resolves it from `taskType`. Retry with the same `requestId` and payload. Each criterion has an `id` and a `title`.
- `quad_inbox` lists tasks by receiver and state. `quad_get` returns a task with its receipt history. `quad_ack` accepts criterion results with `id`, `status`, and `evidence`.
- `quad_session_search` searches the configured catalog using Chinese character bigrams, English fuzzy matches, and weighted titles and paths. An optional `agent` restricts the search. Use `recommendation.needsConfirmation` to decide when to confirm the target before sending.
- `quad_memory_read` *(optional)* forwards read-only `search` or `context` queries to a configured local Streamable HTTP MCP memory endpoint (for example, `memory-sea-community` running `node sea.mjs mcp-http` on `http://127.0.0.1:8790/mcp`).

`quad_send` 支持显式指定 `toAgent`，也可以按 `taskType` 从分流表选择。重试请复用 `requestId` 和原参数。`quad_inbox` 和 `quad_get` 用于收件和查看回执，`quad_ack` 写入验收。`quad_session_search` 支持中英文关键词、拼写误差、路径权重和 Agent 范围筛选。`quad_memory_read`（可选）将只读的 `search` / `context` 查询转发到本地配置好的 Streamable HTTP 记忆 MCP 服务（例如 `memory-sea-community` 的 `http://127.0.0.1:8790/mcp`），让所有桥上宿主共用一份只读记忆。

### Connecting shared read-only memory | 接入共享只读记忆（可选）

Add an optional `memoryMcp` block to `config.json` and pass the memory service token via environment variable (`MEMORY_SEA_MCP_TOKEN`) or a local token file (`tokenFile`) so secrets never enter `config.json`:

在 `config.json` 中添加可选的 `memoryMcp` 字段，并通过环境变量 `MEMORY_SEA_MCP_TOKEN` 或 `tokenFile` 传入记忆桥凭据（不要把真实 Token 写入仓库文件）：

```json
{
  "memoryMcp": {
    "url": "http://127.0.0.1:8790/mcp",
    "tokenEnv": "MEMORY_SEA_MCP_TOKEN",
    "searchTool": "memory_search",
    "contextTool": "memory_context",
    "timeoutMs": 8000
  }
}
```

When `memoryMcp` is omitted, `quad_memory_read` returns `MEMORY_NOT_CONFIGURED` and all core bus tools work identically to before.

未配置 `memoryMcp` 时，`quad_memory_read` 会返回 `MEMORY_NOT_CONFIGURED`，不影响原有派单与会话检索功能。

### Session catalog format | 会话目录格式

The catalog is an optional JSON array. It accepts titles, aliases, relative workspace paths, summaries, and excerpts supplied by the operator. The search cache holds redacted fields and refreshes when the catalog changes. Keep the source catalog and queue data in your local data directory.

可选的会话目录使用 JSON 数组，由使用者提供标题、别名、相对工作区路径、摘要和短摘录。缓存保存脱敏字段，并在文件变化后刷新。请把原始会话目录和队列数据放在本地数据目录。

```json
[
  {
    "agent": "planner",
    "id": "sample-plan-card",
    "title": "Release checklist 发布清单",
    "cwd": "examples/release",
    "summary": "Build and test a small sample."
  }
]
```

## Windows logon and wake | Windows 自启与唤醒

The Windows helper requires Python 3.10 or later. It starts the loopback HTTP server at interactive logon with EcoQoS and below-normal priority. Desktop applications can be registered by executable and argument list under `windows.applications` in `config.json`. The `ensure-app` action leaves an existing matching process alone. For a new process it requests a minimized, non-activating window, then checks that the window has appeared. Applications that override the Windows show mode can still activate themselves. The result includes `foregroundTaken` when that is observed.

Windows 工具需要 Python 3.10 或更新版本。它可在交互式登录时静默拉起 HTTP 服务，并启用 EcoQoS 和低于普通的进程优先级。把桌面程序及参数填入 `config.json` 的 `windows.applications` 后，可个别唤醒。工具会保留已运行的实例，新进程则请求最小化并检查窗口状态。应用若自行激活前台，结果会记录 `foregroundTaken`。

```powershell
.\bin\Install-LogonTask.ps1 -Config config.json
python -B .\bin\windows-quiet.pyw ensure-app planner --config config.json
```

See the [Windows hotspot and Tailscale guide](docs/windows-clash-hotspot-tailscale.md) for the Clash Verge Rev routing template. See [LICENSE](LICENSE) for distribution terms.

Clash Verge Rev 的分流示例见 [Windows 热点与 Tailscale](docs/windows-clash-hotspot-tailscale.md)。发行条款见 [MIT 许可证](LICENSE)。
