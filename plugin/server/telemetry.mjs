// cli-workers 遥测存储模块：原子持久化会话、轮次状态与活动事件日志（零外部依赖，纯 Node.js ESM）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const STATE_VERSION = 2;
const MAX_SESSIONS = 50;
const MAX_TURNS = 200;
const MAX_TOOL_EVENTS = 80;
const EVENTS_TRIM_THRESHOLD = 2000;
const EVENTS_KEEP = 1500;

const nowIso = () => new Date().toISOString();
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function getStateDir() {
  const dir =
    process.env.CLI_WORKERS_STATE_DIR ||
    path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data", "cli-workers");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Ignore; subsequent writes will surface errors if the dir is unusable.
  }
  return dir;
}

const statePath = () => path.join(getStateDir(), "state.json");
const eventsPath = () => path.join(getStateDir(), "events.jsonl");

function atomicWrite(file, data) {
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, data, "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function emptyState() {
  return {
    version: STATE_VERSION,
    updatedAt: nowIso(),
    mode: "tool",
    relayChannels: {},
    sessions: [],
    turns: [],
  };
}

function emptyUsage(withCost) {
  const u = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  if (withCost) u.costUsd = 0;
  return u;
}

function computeMode(relayChannels) {
  if (!isObj(relayChannels)) return "tool";
  return Object.values(relayChannels).some((c) => isObj(c) && c.active === true) ? "relay" : "tool";
}

export function readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(), "utf8"));
    if (!isObj(raw)) return emptyState();
    const base = emptyState();
    return {
      ...base,
      ...raw,
      version: STATE_VERSION,
      relayChannels: isObj(raw.relayChannels) ? raw.relayChannels : {},
      sessions: Array.isArray(raw.sessions) ? raw.sessions.filter(isObj) : [],
      turns: Array.isArray(raw.turns) ? raw.turns.filter(isObj) : [],
      mode: raw.mode === "relay" || raw.mode === "tool" ? raw.mode : base.mode,
    };
  } catch {
    return emptyState();
  }
}

const byDesc = (key) => (a, b) => String(b[key] || "").localeCompare(String(a[key] || ""));

function writeState(state) {
  state.version = STATE_VERSION;
  state.updatedAt = nowIso();
  state.sessions = state.sessions.sort(byDesc("lastActiveAt")).slice(0, MAX_SESSIONS);
  state.turns = state.turns.sort(byDesc("startedAt")).slice(0, MAX_TURNS);
  atomicWrite(statePath(), JSON.stringify(state, null, 2));
  return state;
}

function mutate(fn) {
  const state = readState();
  const result = fn(state);
  writeState(state);
  return result;
}

export function readEvents(limit = 200) {
  try {
    const lines = fs.readFileSync(eventsPath(), "utf8").split("\n").filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.max(0, limit))) {
      try { out.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
    }
    return out;
  } catch {
    return [];
  }
}

export function syncRelayChannels(relayStatesMap) {
  const channels = {};
  if (relayStatesMap instanceof Map) {
    for (const [k, v] of relayStatesMap) channels[String(k)] = v;
  } else if (isObj(relayStatesMap)) {
    Object.assign(channels, relayStatesMap);
  }
  return mutate((state) => {
    state.relayChannels = channels;
    state.mode = computeMode(channels);
    return state.mode;
  });
}

function findSession(sessions, key) {
  if (!key) return -1;
  return sessions.findIndex(
    (s) => s.id === key || (s.cliSessionId && s.cliSessionId === key) || (s.tmuxSession && s.tmuxSession === key)
  );
}

export function upsertSession(patch = {}) {
  if (!isObj(patch)) return null;
  return mutate((state) => {
    const now = nowIso();
    let idx = -1;
    for (const key of [patch.id, patch.cliSessionId, patch.tmuxSession]) {
      idx = findSession(state.sessions, key);
      if (idx >= 0) break;
    }
    const prev = idx >= 0 ? state.sessions[idx] : null;
    const session = {
      id: crypto.randomUUID(), cliSessionId: null, worker: null, mode: state.mode, channel: null,
      driver: null, tmuxSocket: null, tmuxSession: null, cwd: null, model: null, effort: null,
      effortClampedFrom: null, permissionMode: null, sandbox: null, safeMode: false, status: "idle",
      transcriptPath: null, turnCount: 0, activeTurnId: null, createdAt: now, updatedAt: now,
      lastActiveAt: now, lastError: null, usage: emptyUsage(true), lastTerminalSnapshot: null,
      ...(prev || {}),
      ...patch,
    };
    session.usage = { ...emptyUsage(true), ...(prev?.usage || {}), ...(isObj(patch.usage) ? patch.usage : {}) };
    session.updatedAt = now;
    session.lastActiveAt = patch.lastActiveAt || now;
    if (idx >= 0) state.sessions[idx] = session;
    else state.sessions.unshift(session);
    return session;
  });
}

export function updateSessionSnapshot(sessionKey, snapshot) {
  return mutate((state) => {
    const idx = findSession(state.sessions, sessionKey);
    if (idx < 0) return null;
    const s = state.sessions[idx];
    s.lastTerminalSnapshot = isObj(snapshot)
      ? {
          capturedAt: snapshot.capturedAt || nowIso(),
          cols: snapshot.cols ?? null,
          rows: snapshot.rows ?? null,
          cursorX: snapshot.cursorX ?? null,
          cursorY: snapshot.cursorY ?? null,
          ansi: snapshot.ansi ?? "",
          plain: snapshot.plain ?? "",
        }
      : null;
    s.updatedAt = nowIso();
    return s;
  });
}

export function startTurn(turnData = {}) {
  const data = isObj(turnData) ? turnData : {};
  return mutate((state) => {
    const turn = {
      id: crypto.randomUUID(), sessionId: null, cliSessionId: null, worker: null, mode: state.mode,
      toolName: null, turnIndex: 0, cwd: null, model: null, requestedEffort: null, effectiveEffort: null,
      effortClamped: false, tmuxSession: null, driver: null, status: "running", prompt: "",
      response: null, error: null, exitCode: null, startedAt: nowIso(), completedAt: null,
      durationMs: null, ttftMs: null, costUsd: null,
      ...data,
    };
    turn.usage = { ...emptyUsage(false), ...(isObj(data.usage) ? data.usage : {}) };
    turn.toolEvents = Array.isArray(data.toolEvents) ? data.toolEvents.slice(-MAX_TOOL_EVENTS) : [];
    if (!turn.id) turn.id = crypto.randomUUID();
    state.turns.unshift(turn);
    return turn;
  });
}

function applyTurnPatch(turn, patch) {
  const { usage, toolEvents, ...rest } = isObj(patch) ? patch : {};
  Object.assign(turn, rest);
  turn.usage = { ...emptyUsage(false), ...(isObj(turn.usage) ? turn.usage : {}), ...(isObj(usage) ? usage : {}) };
  const events = Array.isArray(toolEvents) ? toolEvents : Array.isArray(turn.toolEvents) ? turn.toolEvents : [];
  turn.toolEvents = events.slice(-MAX_TOOL_EVENTS);
}

export function updateTurn(turnId, patch = {}) {
  return mutate((state) => {
    const turn = state.turns.find((t) => t.id === turnId);
    if (!turn) return null;
    applyTurnPatch(turn, patch);
    return turn;
  });
}

export function finishTurn(turnId, patch = {}) {
  return mutate((state) => {
    const turn = state.turns.find((t) => t.id === turnId);
    if (!turn) return null;
    applyTurnPatch(turn, patch);
    if (!turn.completedAt) turn.completedAt = nowIso();
    if (turn.durationMs == null) {
      const ms = Date.parse(turn.completedAt) - Date.parse(turn.startedAt);
      turn.durationMs = Number.isFinite(ms) ? Math.max(0, ms) : null;
    }
    if (!turn.status || turn.status === "running") turn.status = turn.error ? "error" : "completed";
    return turn;
  });
}

function trimEventsIfNeeded(file) {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > EVENTS_TRIM_THRESHOLD) {
      atomicWrite(file, lines.slice(-EVENTS_KEEP).join("\n") + "\n");
    }
  } catch {
    // Ignore trim failures; the log remains append-only.
  }
}

export function appendEvent({ type, worker, mode, sessionId, turnId, tmuxSession, level, summary, detail } = {}) {
  const event = {
    ts: nowIso(),
    type: type || "event",
    worker: worker ?? null,
    mode: mode ?? null,
    sessionId: sessionId ?? null,
    turnId: turnId ?? null,
    tmuxSession: tmuxSession ?? null,
    level: level || "info",
    summary: summary ?? "",
    detail: detail ?? null,
  };
  const file = eventsPath();
  try {
    fs.appendFileSync(file, JSON.stringify(event) + "\n", "utf8");
    trimEventsIfNeeded(file);
  } catch {
    // Telemetry must never crash the caller.
  }
  return event;
}
