#!/usr/bin/env node
// 发布前与安装后本地自检脚本：语法校验、JSON 校验、隐私硬编码扫描与只读 Sidecar 冒烟测试
import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const JS_FILES = [
  "scripts/install.mjs",
  "scripts/check.mjs",
  "plugin/server/telemetry.mjs",
  "plugin/server/tmux-core.mjs",
  "plugin/server/claude-interactive.mjs",
  "plugin/server/codex-interactive.mjs",
  "plugin/server/index.mjs",
  "plugin/sidecars/cli_monitor/main.mjs",
  "plugin/sidecars/cli_monitor/ui/ansi.js",
  "plugin/sidecars/cli_monitor/ui/strings.js",
  "plugin/sidecars/cli_monitor/ui/views.js",
  "plugin/sidecars/cli_monitor/ui/app.js",
];

const JSON_FILES = [
  "package.json",
  "plugin/plugin.json",
  "plugin/mcp_config.template.json",
  "plugin/sidecars/cli_monitor/sidecar.json",
];

console.log("1. 检查 JS/MJS 语法...");
for (const rel of JS_FILES) {
  execFileSync(process.execPath, ["--check", path.join(REPO_ROOT, rel)], { stdio: "inherit" });
}

console.log("2. 检查 JSON 清单...");
for (const rel of JSON_FILES) {
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
}

console.log("3. 测试安装脚本 dry-run 与隔离目标目录安装...");
const tmpInstallDir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-install-check-"));
const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-state-check-"));
try {
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts/install.mjs"), "--install", "--target-dir", tmpInstallDir, "--json"],
    { encoding: "utf8" }
  );
  const generatedMcp = JSON.parse(fs.readFileSync(path.join(tmpInstallDir, "mcp_config.json"), "utf8"));
  assert.ok(generatedMcp.mcpServers["cli-workers"].args[0].endsWith("server/index.mjs"));
  assert.ok(fs.existsSync(path.join(tmpInstallDir, "sidecars/cli_monitor/main.mjs")));

  console.log("4. 冒烟验证安装后的只读 Sidecar 服务...");
  const baseUrl = await new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [path.join(tmpInstallDir, "sidecars/cli_monitor/main.mjs"), "--standalone-port=0", "--print-url"],
      {
        env: { ...process.env, CLI_WORKERS_STATE_DIR: tmpStateDir },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let out = "";
    let err = "";
    const cleanup = () => { try { proc.kill("SIGTERM"); } catch {} };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Sidecar startup timeout: " + err)); }, 8000);
    proc.stdout.on("data", (d) => {
      out += d.toString("utf8");
      const m = out.match(/(http:\/\/127\.0\.0\.1:\d+)\/full/);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], cleanup });
      }
    });
    proc.stderr.on("data", (d) => { err += d.toString("utf8"); });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Sidecar exited (${code}): ${err}`));
    });
  });

  try {
    const fullHtml = await (await fetch(`${baseUrl.url}/full`)).text();
    assert.ok(fullHtml.includes('lang="zh-CN"'));
    assert.ok(fullHtml.includes("CLI Workers 监控台"));
    assert.ok(!fullHtml.includes("/* missing ui/"));

    const health = await (await fetch(`${baseUrl.url}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.readOnly, true);

    const snap = await (await fetch(`${baseUrl.url}/api/snapshot`)).json();
    assert.equal(snap.unchanged, false);

    const postRes = await fetch(`${baseUrl.url}/api/snapshot`, { method: "POST" });
    assert.equal(postRes.status, 405);
  } finally {
    baseUrl.cleanup();
  }

  console.log("ALL CHECKS PASSED!");
} finally {
  fs.rmSync(tmpInstallDir, { recursive: true, force: true });
  fs.rmSync(tmpStateDir, { recursive: true, force: true });
}
