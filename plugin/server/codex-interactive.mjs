// Codex CLI 官方交互式 CLI 驱动（托管于独立 tmux 窗格，通过 rollout JSONL 精准完成检测与用量采集）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  CODEX_BIN, CODEX_HOME, TMUX_SOCKET, sleep, shellQuote, buildAugmentedEnv,
  hasTmuxSession, spawnTmuxSession, capturePane, sendKeys, sendPromptToPane,
  killManagedSession, livePanes, evictIdlePanesIfNeeded,
} from "./tmux-core.mjs";

const READY_TIMEOUT_MS = 30000;
const MAX_TOOL_EVENTS = 80;
const RUNNING_RE = /Working|esc to interrupt|Thinking|Running/i;
const SESSIONS_DIR = () => path.join(CODEX_HOME, "sessions");

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  } catch {
    return [];
  }
}

const parseJson = (line) => { try { return JSON.parse(line); } catch { return null; } };
const mtimeOf = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
const clip = (s, n = 120) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 3)}...` : t; };

export function listRecentCodexRollouts() {
  const pad = (n) => String(n).padStart(2, "0");
  const now = Date.now();
  const dirs = new Set();
  for (const offset of [0, 1]) {
    const d = new Date(now - offset * 86400000);
    dirs.add(path.join(SESSIONS_DIR(), String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    dirs.add(path.join(SESSIONS_DIR(), String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
  }
  const files = new Set();
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) if (name.endsWith(".jsonl")) files.add(path.join(dir, name));
    } catch { /* missing day dir */ }
  }
  return [...files].sort();
}

export function findCodexRolloutBySessionId(sessionId) {
  if (!sessionId) return null;
  const suffix = `-${sessionId}.jsonl`;
  const recent = listRecentCodexRollouts().find((f) => f.endsWith(suffix));
  if (recent) return recent;
  const walk = (dir, depth) => {
    if (depth > 4) return null;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.endsWith(suffix)) return full;
      if (e.isDirectory()) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(SESSIONS_DIR(), 1);
}

function toolEventFrom(obj, p) {
  const timestamp = obj.timestamp || new Date().toISOString();
  switch (p.type) {
    case "exec_command_begin": {
      const cmd = Array.isArray(p.command) ? p.command.join(" ") : p.command;
      return { timestamp, kind: "exec", name: "shell", summary: clip(cmd) };
    }
    case "patch_apply_begin":
      return { timestamp, kind: "patch", name: "apply_patch", summary: clip(Object.keys(p.changes || {}).join(", ")) };
    case "agent_reasoning":
      return { timestamp, kind: "reasoning", name: "reasoning", summary: clip(p.text) };
    case "item_started":
    case "item_completed": {
      const item = p.item || {};
      const itemType = String(item.type || item.kind || "item");
      if (/user_?message/i.test(itemType)) return null;
      const detail = item.command || item.name || item.query || item.text || item.summary || "";
      return { timestamp, kind: p.type, name: itemType, summary: clip(Array.isArray(detail) ? detail.join(" ") : detail) };
    }
    default:
      return null;
  }
}

export function parseCodexRollout(rolloutPath, { startLineIndex = 0, seenTurnIds = new Set() } = {}) {
  const lines = rolloutPath ? readLines(rolloutPath) : [];
  const out = {
    totalLines: lines.length, sessionId: null, cwd: null, usage: null, toolEvents: [],
    completed: null, aborted: null, lastAssistantMessage: "", activity: lines.length > startLineIndex,
  };
  lines.forEach((line, idx) => {
    const obj = parseJson(line);
    if (!obj || typeof obj !== "object") return;
    const p = obj.payload || {};
    if (obj.type === "session_meta") {
      out.sessionId = out.sessionId || p.session_id || p.id || null;
      out.cwd = out.cwd || p.cwd || null;
    }
    if (idx < startLineIndex) return;
    if (obj.type === "event_msg") {
      if (p.type === "token_count") {
        const u = p.info?.total_token_usage;
        if (u) {
          out.usage = {
            inputTokens: u.input_tokens || 0, cachedInputTokens: u.cached_input_tokens || 0,
            outputTokens: u.output_tokens || 0, reasoningTokens: u.reasoning_output_tokens || 0,
            totalTokens: u.total_tokens || 0,
          };
        }
      } else if (p.type === "task_complete") {
        if (!seenTurnIds.has(p.turn_id)) {
          out.completed = {
            turnId: p.turn_id, lastAgentMessage: p.last_agent_message || "",
            durationMs: p.duration_ms ?? null, ttftMs: p.time_to_first_token_ms ?? null,
          };
        }
      } else if (p.type === "turn_aborted") {
        if (!seenTurnIds.has(p.turn_id)) out.aborted = { turnId: p.turn_id, reason: p.reason || p.message || "Turn aborted" };
      } else {
        const ev = toolEventFrom(obj, p);
        if (ev) out.toolEvents.push(ev);
      }
    } else if (obj.type === "response_item" && p.type === "message" && p.role === "assistant") {
      const text = (Array.isArray(p.content) ? p.content : [])
        .filter((c) => c?.type === "output_text" && c.text).map((c) => c.text).join("\n").trim();
      if (text) out.lastAssistantMessage = text;
    }
  });
  out.toolEvents = out.toolEvents.slice(-MAX_TOOL_EVENTS);
  return out;
}

export function collectCodexTurnIds(rolloutPath) {
  const lines = rolloutPath ? readLines(rolloutPath) : [];
  const turnIds = new Set();
  let sessionId = null;
  for (const line of lines) {
    const obj = parseJson(line);
    const p = obj?.payload || {};
    if (obj?.type === "session_meta") sessionId = sessionId || p.session_id || p.id || null;
    if (obj?.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted") && p.turn_id) turnIds.add(p.turn_id);
  }
  return { lineCount: lines.length, turnIds, sessionId };
}

function rolloutCwd(file) {
  const first = parseJson(readLines(file)[0] || "");
  return first?.type === "session_meta" ? first.payload?.cwd || null : null;
}

async function waitForReady(tmuxSession) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await hasTmuxSession(tmuxSession))) return { ok: false, error: "Codex tmux session exited during startup." };
    const { plain } = await capturePane(tmuxSession, { ansi: false });
    if (plain.includes("Hooks need review") || plain.includes("Update available")) {
      await sendKeys(tmuxSession, "Escape");
    } else if (plain.includes("›") && /OpenAI Codex|YOLO mode|context|permissions|shortcuts/i.test(plain)) {
      return { ok: true };
    }
    await sleep(450);
  }
  return { ok: false, error: "Codex interactive TUI did not become ready within 30s." };
}

export async function runCodexInteractive(opts = {}) {
  const {
    prompt, cwd, sessionId = null, model = null, sandbox = "danger-full-access", effortInfo = {},
    additionalDirs = [], timeoutMs = 600000, onProgress, onSnapshot,
  } = opts;
  const isLast = Boolean(sessionId) && sessionId.toLowerCase() === "last";
  const explicitId = sessionId && !isLast ? sessionId : null;
  const config = { worker: "codex", cwd, model: model || null, effort: effortInfo?.effective || null, sandbox };
  const result = (code, message, stderr, meta = {}) => ({
    worker: "codex", model, effortInfo,
    res: { code, signal: null, timedOut: code === 124, spawnError: null, stdout: message, stderr },
    meta: { message, driver: "tmux-interactive", tmuxSocket: TMUX_SOCKET, isError: code !== 0, ...meta },
  });

  let entry = explicitId ? livePanes.get(explicitId) : null;
  const reusable = entry && !entry.busy && (await hasTmuxSession(entry.tmuxSession))
    && Object.keys(config).every((k) => entry[k] === config[k]);
  let key = explicitId;
  let beforeRollouts = new Set();
  const lastBaselines = new Map();

  if (!reusable) {
    if (entry) {
      livePanes.delete(explicitId);
      await killManagedSession(entry.tmuxSession, { onSnapshot });
    }
    beforeRollouts = new Set(listRecentCodexRollouts());
    if (isLast) {
      // Baseline the most recent rollouts so "resume --last" does not match an older completion.
      [...beforeRollouts].sort((a, b) => mtimeOf(b) - mtimeOf(a)).slice(0, 20)
        .forEach((f) => lastBaselines.set(f, collectCodexTurnIds(f)));
    }
    let tmuxSession = `cw-codex-${explicitId ? explicitId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) : crypto.randomBytes(5).toString("hex")}`;
    if (await hasTmuxSession(tmuxSession)) tmuxSession += `-${crypto.randomBytes(2).toString("hex")}`;

    const args = [];
    if (sessionId) args.push("resume", isLast ? "--last" : shellQuote(sessionId));
    args.push("--no-alt-screen", "--dangerously-bypass-hook-trust", "-C", shellQuote(cwd));
    if (sandbox === "danger-full-access") args.push("--dangerously-bypass-approvals-and-sandbox");
    else args.push("-s", shellQuote(sandbox), "-a", "never");
    if (model) args.push("-m", shellQuote(model));
    if (effortInfo?.effective) args.push("-c", shellQuote(`model_reasoning_effort="${effortInfo.effective}"`));
    for (const dir of Array.isArray(additionalDirs) ? additionalDirs : []) args.push("--add-dir", shellQuote(path.resolve(dir)));
    const shellCmd = ["env", `PATH=${shellQuote(buildAugmentedEnv().PATH)}`, shellQuote(CODEX_BIN), ...args].join(" ");

    const spawned = await spawnTmuxSession({ name: tmuxSession, cwd, command: shellCmd });
    if (spawned.code !== 0) return result(1, "", spawned.stderr || spawned.spawnError || "tmux new-session failed", { sessionId, tmuxSession });
    const ready = await waitForReady(tmuxSession);
    if (!ready.ok) {
      await killManagedSession(tmuxSession, { onSnapshot });
      return result(1, "", ready.error, { sessionId, tmuxSession });
    }
    key = explicitId || `pending-${tmuxSession}`;
    entry = { ...config, cliSessionId: explicitId, tmuxSession, rolloutPath: explicitId ? findCodexRolloutBySessionId(explicitId) : null, busy: false };
    livePanes.set(key, entry);
  }

  const { tmuxSession } = entry;
  let cliSessionId = entry.cliSessionId;
  let rolloutPath = entry.rolloutPath || (explicitId ? findCodexRolloutBySessionId(explicitId) : null);
  let prevLineCount = 0;
  let seenTurnIds = new Set();
  if (rolloutPath) ({ lineCount: prevLineCount, turnIds: seenTurnIds } = collectCodexTurnIds(rolloutPath));
  entry.busy = true;
  entry.onSnapshot = onSnapshot || entry.onSnapshot;
  const turnStartMs = Date.now();
  let terminalSnapshot = null, parsed = null;

  const discoverRollout = () => {
    const recent = listRecentCodexRollouts();
    if (isLast) {
      const newest = recent.map((f) => [f, mtimeOf(f)]).filter(([, m]) => m >= turnStartMs - 2000).sort((a, b) => b[1] - a[1])[0];
      if (!newest) return;
      rolloutPath = newest[0];
      const base = lastBaselines.get(rolloutPath);
      if (base) ({ lineCount: prevLineCount, turnIds: seenTurnIds } = base);
      return;
    }
    const fresh = recent.filter((f) => !beforeRollouts.has(f));
    if (!fresh.length) return;
    let realCwd = cwd;
    try { realCwd = fs.realpathSync(cwd); } catch { /* keep cwd */ }
    const matched = fresh.find((f) => { const c = rolloutCwd(f); return c === cwd || c === realCwd; });
    rolloutPath = matched || fresh.sort((a, b) => mtimeOf(b) - mtimeOf(a))[0];
  };

  const finalMeta = (extra = {}) => ({
    sessionId: cliSessionId, transcriptPath: rolloutPath, tmuxSession, usage: parsed?.usage || null,
    toolEvents: parsed?.toolEvents || [], costUsd: null, terminalSnapshot, ...extra,
  });

  try {
    onProgress?.({ phase: "ready", tmuxSession, cliSessionId, transcriptPath: rolloutPath });
    await sendPromptToPane(tmuxSession, prompt);
    let lastSnapAt = 0, retried = false;

    while (true) {
      const elapsed = Date.now() - turnStartMs;
      if (elapsed > timeoutMs) {
        await sendKeys(tmuxSession, "Escape");
        await sleep(500);
        return result(124, "", `Codex interactive turn timed out after ${timeoutMs}ms.`, finalMeta({ durationMs: elapsed }));
      }
      if (!(await hasTmuxSession(tmuxSession))) {
        const lastText = terminalSnapshot?.plain?.trim() || "";
        return result(1, lastText, "Codex interactive tmux session exited unexpectedly.", finalMeta({ durationMs: elapsed }));
      }
      if (!rolloutPath) discoverRollout();
      parsed = rolloutPath ? parseCodexRollout(rolloutPath, { startLineIndex: prevLineCount, seenTurnIds }) : null;
      if (parsed?.sessionId && !cliSessionId) cliSessionId = parsed.sessionId;

      if (Date.now() - lastSnapAt >= 900) {
        lastSnapAt = Date.now();
        terminalSnapshot = await capturePane(tmuxSession, { scrollback: 200, ansi: true });
        onProgress?.({
          phase: "running", tmuxSession, cliSessionId, transcriptPath: rolloutPath,
          toolEvents: parsed?.toolEvents || [], usage: parsed?.usage || null, costUsd: null, terminalSnapshot,
        });
      }

      if (!retried && elapsed > 2500) {
        retried = true;
        if (!parsed?.activity && !RUNNING_RE.test(terminalSnapshot?.plain || "")) await sendKeys(tmuxSession, "Enter");
      }

      if (parsed?.completed) {
        terminalSnapshot = await capturePane(tmuxSession, { scrollback: 200, ansi: true });
        const { lastAgentMessage, durationMs, ttftMs } = parsed.completed;
        const message = lastAgentMessage || parsed.lastAssistantMessage || "";
        return result(0, message, "", finalMeta({ durationMs: durationMs ?? Date.now() - turnStartMs, ttftMs }));
      }
      if (parsed?.aborted) {
        terminalSnapshot = await capturePane(tmuxSession, { scrollback: 200, ansi: true });
        return result(1, parsed.lastAssistantMessage || "", parsed.aborted.reason, finalMeta({ durationMs: Date.now() - turnStartMs }));
      }
      await sleep(300);
    }
  } finally {
    entry.busy = false;
    entry.lastUsedAt = Date.now();
    entry.rolloutPath = rolloutPath;
    if (cliSessionId) entry.cliSessionId = cliSessionId;
    if (!(await hasTmuxSession(tmuxSession))) {
      livePanes.delete(key);
    } else if (cliSessionId && key !== cliSessionId) {
      const stale = livePanes.get(cliSessionId);
      if (stale && stale !== entry && stale.tmuxSession !== tmuxSession) {
        if (stale.busy) {
          // Never kill a pane mid-turn; leave this pane under its temporary key for the reaper.
          cliSessionId = null;
        } else {
          livePanes.delete(cliSessionId);
          await killManagedSession(stale.tmuxSession, { onSnapshot: stale.onSnapshot || onSnapshot }).catch(() => {});
        }
      }
      if (cliSessionId) {
        livePanes.delete(key);
        livePanes.set(cliSessionId, entry);
      }
    }
    await evictIdlePanesIfNeeded({ onSnapshot }).catch(() => {});
  }
}
