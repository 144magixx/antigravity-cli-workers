# Antigravity CLI Workers 监控台 (`cli-workers` v2.0)

> 将本地 **Codex CLI** 与 **Claude Code CLI** 接入 Google Antigravity，以 **独立 `tmux` 会话直接驱动官方交互式 CLI 界面**，并在 Antigravity 内置 **全中文、严格只读的原生 Sidecar 可视化监控面板**——全程无需切出 Antigravity。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](#环境要求)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-34d399.svg)](#设计特点)

---

## 核心特性

- **打破黑盒：原生中文监控台（对齐 Context Monitor 体验）**
  - 注册 Antigravity 原生 Sidecar 双视图：支持从 **左上角侧边栏 `Plugins > CLI Workers 监控台`** 打开全宽分栏工作台（`/full`），也支持在 **右侧伴随面板** 随对话实时查看（`/`）。
  - 实时呈现 6 项核心遥测指标（当前模式与模型、活跃终端数、总轮次/进行中/异常、Token 与缓存命中率、Claude 费用、平均耗时）、活跃会话列表（支持自动跟随最新会话或手动固定）、逐轮发出的 Prompt / CLI 原始回复 / 内部工具调用、活动时间线以及本地已配置模型目录。
- **直接驱动官方交互式 CLI（`tmux` 独立 Socket，非黑盒静默执行）**
  - 在隔离的 `tmux -L cli-workers` 会话中启动真实的官方交互式 `claude` / `codex` TUI（自动处理工作区信任弹窗，使用 bracketed paste 稳定发送多行指令，同会话自动零重启复用实时窗格）。
  - 面板内直接内嵌 **带 256 色 / 24-bit 真彩色 ANSI 还原的只读终端画布**，原汁原味实时展示官方 CLI 的思考过程、工具调用、diff 与回复；会话结束后仍保留最后一帧快照可供回看。
  - **严格只读安全设计**：Sidecar 仅暴露 `GET` 接口、禁用键盘输入转发，并对 `tmux` 会话名做严格白名单校验，绝不误触打断执行。
- **精准轮次完成检测 & 结构化采集（不靠脆弱的屏幕正则）**
  - **Claude Code**：会话级 `--settings` 注入 `Stop` Hook + `~/.claude/projects/.../*.jsonl`（`turn_duration` / `usage` / `cost-state`）双信号检测，常规模式与 `--safe-mode` 均稳定可用。
  - **Codex CLI**：实时监听 `~/.codex/sessions/.../*.jsonl` 的 `task_complete` / `token_count` / 工具事件。
  - 若宿主机未安装 `tmux`，自动平滑降级为无头模式（`codex exec` / `claude -p`），监控台依然正常记录全部轮次与指标。
- **双执行模式 + 护栏**
  - **工具模式（Tool Mode）**：Antigravity 主模型负责规划与验收，按难度自动选择思考档位委派子任务给 `codex_run` / `claude_run`。
  - **传话者模式（Relay Mode）**：严格锁定用户指定的本地 CLI 模型（动态读取 `~/.codex/config.toml` 与 `~/.claude/settings.json`），后续对话自动续跑同一会话。
  - **零外部依赖**：后端 MCP Server、交互式驱动与前端 Sidecar 均为纯 Node.js ESM + 原生浏览器 JS/CSS，无需 `npm install`。

---

## 整体架构

```text
Antigravity 主对话
  │  MCP (stdio JSON-RPC)
  ▼
server/index.mjs ──┬──► server/claude-interactive.mjs ──► tmux -L cli-workers (官方交互式 claude TUI)
                   │                                       └─ Stop Hook + ~/.claude/projects/*.jsonl
                   ├──► server/codex-interactive.mjs  ──► tmux -L cli-workers (官方交互式 codex TUI)
                   │                                       └─ ~/.codex/sessions/*.jsonl
                   └──► server/telemetry.mjs ──────────► ~/.gemini/antigravity/sidecar_data/cli-workers/
                                                                        │ (原子读写 state.json + events.jsonl)
Antigravity 左上角全宽面板 (/full) & 右侧伴随面板 (/)                        ▼
  ◄── HTTP GET-only (ETag 增量轮询) ── sidecars/cli_monitor/main.mjs ◄──┘
                                       └─ tmux -L cli-workers capture-pane -e -p (严格只读抓帧)
```

---

## 快速安装

### 方式一：让你的 Antigravity Agent 自动安装（推荐）

直接把下面这段提示词复制发给 Antigravity 即可全自动完成安装与校验：

```text
请帮我安装 GitHub 仓库 https://github.com/144magixx/antigravity-cli-workers 中的 Antigravity 插件「CLI Workers 监控台」：
1. 先阅读仓库根目录的 AGENTS.md 并严格按其中的零克隆一键命令执行安装（自动探测本机 node / codex / claude / tmux 绝对路径并写入 ~/.gemini/config/plugins/cli-workers）；
2. 执行 --status --json 校验安装结果与本机环境，如缺少 tmux 请提醒我安装命令；
3. 不要强杀或重启 Antigravity 进程，安装完成后给出 customization://cli-workers 引导我热重载插件并启用 Sidecar 监控台。
```

### 方式二：终端一键安装（macOS / Linux）

```bash
TMP_DIR="$(mktemp -d)" && \
git clone --depth 1 https://github.com/144magixx/antigravity-cli-workers.git "$TMP_DIR" && \
node "$TMP_DIR/scripts/install.mjs" --install && \
rm -rf "$TMP_DIR"
```

### 方式三：本地克隆安装 & 自检

```bash
git clone https://github.com/144magixx/antigravity-cli-workers.git
cd antigravity-cli-workers
node scripts/install.mjs --install
node scripts/check.mjs
node scripts/install.mjs --status
```

### 安装后启用（Antigravity App 内）

1. 打开 Antigravity 的 **Customizations > Plugins**（或在对话中点击 `customization://cli-workers`），开启 **CLI Workers 监控台** 插件（若为覆盖升级，请切换 **关闭 → 重新开启** 以热重载）。
2. 确认启用该插件下的 **CLI Workers 监控台** Sidecar。
3. 点击 Antigravity 左上角侧边栏 **Plugins > CLI Workers 监控台** 即可打开全宽监控台（左侧会话列表 + 中央实时官方 CLI 终端 + 右侧逐轮指令与内部动作明细），也可从右侧边栏 `+` 菜单打开伴随面板。

---

## 环境要求

| 组件 | 要求 | 说明 |
| :--- | :--- | :--- |
| **Node.js** | `>= 18.0.0` | 零外部依赖，无需 `npm install` |
| **tmux** | `>= 3.0`（强烈推荐） | 用于承载官方交互式 CLI；macOS 可用 `brew install tmux` 安装；缺失时自动降级为无头模式 |
| **Codex CLI / Claude Code CLI** | 至少安装其一并完成登录 | 安装器会自动探测二进制路径并写入机器专属 `mcp_config.json` |

---

## 安装器常用命令

```bash
# 安装 / 升级（保留遥测历史数据）
node scripts/install.mjs --install
node scripts/install.mjs --upgrade

# 检查当前安装状态与本机 CLI/tmux 探测结果（支持 --json）
node scripts/install.mjs --status
node scripts/install.mjs --status --json

# 自定义二进制路径（当 CLI 不在常见 PATH 中时）
node scripts/install.mjs --install \
  --codex-bin /path/to/codex \
  --claude-bin /path/to/claude \
  --tmux-bin /path/to/tmux

# 预览将要执行的操作（不写盘）
node scripts/install.mjs --install --dry-run

# 卸载插件（默认保留遥测历史；追加 --purge-data 一并删除）
node scripts/install.mjs --uninstall
```

---

## 仓库目录结构

```text
├── AGENTS.md                       # 面向 AI Agent 的自动化安装、校验与安全重载指南
├── README.md                       # 项目文档
├── LICENSE                         # MIT 许可证
├── package.json                    # 零依赖包清单与便捷脚本
├── scripts/
│   ├── install.mjs                 # 跨机器自动安装/升级/状态检查/卸载脚本
│   └── check.mjs                   # 语法、清单与只读 Sidecar 冒烟测试脚本
└── plugin/                         # Antigravity 插件完整交付包
    ├── plugin.json                 # 插件元数据
    ├── mcp_config.template.json    # 可移植 MCP 配置模板（安装时自动生成 mcp_config.json）
    ├── assets/logo.svg             # 插件图标
    ├── rules/AGENTS.md             # 工具模式 / 传话者模式 / 只读监控台规则
    ├── skills/cli-workers/SKILL.md # 插件 Skill 说明
    ├── server/                     # MCP 服务 + 交互式 tmux 驱动 + 原子遥测存储
    └── sidecars/cli_monitor/       # Antigravity 原生全中文只读 Sidecar 监控台
```

## License

[MIT](LICENSE)
