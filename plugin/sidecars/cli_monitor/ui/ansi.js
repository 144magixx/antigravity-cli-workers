/* CLI Workers 监控台 - 零依赖、防 XSS 的 ANSI（tmux capture-pane -e）转 HTML 终端渲染器 */
(function (global) {
  'use strict';

  var DEFAULT_FG = '#cdd6f4';
  var DEFAULT_BG = '#1e1e2e';
  // Catppuccin Mocha-inspired 16-color palette tuned for dark backgrounds.
  var BASE16 = [
    '#45475a', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#bac2de',
    '#6c7086', '#ff9eb8', '#b9f0b4', '#fbecc0', '#a3c6ff', '#f8d2ee', '#aef0e4', '#e6e9f5'
  ];
  var CUBE = [0, 95, 135, 175, 215, 255];

  // CSI (group 1 = params, group 2 = final byte), OSC, DCS/SOS/PM/APC strings, single ESC seqs, C0 controls (except \t \n).
  var SEQ_RE = /\x1b\[([0-?]*)[ -\/]*([@-~])|\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?\x1b\\|\x1b[ -\/]*[0-~]?|[\x00-\x08\x0b-\x1f\x7f]/g;
  var HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return HTML_ESC[c]; });
  }

  function stripAnsi(s) {
    return String(s == null ? '' : s).replace(SEQ_RE, '');
  }

  function hex2(n) {
    n = Math.max(0, Math.min(255, parseInt(n, 10) || 0));
    return (n < 16 ? '0' : '') + n.toString(16);
  }
  function rgb(r, g, b) { return '#' + hex2(r) + hex2(g) + hex2(b); }

  function color256(n) {
    n = parseInt(n, 10);
    if (!(n >= 0 && n <= 255)) return null;
    if (n < 16) return BASE16[n];
    if (n < 232) {
      n -= 16;
      return rgb(CUBE[Math.floor(n / 36)], CUBE[Math.floor(n / 6) % 6], CUBE[n % 6]);
    }
    var v = 8 + (n - 232) * 10;
    return rgb(v, v, v);
  }

  function newState() {
    return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false };
  }

  function applyExtColor(st, code, color) {
    if (code === 38) st.fg = color;
    else if (code === 48) st.bg = color;
    // 58 (underline color) is parsed but intentionally ignored.
  }

  function applySgr(st, params) {
    var groups = params === '' ? ['0'] : params.split(';');
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      if (g.indexOf(':') !== -1) {
        var sub = g.split(':');
        var c = parseInt(sub[0], 10);
        if (c === 38 || c === 48 || c === 58) {
          if (sub[1] === '5') applyExtColor(st, c, color256(sub[2]));
          else if (sub[1] === '2') {
            var p = sub.length >= 6 ? sub.slice(3, 6) : sub.slice(2, 5); // 38:2:cs:r:g:b or 38:2:r:g:b
            applyExtColor(st, c, rgb(p[0], p[1], p[2]));
          }
        } else if (c === 4) {
          st.underline = sub[1] !== '0';
        }
        continue;
      }
      var code = g === '' ? 0 : parseInt(g, 10);
      if (code === 38 || code === 48 || code === 58) {
        var mode = groups[i + 1];
        if (mode === '5') { applyExtColor(st, code, color256(groups[i + 2])); i += 2; }
        else if (mode === '2') { applyExtColor(st, code, rgb(groups[i + 2], groups[i + 3], groups[i + 4])); i += 4; }
        continue;
      }
      if (code === 0) { var f = newState(); for (var k in f) st[k] = f[k]; }
      else if (code === 1) st.bold = true;
      else if (code === 2) st.dim = true;
      else if (code === 3) st.italic = true;
      else if (code === 4) st.underline = true;
      else if (code === 7) st.inverse = true;
      else if (code === 9) st.strike = true;
      else if (code === 22) { st.bold = false; st.dim = false; }
      else if (code === 23) st.italic = false;
      else if (code === 24) st.underline = false;
      else if (code === 27) st.inverse = false;
      else if (code === 29) st.strike = false;
      else if (code >= 30 && code <= 37) st.fg = BASE16[code - 30];
      else if (code === 39) st.fg = null;
      else if (code >= 40 && code <= 47) st.bg = BASE16[code - 40];
      else if (code === 49) st.bg = null;
      else if (code >= 90 && code <= 97) st.fg = BASE16[code - 90 + 8];
      else if (code >= 100 && code <= 107) st.bg = BASE16[code - 100 + 8];
    }
  }

  function styleOf(st, dfg, dbg) {
    var fg = st.fg, bg = st.bg, out = [];
    if (st.inverse) { var t = fg; fg = bg || dbg; bg = t || dfg; }
    if (fg) out.push('color:' + fg);
    if (bg) out.push('background-color:' + bg);
    if (st.bold) out.push('font-weight:bold');
    if (st.dim) out.push('opacity:0.62');
    if (st.italic) out.push('font-style:italic');
    var deco = [];
    if (st.underline) deco.push('underline');
    if (st.strike) deco.push('line-through');
    if (deco.length) out.push('text-decoration:' + deco.join(' '));
    return out.join(';');
  }

  function isWide(cp) {
    return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd);
  }

  var CURSOR_STYLE = 'background-color:rgba(91,156,246,0.45);box-shadow:inset 0 0 0 1px #5b9cf6;border-radius:1px';

  function renderAnsiToHtml(input, opts) {
    opts = opts || {};
    var dfg = opts.defaultFg || DEFAULT_FG, dbg = opts.defaultBg || DEFAULT_BG;
    var cx = parseInt(opts.cursorX, 10), cy = parseInt(opts.cursorY, 10);
    var wantCursor = !!opts.showCursor && cx >= 0 && cy >= 0;
    var cursorDone = false;
    var text = String(input == null ? '' : input);
    var st = newState(), html = [], row = 0, col = 0;

    function emit(chunk, extra) {
      if (!chunk) return;
      var css = styleOf(st, dfg, dbg);
      if (extra) css = css ? css + ';' + extra : extra;
      var esc = escapeHtml(chunk);
      html.push(css ? '<span' + (extra ? ' class="cli-ansi-cursor"' : '') + ' style="' + css + '">' + esc + '</span>' : esc);
    }

    function padCursorAtEol() {
      if (wantCursor && !cursorDone && row === cy && cx >= col && cx - col <= 512) {
        html.push(new Array(cx - col + 1).join(' '));
        var saved = st; st = newState();
        emit(' ', CURSOR_STYLE);
        st = saved; cursorDone = true;
      }
    }

    function emitText(seg) {
      var lines = seg.split('\n');
      for (var li = 0; li < lines.length; li++) {
        if (li > 0) { padCursorAtEol(); html.push('\n'); row++; col = 0; }
        var line = lines[li];
        if (!wantCursor || cursorDone || row !== cy) {
          emit(line);
          continue;
        }
        var chars = Array.from(line), buf = '';
        for (var j = 0; j < chars.length; j++) {
          var w = isWide(chars[j].codePointAt(0)) ? 2 : 1;
          if (!cursorDone && cx >= col && cx < col + w) {
            emit(buf); buf = '';
            emit(chars[j], CURSOR_STYLE);
            cursorDone = true;
          } else {
            buf += chars[j];
          }
          col += w;
        }
        emit(buf);
      }
    }

    var last = 0, m;
    SEQ_RE.lastIndex = 0;
    while ((m = SEQ_RE.exec(text)) !== null) {
      if (m.index > last) emitText(text.slice(last, m.index));
      if (m[2] === 'm' && m[0].charAt(1) === '[') applySgr(st, m[1] || '');
      last = SEQ_RE.lastIndex;
      if (m[0].length === 0) SEQ_RE.lastIndex++;
    }
    if (last < text.length) emitText(text.slice(last));
    padCursorAtEol();
    return html.join('');
  }

  global.CliAnsi = { renderAnsiToHtml: renderAnsiToHtml, stripAnsi: stripAnsi, escapeHtml: escapeHtml };
})(typeof window !== 'undefined' ? window : globalThis);
