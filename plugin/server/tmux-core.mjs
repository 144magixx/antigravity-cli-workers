// cli-workers 核心 tmux 原语：独立 socket 进程封装、窗格抓帧、安全粘贴与活跃会话注册表（零外部依赖）
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const TMUX_BIN = process.env.TMUX_BIN || "tmux";
export const TMUX_SOCKET = process.env.CLI_WORKERS_TMUX_SOCKET || "cli-workers";
export const CODEX_BIN = process.env.CODEX_BIN || "codex";
export const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
export const CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 36;
export const MAX_LIVE_SESSIONS = 6;
export const IDLE_TTL_MS = 60 * 60 * 1000;

const MANAGED_RE = /^cw-(claude|codex)-[a-zA-Z0-9_-]+$/;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function shellQuote(str) {
  return `'${String(str ?? "").replace(/'/g, `'\\''`)}'`;
}

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC
    .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, "") // DCS / PM / APC
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\x1b[()*+][0-9A-Za-z]/g, "") // charset designation
    .replace(/\x1b[@-Z\\-_=>]/g, "") // other two-byte escapes
    .replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ""); // remaining controls (keeps \t and \n)
}

export function buildAugmentedEnv({ forceEnglishLocale = false, stripClaudeVars = false } = {}) {
  const env = { ...process.env };
  const extra = [path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const current = (env.PATH || "").split(":").filter((p) => p && !extra.includes(p));
  env.PATH = [...extra, ...current].join(":");
  if (stripClaudeVars) {
    delete env.CLAUDECODE;
    for (const key of Object.keys(env)) {
      if (key.startsWith("CLAUDE_CODE_")) delete env[key];
    }
  }
  if (forceEnglishLocale) {
    env.LANG = "en_US.UTF-8";
    env.LC_ALL = "en_US.UTF-8";
    env.LANGUAGE = "en_US:en";
  }
  return env;
}

function runProcess(bin, args, { stdinText, timeoutMs = 10000, env } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, spawnError: null, ...result });
    };
    let child;
    try {
      child = spawn(bin, args, { env: env || buildAugmentedEnv(), stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, stdout, stderr, spawnError: String(err?.message || err) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish({ code: -1, spawnError: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("error", (err) => finish({ code: -1, spawnError: String(err?.message || err) }));
    child.on("close", (code) => finish({ code: code ?? -1 }));
    child.stdin.on("error", () => { /* ignore EPIPE */ });
    if (stdinText != null) child.stdin.end(Buffer.from(String(stdinText), "utf8"));
    else child.stdin.end();
  });
}

export function execTmux(args, opts = {}) {
  return runProcess(TMUX_BIN, ["-L", TMUX_SOCKET, ...args], opts);
}

export async function listManagedSessions() {
  const r = await execTmux(["list-sessions", "-F", "#{session_name}"]);
  if (r.code !== 0) return [];
  return r.stdout.split("\n").map((s) => s.trim()).filter((s) => MANAGED_RE.test(s));
}

export async function checkTmuxHealth() {
  const v = await runProcess(TMUX_BIN, ["-V"]);
  const ok = v.code === 0;
  const activeSessions = ok ? await listManagedSessions() : [];
  return { bin: TMUX_BIN, ok, version: ok ? v.stdout.trim() : null, socket: TMUX_SOCKET, activeSessions };
}

export async function hasTmuxSession(name) {
  if (!name) return false;
  const r = await execTmux(["has-session", "-t", name]);
  return r.code === 0;
}

export async function configureTmuxSession(name) {
  const opts = [
    ["history-limit", "5000"],
    ["default-terminal", "xterm-256color"],
    ["terminal-overrides", ",xterm-256color:Tc"],
    ["focus-events", "on"],
    ["status", "off"],
  ];
  for (const [key, value] of opts) await execTmux(["set-option", "-t", name, key, value]);
}

export async function spawnTmuxSession({ name, cwd, command, cols = DEFAULT_COLS, rows = DEFAULT_ROWS, env }) {
  const r = await execTmux(
    ["new-session", "-d", "-s", name, "-x", String(cols), "-y", String(rows), "-c", cwd || os.homedir(), command],
    { env }
  );
  if (r.code === 0) await configureTmuxSession(name);
  return r;
}

export async function capturePane(tmuxSession, { scrollback = 0, ansi = true } = {}) {
  const args = ["capture-pane", "-t", tmuxSession, "-p"];
  if (ansi) args.push("-e");
  if (scrollback > 0) args.push("-S", `-${scrollback}`);
  const [cap, info] = await Promise.all([
    execTmux(args),
    execTmux(["display-message", "-p", "-t", tmuxSession, "#{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{pane_dead}"]),
  ]);
  const [cols, rows, cursorX, cursorY, dead] = info.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10));
  const num = (n) => (Number.isFinite(n) ? n : null);
  return {
    ok: cap.code === 0,
    capturedAt: new Date().toISOString(),
    cols: num(cols),
    rows: num(rows),
    cursorX: num(cursorX),
    cursorY: num(cursorY),
    dead: dead === 1,
    ansi: cap.stdout,
    plain: stripAnsi(cap.stdout),
  };
}

export function sendKeys(tmuxSession, ...keys) {
  return execTmux(["send-keys", "-t", tmuxSession, ...keys]);
}

export async function sendPromptToPane(tmuxSession, prompt) {
  const text = String(prompt ?? "");
  const buf = `cwbuf-${crypto.randomBytes(6).toString("hex")}`;
  const load = await execTmux(["load-buffer", "-b", buf, "-"], { stdinText: text });
  if (load.code !== 0) return load;
  const paste = await execTmux(["paste-buffer", "-p", "-b", buf, "-t", tmuxSession, "-d"]);
  if (paste.code !== 0) return paste;
  await sleep(text.length > 4000 ? 550 : 350);
  return sendKeys(tmuxSession, "Enter");
}

export async function killManagedSession(tmuxSession, { onSnapshot } = {}) {
  if (!(await hasTmuxSession(tmuxSession))) return false;
  if (typeof onSnapshot === "function") {
    try {
      const snap = await capturePane(tmuxSession, { scrollback: 200, ansi: true });
      await onSnapshot(snap, tmuxSession);
    } catch { /* snapshot is best-effort */ }
  }
  const r = await execTmux(["kill-session", "-t", tmuxSession]);
  return r.code === 0;
}

// Live pane registry keyed by cliSessionId: { tmuxSession, busy, lastUsedAt, onSnapshot?, ... }
export const livePanes = new Map();

export async function evictIdlePanesIfNeeded({ onSnapshot } = {}) {
  const now = Date.now();
  const kill = async (key, entry) => {
    livePanes.delete(key);
    await killManagedSession(entry.tmuxSession, { onSnapshot: onSnapshot || entry.onSnapshot });
  };
  for (const [key, entry] of [...livePanes]) {
    if (!entry.busy && now - (entry.lastUsedAt || 0) > IDLE_TTL_MS) await kill(key, entry);
  }
  const idle = [...livePanes].filter(([, e]) => !e.busy).sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
  while (idle.length > MAX_LIVE_SESSIONS) {
    const [key, entry] = idle.shift();
    await kill(key, entry);
  }
}

const reaper = setInterval(() => { evictIdlePanesIfNeeded().catch(() => {}); }, 5 * 60 * 1000);
reaper.unref?.();
