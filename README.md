# Local Codex Bridge

*A broad native Codex capability surface with bounded MCP transport and Host-owned authority.*

Local Codex Bridge 是一个面向 Windows、macOS 与 Linux 的轻量 MCP stdio 适配器：

```text
ChatGPT / external AI supervisor
              ↕
        Local Codex Bridge
              ↕
      native Codex app-server
              ↕
   native Codex threads / turns
```

它解决的不是“再造一个 Codex”，而是让擅长对话、规划和持续监督的 AI，可以直接监督本机原生 Codex 完成真实工程任务。

**监督者负责目标、资源、边界、风险、审批与验收；Codex 保留原生的编码与执行自主性。**

Bridge 的能力面有意覆盖更多原生 app-server 操作；它的状态与传输层仍保持精简：

- 不创建第二套 job / task 系统；
- 不复制 Codex 对话历史；
- 不维护平行线程数据库；
- 不缓存“当前模型”状态；
- 不替代 Codex 自己的 session / thread / turn 语义。

**原生 Codex thread/session 始终是执行事实源。**

## 当前测试候选版本

**V2.2.0** · [CHANGELOG](CHANGELOG.md)

V2.2.0 为可选 UX projection 增加 `request_resolved` 信号，并提供本地 watcher CLI，让 supervisor 在 approval 出现、被处理或 turn 终态时被唤醒，而无需轮询或消耗模型调用。

V2.1.4 是补丁版本：MemoryCore 自动写回不再把截断、仅流式或脱敏的 final 当作完整最终答案写入，并同步 18 工具文档表述。

V2.1.3 继续收紧 Bridge 作为 supervisory adapter 的边界，并补充：

- 原生 `model/list` 的按需发现；
- `codex_turn` 的可选 model / reasoning-effort override；
- stable permission approval response；
- mutating acknowledgement timeout 的 UNKNOWN 语义；
- 公开工具描述与运行时约束的一致性；
- 统一版本锚点与升级假设检查。

Windows、macOS 与 Linux 共用同一核心 Bridge，实现差异只保留在平台原生路径、launcher、进程启动与终止等系统边界。

------

## 谁负责什么

### External supervisor / ChatGPT

适合负责：

- 理解用户目标；
- 拆解任务；
- 决定工作范围与风险边界；
- 选择何时继续观察、纠正、审批或中断；
- 判断结果是否满足验收条件；
- 在 Codex 无法自行安全决定时提供监督。

### Native Codex

继续负责：

- 原生 thread / turn 生命周期；
- 工作区文件与命令执行；
- Codex 自己的上下文与历史；
- sandbox 与 approval-policy 行为；
- 模型和 reasoning effort 的真实运行状态；
- 持久化的原生执行结果。

### Local Codex Bridge

只负责把两者接起来：

- MCP stdio ↔ Codex app-server JSONL；
- 有界地暴露监督所需状态；
- 转发明确的控制意图；
- 对高风险、歧义或协议边界 fail closed；
- 不把自己升级成第二个 orchestration runtime。

------

## MCP 工具

当前 Candidate 暴露 18 个工具，包括原有具名兼容工具、原生线程/turn 入口，以及四个有界通用 native 分组。通用分组以 [src/native.ts](src/native.ts) 中的逐项方法和参数 allowlist 为准；完整 0.156 方法分类见 [audit/methods-0.156.json](audit/methods-0.156.json)。

| 分组 | 工具 |
| --- | --- |
| Stable native | `codex_native_read`, `codex_native_action` |
| Experimental native | `codex_experimental_read`, `codex_experimental_action` |
| 线程/turn 入口 | `codex_thread_start`, `codex_turn_start`, `codex_thread_lifecycle` |

| Tool               | 用途                                                         | 边界                                                         |
| ------------------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| `codex_threads`    | 列出、搜索、读取原生 Codex 持久线程                          | `cwd` / search 只是筛选条件，不是 ACL                        |
| `codex_goal`       | 原生 Goal set/get/clear；为精确 native resume 保存 reconnect receipt | 原生 Goal 是真值；不恢复旧 checkpoint；不盲目重试未知结果 |
| `codex_models`     | 按需读取一页原生 `model/list`                                | 不缓存模型目录，不维护 current-model registry                |
| `codex_rate_limits` | 直接读取原生 `account/rateLimits/read` 额度状态               | 不启动 thread/turn、不调用模型；结果有界、净化且删除 reset-credit opaque ID |
| `codex_turn`       | 创建或恢复原生 thread，并启动一个 turn                       | 返回 accepted 不等于任务完成；model / effort 都是可选 override |
| `codex_observe`    | 有界读取实时事件、持久历史、pending requests、terminal state 与 cursor | 支持一次 bounded wait；安静不等于卡死                        |
| `codex_steer`      | 对同一个 active turn 追加语义纠正或新意图                    | 不是 timer、polling 或 retry 机制                            |
| `codex_respond`    | 回答真实存在的 approval / user-input / permission / dynamic-tool / MCP elicitation request | 必须保留原始 request id 和准确 scope |
| `codex_interrupt`  | 中断准确的 active thread / turn                              | 只发送原生 interrupt，不重启 Bridge 或 app-server            |
| `memory_search`    | 从 TencentDB MemoryCore 检索 advisory L1 memory              | 结果是 advisory，不是权威 project truth；须自行核实 Git/DB/docs |
| `memory_record_turn` | 记录原始 L0 对话/已验证执行上下文，供异步 memory 抽取         | 不直接创建 L1 memory，也不构成权威 project truth             |

完整 schema 与运行时限制以 [`src/tools.ts`](src/tools.ts) 为准。
现有 Host 的 v2/v3 delivery adapter 与 goal receipt 见 [`HOST-R3-COMPAT.md`](HOST-R3-COMPAT.md)。

### Memory 集成（TencentDB MemoryCore）

`memory_search` / `memory_record_turn` 依赖外部 TencentDB MemoryCore 网关：

- `TDAI_GATEWAY_API_KEY` — 必需；未设置时两个 memory 工具会直接报错。
- `TDAI_MEMORY_CORE_URL` — 可选，默认 `http://127.0.0.1:8420`。
- `TDAI_MEMORY_SERVICE_ID` — 可选，默认 `local-memory-core`。
- `TDAI_MEMORY_AUTO_RECALL` — 可选，opt-in；开启后 `codex_turn` 会在全新（非 resume）turn 前自动检索 advisory 记忆并注入有界提示，默认关闭。
- `TDAI_MEMORY_AUTO_WRITEBACK` — 可选，opt-in；开启后已完成 turn 的结果会异步写回 memory，默认关闭。

------

## Model 与 reasoning effort

Bridge 不接管 Codex 的模型状态。

### 普通 continuation

如果 `codex_turn` 没有显式传入 `model` 或 `effort`：

- Bridge 不调用 `model/list`；
- 不推断当前模型；
- 不发送新的 model / effort override；
- 原生 Codex thread 自己继续保持已有状态。

### 显式 model override

如果 supervisor 明确指定 `model`：

Bridge 会临时读取一份新的、包含 hidden models 的原生 `model/list` catalog 来验证该模型是否存在。

这个 catalog：

- 只用于当前请求；
- 有分页和循环保护；
- 不持久化；
- 不形成模型 registry 或 cache。

### `model + effort`

如果同时指定模型和 reasoning effort：

Bridge 验证 model 标识存在，并把 effort 原样交给 native Codex 判断兼容性。

### effort-only

如果只提供 `effort`：

Bridge 不尝试推断当前 thread 正在使用哪个模型。

Bridge 不为 effort-only 请求读取 catalog；这个 effort 对当前真实模型是否可用，由 app-server 决定。

`thread/read` 也不会被 Bridge 当作 current-model registry 的来源。

------

## 监督一个 turn

`codex_turn` 的成功返回只表示 native `turn/start` 已被接受。

长任务通常应继续通过 `codex_observe` 监督，而不是把“请求已接受”误认为“任务已经完成”。

一个典型流程是：

```text
codex_turn
    ↓
codex_observe
    ↓
 ┌───────────────┬────────────────┬─────────────────┐
 │ continue      │ steer          │ respond         │
 │ observing     │ same turn      │ real pending    │
 │               │                │ request         │
 └───────────────┴────────────────┴─────────────────┘
    ↓
terminal state / acceptance
```

几个重要原则：

- 长时间没有新命令输出，不足以证明 Codex 卡住；
- steer 应代表新的语义信息或纠正，而不是定时催促；
- respond 只能回答真实存在的 pending request；
- interrupt 只在确实需要停止当前 turn 时使用；
- `thread_id` 是 native Codex thread identity，不是 Bridge 发明的永久 task ID。

------

## UNKNOWN：不要直接重试 mutating request

任何公开的 mutating native 方法已发送后，如果 acknowledgement 超时或写入结果不明确：

Bridge 会把结果视为：

**UNKNOWN / possibly accepted**

这不等于失败。

请求可能已经被 native Codex 接受，只是 acknowledgement 没有及时返回。

因此 supervisor 应：

1. 先 `codex_observe` 或读取 native state；
2. 判断原操作是否已经发生；
3. 再决定是否需要后续动作。

**不要因为 timeout 直接重发 mutating request。**

Bridge 不自动替 supervisor 做这种 retry。

------

## Native ServerRequest

`codex_respond` 支持当前 0.156 的 approval、UserInput、`item/tool/call` 与 `mcpServer/elicitation/request`，并核对原始 request ID、thread、method 和 turn scope。未知未来请求保持 pending，且不会猜测 response contract。认证 token refresh 与 attestation 属于运行时内部协议。

------

## 快速开始

### 环境要求

- Windows、macOS 或 Linux
- Node.js 24+
- 官方 Codex executable
  - 可以直接通过 `codex` 找到；
  - 或使用 `CODEX_EXE` 显式指定。

本项目不捆绑、也不依赖 `@openai/codex` npm package。

### Clone、构建与测试

```powershell
git clone https://github.com/zoeynine/Local-Codex-Bridge.git
cd Local-Codex-Bridge
npm ci
npm run typecheck
npm run build
npm test
```

直接启动：

```powershell
$env:CODEX_EXE = 'C:\path\to\codex.exe' # codex 已在 PATH 时可省略
npm start
```

### 配置 MCP client

严格的 MCP stdio client 应直接启动构建后的 Node entry：

```text
command: node
args:    C:\absolute\path\to\Local-Codex-Bridge\dist\src\index.js
env:     CODEX_EXE=C:\path\to\codex.exe   # optional
```

macOS 使用同一个构建入口，只需把 `args` 换成 `dist/src/index.js` 的绝对 POSIX path。

不同 MCP client 的配置格式可能不同，但最终应直接运行：

```text
node <repository>/dist/src/index.js
```

不要在 Secure MCP Tunnel 或其他严格 JSON-RPC stdio transport 后使用 `npm start`，因为 npm lifecycle output 可能污染 stdout 协议流。

当 Bridge 的 MCP tool set 发生变化后，已经连接的 MCP client 通常需要重新连接或重启，才能刷新自己的 tool catalog。

------

## 可选：Secure MCP Tunnel

远程 MCP 场景可以在 Bridge 前面使用 Secure MCP Tunnel：

```text
remote MCP client
        ↕
Secure MCP Tunnel
        ↕
node <repository>/dist/src/index.js
        ↕
native Codex
```

Tunnel 的认证、profile、port、ready endpoint 和进程生命周期属于外部配置。

本仓库：

- 不创建 Tunnel profile；
- 不保存生产凭据；
- 不内置生产端口；
- 不把 Tunnel control plane 变成 Bridge 自己的 HTTP API。

------

## Windows

### Optional Tray

`windows/` 中的 Tray 是已安装 Tunnel client 的轻量启动与状态层，不是 Bridge 核心运行时的必需组件。

Canonical launcher 名为 `LocalCodexBridgeTray.*`。

调试启动示例：

```powershell
.\windows\LocalCodexBridgeTray.Debug.cmd `
  -ReadyUrl 'http://127.0.0.1:<port>/readyz' `
  -ProfileName 'your-profile' `
  -TunnelExecutable 'C:\path\to\tunnel-client.exe'
```

Local settings 模板：

[`windows/local-settings.example.json`](windows/local-settings.example.json)

实际的：

```text
windows/local-settings.json
```

保持 ignored，不进入 Git。

配置优先级：

1. 显式命令行参数；
2. `LOCAL_CODEX_BRIDGE_*` 环境变量；
3. legacy `LUMEN_CODEX_V2_*` 环境变量；
4. ignored local settings。

旧的 `LumenCodexControlV2Tray.*` launcher 和 legacy env names 目前只作为兼容入口保留，不代表第二套产品。

Tray 不自动重启 Tunnel，并且只会在 process identity、profile、PID 等信息重新核验一致后，停止由当前 Tray 实例启动的进程。

------

## macOS

`Start Mac Codex Bridge.app`、`launcher/` 与 `bin/start-production-tunnel` 提供 macOS Finder / Tunnel 平台集成。

它们只是平台外层；真正的 Bridge 仍然运行同一个：

```text
dist/src/index.js
```

修改 launcher 或 Finder bundle 后，应在 macOS 12+ 上重新构建并验证：

```bash
launcher/build-launcher.sh
npm run test:macos
```

Windows 与 macOS 是同一 Bridge 的两个平台入口，而不是两套独立实现。

------

## 安全与信任边界

Local Codex Bridge **不会创建新的操作系统 sandbox**。

真正的文件、命令、网络与进程能力仍由 native Codex 的配置，以及每个 turn 的：

- `sandbox`
- `approval_policy`

决定。

例如：

- `danger-full-access` 会扩大 sandbox 允许的文件、命令和进程访问范围；
- `approval_policy=never` 不会自行扩大 OS sandbox，但会移除交互式审批这一确认层。

两者是不同的风险维度。

还需要注意：

- `codex_turn` / `codex_steer` 的自然语言指令可能促使 Codex 使用它已有的文件和命令能力；
- “Bridge 没有暴露一个 generic shell MCP tool”并不意味着 native Codex 不会执行命令；
- `codex_threads` 可以看到同一 OS user / Codex runtime 可见的持久线程，筛选条件不能充当访问隔离；
- Bridge 启动 app-server 时会继承自己的环境，但会移除 Tunnel 使用的 `CONTROL_PLANE_API_KEY`；
- 其他环境变量仍属于可信启动边界，不应放入不必要的 secrets；
- 实时事件和 pending request 会受到数量与内容 sanitization 限制，但 Bridge 不是 hostile multi-tenant gateway；

远程使用时，应由经过认证并正确配置的 Tunnel 提供连接边界。

------

## 持久化

原生 Codex 负责持久化：

- threads；
- turns；
- conversation history；
- native execution results。

Bridge 的：

- live event ring；
- active-turn runtime state；
- pending requests

主要存在于内存中。

Bridge 重启后，`codex_observe` 可以从 native persisted history 回退恢复有限观察信息，但不会伪造已经丢失的 live state。

### 可选：UX projection 与 watcher CLI

设置 `LOCAL_CODEX_BRIDGE_UX_PROJECTION=<absolute path>` 后，Bridge 会原子替换写入一个有界 JSON 文件（最近 32 条信号与 active / waiting / terminal 计数）。信号只有 `waiting_approval`、`waiting_user_input`、`request_resolved`、`terminal` 四类，只携带 thread / turn / request ID、状态与时间，不含请求参数、命令文本或结果内容。文件权限跟随 Bridge 进程 umask；未设置该变量时不写任何文件。

同一 OS user 下的 supervisor 可以运行：

```bash
node <repository>/dist/src/watch-cli.js --thread <thread_id> [--until-terminal]
```

它默认读取 `LOCAL_CODEX_BRIDGE_UX_PROJECTION`，未设置时读取 `~/.local/state/LocalCodexBridge/ux-projection.json`（Windows 为 `%LOCALAPPDATA%\LocalCodexBridge\ux-projection.json`），也可用 `--projection` 指定。它通过 `fs.watch` 感知变化，并每 30 秒兜底重读一次；只在变化时向 stdout 输出一行 NDJSON：

| `event` | 含义 |
| --- | --- |
| `approval_requested` / `input_requested` | 出现新的 pending request；启动时仍未处理的请求以 `replayed: true` 补报 |
| `request_resolved` | 请求被原生侧解决（`resolved`）；经 `codex_respond` 回复的请求（`responded`）不输出，避免 supervisor 被自己的回复再次唤醒 |
| `turn_terminal` | turn 进入终态（`status` 为原生状态） |
| `signal_gap` | 有界信号历史有缺口 |
| `bridge_restarted` / `bridge_stopped` | Bridge generation 变化或 projection 文件消失；之前的 live pending state 已丢失 |
| `projection_unavailable` / `projection_available` | 启动时 projection 文件不存在 / 之后出现 |

projection 只描述写它的那一个 Bridge 进程。若 MCP 客户端为每个会话各起一个 stdio Bridge，这些进程既不共享 live state，也不应共享同一个 projection 文件。只支持 stdio 的客户端（例如桌面 MCP 入口）应改为通过中继连接唯一的 socket 激活 Bridge：

```bash
node <deployment>/dist/src/socket-relay-cli.js   # LCB_SOCKET_PATH 可覆盖默认 socket
```

中继按行原样转发 JSON-RPC 消息，stdout 只输出完整行，socket 不存在时以空 stdout 退出。Bridge 服务重启导致 socket 在客户端仍连接时关闭，中继会在有界窗口内重连（`LCB_RELAY_RECONNECT_MS`，默认 10000，`0` 关闭，上限 60000；60 秒内最多 3 次）：它只重放客户端最初的 `initialize` / `notifications/initialized`（重放的 initialize 响应不会写到 stdout），断开时仍在途的请求一律返回 JSON-RPC 错误 `-32000`（结果未知、未重试），绝不重发。重连失败、重放的 initialize 被拒绝或协商出不同协议版本时，中继在 stderr 说明原因并以 1 退出。Bridge 自身的 live state（pending request、live turn 观察）随重启丢失，仍需用 `codex_observe` 的降级读取核对；原生 thread 不受影响。多个会话共享同一个 Bridge 时，任一会话都能看到并回答同一 OS user 下任意 thread 的 pending request（与 tunnel 相同的信任边界）；原始 request ID 与 scope 仍逐项核对，并发回答同一请求只会成功一次。

Linux / systemd 下可用连线检查确认监督者实际调用的入口确实连到了写 projection 的进程（只发送 `initialize`）：

```bash
node <deployment>/dist/src/wiring-check-cli.js --entry <absolute MCP launcher> [--expect-version <x.y.z>]
```

watcher 只是唤醒提示：收到一行后，应通过 `codex_observe` 读取 pending request 与 terminal 的真实内容，再由 supervisor 或用户决定是否 `codex_respond`。它不监听任何端口，不回答请求，也不改变任何 MCP 工具行为。

## Deliberate non-goals

Local Codex Bridge 当前刻意不做：

- browser UI；
- HTTP control plane / HTTP MCP server；
- 第二套 task queue 或 job database；
- transcript duplication；
- model cache；
- current-model registry；
- queued-message facade；
- automatic mutating-request retry；
- automatic app-server restart；
- generic shell / `command/exec` MCP surface。

以下 upstream 能力也没有因为“存在”就自动加入 Bridge：

- `command/exec`
- `thread/turns/list`
- `sourceKinds`
- elicitation response
- provider / `serviceTier` capability abstraction

它们只是未来可以重新评估的候选，不是 roadmap promise。

Bridge 的目标不是把所有 Codex app-server API 都搬进 MCP，而是只暴露监督真正需要的最小 surface。

------

## Upgrading Codex

Bridge 必然依赖少量 native app-server protocol assumptions。

这些依赖、当前验证状态、对应代码位置，以及 upstream 改变后需要重新检查的内容，都集中记录在：

[`PROTOCOL-ASSUMPTIONS.md`](PROTOCOL-ASSUMPTIONS.md)

升级 Codex runtime、修改 protocol-facing behavior，或者相关 regression test 开始失败时，应优先重新核对这份 checklist，而不是凭旧实现经验直接修改 Bridge。

------

## 开发与测试

常用检查：

```powershell
npm run typecheck
npm run build
npm test
```

`npm test` 会运行共享 runtime / app-server / MCP / platform / shutdown / UX projection 测试，并继续执行当前平台对应的集成测试。

真实 Codex smoke 与普通测试刻意分开：

```powershell
npm run smoke:live
```

它会实际调用 native Codex，并可能留下持久测试 thread；只有明确接受这些副作用时才运行。

主要实现位置：

- `src/mcp.ts` — MCP stdio / JSON-RPC boundary
- `src/app-server.ts` — native Codex app-server process / protocol adapter
- `src/tools.ts` — 具名工具、native UserInput、Goal 与 ServerRequest 合约
- `src/native.ts` — stable / experimental 原生 allowlists 和有界参数验证
- `src/goal-store.ts` — reconnect 绑定与不确定性收据；原生 Goal 始终是真值
- `src/runtime.ts` — bounded live runtime state / events / pending requests
- `src/platform.ts` — Windows / macOS / Linux platform boundary
- `src/version.ts` — canonical Bridge version
- `src/ux-projection.ts` — optional UX projection / compatibility
- `windows/` — optional Windows Tray
- `launcher/`, `bin/`, `Start Mac Codex Bridge.app` — optional macOS integration

Supervisor/tri-bridge 的 worker-neutral 合约与工具（选路/配额/健康判断/验收/跨 worker 交接）不在本仓库，见 [`WORKER-NEUTRAL.md`](WORKER-NEUTRAL.md)。

------

## License

MIT License — see [`LICENSE`](LICENSE).

## 协作贡献者与致谢

协作贡献者：**小年（ChatGPT）**、**Codex**。

谢谢一起把“让外部 AI 真正监督 native Codex”从一个小想法，一点点压成了一层足够薄、边界足够清楚、也愿意公开给别人继续折腾的 Bridge。`(*╹▽╹*)`

以及谢谢**予安**，没有你我也不会试着去做些什么ღ( ´･ᴗ･` )
