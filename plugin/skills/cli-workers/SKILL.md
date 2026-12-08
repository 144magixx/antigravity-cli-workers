---
name: cli-workers
description: Delegate coding, refactoring, debugging, or review tasks to local Codex CLI or Claude Code CLI in Tool Mode, or act as a strict messenger/translator pinned to a user-selected CLI model in Relay Mode ("传话者模式") via the cli-workers MCP server, with automatic difficulty-based reasoning effort and full non-interactive permissions.
---

# CLI Workers (Tool Mode, Relay Mode & Live Monitor)

This skill governs how to operate the `cli-workers` MCP server in two distinct modes: **Tool Mode** (planner delegates subtasks) and **Relay Mode** ("传话者模式", strict session-wide model pinning), backed by an interactive `tmux` official CLI driver and a strictly read-only Antigravity Sidecar monitor panel.

## Opening the Read-Only Monitor Panel

When the `cli-workers` plugin and its `cli_monitor` sidecar are enabled and running, present a clickable pill to toggle the right-side pane (`AUX_PANE`):

[CLI Workers 监控台](sidecar://cli-workers/cli_monitor/)

Users can also open the full-width dashboard (`SIDEBAR` view, showing telemetry + live official interactive CLI side by side) from **Plugins > CLI Workers 监控台** in the top-left sidebar of Antigravity App without leaving Antigravity.

If the sidecar is not running yet, guide the user to open [CLI Workers 监控台](customization://cli-workers), toggle the plugin Off → On, and enable the **CLI Workers 监控台** sidecar.

## Available MCP Tools (`cli-workers`)

| Tool | Mode | Purpose |
| :--- | :--- | :--- |
| `workers_health` | Both | Check `codex` and `claude` binary paths, versions, and configured model counts. |
| `workers_list_models` | Both | Read the **live** model lists and each model's supported reasoning effort levels directly from `~/.codex/config.toml` (and its catalog JSON) and `~/.claude/settings.json`. |
| `relay_configure` | Relay | Start (`start`), inspect (`status`), reset CLI session (`reset_session`), or stop (`stop`) Relay Mode. Strictly validates the requested model against local CLI configs. Defaults to `effortMode: "auto"` unless `effort` is explicitly pinned. |
| `relay_send` | Relay | Forward the current user turn strictly to the pinned CLI model, automatically managing and resuming the underlying CLI session, and applying per-turn `effort` (when in `auto` mode) or the pinned effort. |
| `codex_run` / `codex_resume` | Tool | Run or resume a bounded Codex CLI subtask (driven in an official interactive `tmux` TUI by default, falling back to `codex exec` if `tmux` is unavailable) with `reasoning_effort` and default full permissions (`danger-full-access`). |
| `claude_run` / `claude_resume` | Tool | Run or resume a bounded Claude Code CLI subtask (**English-only**, driven in an official interactive `tmux` TUI by default, falling back to `claude -p` if `tmux` is unavailable) with `effort` and default full permissions (`bypassPermissions`). |

## Automatic Reasoning Effort Selection (Default)

Always choose an explicit reasoning effort level matched to task difficulty (unless the user explicitly locks a fixed level). The MCP server automatically clamps to each model's supported range:

| Task Difficulty | Examples | Requested Effort |
| :--- | :--- | :--- |
| **Simple** | Simple Q&A, lookup, 1–5 line edit, formatting/typos, brief summary | `low` (auto-clamped to `medium` if model floor is `medium`) |
| **Standard** | Regular feature work, single-module bug fix, unit tests, standard doc writing | `medium` |
| **Complex** | Multi-file refactoring, tricky root-cause debugging, architecture/security review, deep grant/research critique | `high` or `xhigh` |
| **Extreme** | Hardest algorithmic/math problems, deeply tangled failures after retries, high-stakes final review | `max` (or `ultra` on supported Codex models) |

## Permissions Policy (Default Full Access)

- **Codex**: Defaults to `sandbox: "danger-full-access"` (`--dangerously-bypass-approvals-and-sandbox`), never prompting for approval.
- **Claude**: Defaults to `permission_mode: "bypassPermissions"` (`--dangerously-skip-permissions`), never prompting for approval.
- Only downgrade (`read-only` / `plan`) if the user explicitly asks for read-only mode.

## Mode 1: Tool Mode (工具模式 — Default)

1. **Plan first**: Inspect the codebase yourself and draft a concrete, bounded task brief (files, goals, constraints, test commands).
2. **Delegate with matched effort**:
   - Use `codex_run` with `reasoning_effort` for GPT/Codex tasks (especially repos with Chinese docs/comments/paths).
   - Use `claude_run` with `effort` for Claude tasks using a strictly English prompt (and `safe_mode: true` if local Claude customizations contain Chinese).
3. **Iterate via resume**: Use `codex_resume` / `claude_resume` with the returned `session_id` for follow-up fixes.
4. **Localize & verify**: Once all Claude turns finish, translate Claude's newly written English comments/docstrings/user-facing text into natural Chinese (unless the repo is strictly English-only), then inspect diffs and run tests.

## Mode 2: Relay Mode (传话者模式)

Use Relay Mode whenever the user explicitly picks a CLI model to drive the conversation (e.g., `"我选择 opus 5.5 作为本次会话的模型"`, `"接下来都用 gpt-6.2-astra"`, `"切换传话者模式"`).

1. **Discover & pin strictly from CLI configs**:
   - Call `workers_list_models` when the user asks what models/efforts are available.
   - Call `relay_configure(action="start", model="<user_choice>", cwd="<workspace_dir>")`. Omit `effort` for default automatic per-turn effort selection; pass `effort` only if the user explicitly pins a fixed effort level.
   - Report the pinned `worker`, exact `model` ID, and effort mode (`auto` or pinned) to the user.
2. **Act strictly as messenger on EVERY subsequent turn**:
   - Do **not** answer questions or edit files yourself while Relay Mode is active.
   - Forward every user turn via `relay_send`, passing a difficulty-matched `effort` when in `auto` mode.
   - **If pinned to a Claude model**:
     - Faithfully translate the user's Chinese message into pure English (zero Chinese/CJK characters) before calling `relay_send`.
     - Faithfully translate Claude's English reply back into Chinese, prefixed with `[Relay: <model> | effort: <effective_effort>]`.
     - If Claude created/edited code files with English comments, docstrings, or user-facing strings, localize those newly written English comments/copy into natural Chinese (preserving identifiers, API keys, and protocol strings).
   - **If pinned to a Codex model**:
     - Pass the user's message directly via `relay_send` and present the reply faithfully, prefixed with `[Relay: <model> | effort: <effective_effort>]`.
   - **No silent fallback**: Never answer as the host model or switch models if `relay_send` errors; report the error and wait for the user's decision.
3. **Switch or exit**:
   - Switch model: `relay_configure(action="start", model="<new_model>")`.
   - Fresh context on same model: `relay_configure(action="reset_session")`.
   - Return to Tool Mode: `relay_configure(action="stop")`.
