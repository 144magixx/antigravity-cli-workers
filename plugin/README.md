# CLI Workers Plugin (v2.0)

集成 **本地 Codex CLI** 与 **Claude Code CLI** 的 Antigravity 插件，内置零依赖 MCP 服务（`cli-workers`）、Skill、Rules 以及 **Antigravity 原生只读中文监控台 Sidecar（`cli_monitor`）**。

## 核心能力

1. **直接驱动官方交互式 CLI（`tmux` 独立 Socket）**
   - 在隔离的 `tmux -L cli-workers` 会话中启动真实的官方交互式 `codex` / `claude` TUI（自动处理工作区信任弹窗、采用 bracketed paste 稳定投递多行 Prompt）。
   - **精准完成检测与结构化采集**：Claude Code 结合会话级 `Stop` Hook + `~/.claude/projects/.../*.jsonl`（`turn_duration` / `usage` / `cost-state`），Codex CLI 结合 `~/.codex/sessions/.../*.jsonl`（`task_complete` / `token_count`），同会话多轮对话自动复用实时终端窗格。
   - 当本机未安装 `tmux` 或显式设置 `CLI_WORKERS_DRIVER=headless` 时自动降级回无头模式（`codex exec` / `claude -p`）。

2. **Antigravity 原生只读中文监控台（Sidecar UI）**
   - 参考 Context Monitor 架构，同时注册 **左上角左侧栏全宽入口（`SIDEBAR`，`/full`）** 与 **右侧伴随面板（`AUX_PANE`，`/`）**，全程无需切出 Antigravity。
   - **同屏展示完整监控 + 官方交互式 CLI 实时画面**：实时呈现模式（工具模式 / 传话者模式）、活跃模型与思考档位、活跃终端数、总轮次、Token 与缓存命中率、Claude 费用、平均耗时、会话列表、逐轮 Prompt/回复/内部工具动作、活动时间线、已配置模型目录，以及带完整 ANSI 真彩色的只读官方 CLI 镜像。
   - **严格只读**：Sidecar 仅暴露 `GET` 接口，禁用键盘输入转发，绝不误触打断执行。

3. **双执行模式与护栏**
   - **工具模式（Tool Mode）**：主模型负责规划与验收，按难度自动选档委派给 `codex_run` / `claude_run`。
   - **传话者模式（Relay Mode）**：严格锁定用户指定的 CLI 模型并自动续跑同一会话。
   - **Claude 严格纯英文护栏 + 事后中文化**：发送给 Claude 的参数禁止包含中文字符，完成后将新增代码注释与面向用户的文案本地化为自然中文。
