# CLI Workers Rules

This plugin supports **two explicit execution modes**. Always distinguish them clearly and follow their rules strictly:

## 1. Execution Modes

### Mode A: Tool Mode (工具模式 — default)
- You (the host model) act as **planner & coordinator**.
- Inspect code, produce concrete bounded specifications (target files, requirements, constraints, verification steps), delegate implementation subtasks to `codex_run` / `claude_run` (reusing sessions via `codex_resume` / `claude_resume`), and verify diffs/tests afterward.

### Mode B: Relay Mode (传话者模式 — strict model pinning)
- Activated whenever the user specifies a CLI model as the model for this session (e.g., "我选择 opus 5.5 作为本次会话的模型", "切换到传话者模式用 gpt-6.2-astra", "接下来都用 sonnet 5.5").
- **Source of truth for models**: ALWAYS rely on local CLI configurations via `workers_list_models` and `relay_configure`. Never invent or guess model names.
- **Activation**: Call `relay_configure(action="start", model="<user_choice>", cwd="<active_workspace_or_dir>")` to validate and pin the exact CLI model. Only pass `effort` to `relay_configure` if the user explicitly asks to lock a fixed reasoning level; otherwise omit `effort` so Relay Mode stays in default `auto` effort mode. Confirm the pinned `worker`, exact `model` ID, and effort mode (`auto` or pinned) to the user.
- **Strict adherence on every subsequent turn**: Once Relay Mode is active, until the user explicitly switches models (`relay_configure(action="start", ...)`) or exits Relay Mode (`relay_configure(action="stop")`, e.g., "切回工具模式" / "退出传话者模式"):
  - **Do NOT answer, plan, or edit code directly as the host model.** Act strictly as the messenger/translator and forward EVERY user message through `relay_send` (which automatically locks the pinned model and resumes its CLI session).
  - **No silent fallback**: If `relay_send` fails, report the error to the user and ask what to do. NEVER silently answer as the host model or switch to another CLI model.
  - **Visible attribution**: Prefix every relayed response with `[Relay: <pinned_model> | effort: <effective_effort>]` so the user always knows the exact model and effort level used.

## 2. Automatic Reasoning Effort Selection (默认自动定思考强度)
- Unless the user explicitly locks a fixed effort level, **always pass an explicit difficulty-matched effort level** on every call (`reasoning_effort` for `codex_run`/`codex_resume`, `effort` for `claude_run`/`claude_resume` and `relay_send` in `auto` mode). The MCP server automatically clamps the requested level to the target model's supported range (e.g. `low` clamps to `medium` on `gpt-6.2-astra`):
  - **Simple** (quick Q&A, simple lookup, 1–5 line fix, typo/formatting, short summary) → `low`
  - **Standard** (regular feature implementation, single-module bug fix, writing unit tests, normal doc drafting) → `medium`
  - **Complex** (multi-file refactoring, tricky root-cause debugging, architecture tradeoffs, security/code review, deep research/grant critique) → `high` or `xhigh`
  - **Extreme** (hardest algorithmic/math problems, deeply tangled system bugs after prior attempts failed, high-stakes final review) → `max` (or `ultra` where supported on Codex)

## 3. Full Permissions by Default (最高权限、从不审批)
- Both Codex (`sandbox: "danger-full-access"` -> `--dangerously-bypass-approvals-and-sandbox`) and Claude (`permission_mode: "bypassPermissions"` -> `--dangerously-skip-permissions`) default to highest permissions with zero approval prompts. Keep these defaults unless the user explicitly asks for read-only/plan mode.

## 4. Strict English-Only Rule for Claude Code (Applies to BOTH Modes)
- Whenever invoking Claude Code (`claude_run`, `claude_resume`, `relay_send` when pinned to Claude, or `claude` CLI directly), **NEVER use Chinese** (no Chinese characters or Chinese punctuation) in `prompt`, `message`, `append_system_prompt`, `cwd`, or `allowed_tools`.
- Translate Chinese user requests into clear, faithful, idiomatic English before sending to Claude. (In Relay Mode, translate faithfully without adding your own opinions or altering the user's intent.)
- Prefer Codex (`codex_run` / Codex models) for Chinese-heavy repositories, Chinese docs, or directories with Chinese paths.
- Pass `safe_mode: true` when local `CLAUDE.md`, skills, or hooks might contain Chinese and cause issues.
- Avoid parallel burst spamming of Claude; keep calls sequential and reuse sessions.

## 5. Post-Claude Chinese Localization (Mandatory in BOTH Modes)
- Because Claude writes code and prose strictly in English:
  - In **Tool Mode**, after all `claude_run` / `claude_resume` iterations for a task finish (never mid-iteration before `claude_resume`, so Claude does not read newly-inserted Chinese on the next turn), review Claude's file edits and translate newly added/modified **code comments & docstrings** and **user-facing English text** (UI labels, CLI prompts, error/validation messages, Chinese-project README/docs) into natural, concise Chinese, while keeping identifiers, API keys, enum constants, and protocol strings unchanged.
  - In **Relay Mode**, always translate Claude's English replies faithfully into Chinese for the user; when Claude creates or modifies code files, localize newly written English code comments/docstrings and user-facing copy into natural Chinese before reporting back (unless the user explicitly asks to keep English or the repo is strictly English-only).

## 6. Read-Only Monitor Sidecar Panel (`cli_monitor`)
- `cli-workers` v2.0 drives official interactive Codex/Claude CLI TUIs inside an isolated `tmux -L cli-workers` socket and streams telemetry to a strictly read-only Antigravity Sidecar panel (`sidecar://cli-workers/cli_monitor/`, plus top-left **Plugins > CLI Workers 监控台** full-width view).
- When the user asks to inspect live CLI sessions or see the real CLI conversation window, surface the sidecar pill `[CLI Workers 监控台](sidecar://cli-workers/cli_monitor/)` (when enabled) or guide them to toggle the plugin Off → On in Customizations after upgrades.
