# Agent Installation & Operations Guide (`antigravity-cli-workers`)

This file is written specifically for AI coding agents (Antigravity, Claude Code, Codex, etc.) tasked with installing, upgrading, verifying, or uninstalling the **CLI Workers 监控台** plugin (`cli-workers` v2.0.0) on a user's machine.

## Prerequisites Check

- **OS**: macOS or Linux (Windows WSL supported when running inside WSL).
- **Node.js**: `>= 18.0.0` (zero external npm packages required — do NOT run `npm install`).
- **Local CLIs**: At least one of `codex` (Codex CLI) or `claude` (Claude Code CLI) installed and authenticated.
- **tmux** (strongly recommended): Required for driving official interactive CLI TUIs inside the Sidecar monitor. If `tmux` is missing, the plugin still works in headless fallback mode (`codex exec` / `claude -p`).

## One-Shot Automated Install (Zero-Clone Preferred)

Run this single command from any directory (it clones into a temp folder, auto-detects local `node`/`codex`/`claude`/`tmux` absolute paths, installs into `~/.gemini/config/plugins/cli-workers`, generates a machine-specific `mcp_config.json`, verifies status in JSON, and cleans up the temp folder):

```bash
TMP_DIR="$(mktemp -d)" && \
git clone --depth 1 https://github.com/144magixx/antigravity-cli-workers.git "$TMP_DIR" && \
node "$TMP_DIR/scripts/install.mjs" --install --json && \
node "$TMP_DIR/scripts/install.mjs" --status --json && \
rm -rf "$TMP_DIR"
```

If already inside a local checkout of this repository:

```bash
node scripts/install.mjs --install --json
node scripts/check.mjs
node scripts/install.mjs --status --json
```

## Verification Steps (Required After Install)

1. Confirm `--status --json` returned `"ok": true` and `"installedVersion": "2.0.0"`.
2. Inspect `environment.tmux.found` in the JSON output:
   - If `true`: interactive official CLI TUI mode (`tmux-interactive`) is active.
   - If `false`: inform the user that headless fallback is active and recommend installing `tmux` (`brew install tmux` on macOS or `sudo apt install tmux` on Ubuntu/Debian), then re-running `--install`.
3. Inspect `environment.codex.found` and `environment.claude.found`:
   - If either binary was installed in a custom path not detected automatically, re-run with explicit flags:
     ```bash
     node scripts/install.mjs --install --codex-bin /path/to/codex --claude-bin /path/to/claude --tmux-bin /path/to/tmux
     ```

## Safe Reload Rule (CRITICAL)

- **NEVER** force-quit, `kill`, or restart the running Antigravity App process from a tool call.
- Instead, after installing or upgrading files on disk, instruct the user to:
  1. Open `[CLI Workers 监控台](customization://cli-workers)` in Antigravity Customizations.
  2. Toggle the **CLI Workers 监控台** plugin **Off → On** (or enable it if newly installed).
  3. Ensure the **CLI Workers 监控台** Sidecar is enabled.
  4. Open the full-width monitor directly from Antigravity's top-left sidebar: **Plugins > CLI Workers 监控台** (or toggle the right auxiliary pane via `+` / `[CLI Workers 监控台](sidecar://cli-workers/cli_monitor/)` once running).

## Uninstall

```bash
node scripts/install.mjs --uninstall
# Add --purge-data to also delete ~/.gemini/antigravity/sidecar_data/cli-workers
```
