/* CLI Workers 监控台视图渲染模块：纯 HTML 字符串渲染，无外部依赖 */
(function () {
  "use strict";

  var T = function (key, vars) { return typeof window.cliT === "function" ? window.cliT(key, vars) : key; };
  var esc = function (s) { return window.CliAnsi.escapeHtml(s == null ? "" : String(s)); };
  var num = function () { for (var i = 0; i < arguments.length; i++) { var v = arguments[i], n = Number(v); if (v != null && v !== "" && isFinite(n)) return n; } return 0; };
  var STATUS_MAP = { pending: "starting", in_progress: "running", live: "running", failed: "error", cancelled: "error", timeout: "timed_out", done: "completed", success: "completed", ok: "completed" };
  var KNOWN = ["starting", "ready", "running", "idle", "completed", "error", "timed_out", "closed", "unknown"];

  var fmt = {
    tokens: function (n) {
      n = num(n);
      if (n < 1000) return String(Math.round(n));
      if (n < 1e6) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
      return (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
    },
    duration: function (ms) {
      if (ms == null || ms === "" || !isFinite(Number(ms)) || Number(ms) <= 0) return "-";
      ms = Number(ms);
      if (ms < 1000) return Math.round(ms) + "ms";
      if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
      return Math.floor(ms / 60000) + "m " + Math.floor((ms % 60000) / 1000) + "s";
    },
    cost: function (usd) { return usd == null || usd === "" || !isFinite(Number(usd)) ? "-" : "$" + Number(usd).toFixed(4); },
    relTime: function (iso) {
      var t = iso ? new Date(iso).getTime() : NaN;
      if (!isFinite(t)) return T("common.none");
      var s = Math.max(0, Math.floor((Date.now() - t) / 1000));
      if (s < 5) return T("time.justNow");
      if (s < 60) return T("time.secAgo", { n: s });
      if (s < 3600) return T("time.minAgo", { n: Math.floor(s / 60) });
      return T("time.hrAgo", { n: Math.floor(s / 3600) });
    },
    clockTime: function (iso) {
      var d = iso ? new Date(iso) : null;
      if (!d || !isFinite(d.getTime())) return "--:--:--";
      var p = function (x) { return String(x).padStart(2, "0"); };
      return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
    },
    basename: function (p) {
      if (!p) return "";
      var parts = String(p).replace(/[\\/]+$/, "").split(/[\\/]/);
      return parts[parts.length - 1] || String(p);
    },
    workerKind: function (w) { w = String(w || ""); return w.indexOf("claude") >= 0 ? "claude" : w.indexOf("codex") >= 0 ? "codex" : ""; },
    workerClass: function (w) { var k = fmt.workerKind(w); return k ? "worker-" + k : ""; },
    workerLabel: function (w) { var k = fmt.workerKind(w); return k ? T("workers." + k) : String(w || T("common.none")); },
    normStatus: function (st) { st = String(st || "unknown").toLowerCase(); st = STATUS_MAP[st] || st; return KNOWN.indexOf(st) >= 0 ? st : "unknown"; },
    statusLabel: function (st) { return T("statuses." + fmt.normStatus(st)); },
    sessionKey: function (s) { return s ? s.tmuxSession || s.cliSessionId || s.id : ""; },
    sessionTime: function (s) { return (s && (s.lastActivityAt || s.updatedAt || s.lastActiveAt || s.endedAt || s.startedAt || s.createdAt)) || null; },
    turnTime: function (t) { return (t && (t.startedAt || t.createdAt || t.timestamp || t.completedAt)) || null; },
    turnTokens: function (t) { var u = (t && t.usage) || {}; return num(u.totalTokens, u.total_tokens) || num(u.inputTokens, u.input_tokens) + num(u.outputTokens, u.output_tokens); },
    turnCost: function (t) { var u = (t && t.usage) || {}; var v = [t && t.costUsd, t && t.totalCostUsd, u.costUsd, t && t.total_cost_usd].filter(function (x) { return x != null; })[0]; return v == null ? null : Number(v); },
    turnNum: function (t, i) { return t.turnIndex != null ? t.turnIndex : t.turnNumber != null ? t.turnNumber : i != null ? i : String(t.id || "").slice(0, 6); },
    activeRelay: function (snapshot) {
      var list = (snapshot && snapshot.relayChannels) || [];
      if (!Array.isArray(list)) list = Object.values(list);
      for (var i = 0; i < list.length; i++) { var r = list[i]; if (r && r.active !== false && r.status !== "closed" && r.status !== "inactive") return r; }
      return null;
    },
    turnsForSession: function (turns, s) {
      if (!s) return [];
      return (turns || []).filter(function (t) {
        return (s.id && (t.sessionId === s.id || t.sessionRecordId === s.id)) || (s.tmuxSession && t.tmuxSession === s.tmuxSession) || (s.cliSessionId && t.cliSessionId === s.cliSessionId);
      });
    }
  };

  function pill(cls, text, id) { return '<span class="pill ' + cls + '"' + (id ? ' id="' + id + '"' : "") + ">" + esc(text) + "</span>"; }
  function workerPill(w) { var k = fmt.workerKind(w); return pill(k ? "pill-" + k : "", fmt.workerLabel(w)); }
  function lockPill() { return pill("pill-lock", T("app.readOnlyBadge")); }
  function sessionDot(s) {
    var st = fmt.normStatus(s && s.status);
    var cls = st === "running" || st === "starting" ? "dot-running" : st === "error" ? "dot-error" : s && s.tmuxAlive ? (st === "idle" ? "dot-idle" : "dot-live") : "dot-closed";
    return '<span class="dot ' + cls + '"></span>';
  }
  function modelText(model, effort) { return esc(model || T("common.none")) + (effort ? " · " + esc(effort) : ""); }
  function modeLabel(snapshot) { return fmt.activeRelay(snapshot) || (snapshot && snapshot.mode === "relay") ? T("modes.relay") : T("modes.tool"); }
  function activeModel(snapshot) {
    var r = fmt.activeRelay(snapshot);
    if (r && r.model) return r.model;
    var ss = (snapshot && snapshot.sessions) || [];
    for (var i = 0; i < ss.length; i++) if (ss[i].tmuxAlive && ss[i].model) return ss[i].model;
    return T("common.none");
  }

  function renderHeader(o) {
    var snapshot = o.snapshot || {}, relay = fmt.activeRelay(snapshot), online = o.online !== false;
    var logo = '<svg class="header-mark" width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><circle cx="11" cy="11" r="11" fill="#1b1f27"/>' +
      '<text x="11" y="15" text-anchor="middle" font-family="monospace" font-size="10" font-weight="700" fill="#7ee787">&gt;_</text></svg>';
    var mode = modeLabel(snapshot) + (relay && relay.model ? " · " + relay.model : "");
    return '<header class="header">' + logo +
      '<div class="header-titles"><div class="header-title">' + esc(T("app.title")) + '</div><div class="header-subtitle">' + esc(T("app.subtitle")) + "</div></div>" +
      '<div class="header-spacer"></div><div class="header-meta">' + pill("pill-mode", mode) + lockPill() +
      '<span class="pill ' + (online ? "pill-live" : "pill-offline") + '"><span class="dot ' + (online ? "dot-live" : "dot-error") + '"></span><span id="sync-text">' +
      esc(online ? T("app.lastSync", { time: o.lastSyncAt ? fmt.relTime(o.lastSyncAt) : T("common.none") }) : T("app.offlineBadge")) + "</span></span>" +
      '<button class="btn btn-icon" data-action="refresh" title="' + esc(T("app.refreshNow")) + '" aria-label="' + esc(T("app.refreshNow")) + '">&#8635;</button></div></header>';
  }

  function kpi(label, value, sub, mod) {
    return '<div class="kpi"><div class="kpi-label">' + esc(label) + '</div><div class="kpi-value' + (mod ? " " + mod : "") + '">' + esc(value) + "</div>" +
      (sub ? '<div class="kpi-sub">' + esc(sub) + "</div>" : "") + "</div>";
  }

  function renderKpiStrip(o) {
    var snapshot = o.snapshot || {}, s = snapshot.summary || {};
    var panes = num(s.liveTmuxCount) + " / " + num(s.totalSessions);
    var inp = num(s.totalInputTokens), cached = num(s.totalCachedTokens);
    var denom = inp >= cached ? inp : inp + cached;
    var cachePct = denom ? Math.round((cached / denom) * 100) : 0;
    var running = num(s.runningTurnsCount), errs = num(s.errorTurns);
    if (o.viewMode === "aux") {
      return '<div class="kpi-strip">' + kpi(modeLabel(snapshot), activeModel(snapshot)) +
        kpi(T("kpi.livePanes"), panes, T("kpi.turnsTotal") + " " + num(s.totalTurns)) +
        kpi(T("kpi.tokenUsage"), fmt.tokens(s.totalTokens), T("kpi.avgLatency") + " " + fmt.duration(s.avgDurationMs)) + "</div>";
    }
    return '<div class="kpi-strip">' +
      kpi(T("kpi.currentMode"), modeLabel(snapshot), T("kpi.activeModel") + ": " + activeModel(snapshot)) +
      kpi(T("kpi.livePanes"), panes) +
      kpi(T("kpi.turnsTotal"), String(num(s.totalTurns)), T("kpi.runningNow") + " " + running + " · " + T("kpi.errorsCount") + " " + errs, errs ? "is-error" : running ? "is-warn" : "") +
      kpi(T("kpi.tokenUsage"), fmt.tokens(s.totalTokens), T("kpi.cachedRatio") + " " + cachePct + "%") +
      kpi(T("kpi.claudeCost"), fmt.cost(num(s.totalClaudeCostUsd))) +
      kpi(T("kpi.avgLatency"), fmt.duration(s.avgDurationMs)) + "</div>";
  }

  function renderSessionsList(o) {
    var snapshot = o.snapshot || {}, filter = o.filter || "all", html = "", relay = fmt.activeRelay(snapshot);
    if (relay) {
      var pinnedEffort = relay.effortMode === "pinned" || (relay.effortMode !== "auto" && relay.effort && relay.autoEffort !== true);
      var effort = pinnedEffort ? T("modes.pinnedEffort") + (relay.effort ? " · " + relay.effort : "") : T("modes.autoEffort");
      var rTurns = relay.turnCount != null ? relay.turnCount : relay.turns != null ? relay.turns : fmt.turnsForSession(snapshot.turns, relay).length;
      html += '<div class="relay-card ' + fmt.workerClass(relay.worker) + '"><div class="session-head"><span class="dot dot-live"></span><strong>' + esc(T("sessions.relayTitle")) + "</strong>" +
        workerPill(relay.worker) + '</div><div class="session-meta">' + esc(relay.model || T("common.none")) + " · " + esc(effort) + "</div>" +
        '<div class="session-meta">' + esc(fmt.basename(relay.cwd)) + " · " + esc(T("sessions.turnsUnit", { n: num(rTurns) })) + "</div></div>";
    }
    html += '<div class="rail-title">' + esc(T("sessions.title")) + '</div><div class="chips">';
    [["all", "workers.all"], ["live", "workers.liveOnly"], ["claude", "workers.claude"], ["codex", "workers.codex"]].forEach(function (f) {
      html += '<button class="chip' + (f[0] === filter ? " is-active" : "") + '" data-action="session-filter" data-value="' + f[0] + '">' + esc(T(f[1])) + "</button>";
    });
    html += "</div>";
    if (o.pinnedKey) html += '<button class="btn" data-action="unpin" title="' + esc(T("sessions.unpinTooltip")) + '">' + esc(T("app.unpin")) + "</button>";
    var list = (snapshot.sessions || []).filter(function (s) { return filter === "all" || (filter === "live" ? s.tmuxAlive : fmt.workerKind(s.worker) === filter); })
      .sort(function (a, b) { return new Date(fmt.sessionTime(b) || 0) - new Date(fmt.sessionTime(a) || 0); });
    if (!list.length) return html + '<div class="empty">' + esc(T("sessions.empty")) + "</div>";
    list.forEach(function (s) {
      var key = fmt.sessionKey(s), n = s.turnCount != null ? s.turnCount : fmt.turnsForSession(snapshot.turns, s).length;
      var cls = ["session-card", fmt.workerClass(s.worker), key === o.selectedKey ? "is-active" : "", key === o.pinnedKey ? "is-pinned" : ""].join(" ").replace(/\s+/g, " ").trim();
      html += '<div class="' + cls + '" data-action="select-session" data-key="' + esc(key) + '" title="' + esc(T("sessions.pinTooltip")) + '"><div class="session-head">' + sessionDot(s) +
        workerPill(s.worker) + '<span class="session-id">' + esc(s.tmuxSession || s.cliSessionId || s.id || T("common.none")) + "</span>" +
        (s.unmanaged ? pill("", T("terminal.unmanagedBadge")) : "") + "</div>" +
        '<div class="session-meta">' + modelText(s.model, s.effort) + (s.cwd ? " · " + esc(fmt.basename(s.cwd)) : "") + "</div>" +
        '<div class="session-meta">' + esc(T("sessions.turnsUnit", { n: num(n) })) + " · " + esc(fmt.statusLabel(s.status)) + " · " + esc(fmt.relTime(fmt.sessionTime(s))) + "</div></div>";
    });
    return html;
  }

  function renderTerminalCard(o) {
    var session = o.session, term = o.term || null, state = o.state || {}, termMode = state.termMode || "viewport";
    var src = term || session || {}, key = fmt.sessionKey(session);
    var bar = '<div class="term-toolbar"><span class="term-title">' + esc(T("terminal.title")) + "</span>";
    if (session) bar += workerPill(src.worker || session.worker) + '<span class="term-chip">' + esc(src.model || session.model || T("common.none")) + "</span>" +
      (src.effort || session.effort ? '<span class="term-chip">' + esc(src.effort || session.effort) + "</span>" : "");
    if (term && term.source !== "none") {
      bar += pill(term.live ? "pill-live" : "pill-archived", term.live ? T("app.liveBadge") : T("app.archivedBadge"), "term-live-pill");
      bar += '<span class="term-chip" id="term-size-chip">' + esc(T("terminal.colsRows", { cols: num(term.cols), rows: num(term.rows) })) + "</span>";
    }
    bar += '<span class="term-spacer"></span><span class="seg">' +
      '<button class="' + (termMode === "viewport" ? "is-active" : "") + '" data-action="term-mode" data-value="viewport">' + esc(T("terminal.viewportMode")) + "</button>" +
      '<button class="' + (termMode === "scrollback" ? "is-active" : "") + '" data-action="term-mode" data-value="scrollback">' + esc(T("terminal.scrollbackMode")) + "</button></span>" +
      '<button class="btn' + (state.autoScroll ? " is-active" : "") + '" data-action="toggle-autoscroll">' + esc(T("terminal.autoScroll")) + "</button>" +
      '<button class="btn btn-icon" data-action="zoom-out">' + esc(T("terminal.zoomOut")) + '</button><button class="btn btn-icon" data-action="zoom-in">' + esc(T("terminal.zoomIn")) + "</button>" +
      '<button class="btn" data-action="copy-term">' + esc(T("terminal.copyOutput")) + "</button>";
    var attach = (term && term.attachCommand) || (session && session.attachCommand);
    if (attach) bar += '<button class="btn" data-action="copy-attach" data-copy="' + esc(attach) + '">' + esc(T("terminal.copyAttach")) + "</button>";
    bar += lockPill() + "</div>";

    var body;
    if (!session || (term && !term.ansi && !term.plain && term.source === "none")) {
      body = '<div class="term-empty"><div class="term-empty-title">' + esc(T("terminal.emptyTitle")) + '</div><div class="term-empty-desc">' + esc(T("terminal.emptyDesc")) + "</div></div>";
    } else {
      var t = term || {};
      body = (term && !t.live && t.source === "archived-snapshot" ? '<div class="term-banner">' + esc(T("terminal.archivedBanner")) + "</div>" : "") +
        '<div class="term-viewport" id="term-viewport"><pre id="term-pre" class="term-pre">' +
        window.CliAnsi.renderAnsiToHtml(t.ansi || t.plain || "", { cursorX: t.cursorX, cursorY: t.cursorY, showCursor: Boolean(t.live && termMode === "viewport") }) + "</pre></div>";
    }
    var footer = '<div class="term-footer"><span>' + esc(T("terminal.readOnlyHint")) + "</span>" +
      (session ? "<span>" + esc(T("sessions.tmuxLabel")) + ": " + esc(session.tmuxSession || T("common.none")) + "</span>" : "") +
      '<span id="term-footer-time">' + (term && term.capturedAt ? esc(T("terminal.capturedAt", { time: fmt.relTime(term.capturedAt) })) : "") + "</span></div>";
    return '<div class="term-card" data-session-key="' + esc(key) + '" data-live="' + (term && term.live ? "1" : "0") + '" data-source="' + esc(term ? term.source : "") + '">' + bar + body + footer + "</div>";
  }

  function isExpanded(ex, k) { return Boolean(ex && (ex instanceof Set ? ex.has(k) : ex[k])); }
  function block(label, id, text, copyKind, copyLabel, turnId, expanded, isErr) {
    return '<div class="block"><div class="block-head"><span class="block-label">' + esc(label) + "</span>" +
      (copyKind ? '<button class="btn" data-action="copy-text" data-copy-kind="' + copyKind + '" data-turn-id="' + esc(turnId) + '">' + esc(copyLabel) + "</button>" : "") +
      '<button class="btn" data-action="toggle-expand" data-block-id="' + esc(id) + '">' + esc(T(expanded ? "turns.collapse" : "turns.expand")) + "</button></div>" +
      '<pre class="block-pre' + (expanded ? " is-expanded" : "") + (isErr ? " is-error" : "") + '">' + esc(text || T("common.none")) + "</pre></div>";
  }

  function renderTurnDetail(o) {
    var tn = o.turn, ex = o.expandedBlocks;
    if (!tn) return '<div class="card"><div class="empty">' + esc(T("turns.selectTurnHint")) + "</div></div>";
    var id = tn.id, st = fmt.normStatus(tn.status);
    var stCls = st === "error" || st === "timed_out" ? "pill-error" : st === "running" || st === "starting" ? "pill-live" : "";
    var from = tn.requestedEffort || tn.effortRequested || tn.originalEffort;
    var meta = '<div class="turn-stats"><span class="turn-num">' + esc(T("turns.turnNumber", { n: fmt.turnNum(tn) })) + "</span>" +
      (tn.toolName ? "<span>" + esc(tn.toolName) + "</span>" : "") + workerPill(tn.worker) + "<span>" + modelText(tn.model, tn.effectiveEffort || tn.effort) + "</span>" +
      (tn.effortClamped ? '<span class="clamped">' + esc(T("turns.clampedNote", { from: from || T("common.none") })) + "</span>" : "") + pill(stCls, fmt.statusLabel(st)) +
      "<span>" + esc(T("turns.durationLabel")) + " " + esc(fmt.duration(tn.durationMs)) + "</span>" +
      "<span>" + esc(T("turns.ttftLabel")) + " " + esc(fmt.duration(tn.ttftMs)) + "</span>" +
      "<span>" + esc(T("turns.tokensLabel")) + " " + esc(fmt.tokens(fmt.turnTokens(tn))) + "</span>" +
      "<span>" + esc(T("turns.costLabel")) + " " + esc(fmt.cost(fmt.turnCost(tn))) + "</span>" +
      (tn.exitCode != null ? "<span>" + esc(T("turns.exitCodeLabel")) + " " + esc(tn.exitCode) + "</span>" : "") + "</div>";
    var html = '<div class="card"><div class="section-title">' + esc(T("turns.turnNumber", { n: fmt.turnNum(tn) })) + "</div>" + meta +
      block(T("turns.promptLabel"), "prompt-" + id, tn.prompt, "prompt", T("turns.copyPrompt"), id, isExpanded(ex, "prompt-" + id)) +
      block(T("turns.responseLabel"), "response-" + id, tn.response, "response", T("turns.copyResponse"), id, isExpanded(ex, "response-" + id));
    if (tn.error) html += block(T("turns.errorLabel"), "error-" + id, typeof tn.error === "string" ? tn.error : JSON.stringify(tn.error, null, 2), "", "", id, isExpanded(ex, "error-" + id), true);
    var evs = Array.isArray(tn.toolEvents) ? tn.toolEvents : [];
    html += '<div class="block"><div class="block-head"><span class="block-label">' + esc(T("turns.toolEventsLabel")) + " (" + evs.length + ")</span></div>";
    html += evs.length ? '<div class="tool-events">' + evs.map(function (e) {
      e = typeof e === "string" ? { name: e } : e || {};
      var es = String(e.status || "").toLowerCase();
      var c = es === "running" || es === "in_progress" ? " is-running" : es === "error" || es === "failed" || e.isError ? " is-error" : "";
      return '<span class="tool-pill' + c + '" title="' + esc(e.detail || e.summary || e.command || "") + '">' + esc(e.name || e.tool || e.type || "?") + "</span>";
    }).join("") + "</div>" : '<div class="empty">' + esc(T("turns.noToolEvents")) + "</div>";
    return html + "</div></div>";
  }

  function renderTurnsLedger(o) {
    var turns = o.turns || [], f = o.filters || {}, html = "", selected = null;
    if (!o.compact) {
      var opt = function (v, cur, label) { return '<option value="' + v + '"' + (v === (cur || "all") ? " selected" : "") + ">" + esc(label) + "</option>"; };
      html += '<div class="toolbar-row"><input id="turn-search" class="input" type="search" placeholder="' + esc(T("turns.searchPlaceholder")) + '" value="' + esc(f.search || "") + '">' +
        '<select id="turn-worker" class="select">' + ["all", "claude", "codex"].map(function (w) { return opt(w, f.worker, w === "all" ? T("turns.allWorkers") : T("workers." + w)); }).join("") + "</select>" +
        '<select id="turn-status" class="select">' + ["all", "running", "completed", "error", "timed_out"].map(function (s) { return opt(s, f.status, s === "all" ? T("turns.allStatuses") : T("statuses." + s)); }).join("") + "</select></div>";
    }
    if (!turns.length) return html + '<div class="empty">' + esc(T("turns.empty")) + "</div>";
    html += '<div class="section-title">' + esc(T("turns.title")) + "</div>";
    turns.forEach(function (tn) {
      var sel = String(tn.id) === String(o.selectedTurnId);
      if (sel) selected = tn;
      html += '<div class="turn-card ' + fmt.workerClass(tn.worker) + " status-" + fmt.normStatus(tn.status) + (sel ? " is-selected" : "") + '" data-action="select-turn" data-turn-id="' + esc(tn.id) + '">' +
        '<div class="turn-head"><span class="turn-num">#' + esc(fmt.turnNum(tn)) + "</span>" + workerPill(tn.worker) + "<span>" + modelText(tn.model, tn.effectiveEffort || tn.effort) + "</span>" +
        (tn.effortClamped ? '<span class="clamped">' + esc(T("turns.clampedNote", { from: tn.requestedEffort || tn.effortRequested || tn.originalEffort || T("common.none") })) + "</span>" : "") + "<span>" + esc(fmt.statusLabel(tn.status)) + "</span></div>" +
        '<div class="turn-preview">' + esc(String(tn.prompt || "").slice(0, 180)) + "</div>" +
        '<div class="turn-stats"><span>' + esc(fmt.duration(tn.durationMs)) + "</span><span>" + esc(fmt.tokens(fmt.turnTokens(tn))) + "</span><span>" + esc(fmt.relTime(fmt.turnTime(tn))) + "</span></div></div>";
      if (sel && o.compact) html += renderTurnDetail({ turn: tn, expandedBlocks: o.expandedBlocks });
    });
    if (!o.compact) html += selected ? renderTurnDetail({ turn: selected, expandedBlocks: o.expandedBlocks }) : renderTurnDetail({});
    return html;
  }

  function renderTimeline(o) {
    var evs = (o.events || []).slice().sort(function (a, b) { return new Date(b.timestamp || 0) - new Date(a.timestamp || 0); });
    var html = '<div class="section-title">' + esc(T("timeline.title")) + "</div>";
    if (!evs.length) return html + '<div class="empty">' + esc(T("timeline.empty")) + "</div>";
    return html + '<div class="timeline">' + evs.map(function (e) {
      var err = e.level === "error" || /error|fail/i.test(String(e.type || ""));
      return '<div class="tl-row ' + fmt.workerClass(e.worker) + (err ? " is-error" : "") + '" title="' + esc(e.timestamp || "") + '"><span class="tl-time">' + esc(fmt.clockTime(e.timestamp)) +
        '</span><span class="tl-text">' + esc(e.summary || e.type || "") + "</span></div>";
    }).join("") + "</div>";
  }

  function healthRow(label, ok, value) {
    return '<div class="health-row"><span>' + esc(label) + '</span><span class="' + (ok ? "health-ok" : "health-bad") + '">' + esc(value) + "</span></div>";
  }

  function renderModelsHealth(o) {
    var snapshot = o.snapshot || {}, tmux = snapshot.tmux || {}, s = snapshot.summary || {}, m = snapshot.models || {};
    var claude = m.claude || {}, codex = m.codex || {}, none = T("models.notConfigured");
    var health = '<div class="card"><div class="section-title">' + esc(T("models.title")) + "</div>" +
      healthRow(T("models.tmuxHealth"), Boolean(tmux.ok), tmux.ok ? T("models.healthy") + (tmux.version ? " · " + tmux.version : "") : T("models.unavailable") + (tmux.error ? " · " + tmux.error : "")) +
      healthRow(T("models.socketLabel"), Boolean(tmux.socket || tmux.ok), tmux.socket || tmux.socketPath || T("common.none")) +
      healthRow(T("models.activePanesLabel"), num(s.liveTmuxCount) > 0, String(num(s.liveTmuxCount))) +
      healthRow(T("models.stateStore"), Boolean(snapshot.stateDir), snapshot.stateDir || T("common.none")) + "</div>";
    var claudeModels = Array.isArray(claude.models) && claude.models.length ? claude.models : (claude.model ? [{ id: claude.model, aliases: [], defaultEffort: claude.effort, efforts: ["low", "medium", "high", "xhigh", "max"], isDefault: true }] : []);
    var claudeCard = '<div class="card worker-claude"><div class="section-title">' + esc(T("models.claudeCatalog")) + "</div>" +
      (claude.source ? healthRow(T("models.sourceLabel"), true, fmt.basename(claude.source)) : "") +
      (claudeModels.length ? claudeModels.map(function (cm) {
        var isDef = Boolean(cm.isDefault || cm.id === claude.model);
        var aliasText = Array.isArray(cm.aliases) && cm.aliases.length ? " (" + cm.aliases.join(", ") + ")" : "";
        return '<div class="model-row"><div class="model-name"><span>' + esc(cm.id + aliasText) + "</span>" +
          (isDef ? '<span class="badge-default">' + esc(T("models.defaultBadge")) + "</span>" : "") + "</div>" +
          '<div class="model-efforts" title="' + esc(T("models.effortsLabel")) + '">' + (cm.efforts || []).map(function (e) {
            return '<span class="effort-tag' + (e === cm.defaultEffort ? " is-default" : "") + '">' + esc(e) + "</span>";
          }).join("") + "</div></div>";
      }).join("") : '<div class="empty">' + esc(none) + "</div>") + "</div>";
    var codexModels = Array.isArray(codex.models) ? codex.models : [];
    var codexCard = '<div class="card worker-codex"><div class="section-title">' + esc(T("models.codexCatalog")) + "</div>";
    if (codex.catalogSource) codexCard += healthRow(T("models.sourceLabel"), true, fmt.basename(codex.catalogSource));
    if (!codexModels.length && codex.model) codexModels = [{ id: codex.model, efforts: codex.effort ? [codex.effort] : [] }];
    codexCard += (codexModels.length ? codexModels.map(function (cm) {
      var isDef = cm.id === codex.model, isRev = cm.id === codex.reviewModel, defEffort = isDef && codex.effort ? codex.effort : cm.defaultEffort;
      return '<div class="model-row"><div class="model-name" title="' + esc(cm.displayName || "") + '"><span>' + esc(cm.id) + "</span>" +
        (isDef ? '<span class="badge-default">' + esc(T("models.defaultBadge")) + "</span>" : "") +
        (isRev ? '<span class="badge-review">' + esc(T("models.reviewBadge")) + "</span>" : "") + "</div>" +
        '<div class="model-efforts" title="' + esc(T("models.effortsLabel")) + '">' + (cm.efforts || []).map(function (e) {
          return '<span class="effort-tag' + (e === defEffort ? " is-default" : "") + '">' + esc(e) + "</span>";
        }).join("") + "</div></div>";
    }).join("") : '<div class="empty">' + esc(none) + "</div>") + "</div>";
    return '<div class="models-grid">' + health + claudeCard + codexCard + "</div>";
  }

  window.CliViews = {
    fmt: fmt, renderHeader: renderHeader, renderKpiStrip: renderKpiStrip, renderSessionsList: renderSessionsList,
    renderTerminalCard: renderTerminalCard, renderTurnDetail: renderTurnDetail, renderTurnsLedger: renderTurnsLedger,
    renderTimeline: renderTimeline, renderModelsHealth: renderModelsHealth
  };
})();
