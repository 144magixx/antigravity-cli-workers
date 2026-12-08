#!/usr/bin/env node
// CLI Workers 监控台 Sidecar 服务：严格只读（仅 GET 接口），用于观测托管的 Claude Code / Codex CLI 交互式 tmux 会话。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { getStateDir, readState, readEvents } from "../../server/telemetry.mjs";
import { TMUX_SOCKET, checkTmuxHealth, listManagedSessions, capturePane } from "../../server/tmux-core.mjs";

const VERSION = "2.0.0";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_RE = /^cw-(claude|codex)-[a-zA-Z0-9_-]+$/;

const sha1 = (s) => crypto.createHash("sha1").update(String(s)).digest("hex");
const num = (...vals) => { for (const v of vals) { const n = Number(v); if (v != null && Number.isFinite(n)) return n; } return 0; };
const asArray = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);

// ---------- Cached read-only helpers ----------
let tmuxCache = { at: 0, value: null };
async function getTmuxHealth() {
  if (tmuxCache.value && Date.now() - tmuxCache.at < 5000) return tmuxCache.value;
  let value;
  try { value = await checkTmuxHealth(); } catch (err) { value = { ok: false, error: String(err?.message || err) }; }
  tmuxCache = { at: Date.now(), value };
  return value;
}

async function getLiveTmuxNames() {
  try {
    const list = await listManagedSessions();
    return asArray(list).map((x) => (typeof x === "string" ? x : x?.name)).filter(Boolean);
  } catch { return []; }
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function readText(file) { try { return fs.readFileSync(file, "utf8"); } catch { return null; } }

// Minimal TOML reader: top-level and [section] string/number/bool scalar keys only.
function parseTomlScalars(text) {
  const out = { root: {}, sections: {} };
  let cur = out.root;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const sec = line.match(/^\[+\s*([^\]]+?)\s*\]+$/);
    if (sec) { cur = out.sections[sec[1]] = out.sections[sec[1]] || {}; continue; }
    const kv = line.match(/^([A-Za-z0-9_.\-"]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].replace(/"/g, "");
    let val = kv[2].trim();
    if (/^".*"$/.test(val) || /^'.*'$/.test(val)) val = val.slice(1, -1);
    else if (val === "true" || val === "false") val = val === "true";
    else if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
    cur[key] = val;
  }
  return out;
}

function extractModelList(json) {
  const arr = Array.isArray(json) ? json : asArray(json?.models || json?.data || json?.items);
  return arr.map((m) => (typeof m === "string" ? { id: m } : {
    id: m?.slug || m?.id || m?.model || m?.name,
    displayName: m?.display_name || m?.displayName || m?.name || null,
    defaultEffort: m?.default_reasoning_level || m?.default_reasoning_effort || m?.defaultEffort || null,
    efforts: asArray(m?.supported_reasoning_levels || m?.supportedReasoningEfforts || m?.efforts)
      .map((e) => (typeof e === "string" ? e : e?.effort || e?.id)).filter(Boolean),
  })).filter((m) => m.id);
}

let modelCache = { at: 0, value: null };
function loadCliModelCatalog() {
  if (modelCache.value && Date.now() - modelCache.at < 10000) return modelCache.value;
  const home = os.homedir();
  const codexDir = process.env.CODEX_HOME || path.join(home, ".codex");
  const codexToml = parseTomlScalars(readText(path.join(codexDir, "config.toml")));
  const root = codexToml.root;
  let catalogPath = typeof root.model_catalog_json === "string" ? root.model_catalog_json.replace(/^~(?=\/|$)/, home) : null;
  if (catalogPath && !path.isAbsolute(catalogPath)) catalogPath = path.join(codexDir, catalogPath);
  const catalogJson = (catalogPath && readJson(catalogPath)) || readJson(path.join(codexDir, "models_cache.json"));
  const claudeSettings = readJson(path.join(home, ".claude", "settings.json")) || {};
  const claudeById = new Map();
  const aliasToId = new Map();
  const addClaudeModel = (id, { alias, effortLevel, isDefault } = {}) => {
    if (!id || typeof id !== "string") return;
    const key = id.trim();
    if (!key) return;
    let entry = claudeById.get(key);
    if (!entry) {
      entry = {
        id: key,
        aliases: [],
        defaultEffort: effortLevel || null,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        isDefault: Boolean(isDefault),
      };
      claudeById.set(key, entry);
    }
    if (alias && !entry.aliases.includes(alias)) entry.aliases.push(alias);
    if (effortLevel && !entry.defaultEffort) entry.defaultEffort = effortLevel;
    if (isDefault) entry.isDefault = true;
  };
  const envObj = claudeSettings.env && typeof claudeSettings.env === "object" ? claudeSettings.env : {};
  for (const [k, v] of Object.entries(envObj)) {
    const m = k.match(/^ANTHROPIC_DEFAULT_([A-Z0-9_]+)_MODEL$/);
    if (m && typeof v === "string" && v.trim()) {
      const alias = m[1].toLowerCase();
      aliasToId.set(alias, v.trim());
      addClaudeModel(v.trim(), { alias });
    }
  }
  for (const m of asArray(claudeSettings.availableModels)) {
    addClaudeModel(typeof m === "string" ? m : m?.id);
  }
  if (claudeSettings.modelSettings && typeof claudeSettings.modelSettings === "object") {
    for (const [mid, cfg] of Object.entries(claudeSettings.modelSettings)) {
      addClaudeModel(mid, { effortLevel: typeof cfg?.effortLevel === "string" ? cfg.effortLevel : null });
    }
  }
  const rawClaudeDefault = claudeSettings.model || envObj.ANTHROPIC_MODEL || null;
  const resolvedClaudeDefault = rawClaudeDefault ? aliasToId.get(String(rawClaudeDefault).toLowerCase()) || rawClaudeDefault : null;
  if (resolvedClaudeDefault) {
    addClaudeModel(resolvedClaudeDefault, {
      alias: resolvedClaudeDefault !== rawClaudeDefault ? String(rawClaudeDefault).toLowerCase() : undefined,
      isDefault: true,
    });
  }
  const value = {
    loadedAt: new Date().toISOString(),
    codex: {
      configured: Boolean(root.model || catalogJson),
      model: root.model || null,
      reviewModel: root.review_model || null,
      effort: root.model_reasoning_effort || null,
      provider: root.model_provider || null,
      catalogSource: catalogPath && fs.existsSync(catalogPath) ? catalogPath : catalogJson ? "models_cache.json" : null,
      models: catalogJson ? extractModelList(catalogJson) : [],
    },
    claude: {
      configured: claudeById.size > 0 || Boolean(resolvedClaudeDefault),
      model: resolvedClaudeDefault,
      effort: claudeSettings.effortLevel || envObj.CLAUDE_CODE_EFFORT_LEVEL || null,
      alwaysThinkingEnabled: claudeSettings.alwaysThinkingEnabled ?? null,
      source: path.join(home, ".claude", "settings.json"),
      models: Array.from(claudeById.values()),
    },
  };
  modelCache = { at: Date.now(), value };
  return value;
}

// ---------- API handlers (GET-only) ----------
async function handleHealth() {
  return { ok: true, version: VERSION, readOnly: true, stateDir: getStateDir(), tmux: await getTmuxHealth(), now: new Date().toISOString() };
}

function workerFromName(name) { const m = String(name || "").match(SESSION_RE); return m ? m[1] : null; }

async function handleSnapshot(query) {
  const state = readState() || {};
  const events = readEvents(200) || [];
  const liveTmuxNames = await getLiveTmuxNames();
  const tmuxHealth = await getTmuxHealth();
  const models = loadCliModelCatalog();
  const liveSet = new Set(liveTmuxNames);

  const sessions = asArray(state.sessions).map((s) => {
    const { lastTerminalSnapshot, ...rest } = s || {};
    return {
      ...rest,
      tmuxAlive: Boolean(s?.tmuxSession && liveSet.has(s.tmuxSession)),
      attachCommand: s?.tmuxSession ? "tmux -L " + TMUX_SOCKET + " attach -r -t " + s.tmuxSession : null,
      hasSnapshot: Boolean(lastTerminalSnapshot?.ansi || lastTerminalSnapshot?.plain),
    };
  });
  const known = new Set(sessions.map((s) => s.tmuxSession).filter(Boolean));
  for (const name of liveTmuxNames) {
    if (known.has(name) || !SESSION_RE.test(name)) continue;
    sessions.push({
      id: name, tmuxSession: name, worker: workerFromName(name), status: "live", unmanaged: true,
      tmuxAlive: true, hasSnapshot: false, attachCommand: "tmux -L " + TMUX_SOCKET + " attach -r -t " + name,
    });
  }

  const turns = asArray(state.turns);
  let completedTurns = 0, errorTurns = 0, runningTurnsCount = 0, durSum = 0, durCount = 0;
  let totalInputTokens = 0, totalCachedTokens = 0, totalOutputTokens = 0, totalReasoningTokens = 0, totalTokens = 0, totalClaudeCostUsd = 0;
  for (const t of turns) {
    const st = String(t?.status || "").toLowerCase();
    if (st === "running" || st === "pending" || st === "in_progress") runningTurnsCount++;
    else if (st === "error" || st === "failed" || st === "timeout" || st === "cancelled") errorTurns++;
    else if (st === "completed" || st === "done" || st === "success" || st === "ok") completedTurns++;
    const d = num(t?.durationMs);
    if (d > 0) { durSum += d; durCount++; }
    const u = t?.usage || {};
    const inp = num(u.inputTokens, u.input_tokens), cached = num(u.cachedInputTokens, u.cached_input_tokens, u.cache_read_input_tokens);
    const out = num(u.outputTokens, u.output_tokens), reas = num(u.reasoningOutputTokens, u.reasoning_output_tokens, u.reasoningTokens);
    totalInputTokens += inp; totalCachedTokens += cached; totalOutputTokens += out; totalReasoningTokens += reas;
    totalTokens += num(u.totalTokens, u.total_tokens) || inp + out;
    if (String(t?.worker || "").includes("claude")) totalClaudeCostUsd += num(t?.costUsd, t?.totalCostUsd, u.costUsd, t?.total_cost_usd);
  }
  const activeRelayCount = asArray(state.relayChannels).filter((r) => r && r.active !== false && r.status !== "closed" && r.status !== "inactive").length;
  const summary = {
    mode: state.mode, activeRelayCount, totalSessions: sessions.length, liveTmuxCount: liveTmuxNames.length,
    runningTurnsCount, totalTurns: turns.length, completedTurns, errorTurns,
    avgDurationMs: durCount ? Math.round(durSum / durCount) : 0,
    totalInputTokens, totalCachedTokens, totalOutputTokens, totalReasoningTokens, totalTokens,
    totalClaudeCostUsd: Math.round(totalClaudeCostUsd * 1e6) / 1e6,
  };

  const body = { mode: state.mode, stateDir: getStateDir(), relayChannels: state.relayChannels, summary, sessions, turns, events, models, tmux: tmuxHealth };
  const etag = sha1(JSON.stringify(body));
  if (query?.etag && query.etag === etag) return { unchanged: true, etag };
  return { unchanged: false, etag, generatedAt: new Date().toISOString(), ...body };
}

async function handleTerminal(query) {
  const key = String(query?.session || "");
  const scrollback = Math.max(0, Math.min(1000, parseInt(query?.scrollback, 10) || 0));
  const state = readState() || {};
  const all = asArray(state.sessions);
  const record = all.find((s) => s && (s.tmuxSession === key || s.id === key || s.cliSessionId === key)) || null;
  const tmuxSession = record?.tmuxSession || (SESSION_RE.test(key) ? key : null);
  const meta = {
    tmuxSession, tmuxSocket: TMUX_SOCKET,
    attachCommand: tmuxSession ? "tmux -L " + TMUX_SOCKET + " attach -r -t " + tmuxSession : null,
    sessionId: record?.id || null, worker: record?.worker || workerFromName(tmuxSession),
    model: record?.model || null, effort: record?.effort || null, status: record?.status || null,
  };

  if (tmuxSession && SESSION_RE.test(tmuxSession)) {
    const live = await getLiveTmuxNames();
    if (live.includes(tmuxSession)) {
      const cap = await capturePane(tmuxSession, { scrollback, ansi: true });
      const etag = sha1(`${cap.cols}:${cap.rows}:${cap.cursorX}:${cap.cursorY}:${cap.ansi}`);
      if (query?.etag && query.etag === etag) return { unchanged: true, etag, live: true };
      return {
        unchanged: false, etag, live: true, source: "tmux-live", ...meta,
        capturedAt: cap.capturedAt, cols: cap.cols, rows: cap.rows, cursorX: cap.cursorX, cursorY: cap.cursorY,
        scrollback, ansi: cap.ansi, plain: cap.plain,
      };
    }
  }

  const snap = record?.lastTerminalSnapshot;
  if (snap) {
    const etag = sha1(`archived:${snap.cols}:${snap.rows}:${snap.cursorX}:${snap.cursorY}:${snap.ansi || ""}:${snap.plain || ""}`);
    if (query?.etag && query.etag === etag) return { unchanged: true, etag, live: false };
    return {
      unchanged: false, etag, live: false, source: "archived-snapshot", ...meta,
      capturedAt: snap.capturedAt || null, cols: snap.cols || 120, rows: snap.rows || 36,
      cursorX: snap.cursorX ?? null, cursorY: snap.cursorY ?? null, ansi: snap.ansi || "", plain: snap.plain || "",
    };
  }
  return { unchanged: false, etag: "empty", live: false, source: "none", ...meta, ansi: "", plain: "", cols: 120, rows: 36 };
}

// ---------- Page renderer ----------
function readUi(name) { return readText(path.join(__dirname, "ui", name)) || `/* missing ui/${name} */`; }
const inlineJs = (s) => s.replace(/<\/script/gi, "<\\/script");

function renderPageHtml(viewMode, { standalone = false } = {}) {
  const mode = viewMode === "sidebar" ? "sidebar" : "aux";
  const config = JSON.stringify({ viewMode: mode, standalone, version: VERSION }).replace(/</g, "\\u003c");
  return [
    "<!DOCTYPE html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>CLI Workers 监控台</title>",
    standalone ? "" : '<script src="/preload.js"></script>',
    `<style>${readUi("styles.css").replace(/<\/style/gi, "<\\/style")}</style>`,
    `<script>window.__CLI_MONITOR_CONFIG__ = ${config};</script>`,
    "</head>",
    "<body>",
    `<div id="app" data-view="${mode}"></div>`,
    `<script>${inlineJs(readUi("strings.js"))}</script>`,
    `<script>${inlineJs(readUi("ansi.js"))}</script>`,
    `<script>${inlineJs(readUi("views.js"))}</script>`,
    `<script>${inlineJs(readUi("app.js"))}</script>`,
    "</body>",
    "</html>",
  ].filter(Boolean).join("\n");
}

// ---------- Startup ----------
const USAGE = `Usage: node main.mjs [--standalone-port=<0..65535>] [--print-url] [--help]
  Antigravity sidecar mode: launched automatically when ANTIGRAVITY_SIDECAR_WEB_PORT,
    ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are set.
  Standalone mode: --standalone-port=<port> serves a read-only UI on 127.0.0.1 (0 = random port).
`;

function parseArgs(argv) {
  const opts = { port: null, printUrl: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--print-url") opts.printUrl = true;
    else if (a.startsWith("--standalone-port=")) opts.port = a.slice(18);
    else if (a === "--standalone-port") opts.port = argv[++i] ?? "";
  }
  if (opts.port != null) {
    const n = Number(opts.port);
    if (!/^\d+$/.test(String(opts.port)) || n < 0 || n > 65535) throw new Error(`Invalid --standalone-port: ${opts.port}`);
    opts.port = n;
  }
  return opts;
}

async function runSidecar() {
  const { SidecarApp, Response } = await import("sidecar_sdk");
  const app = new SidecarApp();
  const html = (view) => new Response(renderPageHtml(view, { standalone: false }), { contentType: "text/html; charset=utf-8" });
  app.page("/", () => html("aux"));
  app.page("/full", () => html("sidebar"));
  app.api("/api/health", () => handleHealth(), "GET");
  app.api("/api/snapshot", (q) => handleSnapshot(q), "GET");
  app.api("/api/terminal", (q) => handleTerminal(q), "GET");
  const shutdown = async () => { try { await app.close(); } finally { process.exit(0); } };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await app.run();
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

function runStandalone(port, printUrl) {
  const routes = { "/api/health": handleHealth, "/api/snapshot": handleSnapshot, "/api/terminal": handleTerminal };
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== "GET") {
        res.writeHead(405, { allow: "GET", "content-type": "text/plain" });
        return res.end("Method Not Allowed (read-only monitor)");
      }
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/" || url.pathname === "/full") {
        const page = renderPageHtml(url.pathname === "/" ? "aux" : "sidebar", { standalone: true });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(page);
      }
      const handler = routes[url.pathname];
      if (!handler) return sendJson(res, 404, { error: "not_found" });
      return sendJson(res, 200, await handler(Object.fromEntries(url.searchParams)));
    } catch (err) {
      return sendJson(res, 500, { error: String(err?.message || err) });
    }
  });
  server.listen(port, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${server.address().port}/full`;
    if (printUrl) process.stdout.write(url + "\n");
    else console.log(`[cli_monitor] standalone listening on ${url}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n\n${USAGE}`); process.exit(1); }
  if (opts.help) { process.stdout.write(USAGE); return; }
  if (opts.port != null) return runStandalone(opts.port, opts.printUrl);
  const env = process.env;
  if (env.ANTIGRAVITY_SIDECAR_WEB_PORT && env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) return runSidecar();
  process.stderr.write(`[cli_monitor] No Antigravity sidecar environment detected and no --standalone-port given.\n\n${USAGE}`);
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`[cli_monitor] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
