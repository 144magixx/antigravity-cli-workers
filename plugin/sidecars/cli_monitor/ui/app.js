/* CLI Workers 监控台前端控制器：严格只读轮询与事件委派，无外部依赖 */
(function () {
  "use strict";

  var V = window.CliViews, fmt = V.fmt, T = window.cliT, esc = window.CliAnsi.escapeHtml;
  var cfg = window.__CLI_MONITOR_CONFIG__ || {};
  var VIEW = cfg.viewMode === "sidebar" ? "sidebar" : "aux";
  var TABS = VIEW === "sidebar" ? ["split", "terminal", "turns", "timeline", "models"] : ["terminal", "turns", "sessions", "timeline", "models"];
  var apiFetch = function (url, opts) {
    return window.sidecar && typeof window.sidecar.fetch === "function" ? window.sidecar.fetch(url, opts) : fetch(url, opts);
  };

  var state = {
    tab: VIEW === "sidebar" ? "split" : "terminal", snapshot: null, snapEtag: "", lastSyncAt: null, online: true, error: false,
    selectedKey: "", pinnedSessionKey: "", sessionFilter: "all", termMode: "viewport", autoScroll: true, fontSize: 12,
    term: null, termEtag: "", termFor: "", termSig: "", termErr: false, selectedTurnId: null, filters: { search: "", worker: "all", status: "all" },
    expandedBlocks: new Set()
  };
  var timers = { snap: null, term: null }, busy = { snap: false, term: false };
  var $ = function (id) { return document.getElementById(id); };

  // ---------- Shell ----------
  function buildShell() {
    var app = $("app");
    app.innerHTML = '<div id="header-mount"></div><div id="error-mount"></div><div id="kpi-mount"></div><div class="app-body">' +
      (VIEW === "sidebar" ? '<aside class="rail" id="rail-mount"></aside>' : "") +
      '<main class="stage"><div id="tabs-mount"></div>' + (VIEW === "aux" ? '<div id="aux-picker-mount"></div>' : "") + '<div id="stage-body"></div></main></div>';
    document.documentElement.style.setProperty("--term-font-size", state.fontSize + "px");
  }

  // ---------- Selection ----------
  function sessions() { return (state.snapshot && state.snapshot.sessions) || []; }
  function byRecent(a, b) { return new Date(fmt.sessionTime(b) || 0) - new Date(fmt.sessionTime(a) || 0); }
  function findSession(key) { return sessions().filter(function (s) { return fmt.sessionKey(s) === key; })[0] || null; }
  function isRunning(s) { var st = fmt.normStatus(s && s.status); return st === "running" || st === "starting"; }
  function resolveSelection() {
    if (state.pinnedSessionKey && findSession(state.pinnedSessionKey)) return (state.selectedKey = state.pinnedSessionKey);
    var list = sessions().slice().sort(byRecent);
    var pick = list.filter(isRunning)[0] || list.filter(function (s) { return s.tmuxAlive; })[0] || list[0];
    state.selectedKey = pick ? fmt.sessionKey(pick) : "";
    return state.selectedKey;
  }
  function selectedSession() { return findSession(state.selectedKey); }

  // ---------- Rendering ----------
  function renderHeader() { $("header-mount").innerHTML = V.renderHeader({ snapshot: state.snapshot, viewMode: VIEW, lastSyncAt: state.lastSyncAt, online: state.online }); }
  function renderError() {
    $("error-mount").innerHTML = state.error ? '<div class="error-banner" role="alert">' + esc(T("errors.fetchFailed")) + " · " + esc(T("errors.retrying")) + "</div>" : "";
  }
  function renderTabs() {
    var ns = VIEW === "sidebar" ? "tabs." : "tabsShort.";
    $("tabs-mount").innerHTML = '<div class="tabs">' + TABS.map(function (t) {
      return '<button class="tab' + (t === state.tab ? " is-active" : "") + '" data-action="tab" data-value="' + t + '">' + esc(T(ns + t)) + "</button>";
    }).join("") + "</div>";
  }
  function renderAuxPicker() {
    var m = $("aux-picker-mount"); if (!m) return;
    var html = '<div class="session-picker"><label class="muted">' + esc(T("terminal.sessionPicker")) + '</label><select id="aux-session"><option value="">' + esc(T("app.autoFollow")) + "</option>";
    sessions().slice().sort(byRecent).forEach(function (s) {
      var k = fmt.sessionKey(s);
      html += '<option value="' + esc(k) + '"' + (k === state.pinnedSessionKey ? " selected" : "") + ">" + esc(fmt.workerLabel(s.worker) + " · " + k + " · " + fmt.statusLabel(s.status)) + "</option>";
    });
    m.innerHTML = html + "</select></div>";
  }
  function sessionsHtml() {
    return V.renderSessionsList({ snapshot: state.snapshot || {}, selectedKey: state.selectedKey, pinnedKey: state.pinnedSessionKey, filter: state.sessionFilter });
  }
  function filteredTurns(compact) {
    var turns = ((state.snapshot && state.snapshot.turns) || []).slice();
    if (compact) { var s = selectedSession(), mine = fmt.turnsForSession(turns, s); if (mine.length) turns = mine; }
    var f = state.filters, q = String(f.search || "").toLowerCase();
    if (!compact) turns = turns.filter(function (t) {
      if (f.worker !== "all" && fmt.workerKind(t.worker) !== f.worker) return false;
      if (f.status !== "all" && fmt.normStatus(t.status) !== f.status) return false;
      return !q || [t.prompt, t.response, t.model, t.toolName, t.error].join(" ").toLowerCase().indexOf(q) >= 0;
    });
    turns.sort(function (a, b) { return new Date(fmt.turnTime(b) || 0) - new Date(fmt.turnTime(a) || 0); });
    return compact ? turns.slice(0, 40) : turns;
  }
  function ledgerHtml(compact) {
    var list = filteredTurns(compact);
    var activeTurnId = state.selectedTurnId;
    if (compact && !activeTurnId && list.length) activeTurnId = list[0].id;
    return V.renderTurnsLedger({ turns: list, selectedTurnId: activeTurnId, filters: state.filters, expandedBlocks: state.expandedBlocks, compact: compact });
  }
  function termSig() {
    var s = selectedSession() || {}, t = state.term || {};
    return [state.selectedKey, s.model, s.effort, s.status, state.termMode, state.autoScroll, t.live, t.source, t.attachCommand, state.termFor].join("|");
  }
  function renderTermMount(force) {
    var m = $("term-mount"); if (!m) return;
    var sig = termSig();
    if (!force && sig === state.termSig && m.firstChild) return;
    state.termSig = sig;
    var term = state.termFor === state.selectedKey ? state.term : null;
    m.innerHTML = V.renderTerminalCard({ session: selectedSession(), term: term, state: state });
    scrollIfNeeded();
  }
  function renderSide() {
    var m = $("side-mount"); if (!m) return;
    var focus = document.activeElement, fid = focus && focus.id, s0 = focus && focus.selectionStart, s1 = focus && focus.selectionEnd;
    var html = "";
    if (state.tab === "split") html = ledgerHtml(true);
    else if (state.tab === "turns") html = ledgerHtml(false);
    else if (state.tab === "sessions") html = sessionsHtml();
    else if (state.tab === "timeline") html = V.renderTimeline({ events: (state.snapshot && state.snapshot.events) || [] });
    else if (state.tab === "models") html = V.renderModelsHealth({ snapshot: state.snapshot || {} });
    m.innerHTML = html;
    if (fid && $(fid) && $(fid) !== focus) {
      var el = $(fid); el.focus();
      try { if (s0 != null) el.setSelectionRange(s0, s1); } catch (e) { /* not a text input */ }
    }
  }
  function renderStage() {
    var body = $("stage-body");
    if (state.tab === "split") {
      body.className = "stage-body is-fill";
      body.innerHTML = '<div class="split-grid"><div id="term-mount" style="min-height:0;height:100%;"></div><div id="side-mount" class="inspector"></div></div>';
    } else if (state.tab === "terminal") {
      body.className = "stage-body is-fill";
      body.innerHTML = '<div id="term-mount" style="flex:1;min-height:0;height:100%;"></div>';
    } else {
      body.className = "stage-body";
      body.innerHTML = '<div id="side-mount"></div>';
    }
    renderTermMount(true); renderSide();
  }
  function renderData() {
    renderHeader(); renderError();
    $("kpi-mount").innerHTML = V.renderKpiStrip({ snapshot: state.snapshot || {}, viewMode: VIEW });
    if ($("rail-mount")) $("rail-mount").innerHTML = sessionsHtml();
    renderAuxPicker(); renderTermMount(false); renderSide();
  }
  function renderAll() { renderHeader(); renderError(); renderTabs(); renderStage(); renderData(); }

  function scrollIfNeeded() {
    var vp = $("term-viewport");
    if (vp && state.autoScroll && state.termMode === "scrollback") vp.scrollTop = vp.scrollHeight;
  }
  // Patch terminal content in place; never touch the viewport container so scroll/selection survive.
  function patchTerm() {
    var card = document.querySelector(".term-card"), pre = $("term-pre"), t = state.term;
    if (!card || !pre || !t || card.getAttribute("data-session-key") !== state.selectedKey ||
        card.getAttribute("data-live") !== (t.live ? "1" : "0") || card.getAttribute("data-source") !== String(t.source)) return renderTermMount(true);
    var sel = window.getSelection && window.getSelection();
    if (sel && !sel.isCollapsed && pre.contains(sel.anchorNode)) return; // user is selecting text: defer update
    pre.innerHTML = window.CliAnsi.renderAnsiToHtml(t.ansi || t.plain || "", { cursorX: t.cursorX, cursorY: t.cursorY, showCursor: Boolean(t.live && state.termMode === "viewport") });
    var ft = $("term-footer-time"); if (ft) ft.textContent = t.capturedAt ? T("terminal.capturedAt", { time: fmt.relTime(t.capturedAt) }) : "";
    var sz = $("term-size-chip"); if (sz) sz.textContent = T("terminal.colsRows", { cols: t.cols || 0, rows: t.rows || 0 });
    scrollIfNeeded();
  }

  // ---------- Polling ----------
  function getJson(url) {
    return apiFetch(url, { method: "GET", headers: { accept: "application/json" } }).then(function (r) {
      if (r && r.ok === false) throw new Error("HTTP " + r.status);
      return typeof r.json === "function" ? r.json() : r;
    });
  }
  function snapInterval() {
    var s = (state.snapshot && state.snapshot.summary) || {};
    return s.runningTurnsCount > 0 || s.liveTmuxCount > 0 || s.activeRelayCount > 0 ? 1000 : 2500;
  }
  function pollSnapshot() {
    clearTimeout(timers.snap); timers.snap = null;
    if (document.hidden || busy.snap) return;
    busy.snap = true;
    getJson("/api/snapshot?etag=" + encodeURIComponent(state.snapEtag)).then(function (data) {
      var wasErr = state.error; state.error = false; state.online = true; state.lastSyncAt = new Date().toISOString();
      if (data && data.unchanged === true) { renderHeader(); if (wasErr) renderError(); return; }
      state.snapshot = data; state.snapEtag = data.etag || "";
      var prev = state.selectedKey; resolveSelection();
      if (prev !== state.selectedKey) resetTerm();
      renderData(); ensureTermPoll();
    }).catch(function () {
      state.error = true; state.online = false; renderHeader(); renderError();
    }).then(function () {
      busy.snap = false;
      if (!document.hidden) timers.snap = setTimeout(pollSnapshot, state.error ? 3000 : snapInterval());
    });
  }
  function resetTerm() { state.term = null; state.termEtag = ""; state.termFor = ""; state.termErr = false; clearTimeout(timers.term); timers.term = null; }
  function termInterval() {
    var s = selectedSession(), t = state.termFor === state.selectedKey ? state.term : null;
    if (!s) return null;
    if (state.termErr) return 2000;
    if (isRunning(s)) return 250;
    if (s.tmuxAlive || (t && t.live)) return 650;
    return t ? null : 0; // 已加载历史快照或空画面后停止轮询；否则先拉取一次
  }
  function ensureTermPoll() { if (!timers.term && !busy.term && termInterval() !== null) pollTerminal(); }
  function pollTerminal() {
    clearTimeout(timers.term); timers.term = null;
    var key = state.selectedKey;
    if (document.hidden || busy.term || !key) return;
    busy.term = true;
    var url = "/api/terminal?session=" + encodeURIComponent(key) + "&scrollback=" + (state.termMode === "scrollback" ? 400 : 0) + "&etag=" + encodeURIComponent(state.termEtag);
    getJson(url).then(function (data) {
      state.termErr = false;
      if (key !== state.selectedKey || !data) return;
      if (data.unchanged === true) return;
      state.term = data; state.termEtag = data.etag || ""; state.termFor = key;
      if (document.querySelector('.term-card[data-session-key="' + CSS.escape(key) + '"]')) patchTerm(); else renderTermMount(true);
    }).catch(function () { state.termErr = true; }).then(function () {
      busy.term = false;
      var iv = termInterval();
      if (!document.hidden && iv !== null) timers.term = setTimeout(pollTerminal, Math.max(iv, 250));
    });
  }
  function refreshTerm() { resetTerm(); renderTermMount(true); ensureTermPoll(); }

  // ---------- Clipboard ----------
  function copyText(text, btn) {
    var done = function () {
      if (!btn) return;
      var old = btn.textContent; btn.classList.add("is-copied"); btn.textContent = T("terminal.copied");
      setTimeout(function () { btn.classList.remove("is-copied"); btn.textContent = old; }, 1500);
    };
    var fallback = function () {
      var ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", "");
      ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); done(); } catch (e) { /* ignore */ }
      document.body.removeChild(ta);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(String(text || "")).then(done, fallback);
    else fallback();
  }
  function turnById(id) { return ((state.snapshot && state.snapshot.turns) || []).filter(function (t) { return String(t.id) === String(id); })[0]; }

  // ---------- Events ----------
  function selectSession(key) {
    state.pinnedSessionKey = key || ""; var prev = state.selectedKey; resolveSelection();
    if (prev !== state.selectedKey) resetTerm();
    renderData(); renderTermMount(true); ensureTermPoll();
  }
  document.addEventListener("click", function (ev) {
    var el = ev.target.closest("[data-action]"); if (!el) return;
    var a = el.getAttribute("data-action"), v = el.getAttribute("data-value");
    if (a === "tab") { state.tab = v; renderTabs(); renderStage(); ensureTermPoll(); }
    else if (a === "refresh") { state.snapEtag = ""; pollSnapshot(); refreshTerm(); }
    else if (a === "session-filter") { state.sessionFilter = v; renderData(); }
    else if (a === "select-session") selectSession(el.getAttribute("data-key"));
    else if (a === "unpin") selectSession("");
    else if (a === "term-mode") { if (state.termMode !== v) { state.termMode = v; refreshTerm(); } }
    else if (a === "toggle-autoscroll") { state.autoScroll = !state.autoScroll; renderTermMount(true); }
    else if (a === "zoom-in" || a === "zoom-out") {
      state.fontSize = Math.max(10, Math.min(16, state.fontSize + (a === "zoom-in" ? 1 : -1)));
      document.documentElement.style.setProperty("--term-font-size", state.fontSize + "px");
    }
    else if (a === "copy-term") { var pre = $("term-pre"); copyText((state.term && state.term.plain) || (pre && pre.textContent) || "", el); }
    else if (a === "copy-attach") copyText(el.getAttribute("data-copy") || (state.term && state.term.attachCommand) || "", el);
    else if (a === "select-turn") {
      if (ev.target.closest(".block, button") && ev.target.closest("[data-action]") !== el) return;
      var id = el.getAttribute("data-turn-id");
      state.selectedTurnId = String(state.selectedTurnId) === id && state.tab === "split" ? null : id; renderSide();
    }
    else if (a === "toggle-expand") {
      var b = el.getAttribute("data-block-id");
      if (state.expandedBlocks.has(b)) state.expandedBlocks.delete(b); else state.expandedBlocks.add(b);
      renderSide();
    }
    else if (a === "copy-text") {
      var t = turnById(el.getAttribute("data-turn-id") || state.selectedTurnId);
      if (t) copyText(el.getAttribute("data-copy-kind") === "prompt" ? t.prompt : t.response, el);
    }
  });
  document.addEventListener("input", function (ev) {
    if (ev.target.id === "turn-search") { state.filters.search = ev.target.value; renderSide(); }
  });
  document.addEventListener("change", function (ev) {
    var id = ev.target.id;
    if (id === "turn-worker") { state.filters.worker = ev.target.value; renderSide(); }
    else if (id === "turn-status") { state.filters.status = ev.target.value; renderSide(); }
    else if (id === "aux-session") selectSession(ev.target.value);
  });
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) { clearTimeout(timers.snap); clearTimeout(timers.term); timers.snap = timers.term = null; return; }
    pollSnapshot(); ensureTermPoll();
  });

  buildShell(); renderAll(); pollSnapshot();
})();
