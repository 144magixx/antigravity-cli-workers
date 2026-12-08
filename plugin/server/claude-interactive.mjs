// Claude Code 官方交互式 CLI 驱动（托管于独立 tmux 窗格，通过 Stop Hook + JSONL 双信号精准完成检测）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  CLAUDE_BIN, CLAUDE_CONFIG_DIR, TMUX_SOCKET, sleep, shellQuote, buildAugmentedEnv,
  hasTmuxSession, spawnTmuxSession, capturePane, sendKeys, sendPromptToPane,
  killManagedSession, livePanes, evictIdlePanesIfNeeded,
} from "./tmux-core.mjs";

const READY_TIMEOUT_MS = 30000;
const RUNNING_RE = /esc to interrupt|thinking|working|churned|baked|running/i;

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
}

const countNonEmpty = (file) => readLines(file).filter((l) => l.trim()).length;
const countLines = (file) => (file && fs.existsSync(file) ? readLines(file).filter((l) => l.trim()).length : 0);

export function findClaudeTranscriptPath(cwd, sessionId) {
  if (!sessionId) return null;
  const projects = path.join(CLAUDE_CONFIG_DIR, "projects");
  let real;
  try { real = fs.realpathSync(cwd); } catch { real = path.resolve(cwd || "."); }
  const direct = path.join(projects, real.replace(/[^a-zA-Z0-9-]/g, "-"), `${sessionId}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const dirent of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const candidate = path.join(projects, dirent.name, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* projects dir missing */ }
  return null;
}

function shortSummaryOfInput(input) {
  if (input == null) return "";
  let s;
  if (typeof input === "string") s = input;
  else s = input.command || input.file_path || input.path || input.pattern || input.url || input.description || JSON.stringify(input);
  s = String(s).replace(/\s+/g, " ").trim();
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

export function parseClaudeTranscriptDelta(transcriptPath, startLineIndex = 0) {
  const lines = transcriptPath ? readLines(transcriptPath).filter((l) => l.trim()) : [];
  const out = {
    totalLines: lines.length, sawUserOrAssistant: false, sawTurnDuration: false, durationMs: null,
    costUsd: null, usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    toolEvents: [], assistantText: "",
  };
  const usageById = new Map();
  let textBlocks = [];
  lines.slice(startLineIndex).forEach((line, idx) => {
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (!obj || typeof obj !== "object") return;
    if (obj.type === "user") {
      out.sawUserOrAssistant = true;
      textBlocks = [];
    } else if (obj.type === "assistant") {
      out.sawUserOrAssistant = true;
      const msg = obj.message || {};
      if (msg.usage) usageById.set(msg.id || `line-${idx}`, msg.usage);
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type === "text" && block.text) textBlocks.push(block.text);
        else if (block?.type === "tool_use") {
          out.toolEvents.push({
            timestamp: obj.timestamp || new Date().toISOString(),
            kind: "tool_use",
            name: block.name || "tool",
            summary: shortSummaryOfInput(block.input),
          });
        }
      }
    } else if (obj.type === "system" && obj.subtype === "turn_duration") {
      out.sawTurnDuration = true;
      out.durationMs = obj.durationMs ?? out.durationMs;
    } else if (obj.type === "cost-state" && obj.totalCostUSD != null) {
      out.costUsd = obj.totalCostUSD;
    }
  });
  for (const u of usageById.values()) {
    out.usage.inputTokens += u.input_tokens || 0;
    out.usage.cachedInputTokens += (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    out.usage.outputTokens += u.output_tokens || 0;
  }
  out.usage.totalTokens = out.usage.inputTokens + out.usage.cachedInputTokens + out.usage.outputTokens;
  out.assistantText = textBlocks.join("\n\n").trim();
  return out;
}

async function waitForReady(tmuxSession) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await hasTmuxSession(tmuxSession))) return { ok: false, error: "Claude tmux session exited during startup." };
    const { plain } = await capturePane(tmuxSession, { ansi: false });
    const trustDialog = plain.includes("Yes, I trust this folder");
    const bypassDialog = plain.includes("Yes, I accept");
    if (trustDialog) {
      await sendKeys(tmuxSession, /(?:❯|>)\s*(?:\d+\.\s*)?Yes, I trust/i.test(plain) ? "Enter" : "Down");
    } else if (bypassDialog) {
      await sendKeys(tmuxSession, /(?:❯|>)\s*(?:\d+\.\s*)?Yes, I accept/i.test(plain) ? "Enter" : "Down");
    } else if (plain.includes("❯") && /claude code|bypass permissions|shift\+tab|\/effort|permissions/i.test(plain)) {
      return { ok: true };
    }
    await sleep(450);
  }
  return { ok: false, error: "Claude interactive TUI did not become ready within 30s." };
}

export async function runClaudeInteractive(opts = {}) {
  const {
    prompt, cwd, sessionId = null, model = null, permissionMode = "bypassPermissions", effortInfo = {},
    appendSystemPrompt = "", allowedTools = [], safeMode = false, timeoutMs = 600000, stateDir, onProgress, onSnapshot,
  } = opts;
  const effort = effortInfo?.effective || null;
  const config = {
    worker: "claude", cwd, model: model || null, effort, permissionMode,
    safeMode: Boolean(safeMode), appendSystemPrompt: appendSystemPrompt || "",
  };
  const fail = (stderr, extra = {}) => ({
    worker: "claude", model, effortInfo,
    res: { code: 1, signal: null, timedOut: false, spawnError: null, stdout: "", stderr },
    meta: { sessionId: sessionId || null, message: "", driver: "tmux-interactive", isError: true, tmuxSocket: TMUX_SOCKET, ...extra },
  });

  let entry = sessionId ? livePanes.get(sessionId) : null;
  const reusable = entry && !entry.busy && (await hasTmuxSession(entry.tmuxSession))
    && Object.keys(config).every((k) => entry[k] === config[k]);

  if (!reusable) {
    if (entry) {
      livePanes.delete(sessionId);
      await killManagedSession(entry.tmuxSession, { onSnapshot });
    }
    const cliSessionId = sessionId || crypto.randomUUID();
    let tmuxSession = `cw-claude-${cliSessionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12)}`;
    if (await hasTmuxSession(tmuxSession)) tmuxSession += `-${crypto.randomBytes(2).toString("hex")}`;

    const hookDir = path.join(stateDir, "hooks", cliSessionId);
    const stopFile = path.join(hookDir, "stop.jsonl");
    const settingsFile = path.join(hookDir, "settings.json");
    fs.mkdirSync(hookDir, { recursive: true });
    const hookCmd = `cat >> ${shellQuote(stopFile)}; printf "\\n" >> ${shellQuote(stopFile)}`;
    fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: hookCmd }] }] } }, null, 2));

    const args = sessionId ? ["--resume", shellQuote(sessionId)] : ["--session-id", shellQuote(cliSessionId)];
    args.push("--permission-mode", shellQuote(permissionMode));
    if (permissionMode === "bypassPermissions") args.push("--dangerously-skip-permissions");
    if (safeMode) args.push("--safe-mode");
    if (model) args.push("--model", shellQuote(model));
    if (effort) args.push("--effort", shellQuote(effort));
    if (Array.isArray(allowedTools) && allowedTools.length) args.push("--allowedTools", shellQuote(allowedTools.join(",")));
    args.push("--settings", shellQuote(settingsFile));
    if (appendSystemPrompt) args.push("--append-system-prompt", shellQuote(appendSystemPrompt));
    const augmentedPath = buildAugmentedEnv().PATH;
    const shellCmd = [
      "env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_SAFE_MODE",
      "LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 LANGUAGE=en_US:en",
      `PATH=${shellQuote(augmentedPath)}`, shellQuote(CLAUDE_BIN), ...args,
    ].join(" ");

    const spawned = await spawnTmuxSession({ name: tmuxSession, cwd, command: shellCmd });
    if (spawned.code !== 0) return fail(spawned.stderr || spawned.spawnError || "tmux new-session failed", { tmuxSession });
    const ready = await waitForReady(tmuxSession);
    if (!ready.ok) {
      await killManagedSession(tmuxSession, { onSnapshot });
      return fail(ready.error, { tmuxSession });
    }
    entry = { ...config, cliSessionId, tmuxSession, stopFile, settingsFile, onSnapshot, busy: false, lastUsedAt: Date.now() };
    livePanes.set(cliSessionId, entry);
  }

  const { cliSessionId, tmuxSession, stopFile } = entry;
  entry.busy = true;
  entry.onSnapshot = onSnapshot || entry.onSnapshot;
  const startedAt = Date.now();
  let code = 0, stderr = "", timedOut = false, finalMessage = "", costUsd = null, durationMs = null;
  let usage = null, toolEvents = [], terminalSnapshot = null;
  let transcriptPath = findClaudeTranscriptPath(cwd, cliSessionId);

  try {
    const prevStopCount = countNonEmpty(stopFile);
    const prevJsonlLines = countLines(transcriptPath);
    onProgress?.({ phase: "ready", tmuxSession, cliSessionId, transcriptPath });
    await sendPromptToPane(tmuxSession, prompt);

    let lastSnapAt = 0, retried = false, done = false, delta = null;
    const reparse = () => {
      transcriptPath = transcriptPath || findClaudeTranscriptPath(cwd, cliSessionId);
      delta = transcriptPath ? parseClaudeTranscriptDelta(transcriptPath, prevJsonlLines) : null;
      if (delta) {
        usage = delta.usage;
        toolEvents = delta.toolEvents.slice(-80);
        costUsd = delta.costUsd ?? costUsd;
        durationMs = delta.durationMs ?? durationMs;
      }
    };

    while (!done) {
      const elapsed = Date.now() - startedAt;
      if (elapsed > timeoutMs) {
        await sendKeys(tmuxSession, "Escape");
        await sleep(500);
        timedOut = true;
        code = 124;
        stderr = `Claude interactive turn timed out after ${timeoutMs}ms.`;
        break;
      }
      if (!(await hasTmuxSession(tmuxSession))) {
        code = 1;
        stderr = "Claude interactive tmux session exited unexpectedly.";
        finalMessage = terminalSnapshot?.plain?.trim() || "";
        break;
      }
      reparse();

      if (Date.now() - lastSnapAt >= 900) {
        lastSnapAt = Date.now();
        terminalSnapshot = await capturePane(tmuxSession, { scrollback: 200, ansi: true });
        onProgress?.({ phase: "running", tmuxSession, cliSessionId, transcriptPath, toolEvents, usage, costUsd, terminalSnapshot });
      }

      const stopLines = readLines(stopFile).filter((l) => l.trim());
      if (!retried && elapsed > 2500) {
        retried = true;
        if (stopLines.length === prevStopCount && !delta?.sawUserOrAssistant && !RUNNING_RE.test(terminalSnapshot?.plain || "")) {
          await sendKeys(tmuxSession, "Enter");
        }
      }

      if (stopLines.length > prevStopCount) {
        let hook = {};
        try { hook = JSON.parse(stopLines[stopLines.length - 1]); } catch { /* ignore */ }
        if (hook.transcript_path && !transcriptPath) transcriptPath = hook.transcript_path;
        await sleep(200);
        reparse();
        finalMessage = hook.last_assistant_message || delta?.assistantText || "";
        done = true;
      } else if (delta?.sawTurnDuration && delta.sawUserOrAssistant) {
        await sleep(300);
        reparse();
        finalMessage = delta?.assistantText || "";
        done = true;
      } else {
        await sleep(300);
      }
    }
  } finally {
    entry.busy = false;
    entry.lastUsedAt = Date.now();
    await evictIdlePanesIfNeeded({ onSnapshot }).catch(() => {});
  }

  if (await hasTmuxSession(tmuxSession)) terminalSnapshot = await capturePane(tmuxSession, { scrollback: 200, ansi: true });
  else livePanes.delete(cliSessionId);
  return {
    worker: "claude", model, effortInfo,
    res: { code, signal: null, timedOut, spawnError: null, stdout: finalMessage, stderr },
    meta: {
      sessionId: cliSessionId, message: finalMessage, costUsd, usage, toolEvents, transcriptPath, tmuxSession,
      tmuxSocket: TMUX_SOCKET, durationMs: durationMs ?? Date.now() - startedAt, driver: "tmux-interactive",
      isError: code !== 0, terminalSnapshot,
    },
  };
}
