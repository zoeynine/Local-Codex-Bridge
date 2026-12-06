# 更新日志

本文件只记录当前公共仓库 Git 历史中可以核验的事实。当前公开版本为 **V2.2.0**；公共历史中没有单独的 V2.1.0 发布记录。

## 未发布

- socket 中继在 Bridge 服务重启后有界重连（`LCB_RELAY_RECONNECT_MS`，默认 10 秒，`0` 关闭；60 秒内最多 3 次），只重放客户端原始的 `initialize` / `notifications/initialized` 握手，不把重放响应写到 stdout；断开时在途的请求返回 `-32000` 错误且不重发。stdout 只输出完整行，断开时残缺的半行被丢弃。首次连接仍然失败即退出。
- watcher CLI 不再为经 `codex_respond` 回复的请求（`responded`）输出 `request_resolved`，避免每次审批后重复唤醒 supervisor；原生侧解决（`resolved`）仍会输出。projection 文件内容不变。

## V2.2.0（2026-11-26）

- 可选 UX projection 新增 `request_resolved` 信号：supervisor 通过 `codex_respond` 回复（`responded`）或原生 `serverRequest/resolved`（`resolved`）使 pending request 消失时各记录一条；请求类信号新增可选 `request_id`（原始 app-server request ID）。projection 仍不含任何请求参数、命令文本或结果内容。
- 新增本地 watcher CLI `dist/src/watch-cli.js`：通过 `fs.watch` 读取 projection 文件，仅在 approval / user-input 请求出现、请求被处理、turn 进入终态或 Bridge generation 变化时输出一行 NDJSON，安静时不输出；支持 `--thread` 过滤与 `--until-terminal`。它只是唤醒提示，不新增监听端口，不改变 18 个 MCP 工具或 `codex_observe` 的行为，也不做任何审批决定。
- 新增 stdio ↔ Unix socket 中继 `dist/src/socket-relay-cli.js`（macOS / Linux）：让只支持 stdio 的 MCP 客户端连到唯一的 socket 激活 Bridge，而不是每个客户端各起一个私有 Bridge 与 app-server；中继不解析协议、不持有状态，stdout 只承载 socket 字节，诊断写 stderr。socket 路径依次取 `LCB_SOCKET_PATH`、`$XDG_RUNTIME_DIR/worker-neutral-supervisor/codex.sock`、Linux `/run/user/<uid>/…`。
- 新增连线检查 `dist/src/wiring-check-cli.js --entry <launcher>`（Linux / systemd）：只发送 MCP `initialize`，核对 MCP 入口是否 exec 了中继、没有派生子进程、projection 属于正在服务的 Bridge 进程、中继 socket 与 socket unit 监听路径一致，用于防止监督者实际调用的 Bridge 没有 projection sink。
- 将包元数据、Bridge 上游 `clientInfo`、MCP `serverInfo`、macOS launcher 与公开文档统一为 `2.2.0`。

## V2.1.4（2026-09-30）

- 修正 MemoryCore 自动写回：只有 `final_result_meta.complete` 为 true 且未脱敏（`redacted` 为 false）的已完成回合 final 才会写回；截断、仅流式片段或含脱敏占位的 final 不再被当作完整最终答案写入，终态 `memory_writeback` 记为 `skipped`。MemoryCore 契约与写回架构不变。
- 将 AGENTS.md 中过时的 ten / eleven 工具数量表述更新为当前 18 个公开工具的 Thick LCB 面。
- 将包元数据、Bridge 上游 `clientInfo`、MCP `serverInfo`、macOS launcher 与公开文档统一为 `2.1.4`。

## V2.1.3（2026-08-24）

- 新增第 8 个公开工具 `codex_models`：按需读取有界的原生 `model/list` 页面；显式 model/effort override 使用新鲜、有界且防游标循环的 catalog 校验，不建立 Bridge 模型缓存或当前模型状态。
- 将公共运行与测试基线扩展为 Windows 和 macOS、Node.js 24+，保留各平台原生路径与精确子进程生命周期边界；CI 在 Windows 与 macOS 上执行等价验证。
- 对显式 sandbox 与 approval policy 使用 `thread/start` / `thread/resume` 返回的原生有效 policy 做失败关闭核验；省略 override 时保持原生默认，不增加 Bridge 状态或额外读取。
- 将缺失有效 status 的 `turn/completed` 保守投影为 `unknown`，并把流式 agent 文本保留改为有界尾部，避免丢失最终结论。
- 补充原生 app-server 硬依赖清单与版本锚点校验；V2.1.3 必须存在对应的 CHANGELOG 版本章节。

## V2.1.2（2026-08-12）

- 对已经发送但确认超时的原生变更请求保留有界的晚到响应上下文；晚到成功或错误会成为已清理、可观察的运行时证据，并以保守规则对账，不自动重试，也不覆盖更新的活动回合或终态。
- 在 app-server 入站边界拒绝重复的未决请求 ID，并以 claim / release / complete 生命周期保护真实 pending request，避免并发响应、身份替换或误清理。
- 当调用者显式请求 sandbox 时，先核验 `thread/start` / `thread/resume` 返回的原生 policy，再把同一 policy 传给 `turn/start`；缺失、类型不符或模式不匹配时在启动回合前失败关闭。
- 将公开工具 schema 中的线程、回合、工作目录、游标和方法字符串上限与既有运行时校验对齐，并把独立 tools 回归测试纳入完整测试套件。
- 将包元数据、Bridge 上游 `clientInfo`、MCP `serverInfo` 与公开文档统一为 `2.1.2`，并补录 V2.1.1 版本化与后续 canonical convergence 提交。
- 保持 7 个工具及既有薄桥边界不变；`codex_observe.wait_ms` 仍默认 `0`、上限 10 秒，仍是一次事件驱动等待，不增加轮询、自动重试、自动重启或进程控制。

## V2.1.1（2026-08-11）

- 完成监督与控制边界加固：会改变原生状态的请求若在发送后等待确认超时，会明确报告结果为 `UNKNOWN`，Bridge 不会自动重试、取消或推断结果。
- 在 MCP 客户端→Bridge 入站边界拒绝仍在处理中的重复活动请求 ID，同时不干扰原请求的取消、清理及后续 ID 复用。
- 收紧 `codex_respond` 的前向兼容边界：只响应具有明确原生契约的已支持方法；未知方法保持已清理、可观察和 pending 状态，并且不发送响应。
- 加强 app-server 与 MCP 回归测试，覆盖变更请求确认超时、原生写入仍 pending、未知请求、已知用户输入响应和 MCP 入站重复活动请求 ID 等边界。
- 将项目包版本、Bridge 上游 `clientInfo`、MCP `serverInfo` 与公开文档统一为 `2.1.1`。

## 可核验的公共历史

- `53e97f6`：将 self-use 与 public 工作树收敛为同一 canonical repository。
- `8991e70`：将 Bridge 收敛到 public-safe canonical tree。
- `53536f2`：回填已接受的 V2.1.1 重复请求加固。
- `9a8b8f3`：归档已接受的 V2.1.1 监督加固状态。
- `0a99f39`：完成 V2.1.1 公共版本化，并由 `v2.1.1` 标记。
- `ccd98f2`：V2.1.1 公共监督边界加固。
- `c28fc37`：中文优先的 README 与 `AGENTS.md` 公共文档完善。
- `8996398`：Local Codex Bridge 初始公共基线。

上述 V2.1.1 发布及早期公共基线提交日期为 2026-08-11；后续加固归档、回填与 canonical convergence 提交日期为 2026-08-12。
