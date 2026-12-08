#!/usr/bin/env node
// Antigravity CLI Workers 插件跨机器自动安装与状态检查脚本（零外部依赖，纯 Node.js ESM）
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_SRC = path.join(REPO_ROOT, "plugin");
const DEFAULT_TARGET_DIR = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  "cli-workers"
);
const DEFAULT_STATE_DIR = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "sidecar_data",
  "cli-workers"
);

const USAGE = `Antigravity CLI Workers 插件安装器 (v2.0.0)

用法:
  node scripts/install.mjs --install [选项]      安装或覆盖更新插件到 Antigravity 插件目录
  node scripts/install.mjs --upgrade [选项]      同 --install，保留遥测历史数据并升级插件代码
  node scripts/install.mjs --status  [--json]    检查当前安装状态与本机 CLI/tmux 环境
  node scripts/install.mjs --uninstall [--purge-data] 卸载插件（默认保留遥测历史）

可选参数:
  --target-dir <dir>    自定义插件安装目录（默认: ~/.gemini/config/plugins/cli-workers）
  --node-bin <path>     指定 node 可执行文件路径（默认自动探测当前 node）
  --codex-bin <path>    指定 codex 可执行文件路径（默认自动探测）
  --claude-bin <path>   指定 claude 可执行文件路径（默认自动探测）
  --tmux-bin <path>     指定 tmux 可执行文件路径（默认自动探测）
  --dry-run             仅打印将要执行的操作，不写入磁盘
  --json                以 JSON 格式输出状态/安装结果（便于 Agent 解析）
  --help, -h            显示此帮助信息
`;

function parseArgs(argv) {
  const opts = {
    action: null,
    targetDir: DEFAULT_TARGET_DIR,
    nodeBin: null,
    codexBin: null,
    claudeBin: null,
    tmuxBin: null,
    dryRun: false,
    purgeData: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数缺少取值: ${a}`);
      return argv[++i];
    };
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--install") opts.action = "install";
    else if (a === "--upgrade") opts.action = "upgrade";
    else if (a === "--status") opts.action = "status";
    else if (a === "--uninstall") opts.action = "uninstall";
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--purge-data") opts.purgeData = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--target-dir") opts.targetDir = path.resolve(next());
    else if (a.startsWith("--target-dir=")) opts.targetDir = path.resolve(a.slice(13));
    else if (a === "--node-bin") opts.nodeBin = next();
    else if (a.startsWith("--node-bin=")) opts.nodeBin = a.slice(11);
    else if (a === "--codex-bin") opts.codexBin = next();
    else if (a.startsWith("--codex-bin=")) opts.codexBin = a.slice(12);
    else if (a === "--claude-bin") opts.claudeBin = next();
    else if (a.startsWith("--claude-bin=")) opts.claudeBin = a.slice(13);
    else if (a === "--tmux-bin") opts.tmuxBin = next();
    else if (a.startsWith("--tmux-bin=")) opts.tmuxBin = a.slice(11);
    else throw new Error(`未知参数: ${a}`);
  }

  if (!opts.action && !opts.help) {
    opts.action = "install";
  }
  return opts;
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function searchBinary(name, explicitPath, envVar) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (envVar && process.env[envVar]) candidates.push(process.env[envVar]);

  const home = os.homedir();
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const commonDirs = [
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".volta", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".bun", "bin"),
    "/usr/bin",
    "/bin",
  ];
  const seenDirs = new Set();
  for (const dir of [...pathDirs, ...commonDirs]) {
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    candidates.push(path.join(dir, name));
  }
  if (name === "node" && process.execPath) candidates.push(process.execPath);

  for (const cand of candidates) {
    if (!cand) continue;
    if (path.isAbsolute(cand) && isExecutableFile(cand)) {
      return { found: true, path: cand };
    }
  }
  return { found: false, path: explicitPath || name };
}

function probeVersion(binPath, args) {
  try {
    const out = execFileSync(binPath, args, {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

function detectEnvironment(opts) {
  const node = searchBinary("node", opts.nodeBin, "NODE_BIN");
  const codex = searchBinary("codex", opts.codexBin, "CODEX_BIN");
  const claude = searchBinary("claude", opts.claudeBin, "CLAUDE_BIN");
  const tmux = searchBinary("tmux", opts.tmuxBin, "TMUX_BIN");

  return {
    platform: process.platform,
    arch: process.arch,
    node: { ...node, version: node.found ? probeVersion(node.path, ["-v"]) : process.version },
    codex: { ...codex, version: codex.found ? probeVersion(codex.path, ["--version"]) : null },
    claude: { ...claude, version: claude.found ? probeVersion(claude.path, ["--version"]) : null },
    tmux: { ...tmux, version: tmux.found ? probeVersion(tmux.path, ["-V"]) : null },
  };
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" || entry.name === "mcp_config.template.json") continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function buildMcpConfig(targetDir, envInfo) {
  const serverEntry = path.join(targetDir, "server", "index.mjs");
  return {
    mcpServers: {
      "cli-workers": {
        command: envInfo.node.path,
        args: [serverEntry],
        env: {
          CODEX_BIN: envInfo.codex.path,
          CLAUDE_BIN: envInfo.claude.path,
          TMUX_BIN: envInfo.tmux.path,
        },
      },
    },
  };
}

function runStatus(opts) {
  const envInfo = detectEnvironment(opts);
  const srcManifest = readJsonSafe(path.join(PLUGIN_SRC, "plugin.json"));
  const installedManifest = readJsonSafe(path.join(opts.targetDir, "plugin.json"));
  const installedMcp = readJsonSafe(path.join(opts.targetDir, "mcp_config.json"));
  const installedSidecar = readJsonSafe(
    path.join(opts.targetDir, "sidecars", "cli_monitor", "sidecar.json")
  );
  const serverExists = fs.existsSync(path.join(opts.targetDir, "server", "index.mjs"));
  const sidecarMainExists = fs.existsSync(
    path.join(opts.targetDir, "sidecars", "cli_monitor", "main.mjs")
  );

  const report = {
    ok: Boolean(installedManifest && installedMcp && installedSidecar && serverExists && sidecarMainExists),
    installed: Boolean(installedManifest),
    targetDir: opts.targetDir,
    stateDir: DEFAULT_STATE_DIR,
    sourceVersion: srcManifest?.version || null,
    installedVersion: installedManifest?.version || null,
    files: {
      pluginJson: Boolean(installedManifest),
      mcpConfigJson: Boolean(installedMcp),
      sidecarJson: Boolean(installedSidecar),
      serverIndex: serverExists,
      sidecarMain: sidecarMainExists,
    },
    mcpConfig: installedMcp?.mcpServers?.["cli-workers"] || null,
    environment: envInfo,
    warnings: [],
  };

  if (!envInfo.tmux.found) {
    report.warnings.push(
      "未检测到 tmux：插件将自动降级为无头模式（codex exec / claude -p）。如需在监控面板中直接观看官方交互式 CLI 界面，请先安装 tmux（macOS: brew install tmux；Ubuntu/Debian: sudo apt install tmux）。"
    );
  }
  if (!envInfo.codex.found && !envInfo.claude.found) {
    report.warnings.push(
      "未检测到 codex 或 claude CLI：请至少安装并登录其中一个本地 CLI。"
    );
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  console.log("=== CLI Workers 插件状态 ===");
  console.log(`安装状态: ${report.ok ? "已安装且完整" : report.installed ? "部分缺失" : "未安装"}`);
  console.log(`安装目录: ${report.targetDir}`);
  console.log(`已装版本: ${report.installedVersion || "-"} (仓库版本: ${report.sourceVersion || "-"})`);
  console.log(`遥测目录: ${report.stateDir}`);
  console.log("\n本机环境探测:");
  console.log(`  node  : ${envInfo.node.found ? `${envInfo.node.path} (${envInfo.node.version || "ok"})` : "未找到"}`);
  console.log(`  tmux  : ${envInfo.tmux.found ? `${envInfo.tmux.path} (${envInfo.tmux.version || "ok"})` : "未找到（将自动降级无头模式）"}`);
  console.log(`  codex : ${envInfo.codex.found ? `${envInfo.codex.path} (${envInfo.codex.version || "ok"})` : "未找到"}`);
  console.log(`  claude: ${envInfo.claude.found ? `${envInfo.claude.path} (${envInfo.claude.version || "ok"})` : "未找到"}`);
  if (report.warnings.length) {
    console.log("\n提示:");
    for (const w of report.warnings) console.log(`  - ${w}`);
  }
}

function runInstall(opts) {
  const majorNode = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(majorNode) || majorNode < 18) {
    throw new Error(`需要 Node.js >= 18.0.0，当前版本为 ${process.versions.node}`);
  }
  if (!fs.existsSync(path.join(PLUGIN_SRC, "plugin.json"))) {
    throw new Error(`未找到插件源目录: ${PLUGIN_SRC}`);
  }

  const envInfo = detectEnvironment(opts);
  const mcpConfig = buildMcpConfig(opts.targetDir, envInfo);
  const manifest = readJsonSafe(path.join(PLUGIN_SRC, "plugin.json"));

  if (!opts.dryRun) {
    copyDirRecursive(PLUGIN_SRC, opts.targetDir);
    const mcpPath = path.join(opts.targetDir, "mcp_config.json");
    fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + "\n", "utf8");

    if (process.platform !== "win32") {
      for (const rel of ["server/index.mjs", "sidecars/cli_monitor/main.mjs"]) {
        const full = path.join(opts.targetDir, rel);
        if (fs.existsSync(full)) fs.chmodSync(full, 0o755);
      }
    }
  }

  const result = {
    ok: true,
    action: opts.action,
    dryRun: opts.dryRun,
    version: manifest?.version || "2.0.0",
    targetDir: opts.targetDir,
    mcpConfigPath: path.join(opts.targetDir, "mcp_config.json"),
    driverMode: envInfo.tmux.found ? "tmux-interactive" : "headless-fallback",
    environment: envInfo,
    nextSteps: [
      "在 Antigravity 中打开 Customizations -> Plugins（或点击 customization://cli-workers），启用「CLI Workers 监控台」插件（如已安装旧版请先关闭再重新开启以热重载）。",
      "确认开启插件下的「CLI Workers 监控台」Sidecar。",
      "点击 Antigravity 左上角侧边栏 Plugins > CLI Workers 监控台（或右侧边栏 + 菜单），即可查看全中文监控与实时官方 CLI 界面。",
    ],
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  console.log(opts.dryRun ? "=== Dry-Run 预览（未写入磁盘）===" : `=== CLI Workers v${result.version} 安装成功 ===`);
  console.log(`安装目录: ${result.targetDir}`);
  console.log(`驱动模式: ${result.driverMode}`);
  console.log(`Node    : ${envInfo.node.path} (${envInfo.node.version || "ok"})`);
  console.log(`tmux    : ${envInfo.tmux.found ? `${envInfo.tmux.path} (${envInfo.tmux.version})` : "未找到（已自动降级无头模式，建议 brew install tmux）"}`);
  console.log(`Codex   : ${envInfo.codex.found ? `${envInfo.codex.path} (${envInfo.codex.version})` : "未找到（可稍后安装）"}`);
  console.log(`Claude  : ${envInfo.claude.found ? `${envInfo.claude.path} (${envInfo.claude.version})` : "未找到（可稍后安装）"}`);
  console.log("\n接下来请在 Antigravity App 中完成启用（无需强杀进程）：");
  result.nextSteps.forEach((s, idx) => console.log(`  ${idx + 1}. ${s}`));
}

function runUninstall(opts) {
  const existed = fs.existsSync(opts.targetDir);
  if (!opts.dryRun && existed) {
    fs.rmSync(opts.targetDir, { recursive: true, force: true });
  }
  const purged = Boolean(opts.purgeData && fs.existsSync(DEFAULT_STATE_DIR));
  if (!opts.dryRun && purged) {
    fs.rmSync(DEFAULT_STATE_DIR, { recursive: true, force: true });
  }
  const result = {
    ok: true,
    action: "uninstall",
    dryRun: opts.dryRun,
    removedPluginDir: existed ? opts.targetDir : null,
    purgedStateDir: purged ? DEFAULT_STATE_DIR : null,
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
  console.log(existed ? `已卸载插件目录: ${opts.targetDir}` : `插件目录不存在: ${opts.targetDir}`);
  if (purged) console.log(`已清理遥测数据目录: ${DEFAULT_STATE_DIR}`);
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (opts.action === "status") runStatus(opts);
  else if (opts.action === "uninstall") runUninstall(opts);
  else runInstall(opts);
} catch (err) {
  process.stderr.write(`[install] 错误: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
