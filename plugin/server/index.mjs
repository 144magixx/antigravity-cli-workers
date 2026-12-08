#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import {
  getStateDir,
  readState,
  syncRelayChannels,
  upsertSession,
  updateSessionSnapshot,
  startTurn,
  updateTurn,
  finishTurn,
  appendEvent,
} from "./telemetry.mjs";
import { TMUX_SOCKET, checkTmuxHealth, hasTmuxSession } from "./tmux-core.mjs";
import { runClaudeInteractive } from "./claude-interactive.mjs";
import { runCodexInteractive } from "./codex-interactive.mjs";

const SERVER_INFO = {
  name: "cli-workers",
  version: "2.0.0",
};

const EFFORT_LADDER = ["low", "medium", "high", "xhigh", "max", "ultra"];
const CLAUDE_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const CODEX_BIN = process.env.CODEX_BIN || "codex";
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const CLAUDE_CONFIG_DIR =
  process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

const ENGLISH_ONLY_SYSTEM_PROMPT =
  "Always think and respond strictly in English. Never use Chinese.";

// Matches CJK Unified Ideographs, Extension A, Compatibility Ideographs,
// CJK Symbols & Punctuation, and Fullwidth Forms.
const CJK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

// In-memory Relay Mode state keyed by channel (default: "default").
const relayStates = new Map();

function containsChinese(text) {
  return typeof text === "string" && CJK_REGEX.test(text);
}

function buildChildEnv({ forceEnglishLocale = false } = {}) {
  const env = { ...process.env };
  const extraPaths = [
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const currentPath = env.PATH || "";
  const parts = currentPath.split(":").filter(Boolean);
  for (const p of extraPaths.reverse()) {
    if (!parts.includes(p)) {
      parts.unshift(p);
    }
  }
  env.PATH = parts.join(":");
  // Avoid nested Claude Code session detection blocking subprocess startup.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (forceEnglishLocale) {
    env.LANG = "en_US.UTF-8";
    env.LC_ALL = "en_US.UTF-8";
    env.LANGUAGE = "en_US:en";
  }
  return env;
}

function validateCwd(cwd) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("`cwd` must be a non-empty absolute directory path.");
  }
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  return resolved;
}

function clampTimeoutMs(timeoutSeconds) {
  const sec =
    typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds)
      ? Math.min(Math.max(timeoutSeconds, 10), 3600)
      : 600;
  return sec * 1000;
}

function runSubprocess(
  bin,
  args,
  { cwd, stdinText, timeoutMs, forceEnglishLocale = false }
) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env: buildChildEnv({ forceEnglishLocale }),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError = null;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGKILL");
        }
      }, 5000).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      spawnError = err;
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code: code ?? (spawnError ? 1 : -1),
        signal,
        timedOut,
        spawnError: spawnError ? spawnError.message : null,
        stdout,
        stderr,
      });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// Live CLI model discovery (reads directly from ~/.codex and ~/.claude configs)
// ---------------------------------------------------------------------------

function parseTopLevelTomlStrings(tomlText) {
  const out = {};
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Stop once we enter the first [section]
    if (line.startsWith("[")) break;
    const match = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/);
    if (match) {
      out[match[1]] = match[2];
    }
  }
  return out;
}

function loadCodexModelsFromConfig() {
  const configPath = path.join(CODEX_HOME, "config.toml");
  const result = {
    source: configPath,
    catalogFile: null,
    defaultModel: null,
    reviewModel: null,
    defaultReasoningEffort: null,
    models: [],
  };

  let top = {};
  try {
    const toml = fs.readFileSync(configPath, "utf8");
    top = parseTopLevelTomlStrings(toml);
    result.defaultModel = top.model || null;
    result.reviewModel = top.review_model || null;
    result.defaultReasoningEffort = top.model_reasoning_effort || null;
  } catch {
    // config.toml missing or unreadable
  }

  const seen = new Map();
  const addModel = (id, displayName, meta = {}) => {
    if (!id || typeof id !== "string") return;
    const key = id.trim();
    if (!key) return;
    const existing = seen.get(key);
    if (existing) {
      if (displayName && !existing.displayName) existing.displayName = displayName;
      if (meta.isDefault) existing.isDefault = true;
      if (meta.isReviewModel) existing.isReviewModel = true;
      if (meta.defaultReasoningLevel && !existing.defaultReasoningLevel) {
        existing.defaultReasoningLevel = meta.defaultReasoningLevel;
      }
      if (
        Array.isArray(meta.supportedReasoningLevels) &&
        meta.supportedReasoningLevels.length > 0 &&
        existing.supportedReasoningLevels.length === 0
      ) {
        existing.supportedReasoningLevels = meta.supportedReasoningLevels;
      }
      return;
    }
    seen.set(key, {
      worker: "codex",
      id: key,
      displayName: displayName || key,
      aliases: [],
      defaultReasoningLevel: meta.defaultReasoningLevel || null,
      supportedReasoningLevels: Array.isArray(meta.supportedReasoningLevels)
        ? meta.supportedReasoningLevels
        : [],
      isDefault: Boolean(meta.isDefault),
      isReviewModel: Boolean(meta.isReviewModel),
    });
  };

  const candidateCatalogs = [
    top.model_catalog_json,
    path.join(CODEX_HOME, "models_cache.json"),
    path.join(CODEX_HOME, "codex-models.json"),
  ].filter(Boolean);

  for (const catalogPath of candidateCatalogs) {
    try {
      if (!fs.existsSync(catalogPath)) continue;
      const raw = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      const arr = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.models)
        ? raw.models
        : Array.isArray(raw?.data)
        ? raw.data
        : [];
      if (arr.length > 0) {
        result.catalogFile = catalogPath;
        for (const item of arr) {
          const id = item?.slug || item?.id || item?.model;
          if (!id) continue;
          if (item?.visibility && item.visibility === "hidden") continue;
          const supported = Array.isArray(item?.supported_reasoning_levels)
            ? item.supported_reasoning_levels
                .map((lvl) => (typeof lvl === "string" ? lvl : lvl?.effort))
                .filter((lvl) => typeof lvl === "string" && lvl.trim())
            : [];
          addModel(id, item?.display_name || item?.displayName || id, {
            isDefault: id === result.defaultModel,
            isReviewModel: id === result.reviewModel,
            defaultReasoningLevel:
              typeof item?.default_reasoning_level === "string"
                ? item.default_reasoning_level
                : null,
            supportedReasoningLevels: supported,
          });
        }
        break;
      }
    } catch {
      // try next fallback catalog
    }
  }

  if (result.defaultModel) {
    addModel(result.defaultModel, result.defaultModel, { isDefault: true });
  }
  if (result.reviewModel) {
    addModel(result.reviewModel, result.reviewModel, { isReviewModel: true });
  }

  result.models = Array.from(seen.values());
  return result;
}

function loadClaudeModelsFromConfig() {
  const settingsPath = path.join(CLAUDE_CONFIG_DIR, "settings.json");
  const result = {
    source: settingsPath,
    defaultAliasOrModel: null,
    defaultModel: null,
    models: [],
  };

  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return result;
  }

  const byId = new Map();
  const aliasToId = new Map();

  const addModel = (id, { alias, effortLevel, isDefault } = {}) => {
    if (!id || typeof id !== "string") return;
    const key = id.trim();
    if (!key) return;
    let entry = byId.get(key);
    if (!entry) {
      entry = {
        worker: "claude",
        id: key,
        displayName: key,
        aliases: [],
        effortLevel: effortLevel || null,
        supportedReasoningLevels: [...CLAUDE_SUPPORTED_EFFORTS],
        isDefault: Boolean(isDefault),
      };
      byId.set(key, entry);
    }
    if (alias && !entry.aliases.includes(alias)) {
      entry.aliases.push(alias);
    }
    if (effortLevel && !entry.effortLevel) {
      entry.effortLevel = effortLevel;
    }
    if (isDefault) {
      entry.isDefault = true;
    }
  };

  const envObj = cfg?.env && typeof cfg.env === "object" ? cfg.env : {};
  for (const [k, v] of Object.entries(envObj)) {
    const match = k.match(/^ANTHROPIC_DEFAULT_([A-Z0-9_]+)_MODEL$/);
    if (match && typeof v === "string" && v.trim()) {
      const alias = match[1].toLowerCase();
      const modelId = v.trim();
      aliasToId.set(alias, modelId);
      addModel(modelId, { alias });
    }
  }

  if (Array.isArray(cfg?.availableModels)) {
    for (const m of cfg.availableModels) {
      if (typeof m === "string" && m.trim()) {
        addModel(m.trim());
      } else if (m && typeof m === "object" && typeof m.id === "string") {
        addModel(m.id.trim());
      }
    }
  }

  if (cfg?.modelSettings && typeof cfg.modelSettings === "object") {
    for (const [modelId, settings] of Object.entries(cfg.modelSettings)) {
      addModel(modelId, {
        effortLevel:
          settings && typeof settings.effortLevel === "string"
            ? settings.effortLevel
            : null,
      });
    }
  }

  if (typeof cfg?.model === "string" && cfg.model.trim()) {
    const rawDefault = cfg.model.trim();
    result.defaultAliasOrModel = rawDefault;
    const resolved = aliasToId.get(rawDefault.toLowerCase()) || rawDefault;
    result.defaultModel = resolved;
    addModel(resolved, {
      alias: resolved !== rawDefault ? rawDefault.toLowerCase() : undefined,
      isDefault: true,
    });
  }

  result.models = Array.from(byId.values());
  return result;
}

function getAllConfiguredModels() {
  const codex = loadCodexModelsFromConfig();
  const claude = loadClaudeModelsFromConfig();
  return {
    codex,
    claude,
    all: [...claude.models, ...codex.models],
  };
}

function normalizeModelToken(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function resolveConfiguredModel(query, workerFilter) {
  const catalog = getAllConfiguredModels();
  const candidates = workerFilter
    ? catalog.all.filter((m) => m.worker === workerFilter)
    : catalog.all;

  const rawLower = String(query || "").trim().toLowerCase();
  const normQuery = normalizeModelToken(query);
  if (!normQuery) {
    return { ok: false, reason: "empty", catalog };
  }

  // 1. Exact ID or exact alias or exact displayName match
  const exact = candidates.filter((m) => {
    if (m.id.toLowerCase() === rawLower) return true;
    if (m.displayName.toLowerCase() === rawLower) return true;
    if (m.aliases.some((a) => a.toLowerCase() === rawLower)) return true;
    return false;
  });
  if (exact.length === 1) return { ok: true, model: exact[0], catalog };
  if (exact.length > 1) return { ok: false, reason: "ambiguous", matches: exact, catalog };

  // 2. Normalized exact match (handles "opus 5.5" -> "claude-opus-5-5" or "gpt 6.2 astra" -> "gpt-6.2-astra")
  const normExact = candidates.filter((m) => {
    const normId = normalizeModelToken(m.id);
    const normDisplay = normalizeModelToken(m.displayName);
    const strippedClaude = normalizeModelToken(m.id.replace(/^claude[-_ ]*/i, ""));
    const strippedGpt = normalizeModelToken(m.id.replace(/^gpt[-_ ]*/i, ""));
    return (
      normId === normQuery ||
      normDisplay === normQuery ||
      strippedClaude === normQuery ||
      strippedGpt === normQuery ||
      m.aliases.some((a) => normalizeModelToken(a) === normQuery)
    );
  });
  if (normExact.length === 1) return { ok: true, model: normExact[0], catalog };
  if (normExact.length > 1) {
    return { ok: false, reason: "ambiguous", matches: normExact, catalog };
  }

  // 3. Normalized substring match
  const partial = candidates.filter((m) => {
    const normId = normalizeModelToken(m.id);
    const normDisplay = normalizeModelToken(m.displayName);
    return normId.includes(normQuery) || normDisplay.includes(normQuery);
  });
  if (partial.length === 1) return { ok: true, model: partial[0], catalog };
  if (partial.length > 1) {
    return { ok: false, reason: "ambiguous", matches: partial, catalog };
  }

  return { ok: false, reason: "not_found", matches: [], catalog };
}

function clampEffortToSupported(requested, supportedLevels) {
  if (!requested || typeof requested !== "string") {
    return { effective: null, requested: null, clamped: false };
  }
  const req = requested.trim().toLowerCase();
  if (!req) return { effective: null, requested: null, clamped: false };

  const supported =
    Array.isArray(supportedLevels) && supportedLevels.length > 0
      ? supportedLevels.map((s) => String(s).trim().toLowerCase())
      : EFFORT_LADDER;

  if (supported.includes(req)) {
    return { effective: req, requested: req, clamped: false };
  }

  const reqIdx = EFFORT_LADDER.indexOf(req);
  if (reqIdx === -1) {
    return { effective: supported[0], requested: req, clamped: true };
  }

  let best = supported[0];
  let bestDist = Infinity;
  let bestIdx = EFFORT_LADDER.indexOf(best);
  for (const cand of supported) {
    const idx = EFFORT_LADDER.indexOf(cand);
    if (idx === -1) continue;
    const dist = Math.abs(idx - reqIdx);
    // Prefer higher level on tie (e.g. requesting below minimum clamps up to minimum)
    if (dist < bestDist || (dist === bestDist && idx > bestIdx)) {
      best = cand;
      bestDist = dist;
      bestIdx = idx;
    }
  }
  return { effective: best, requested: req, clamped: best !== req };
}

function resolveCodexEffort(requestedEffort, explicitModel) {
  if (!requestedEffort) {
    return { effective: null, requested: null, clamped: false };
  }
  const codexCfg = loadCodexModelsFromConfig();
  const targetId = explicitModel || codexCfg.defaultModel;
  const entry = codexCfg.models.find((m) => m.id === targetId);
  return clampEffortToSupported(
    requestedEffort,
    entry?.supportedReasoningLevels || []
  );
}

function resolveClaudeEffort(requestedEffort) {
  if (!requestedEffort) {
    return { effective: null, requested: null, clamped: false };
  }
  return clampEffortToSupported(requestedEffort, CLAUDE_SUPPORTED_EFFORTS);
}

function formatCatalogSummary(catalog) {
  const claudeList = catalog.claude.models.map((m) => {
    const aliasStr = m.aliases.length ? ` (alias: ${m.aliases.join(", ")})` : "";
    const defStr = m.isDefault ? " [default]" : "";
    return `  - ${m.id}${aliasStr}${defStr}`;
  });
  const codexList = catalog.codex.models.map((m) => {
    const defStr = m.isDefault ? " [default]" : "";
    const revStr = m.isReviewModel ? " [review]" : "";
    return `  - ${m.id} (${m.displayName})${defStr}${revStr}`;
  });
  return [
    `Claude CLI models (${catalog.claude.source}):`,
    claudeList.length ? claudeList.join("\n") : "  (none found)",
    `Codex CLI models (${catalog.codex.catalogFile || catalog.codex.source}):`,
    codexList.length ? codexList.join("\n") : "  (none found)",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Codex & Claude execution helpers
// ---------------------------------------------------------------------------

function extractCodexSessionId(jsonlStdout) {
  let sessionId = null;
  for (const rawLine of jsonlStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (typeof evt.thread_id === "string" && evt.thread_id) {
        sessionId = evt.thread_id;
        break;
      }
      if (typeof evt.session_id === "string" && evt.session_id) {
        sessionId = evt.session_id;
        break;
      }
      if (evt.thread && typeof evt.thread.id === "string") {
        sessionId = evt.thread.id;
        break;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return sessionId;
}

function extractCodexFallbackMessage(jsonlStdout) {
  let lastText = "";
  for (const rawLine of jsonlStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (
        evt.type === "item.completed" &&
        evt.item &&
        (evt.item.type === "agent_message" || evt.item.type === "message") &&
        typeof evt.item.text === "string"
      ) {
        lastText = evt.item.text;
      }
    } catch {
      // ignore
    }
  }
  return lastText;
}

async function executeCodexRunHeadless(args) {
  const prompt = args?.prompt;
  if (!prompt || typeof prompt !== "string") {
    return { error: "`prompt` is required and must be a non-empty string." };
  }
  let cwd;
  try {
    cwd = validateCwd(args?.cwd);
  } catch (err) {
    return { error: err.message };
  }

  const sandbox = args?.sandbox || "danger-full-access";
  const skipGitRepoCheck = args?.skip_git_repo_check !== false;
  const timeoutMs = clampTimeoutMs(args?.timeout_seconds);
  const model =
    typeof args?.model === "string" && args.model.trim()
      ? args.model.trim()
      : null;
  const effortInfo = resolveCodexEffort(
    args?.reasoning_effort || args?.effort,
    model
  );

  const outFile = path.join(
    os.tmpdir(),
    `cli-workers-codex-${crypto.randomUUID()}.txt`
  );

  const cliArgs = [
    "exec",
    "--color",
    "never",
    "--json",
    "-C",
    cwd,
    "-o",
    outFile,
  ];

  if (sandbox === "danger-full-access") {
    cliArgs.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    cliArgs.push("-s", sandbox);
  }
  if (skipGitRepoCheck) {
    cliArgs.push("--skip-git-repo-check");
  }
  if (model) {
    cliArgs.push("-m", model);
  }
  if (effortInfo.effective) {
    cliArgs.push("-c", `model_reasoning_effort="${effortInfo.effective}"`);
  }
  if (Array.isArray(args?.additional_dirs)) {
    for (const dir of args.additional_dirs) {
      if (typeof dir === "string" && dir.trim()) {
        cliArgs.push("--add-dir", path.resolve(dir.trim()));
      }
    }
  }
  cliArgs.push("-");

  try {
    const res = await runSubprocess(CODEX_BIN, cliArgs, {
      cwd,
      stdinText: prompt,
      timeoutMs,
    });

    let lastMessage = "";
    try {
      lastMessage = (await fsp.readFile(outFile, "utf8")).trim();
    } catch {
      lastMessage = extractCodexFallbackMessage(res.stdout).trim();
    }

    const sessionId = extractCodexSessionId(res.stdout);
    return {
      worker: "codex",
      model,
      effortInfo,
      res,
      meta: { sessionId, message: lastMessage },
    };
  } finally {
    await fsp.unlink(outFile).catch(() => {});
  }
}

async function executeCodexResumeHeadless(args) {
  const prompt = args?.prompt;
  const sessionIdArg = args?.session_id;
  if (!prompt || typeof prompt !== "string") {
    return { error: "`prompt` is required and must be a non-empty string." };
  }
  if (!sessionIdArg || typeof sessionIdArg !== "string") {
    return { error: '`session_id` is required (a session UUID or "last").' };
  }
  let cwd;
  try {
    cwd = validateCwd(args?.cwd);
  } catch (err) {
    return { error: err.message };
  }

  const sandbox = args?.sandbox || "danger-full-access";
  const skipGitRepoCheck = args?.skip_git_repo_check !== false;
  const timeoutMs = clampTimeoutMs(args?.timeout_seconds);
  const model =
    typeof args?.model === "string" && args.model.trim()
      ? args.model.trim()
      : null;
  const effortInfo = resolveCodexEffort(
    args?.reasoning_effort || args?.effort,
    model
  );

  const outFile = path.join(
    os.tmpdir(),
    `cli-workers-codex-resume-${crypto.randomUUID()}.txt`
  );

  const cliArgs = ["exec", "resume", "--json", "-o", outFile];
  if (sandbox === "danger-full-access") {
    cliArgs.push("--dangerously-bypass-approvals-and-sandbox");
  }
  if (skipGitRepoCheck) {
    cliArgs.push("--skip-git-repo-check");
  }
  if (model) {
    cliArgs.push("-m", model);
  }
  if (effortInfo.effective) {
    cliArgs.push("-c", `model_reasoning_effort="${effortInfo.effective}"`);
  }
  if (sessionIdArg.trim().toLowerCase() === "last") {
    cliArgs.push("--last", "-");
  } else {
    cliArgs.push(sessionIdArg.trim(), "-");
  }

  try {
    const res = await runSubprocess(CODEX_BIN, cliArgs, {
      cwd,
      stdinText: prompt,
      timeoutMs,
    });

    let lastMessage = "";
    try {
      lastMessage = (await fsp.readFile(outFile, "utf8")).trim();
    } catch {
      lastMessage = extractCodexFallbackMessage(res.stdout).trim();
    }

    const sessionId = extractCodexSessionId(res.stdout) || sessionIdArg;
    return {
      worker: "codex",
      model,
      effortInfo,
      res,
      meta: { sessionId, message: lastMessage },
    };
  } finally {
    await fsp.unlink(outFile).catch(() => {});
  }
}

function parseClaudeJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const s = line.trim();
      if (s.startsWith("{") && s.endsWith("}")) {
        try {
          return JSON.parse(s);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

function enforceEnglishForClaude({
  prompt,
  appendSystemPrompt,
  cwd,
  allowedTools,
}) {
  if (containsChinese(prompt)) {
    return (
      "Rejected: Claude Code tools are strictly English-only. " +
      "Chinese/CJK characters were detected in `prompt` / `message`. " +
      "Please translate the input into English and retry."
    );
  }
  if (containsChinese(appendSystemPrompt)) {
    return (
      "Rejected: Claude Code tools are strictly English-only. " +
      "Chinese/CJK characters were detected in `append_system_prompt`. " +
      "Please translate it into English and retry."
    );
  }
  if (containsChinese(cwd)) {
    return (
      "Rejected: Claude Code tools are strictly English-only. " +
      "Chinese/CJK characters were detected in `cwd`. " +
      "Use Codex CLI for directories with Chinese paths, or run in an ASCII path."
    );
  }
  if (
    Array.isArray(allowedTools) &&
    allowedTools.some((t) => containsChinese(t))
  ) {
    return (
      "Rejected: Claude Code tools are strictly English-only. " +
      "Chinese/CJK characters were detected in `allowed_tools`."
    );
  }
  return null;
}

async function executeClaudeRunHeadless(args) {
  const prompt = args?.prompt;
  if (!prompt || typeof prompt !== "string") {
    return { error: "`prompt` is required and must be a non-empty string." };
  }

  const preViolation = enforceEnglishForClaude({
    prompt,
    appendSystemPrompt: args?.append_system_prompt,
    cwd: args?.cwd,
    allowedTools: args?.allowed_tools,
  });
  if (preViolation) {
    return { error: preViolation };
  }

  let cwd;
  try {
    cwd = validateCwd(args?.cwd);
  } catch (err) {
    return { error: err.message };
  }

  const resolvedCwdViolation = enforceEnglishForClaude({ cwd });
  if (resolvedCwdViolation) {
    return { error: resolvedCwdViolation };
  }

  const permissionMode = args?.permission_mode || "bypassPermissions";
  const timeoutMs = clampTimeoutMs(args?.timeout_seconds);
  const model =
    typeof args?.model === "string" && args.model.trim()
      ? args.model.trim()
      : null;
  const effortInfo = resolveClaudeEffort(args?.effort);

  const combinedSystemPrompt =
    typeof args?.append_system_prompt === "string" &&
    args.append_system_prompt.trim()
      ? `${ENGLISH_ONLY_SYSTEM_PROMPT}\n${args.append_system_prompt.trim()}`
      : ENGLISH_ONLY_SYSTEM_PROMPT;

  const cliArgs = [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    permissionMode,
    "--append-system-prompt",
    combinedSystemPrompt,
  ];

  if (permissionMode === "bypassPermissions") {
    cliArgs.push("--dangerously-skip-permissions");
  }
  if (args?.safe_mode === true) {
    cliArgs.push("--safe-mode");
  }
  if (model) {
    cliArgs.push("--model", model);
  }
  if (effortInfo.effective) {
    cliArgs.push("--effort", effortInfo.effective);
  }
  if (Array.isArray(args?.allowed_tools) && args.allowed_tools.length > 0) {
    const tools = args.allowed_tools
      .filter((t) => typeof t === "string" && t.trim())
      .map((t) => t.trim());
    if (tools.length > 0) {
      cliArgs.push("--allowedTools", tools.join(","));
    }
  }

  const res = await runSubprocess(CLAUDE_BIN, cliArgs, {
    cwd,
    stdinText: prompt,
    timeoutMs,
    forceEnglishLocale: true,
  });

  const parsed = parseClaudeJson(res.stdout);
  if (parsed && typeof parsed === "object") {
    return {
      worker: "claude",
      model,
      effortInfo,
      res,
      meta: {
        sessionId: parsed.session_id || null,
        message:
          typeof parsed.result === "string"
            ? parsed.result
            : JSON.stringify(parsed, null, 2),
        costUsd:
          typeof parsed.total_cost_usd === "number"
            ? parsed.total_cost_usd
            : null,
        isError: Boolean(parsed.is_error),
      },
    };
  }

  return {
    worker: "claude",
    model,
    effortInfo,
    res,
    meta: {
      sessionId: null,
      message: res.stdout.trim(),
    },
  };
}

async function executeClaudeResumeHeadless(args) {
  const prompt = args?.prompt;
  const sessionIdArg = args?.session_id;
  if (!prompt || typeof prompt !== "string") {
    return { error: "`prompt` is required and must be a non-empty string." };
  }
  if (!sessionIdArg || typeof sessionIdArg !== "string") {
    return { error: "`session_id` is required." };
  }

  const preViolation = enforceEnglishForClaude({
    prompt,
    appendSystemPrompt: args?.append_system_prompt,
    cwd: args?.cwd,
  });
  if (preViolation) {
    return { error: preViolation };
  }

  let cwd;
  try {
    cwd = validateCwd(args?.cwd);
  } catch (err) {
    return { error: err.message };
  }

  const resolvedCwdViolation = enforceEnglishForClaude({ cwd });
  if (resolvedCwdViolation) {
    return { error: resolvedCwdViolation };
  }

  const permissionMode = args?.permission_mode || "bypassPermissions";
  const timeoutMs = clampTimeoutMs(args?.timeout_seconds);
  const model =
    typeof args?.model === "string" && args.model.trim()
      ? args.model.trim()
      : null;
  const effortInfo = resolveClaudeEffort(args?.effort);

  const cliArgs = [
    "-p",
    "--resume",
    sessionIdArg.trim(),
    "--output-format",
    "json",
    "--permission-mode",
    permissionMode,
    "--append-system-prompt",
    ENGLISH_ONLY_SYSTEM_PROMPT,
  ];

  if (permissionMode === "bypassPermissions") {
    cliArgs.push("--dangerously-skip-permissions");
  }
  if (args?.safe_mode === true) {
    cliArgs.push("--safe-mode");
  }
  if (model) {
    cliArgs.push("--model", model);
  }
  if (effortInfo.effective) {
    cliArgs.push("--effort", effortInfo.effective);
  }

  const res = await runSubprocess(CLAUDE_BIN, cliArgs, {
    cwd,
    stdinText: prompt,
    timeoutMs,
    forceEnglishLocale: true,
  });

  const parsed = parseClaudeJson(res.stdout);
  if (parsed && typeof parsed === "object") {
    return {
      worker: "claude",
      model,
      effortInfo,
      res,
      meta: {
        sessionId: parsed.session_id || sessionIdArg,
        message:
          typeof parsed.result === "string"
            ? parsed.result
            : JSON.stringify(parsed, null, 2),
        costUsd:
          typeof parsed.total_cost_usd === "number"
            ? parsed.total_cost_usd
            : null,
        isError: Boolean(parsed.is_error),
      },
    };
  }

  return {
    worker: "claude",
    model,
    effortInfo,
    res,
    meta: {
      sessionId: sessionIdArg,
      message: res.stdout.trim(),
    },
  };
}

// ---------------------------------------------------------------------------
// Driver selection, telemetry wiring, and unified execute helpers
// ---------------------------------------------------------------------------

let interactiveDriverPromise = null;

async function shouldUseInteractiveDriver() {
  if (process.env.CLI_WORKERS_DRIVER === "headless") return false;
  if (!interactiveDriverPromise) {
    interactiveDriverPromise = checkTmuxHealth()
      .then((health) => health.ok === true)
      .catch(() => false);
  }
  return interactiveDriverPromise;
}

// Telemetry is best-effort and must never break a tool call.
function tel(fn) {
  try {
    return fn();
  } catch (err) {
    process.stderr.write(`[cli-workers] telemetry error: ${err?.message || err}\n`);
    return null;
  }
}

function compact(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && v !== null)
  );
}

function findSessionRecord(key) {
  if (!key) return null;
  return (
    tel(() =>
      readState().sessions.find(
        (s) => s.id === key || s.cliSessionId === key || s.tmuxSession === key
      )
    ) || null
  );
}

const USAGE_KEYS = [
  "inputTokens",
  "cachedInputTokens",
  "outputTokens",
  "reasoningTokens",
  "totalTokens",
];

// Codex reports session-cumulative token usage; Claude transcripts are parsed per turn.
function mergeSessionUsage(prev, turnUsage, costUsd, { cumulativeTokens, cumulativeCost }) {
  const next = { costUsd: 0, ...(prev || {}) };
  if (turnUsage) {
    for (const k of USAGE_KEYS) {
      next[k] = cumulativeTokens
        ? turnUsage[k] || 0
        : (Number(next[k]) || 0) + (turnUsage[k] || 0);
    }
  }
  if (typeof costUsd === "number") {
    next.costUsd = cumulativeCost ? costUsd : (Number(next.costUsd) || 0) + costUsd;
  }
  return next;
}

function prepareCodexArgs(args, { requireSession = false } = {}) {
  const prompt = args?.prompt;
  if (!prompt || typeof prompt !== "string") {
    return { error: "`prompt` is required and must be a non-empty string." };
  }
  let sessionId = null;
  if (requireSession) {
    if (!args?.session_id || typeof args.session_id !== "string" || !args.session_id.trim()) {
      return { error: '`session_id` is required (a session UUID or "last").' };
    }
    sessionId = args.session_id.trim();
    if (sessionId.toLowerCase() === "last") sessionId = "last";
  }
  let cwd;
  try {
    cwd = validateCwd(args?.cwd);
  } catch (err) {
    return { error: err.message };
  }
  const model =
    typeof args?.model === "string" && args.model.trim() ? args.model.trim() : null;
  return {
    prompt,
    cwd,
    sessionId,
    model,
    sandbox: args?.sandbox || "danger-full-access",
    timeoutMs: clampTimeoutMs(args?.timeout_seconds),
    effortInfo: resolveCodexEffort(args?.reasoning_effort || args?.effort, model),
    additionalDirs: Array.isArray(args?.additional_dirs)
      ? args.additional_dirs.filter((d) => typeof d === "string" && d.trim()).map((d) => d.trim())
      : [],
  };
}

function prepareClaudeArgs(args, { requireSession = false } = {}) {
  const prompt = args?.prompt;
  if (!prompt || typeof prompt !== "string") {
    return { error: "`prompt` is required and must be a non-empty string." };
  }
  let sessionId = null;
  if (requireSession) {
    if (!args?.session_id || typeof args.session_id !== "string" || !args.session_id.trim()) {
      return { error: "`session_id` is required." };
    }
    sessionId = args.session_id.trim();
  }
  const preViolation = enforceEnglishForClaude({
    prompt,
    appendSystemPrompt: args?.append_system_prompt,
    cwd: args?.cwd,
    allowedTools: args?.allowed_tools,
  });
  if (preViolation) return { error: preViolation };
  let cwd;
  try {
    cwd = validateCwd(args?.cwd);
  } catch (err) {
    return { error: err.message };
  }
  const resolvedCwdViolation = enforceEnglishForClaude({ cwd });
  if (resolvedCwdViolation) return { error: resolvedCwdViolation };
  const model =
    typeof args?.model === "string" && args.model.trim() ? args.model.trim() : null;
  return {
    prompt,
    cwd,
    sessionId,
    model,
    permissionMode: args?.permission_mode || "bypassPermissions",
    timeoutMs: clampTimeoutMs(args?.timeout_seconds),
    effortInfo: resolveClaudeEffort(args?.effort),
    safeMode: args?.safe_mode === true,
    allowedTools: Array.isArray(args?.allowed_tools)
      ? args.allowed_tools.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim())
      : [],
    appendSystemPrompt:
      typeof args?.append_system_prompt === "string" && args.append_system_prompt.trim()
        ? `${ENGLISH_ONLY_SYSTEM_PROMPT}\n${args.append_system_prompt.trim()}`
        : ENGLISH_ONLY_SYSTEM_PROMPT,
  };
}

// Runs one worker turn through the interactive tmux driver (or headless fallback)
// while recording turn/session/event telemetry.
async function runTurn({ worker, context, prep, sessionExtras = {}, interactive, headless }) {
  const ctx = {
    mode: context?.mode === "relay" ? "relay" : "tool",
    channel: context?.channel || null,
    toolName: context?.toolName || null,
    turnIndex: context?.turnIndex ?? null,
  };
  const useInteractive = await shouldUseInteractiveDriver();
  const driver = useInteractive ? "tmux-interactive" : "headless";
  const knownCliId = prep.sessionId && prep.sessionId !== "last" ? prep.sessionId : null;
  const lookupKey = ctx.channel ? `relay:${ctx.channel}` : knownCliId;
  const existing = findSessionRecord(lookupKey);
  const sessionKey = existing?.id || lookupKey || crypto.randomUUID();
  const prevTurnCount = Number(existing?.turnCount) || 0;
  const turnIndex = ctx.turnIndex ?? prevTurnCount + 1;
  const { prompt, cwd, model, effortInfo } = prep;
  const eventBase = { worker, mode: ctx.mode, sessionId: sessionKey };

  const turn =
    tel(() =>
      startTurn({
        sessionId: sessionKey,
        cliSessionId: knownCliId,
        worker,
        mode: ctx.mode,
        toolName: ctx.toolName,
        turnIndex,
        cwd,
        model,
        requestedEffort: effortInfo.requested,
        effectiveEffort: effortInfo.effective,
        effortClamped: effortInfo.clamped,
        driver,
        status: "starting",
        prompt,
      })
    ) || { id: null };
  tel(() =>
    upsertSession({
      ...sessionExtras,
      id: sessionKey,
      cliSessionId: knownCliId,
      worker,
      mode: ctx.mode,
      channel: ctx.channel,
      driver,
      tmuxSocket: useInteractive ? TMUX_SOCKET : null,
      cwd,
      model,
      effort: effortInfo.effective,
      effortClampedFrom: effortInfo.clamped ? effortInfo.requested : null,
      status: "starting",
      activeTurnId: turn.id,
      lastError: null,
    })
  );
  tel(() =>
    appendEvent({
      ...eventBase,
      type: "turn_started",
      turnId: turn.id,
      level: "info",
      summary: `${ctx.toolName || worker} turn ${turnIndex} started (${driver})`,
      detail: { cwd, model, effort: effortInfo.effective },
    })
  );

  const onProgress = (progress = {}) =>
    tel(() => {
      const status = progress.phase === "running" ? "running" : "starting";
      updateTurn(
        turn.id,
        compact({
          status,
          cliSessionId: progress.cliSessionId,
          tmuxSession: progress.tmuxSession,
          toolEvents: progress.toolEvents,
          usage: progress.usage,
          costUsd: progress.costUsd,
        })
      );
      upsertSession(
        compact({
          id: sessionKey,
          cliSessionId: progress.cliSessionId,
          tmuxSession: progress.tmuxSession,
          transcriptPath: progress.transcriptPath,
          status,
        })
      );
      if (progress.terminalSnapshot) {
        updateSessionSnapshot(sessionKey, progress.terminalSnapshot);
      }
    });

  const onSnapshot = (snapshot, tmuxSession) =>
    tel(() => {
      if (snapshot) updateSessionSnapshot(sessionKey, snapshot);
      upsertSession({ id: sessionKey, status: "closed" });
      appendEvent({
        ...eventBase,
        type: "pane_closed",
        tmuxSession: tmuxSession || null,
        level: "info",
        summary: `tmux pane ${tmuxSession || ""} closed`.trim(),
      });
    });

  let out;
  try {
    out = useInteractive ? await interactive({ onProgress, onSnapshot }) : await headless();
  } catch (err) {
    out = {
      worker,
      model,
      effortInfo,
      res: {
        code: 1,
        signal: null,
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
        stdout: "",
        stderr: "",
      },
      meta: { sessionId: knownCliId, message: "", isError: true },
    };
  }

  if (out?.error) {
    tel(() => finishTurn(turn.id, { status: "error", error: out.error, exitCode: null }));
    tel(() => upsertSession({ id: sessionKey, status: "error", activeTurnId: null, lastError: out.error }));
    tel(() =>
      appendEvent({ ...eventBase, type: "turn_failed", turnId: turn.id, level: "error", summary: out.error })
    );
    return out;
  }

  out.meta = { ...(out.meta || {}), driver: out.meta?.driver || driver };
  const { res, meta } = out;
  const failed =
    res.timedOut || Boolean(res.spawnError) || res.code !== 0 || Boolean(meta?.isError);
  const errorText = failed
    ? (res.stderr || "").trim().slice(-4000) ||
      res.spawnError ||
      (res.timedOut ? "Timed out" : "Execution failed")
    : null;
  const paneAlive =
    useInteractive && meta.tmuxSession ? await hasTmuxSession(meta.tmuxSession) : false;

  tel(() =>
    finishTurn(turn.id, {
      status: res.timedOut ? "timed_out" : failed ? "error" : "completed",
      cliSessionId: meta?.sessionId,
      tmuxSession: meta?.tmuxSession,
      response: meta?.message || "",
      error: errorText,
      exitCode: res.code,
      durationMs: meta?.durationMs,
      ttftMs: meta?.ttftMs ?? null,
      costUsd: meta?.costUsd ?? null,
      usage: meta?.usage,
      toolEvents: meta?.toolEvents,
    })
  );
  tel(() => {
    const current = findSessionRecord(sessionKey);
    const usage = mergeSessionUsage(current?.usage, meta?.usage, meta?.costUsd, {
      cumulativeTokens: worker === "codex",
      cumulativeCost: worker === "claude" && useInteractive,
    });
    upsertSession({
      ...compact({
        id: sessionKey,
        cliSessionId: meta?.sessionId,
        tmuxSession: meta?.tmuxSession,
        transcriptPath: meta?.transcriptPath,
        lastTerminalSnapshot: meta?.terminalSnapshot,
      }),
      turnCount: prevTurnCount + 1,
      activeTurnId: null,
      status: failed ? "error" : paneAlive ? "idle" : "closed",
      usage,
      lastError: errorText,
    });
  });
  tel(() =>
    appendEvent({
      ...eventBase,
      type: failed ? "turn_failed" : "turn_completed",
      turnId: turn.id,
      tmuxSession: meta?.tmuxSession || null,
      level: failed ? "error" : "info",
      summary: failed
        ? `${ctx.toolName || worker} turn ${turnIndex} failed: ${String(errorText).slice(0, 200)}`
        : `${ctx.toolName || worker} turn ${turnIndex} completed`,
      detail: { exitCode: res.code, durationMs: meta?.durationMs ?? null, cliSessionId: meta?.sessionId || null },
    })
  );
  return out;
}

async function executeCodexRun(args, context = {}) {
  const prep = prepareCodexArgs(args);
  if (prep.error) return prep;
  return runTurn({
    worker: "codex",
    context: { ...context, toolName: context.toolName || "codex_run" },
    prep,
    sessionExtras: { sandbox: prep.sandbox },
    interactive: (hooks) =>
      runCodexInteractive({
        prompt: prep.prompt,
        cwd: prep.cwd,
        sessionId: null,
        model: prep.model,
        sandbox: prep.sandbox,
        effortInfo: prep.effortInfo,
        additionalDirs: prep.additionalDirs,
        timeoutMs: prep.timeoutMs,
        ...hooks,
      }),
    headless: () => executeCodexRunHeadless(args),
  });
}

async function executeCodexResume(args, context = {}) {
  const prep = prepareCodexArgs(args, { requireSession: true });
  if (prep.error) return prep;
  return runTurn({
    worker: "codex",
    context: { ...context, toolName: context.toolName || "codex_resume" },
    prep,
    sessionExtras: { sandbox: prep.sandbox },
    interactive: (hooks) =>
      runCodexInteractive({
        prompt: prep.prompt,
        cwd: prep.cwd,
        sessionId: prep.sessionId,
        model: prep.model,
        sandbox: prep.sandbox,
        effortInfo: prep.effortInfo,
        additionalDirs: prep.additionalDirs,
        timeoutMs: prep.timeoutMs,
        ...hooks,
      }),
    headless: () => executeCodexResumeHeadless(args),
  });
}

function claudeInteractiveOptions(prep, hooks) {
  return {
    prompt: prep.prompt,
    cwd: prep.cwd,
    sessionId: prep.sessionId,
    model: prep.model,
    permissionMode: prep.permissionMode,
    effortInfo: prep.effortInfo,
    appendSystemPrompt: prep.appendSystemPrompt,
    allowedTools: prep.allowedTools,
    safeMode: prep.safeMode,
    timeoutMs: prep.timeoutMs,
    stateDir: getStateDir(),
    ...hooks,
  };
}

async function executeClaudeRun(args, context = {}) {
  const prep = prepareClaudeArgs(args);
  if (prep.error) return prep;
  return runTurn({
    worker: "claude",
    context: { ...context, toolName: context.toolName || "claude_run" },
    prep,
    sessionExtras: { permissionMode: prep.permissionMode, safeMode: prep.safeMode },
    interactive: (hooks) => runClaudeInteractive(claudeInteractiveOptions(prep, hooks)),
    headless: () => executeClaudeRunHeadless(args),
  });
}

async function executeClaudeResume(args, context = {}) {
  const prep = prepareClaudeArgs(args, { requireSession: true });
  if (prep.error) return prep;
  return runTurn({
    worker: "claude",
    context: { ...context, toolName: context.toolName || "claude_resume" },
    prep,
    sessionExtras: { permissionMode: prep.permissionMode, safeMode: prep.safeMode },
    interactive: (hooks) => runClaudeInteractive(claudeInteractiveOptions(prep, hooks)),
    headless: () => executeClaudeResumeHeadless(args),
  });
}

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

function toolContext(toolName) {
  return { mode: "tool", channel: null, toolName, turnIndex: null };
}

async function handleCodexRun(args) {
  const out = await executeCodexRun(args, toolContext("codex_run"));
  if (out.error) return toolError(out.error);
  return formatWorkerResult(out.worker, out.res, {
    ...out.meta,
    model: out.model,
    effortInfo: out.effortInfo,
  });
}

async function handleCodexResume(args) {
  const out = await executeCodexResume(args, toolContext("codex_resume"));
  if (out.error) return toolError(out.error);
  return formatWorkerResult(out.worker, out.res, {
    ...out.meta,
    model: out.model,
    effortInfo: out.effortInfo,
  });
}

async function handleClaudeRun(args) {
  const out = await executeClaudeRun(args, toolContext("claude_run"));
  if (out.error) return toolError(out.error);
  return formatWorkerResult(out.worker, out.res, {
    ...out.meta,
    model: out.model,
    effortInfo: out.effortInfo,
  });
}

async function handleClaudeResume(args) {
  const out = await executeClaudeResume(args, toolContext("claude_resume"));
  if (out.error) return toolError(out.error);
  return formatWorkerResult(out.worker, out.res, {
    ...out.meta,
    model: out.model,
    effortInfo: out.effortInfo,
  });
}

async function handleListModels() {
  const catalog = getAllConfiguredModels();
  const payload = {
    claude: {
      source: catalog.claude.source,
      defaultModel: catalog.claude.defaultModel,
      defaultAliasOrModel: catalog.claude.defaultAliasOrModel,
      models: catalog.claude.models,
    },
    codex: {
      source: catalog.codex.source,
      catalogFile: catalog.codex.catalogFile,
      defaultModel: catalog.codex.defaultModel,
      reviewModel: catalog.codex.reviewModel,
      defaultReasoningEffort: catalog.codex.defaultReasoningEffort,
      models: catalog.codex.models,
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

async function handleRelayConfigure(args) {
  const action = args?.action || "status";
  const channel =
    typeof args?.channel === "string" && args.channel.trim()
      ? args.channel.trim()
      : "default";

  if (action === "status") {
    const state = relayStates.get(channel) || null;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            state
              ? { mode: "relay", channel, ...state }
              : { mode: "tool", channel, active: false },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "stop") {
    relayStates.delete(channel);
    tel(() => syncRelayChannels(relayStates));
    tel(() =>
      appendEvent({
        type: "relay_stopped",
        mode: "tool",
        level: "info",
        summary: `Relay Mode stopped on channel "${channel}"`,
        detail: { channel },
      })
    );
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              mode: "tool",
              channel,
              active: false,
              message: "Exited Relay Mode and returned to Tool Mode.",
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "reset_session") {
    const state = relayStates.get(channel);
    if (!state) {
      return toolError(
        `Relay Mode is not active on channel "${channel}". Call relay_configure with action="start" first.`
      );
    }
    state.sessionId = null;
    state.turnCount = 0;
    state.tmuxSession = null;
    tel(() => syncRelayChannels(relayStates));
    tel(() =>
      appendEvent({
        type: "relay_session_reset",
        worker: state.worker,
        mode: "relay",
        level: "info",
        summary: `Relay session reset on channel "${channel}"`,
        detail: { channel, model: state.model },
      })
    );
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              mode: "relay",
              channel,
              ...state,
              message:
                "Cleared underlying CLI session_id; next relay_send will start a fresh session on the same pinned model.",
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "start") {
    if (!args?.model || typeof args.model !== "string") {
      const catalog = getAllConfiguredModels();
      return toolError(
        "`model` is required when action is \"start\". Available CLI models:\n\n" +
          formatCatalogSummary(catalog)
      );
    }

    const workerFilter =
      args?.worker === "claude" || args?.worker === "codex"
        ? args.worker
        : undefined;
    const resolved = resolveConfiguredModel(args.model, workerFilter);

    if (!resolved.ok) {
      if (resolved.reason === "ambiguous") {
        const list = resolved.matches
          .map((m) => `  - [${m.worker}] ${m.id} (${m.displayName})`)
          .join("\n");
        return toolError(
          `Model "${args.model}" matches multiple configured models:\n${list}\nPlease specify the exact model id or pass \`worker\`.`
        );
      }
      return toolError(
        `Model "${args.model}" is not in the local Codex/Claude CLI configuration.\n\n` +
          formatCatalogSummary(resolved.catalog)
      );
    }

    const picked = resolved.model;
    let validatedCwd = null;
    if (typeof args?.cwd === "string" && args.cwd.trim()) {
      if (picked.worker === "claude" && containsChinese(args.cwd)) {
        return toolError(
          "Rejected: Claude Code Relay Mode cannot use a `cwd` containing Chinese/CJK characters."
        );
      }
      try {
        validatedCwd = validateCwd(args.cwd);
      } catch (err) {
        return toolError(err.message);
      }
      if (picked.worker === "claude" && containsChinese(validatedCwd)) {
        return toolError(
          "Rejected: Claude Code Relay Mode cannot use a resolved `cwd` containing Chinese/CJK characters."
        );
      }
    }

    const explicitEffort =
      typeof args?.effort === "string" && args.effort.trim()
        ? args.effort.trim()
        : null;
    const pinnedEffortInfo = explicitEffort
      ? clampEffortToSupported(explicitEffort, picked.supportedReasoningLevels)
      : { effective: null, requested: null, clamped: false };

    const state = {
      active: true,
      worker: picked.worker,
      model: picked.id,
      displayName: picked.displayName,
      aliases: picked.aliases,
      supportedReasoningLevels: picked.supportedReasoningLevels || [],
      cwd: validatedCwd,
      sandbox: args?.sandbox || "danger-full-access",
      permission_mode: args?.permission_mode || "bypassPermissions",
      effortMode: explicitEffort ? "pinned" : "auto",
      effort: pinnedEffortInfo.effective,
      effortClampedFrom: pinnedEffortInfo.clamped
        ? pinnedEffortInfo.requested
        : null,
      safe_mode: args?.safe_mode === true,
      sessionId: null,
      tmuxSession: null,
      turnCount: 0,
      startedAt: new Date().toISOString(),
    };
    relayStates.set(channel, state);
    tel(() => syncRelayChannels(relayStates));
    tel(() =>
      appendEvent({
        type: "relay_started",
        worker: state.worker,
        mode: "relay",
        level: "info",
        summary: `Relay Mode started on channel "${channel}" with ${state.model}`,
        detail: { channel, model: state.model, effortMode: state.effortMode, effort: state.effort },
      })
    );

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              mode: "relay",
              channel,
              ...state,
              englishOnlyRequired: picked.worker === "claude",
            },
            null,
            2
          ),
        },
      ],
    };
  }

  return toolError(
    `Unknown action "${action}". Expected one of: start, status, reset_session, stop.`
  );
}

async function handleRelaySend(args) {
  const channel =
    typeof args?.channel === "string" && args.channel.trim()
      ? args.channel.trim()
      : "default";
  const state = relayStates.get(channel);
  if (!state || !state.active) {
    return toolError(
      `Relay Mode is not active on channel "${channel}". Call \`relay_configure\` with action="start" and a configured model first.`
    );
  }

  const message = args?.message;
  if (!message || typeof message !== "string") {
    return toolError("`message` is required and must be a non-empty string.");
  }

  const cwd =
    typeof args?.cwd === "string" && args.cwd.trim()
      ? args.cwd.trim()
      : state.cwd || os.homedir();

  const startFresh = args?.new_session === true || !state.sessionId;
  const timeoutSeconds = args?.timeout_seconds;

  // In pinned effort mode, always enforce state.effort; in auto mode (default),
  // use the per-turn difficulty-based effort passed by the caller (defaulting to "medium").
  const turnEffort =
    state.effortMode === "pinned"
      ? state.effort
      : typeof args?.effort === "string" && args.effort.trim()
      ? args.effort.trim()
      : "medium";

  const relayContext = {
    mode: "relay",
    channel,
    toolName: "relay_send",
    turnIndex: (state.turnCount || 0) + 1,
  };

  let out;
  if (state.worker === "claude") {
    if (startFresh) {
      out = await executeClaudeRun({
        prompt: message,
        cwd,
        model: state.model,
        permission_mode: state.permission_mode,
        effort: turnEffort || undefined,
        safe_mode: state.safe_mode,
        timeout_seconds: timeoutSeconds,
      }, relayContext);
    } else {
      out = await executeClaudeResume({
        session_id: state.sessionId,
        prompt: message,
        cwd,
        model: state.model,
        permission_mode: state.permission_mode,
        effort: turnEffort || undefined,
        safe_mode: state.safe_mode,
        timeout_seconds: timeoutSeconds,
      }, relayContext);
    }
  } else {
    if (startFresh) {
      out = await executeCodexRun({
        prompt: message,
        cwd,
        model: state.model,
        sandbox: state.sandbox,
        reasoning_effort: turnEffort || undefined,
        timeout_seconds: timeoutSeconds,
      }, relayContext);
    } else {
      out = await executeCodexResume({
        session_id: state.sessionId,
        prompt: message,
        cwd,
        model: state.model,
        sandbox: state.sandbox,
        reasoning_effort: turnEffort || undefined,
        timeout_seconds: timeoutSeconds,
      }, relayContext);
    }
  }

  if (out.error) return toolError(out.error);

  // Persist returned session_id & default cwd for seamless multi-turn relay
  if (out.meta?.sessionId) {
    state.sessionId = out.meta.sessionId;
  }
  if (!state.cwd) {
    state.cwd = path.resolve(cwd);
  }
  state.turnCount += 1;
  state.tmuxSession = out.meta?.tmuxSession || state.tmuxSession || null;
  tel(() => syncRelayChannels(relayStates));

  return formatWorkerResult(out.worker, out.res, {
    ...out.meta,
    model: state.model,
    effortInfo: out.effortInfo,
    relayMode: true,
    turnCount: state.turnCount,
  });
}

async function handleHealth() {
  const [codex, claude] = await Promise.all([
    runSubprocess(CODEX_BIN, ["--version"], {
      cwd: os.homedir(),
      timeoutMs: 10000,
    }),
    runSubprocess(CLAUDE_BIN, ["--version"], {
      cwd: os.homedir(),
      timeoutMs: 10000,
    }),
  ]);
  const catalog = getAllConfiguredModels();
  const tmux = await checkTmuxHealth();
  const driver = (await shouldUseInteractiveDriver()) ? "tmux-interactive" : "headless";

  const status = {
    driver,
    tmux,
    stateDir: getStateDir(),
    codex: {
      bin: CODEX_BIN,
      ok: codex.code === 0 && !codex.spawnError,
      version: codex.stdout.trim() || null,
      defaultModel: catalog.codex.defaultModel,
      configuredModelCount: catalog.codex.models.length,
      error:
        codex.spawnError || (codex.code !== 0 ? codex.stderr.trim() : null),
    },
    claude: {
      bin: CLAUDE_BIN,
      ok: claude.code === 0 && !claude.spawnError,
      version: claude.stdout.trim() || null,
      defaultModel: catalog.claude.defaultModel,
      configuredModelCount: catalog.claude.models.length,
      englishOnlyGuard: true,
      error:
        claude.spawnError || (claude.code !== 0 ? claude.stderr.trim() : null),
    },
  };

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(status, null, 2),
      },
    ],
  };
}

function formatWorkerResult(
  worker,
  res,
  {
    sessionId,
    message,
    costUsd,
    isError,
    model,
    effortInfo,
    relayMode,
    turnCount,
    driver,
    tmuxSession,
  }
) {
  const failed =
    res.timedOut ||
    Boolean(res.spawnError) ||
    res.code !== 0 ||
    Boolean(isError);

  const headerLines = [`worker: ${worker}`];
  if (relayMode) headerLines.push(`mode: relay (turn ${turnCount})`);
  if (model) headerLines.push(`model: ${model}`);
  if (effortInfo?.effective) {
    headerLines.push(
      effortInfo.clamped
        ? `effort: ${effortInfo.effective} (clamped from ${effortInfo.requested})`
        : `effort: ${effortInfo.effective}`
    );
  }
  headerLines.push(`exit_code: ${res.code}`);
  if (sessionId) headerLines.push(`session_id: ${sessionId}`);
  headerLines.push(`driver: ${driver || "headless"}`);
  if (tmuxSession) headerLines.push(`tmux_session: ${tmuxSession}`);
  if (typeof costUsd === "number") {
    headerLines.push(`cost_usd: ${costUsd.toFixed(6)}`);
  }
  if (res.timedOut) headerLines.push("status: timed_out");
  if (res.spawnError) headerLines.push(`spawn_error: ${res.spawnError}`);

  const bodyParts = [headerLines.join("\n")];
  if (message) {
    bodyParts.push("--- output ---\n" + message);
  }
  if (failed && res.stderr && res.stderr.trim()) {
    const stderrTail = res.stderr.trim().slice(-4000);
    bodyParts.push("--- stderr ---\n" + stderrTail);
  }

  return {
    isError: failed,
    content: [
      {
        type: "text",
        text: bodyParts.join("\n\n"),
      },
    ],
  };
}

function toolError(message) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

const TOOLS = [
  {
    name: "workers_health",
    description:
      "Check whether local Codex CLI, Claude Code CLI, and tmux are installed and executable, plus the active driver (tmux-interactive or headless), the telemetry state directory, and summary counts of configured models.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "workers_list_models",
    description:
      "Read the live model catalogs directly from local Codex CLI (`~/.codex/config.toml` & catalog JSON) and Claude Code CLI (`~/.claude/settings.json`). Always call this to check available models rather than guessing.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "relay_configure",
    description:
      "Configure Relay Mode where all subsequent turns are strictly forwarded to a user-selected CLI model validated against local CLI configs. Actions: `start` (pin a model), `status`, `reset_session` (keep model, start fresh CLI session), `stop` (return to Tool Mode).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "status", "reset_session", "stop"],
          description: "Action to perform on Relay Mode state.",
        },
        model: {
          type: "string",
          description:
            'Model name or alias from local CLI configs (required for action="start"), e.g. "opus 5.5", "claude-opus-5-5", "gpt-6.2-astra". Validated strictly against CLI config.',
        },
        worker: {
          type: "string",
          enum: ["claude", "codex"],
          description:
            "Optional worker disambiguator; auto-detected from CLI configs if omitted.",
        },
        cwd: {
          type: "string",
          description:
            "Optional default absolute working directory for relay turns (must not contain Chinese characters if worker is claude).",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          default: "danger-full-access",
          description:
            'Sandbox mode when pinned worker is codex. Defaults to "danger-full-access" (bypasses all approvals and sandbox).',
        },
        permission_mode: {
          type: "string",
          enum: [
            "acceptEdits",
            "auto",
            "plan",
            "dontAsk",
            "bypassPermissions",
          ],
          default: "bypassPermissions",
          description:
            'Permission mode when pinned worker is claude. Defaults to "bypassPermissions" (never prompts for approval).',
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Optional fixed reasoning effort level for the session. Omit to leave effort in `auto` mode (dynamically selected per turn based on task difficulty).",
        },
        safe_mode: {
          type: "boolean",
          default: false,
          description:
            "Pass --safe-mode when pinned worker is claude to skip local CLAUDE.md/skills/hooks.",
        },
        channel: {
          type: "string",
          default: "default",
          description: "Optional relay channel key.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "relay_send",
    description:
      "Send a turn in active Relay Mode strictly to the pinned CLI model (auto-resuming its CLI session). If the pinned worker is Claude, `message` MUST be strictly in English (no Chinese/CJK characters).",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description:
            "Message to forward to the pinned model. MUST BE ENGLISH ONLY if the pinned model belongs to Claude Code.",
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory override (falls back to the cwd configured in relay_configure, or home dir).",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Per-turn reasoning effort selected based on task difficulty (used when Relay Mode is in default `auto` effort mode; automatically clamped to the model's supported range).",
        },
        new_session: {
          type: "boolean",
          default: false,
          description:
            "Start a fresh CLI session while keeping the same pinned model.",
        },
        channel: {
          type: "string",
          default: "default",
          description: "Optional relay channel key.",
        },
        timeout_seconds: {
          type: "number",
          default: 600,
          description: "Maximum execution time in seconds (10-3600).",
        },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_run",
    description:
      "Tool Mode: Delegate a coding, debugging, refactoring, or review task to local Codex CLI. Runs the interactive Codex TUI in a managed tmux pane (falls back to headless `codex exec` when tmux is unavailable or CLI_WORKERS_DRIVER=headless). Returns the final message and a `session_id` that can be resumed.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Detailed task instructions for Codex CLI.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the target working directory.",
        },
        model: {
          type: "string",
          description: "Optional model override from Codex CLI config.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          default: "danger-full-access",
          description:
            'Sandbox policy for Codex shell execution. Defaults to "danger-full-access" (bypasses all approvals and sandbox).',
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Reasoning effort level chosen based on task difficulty (auto-clamped to the target Codex model's supported levels).",
        },
        skip_git_repo_check: {
          type: "boolean",
          default: true,
          description: "Allow running Codex outside a Git repository.",
        },
        additional_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra writable directories.",
        },
        timeout_seconds: {
          type: "number",
          default: 600,
          description: "Maximum execution time in seconds (10-3600).",
        },
      },
      required: ["prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_resume",
    description:
      "Tool Mode: Resume a previous Codex CLI session by `session_id` (or `\"last\"`) to send follow-up instructions. Reuses the live tmux pane when the session is still open.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: 'Session ID returned by `codex_run`, or `"last"`.',
        },
        prompt: {
          type: "string",
          description: "Follow-up task instructions.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the target working directory.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          default: "danger-full-access",
          description:
            'Defaults to "danger-full-access" (bypasses all approvals and sandbox).',
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Reasoning effort level chosen based on task difficulty (auto-clamped to the target Codex model's supported levels).",
        },
        skip_git_repo_check: {
          type: "boolean",
          default: true,
        },
        timeout_seconds: {
          type: "number",
          default: 600,
        },
      },
      required: ["session_id", "prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "claude_run",
    description:
      "Tool Mode: Delegate a coding, refactoring, debugging, or review task to local Claude Code CLI. Runs the interactive Claude Code TUI in a managed tmux pane (falls back to headless `claude -p` when tmux is unavailable or CLI_WORKERS_DRIVER=headless). STRICT REQUIREMENT: `prompt`, `append_system_prompt`, `cwd`, and `allowed_tools` MUST be in English only — NEVER include Chinese/CJK characters.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "Detailed task instructions for Claude Code. MUST BE ENGLISH ONLY (no Chinese characters).",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the target working directory.",
        },
        model: {
          type: "string",
          description:
            "Optional model alias or full name from Claude CLI config (e.g. opus, claude-opus-5-5).",
        },
        permission_mode: {
          type: "string",
          enum: [
            "acceptEdits",
            "auto",
            "plan",
            "dontAsk",
            "bypassPermissions",
          ],
          default: "bypassPermissions",
          description:
            'Permission mode for Claude Code. Defaults to "bypassPermissions" (never prompts for approval).',
        },
        allowed_tools: {
          type: "array",
          items: { type: "string" },
          description:
            'Optional allowed tools list, e.g. ["Bash(npm test)", "Edit", "Read"].',
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description:
            "Reasoning effort level chosen based on task difficulty.",
        },
        append_system_prompt: {
          type: "string",
          description:
            "Optional extra system instructions. MUST BE ENGLISH ONLY (no Chinese characters).",
        },
        safe_mode: {
          type: "boolean",
          default: false,
          description:
            "Pass --safe-mode to skip loading local CLAUDE.md, custom skills, hooks, and MCP configs.",
        },
        timeout_seconds: {
          type: "number",
          default: 600,
          description: "Maximum execution time in seconds (10-3600).",
        },
      },
      required: ["prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "claude_resume",
    description:
      "Tool Mode: Resume a previous Claude Code CLI session by `session_id` (reuses the live tmux pane when still open). STRICT REQUIREMENT: `prompt` and `cwd` MUST be in English only — NEVER include Chinese/CJK characters.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session ID returned by `claude_run`.",
        },
        prompt: {
          type: "string",
          description:
            "Follow-up instructions for Claude Code. MUST BE ENGLISH ONLY (no Chinese characters).",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the target working directory.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          default: "danger-full-access",
          description:
            'Defaults to "danger-full-access" (bypasses all approvals and sandbox).',
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Reasoning effort level chosen based on task difficulty (auto-clamped to the target Codex model's supported levels).",
        },
        permission_mode: {
          type: "string",
          enum: [
            "acceptEdits",
            "auto",
            "plan",
            "dontAsk",
            "bypassPermissions",
          ],
          default: "bypassPermissions",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description:
            "Reasoning effort level chosen based on task difficulty.",
        },
        safe_mode: {
          type: "boolean",
          default: false,
          description:
            "Pass --safe-mode to skip loading local CLAUDE.md, custom skills, hooks, and MCP configs.",
        },
        timeout_seconds: {
          type: "number",
          default: 600,
        },
      },
      required: ["session_id", "prompt", "cwd"],
      additionalProperties: false,
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion =
          typeof params?.protocolVersion === "string"
            ? params.protocolVersion
            : "2024-11-05";
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments || {};
        let result;
        switch (name) {
          case "workers_health":
            result = await handleHealth();
            break;
          case "workers_list_models":
            result = await handleListModels();
            break;
          case "relay_configure":
            result = await handleRelayConfigure(args);
            break;
          case "relay_send":
            result = await handleRelaySend(args);
            break;
          case "codex_run":
            result = await handleCodexRun(args);
            break;
          case "codex_resume":
            result = await handleCodexResume(args);
            break;
          case "claude_run":
            result = await handleClaudeRun(args);
            break;
          case "claude_resume":
            result = await handleClaudeResume(args);
            break;
          default:
            sendError(id, -32601, `Unknown tool: ${name}`);
            return;
        }
        sendResult(id, result);
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        return;
      }
    }
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  terminal: false,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[cli-workers] Invalid JSON: ${err.message}\n`);
    return;
  }
  handleRequest(msg).catch((err) => {
    process.stderr.write(`[cli-workers] Unhandled error: ${err}\n`);
  });
});
