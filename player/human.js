'use strict';
// Real mouse and keyboard input into the VS Code window through the DevTools protocol, so it works
// while the window is off-screen. The OS pointer is never moved; a pointer is drawn into the page
// instead, follows the dispatched mouse events, and switches shape (arrow / I-beam / hand) by
// what is under it, like the real one.

const rand = Math.random;

// One clock for every planned delay. Time spent sending input (DevTools round trips, DOM lookups)
// is taken out of the next wait instead of added to it, so the replay keeps the planned pace.
let clock = 0;
function pace(ms, speed) {
  const now = Date.now();
  if (now - clock > 250) clock = now; // fell far behind (a slow scroll, a lookup): don't rush to catch up
  clock += Math.max(1, ms / speed);
  const wait = clock - now;
  return wait > 0 ? new Promise((r) => setTimeout(r, wait)) : Promise.resolve();
}

// Runs inside the VS Code page. Pointer overlay, small window-chrome fixes, and DOM lookups.
function PAGE(platform) {
  if (window.__h) return;
  const R = (e) => { const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; };
  const shown = (e) => { if (!e) return false; const b = e.getBoundingClientRect(); return b.width > 2 && b.height > 2 && getComputedStyle(e).visibility !== 'hidden'; };
  const deepAll = (root, sel, out = []) => {
    root.querySelectorAll(sel).forEach((e) => out.push(e));
    root.querySelectorAll('*').forEach((e) => e.shadowRoot && deepAll(e.shadowRoot, sel, out));
    return out;
  };

  // --- pointer
  // VS Code enforces Trusted Types (no innerHTML), so SVGs are built node by node.
  const svg = (w, h, paths) => {
    const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg');
    s.setAttribute('width', w); s.setAttribute('height', h); s.setAttribute('viewBox', `0 0 ${w} ${h}`); s.style.display = 'block';
    for (const p of paths) { const e = document.createElementNS(NS, 'path'); for (const k in p) e.setAttribute(k, p[k]); s.appendChild(e); }
    return s;
  };
  const mac = platform === 'darwin';
  const fill = mac ? '#000' : '#fff', line = mac ? '#fff' : '#000';
  const IBEAM = 'M2.5 1.5h2q1.5 0 1.5 1.5v16q0 1.5-1.5 1.5h-2M9.5 1.5h-2q-1.5 0-1.5 1.5M9.5 20.5h-2q-1.5 0-1.5-1.5';
  const SHAPES = {
    arrow: [svg(22, 32, [{ d: 'M1.5 1.5v24.2l5.6-5.4 3.9 9.2 3.6-1.5-3.8-9h7.9z', fill, stroke: line, 'stroke-width': 1.4, 'stroke-linejoin': 'round' }]), 1.5, 1.5],
    text: [svg(12, 22, [{ d: IBEAM, fill: 'none', stroke: '#fff', 'stroke-width': 3.2, 'stroke-linecap': 'round' }, { d: IBEAM, fill: 'none', stroke: '#000', 'stroke-width': 1.3, 'stroke-linecap': 'round' }]), 6, 11],
    pointer: [svg(24, 28, [{ d: 'M8 13V3.6a1.6 1.6 0 0 1 3.2 0V11h.3V9.6a1.6 1.6 0 0 1 3.2 0V11h.3v-.6a1.6 1.6 0 0 1 3.2 0V12h.2a1.6 1.6 0 0 1 3.1.6V19c0 4-2.6 7-6.6 7h-2c-2.6 0-4-1.2-5.4-3.2L3.2 17a1.7 1.7 0 0 1 2.6-2.1L8 17z', fill, stroke: line, 'stroke-width': 1.2, 'stroke-linejoin': 'round' }]), 9.6, 2],
  };
  const cur = document.createElement('div');
  cur.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647;will-change:transform;';
  document.documentElement.appendChild(cur);
  let shape = '';
  const place = (x, y) => {
    let c = 'default';
    try { c = getComputedStyle(document.elementFromPoint(x, y)).cursor; } catch {}
    const s = c === 'text' ? 'text' : c === 'pointer' ? 'pointer' : 'arrow';
    if (s !== shape) { shape = s; cur.replaceChildren(SHAPES[s][0]); }
    cur.style.transform = `translate(${x - SHAPES[s][1]}px,${y - SHAPES[s][2]}px)`;
  };
  for (const t of ['mousemove', 'mousedown', 'mouseup', 'wheel']) window.addEventListener(t, (e) => place(e.clientX, e.clientY), true);
  place(innerWidth / 2, innerHeight / 2);

  // --- window chrome: drop the elevation tag and update badge, draw the native window buttons
  // (they are an OS overlay on Windows, so a page capture would otherwise show a blank corner).
  const tidy = () => {
    const bar = document.querySelector('.part.titlebar');
    if (!bar) return;
    const w = document.createTreeWalker(bar, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) if (n.textContent.includes(' [Administrator]')) n.textContent = n.textContent.replace(' [Administrator]', '');
    for (const l of bar.querySelectorAll('.indicator-label')) { const a = l.closest('.action-item'); if (a) a.style.display = 'none'; }
    const wc = bar.querySelector('.window-controls-container');
    if (platform === 'win32' && wc && !wc.dataset.drawn && shown(wc)) {
      wc.dataset.drawn = '1';
      const col = getComputedStyle(bar).color;
      const icon = (d) => {
        const box = document.createElement('div');
        box.style.cssText = 'width:46px;height:100%;display:flex;align-items:center;justify-content:center';
        box.appendChild(svg(10, 10, [{ d, fill: 'none', stroke: col, 'stroke-width': 1 }]));
        return box;
      };
      wc.style.display = 'flex'; wc.style.justifyContent = 'flex-end';
      wc.replaceChildren(icon('M0 5.5h10'), icon('M.5 .5h9v9h-9z'), icon('M0 0l10 10M10 0L0 10'));
    }
  };
  setInterval(tidy, 250);
  tidy();

  // --- lookups
  const groups = () => [...document.querySelectorAll('.editor-group-container')].filter(shown).sort((a, b) => R(a).x - R(b).x || R(a).y - R(b).y);
  const editorOf = (g) => { const c = groups()[g]; return c && [...c.querySelectorAll('.monaco-editor')].find((e) => !e.closest('.zone-widget, .peekview-widget') && shown(e)); };
  const active = () => { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a; };
  window.__h = {
    groups: () => groups().map(R),
    editorArea(g) {
      const e = editorOf(g), s = e && e.querySelector('.editor-scrollable');
      if (!s) return null;
      const l = e.querySelector('.view-lines .view-line');
      return { ...R(s), lh: (l && l.getBoundingClientRect().height) || 19 };
    },
    // pixel position of a caret column (vis = visual column, tabs expanded) or null when off-screen
    point(g, line, vis, eol) {
      const e = editorOf(g);
      if (!e) return null;
      const sc = R(e.querySelector('.editor-scrollable'));
      const num = [...e.querySelectorAll('.margin-view-overlays .line-numbers')].find((n) => n.textContent.trim() === String(line + 1));
      if (!num) return null;
      const nb = R(num), y = nb.y + nb.h / 2;
      if (nb.y < sc.y - nb.h * 0.1 || y > sc.y + sc.h - nb.h * 1.2) return null; // the first line of a top-scrolled file has its centre at 0.5 lines: still clickable
      const vl = [...e.querySelectorAll('.view-lines .view-line')].find((v) => { const b = R(v); return y >= b.y && y < b.y + b.h; });
      const left = R(e.querySelector('.lines-content')).x;
      let x = left, end = left;
      if (vl) {
        const w = document.createTreeWalker(vl, NodeFilter.SHOW_TEXT), rg = document.createRange();
        let rem = vis, found = false;
        for (let n; (n = w.nextNode());) {
          const len = n.textContent.length;
          if (!len) continue;
          if (!found && rem < len) { rg.setStart(n, rem); rg.setEnd(n, rem + 1); x = rg.getBoundingClientRect().left; found = true; }
          rem -= len;
          rg.setStart(n, 0); rg.setEnd(n, len); end = rg.getBoundingClientRect().right;
        }
        if (!found) x = end;
      }
      if (eol) x = Math.max(x, end) + 12 + Math.random() * 80;
      if (x < sc.x || x > sc.x + sc.w - 30) return null;
      return { x, y, h: nb.h };
    },
    tabs(g) {
      const c = groups()[g];
      if (!c) return [];
      const box = c.querySelector('.tabs-container');
      const bb = box && R(box);
      return [...c.querySelectorAll('.tabs-container .tab')].filter(shown).map((t) => {
        const r = R(t), x = t.querySelector('.tab-actions .action-label');
        return { name: (t.querySelector('.label-name') || t).textContent.trim(), active: t.classList.contains('active'), full: !!bb && r.x >= bb.x && r.x + r.w <= bb.x + bb.w, close: x && shown(x) ? R(x) : null, ...r };
      });
    },
    explorer() {
      const v = document.querySelector('.explorer-folders-view');
      if (!shown(v)) return null;
      const stack = [];
      const rows = [...v.querySelectorAll('.monaco-list-row')].sort((a, b) => R(a).y - R(b).y).map((r) => {
        const lvl = +r.getAttribute('aria-level') || 1;
        stack.length = lvl - 1;
        stack[lvl - 1] = (r.querySelector('.label-name') || r).textContent.trim();
        const exp = r.getAttribute('aria-expanded');
        return { path: stack.join('/'), level: lvl, folder: exp !== null, open: exp === 'true', ...R(r) };
      });
      return { area: R(v), rows };
    },
    explorerEmpty() {
      const v = document.querySelector('.explorer-folders-view');
      if (!shown(v)) return null;
      const b = R(v), rows = [...v.querySelectorAll('.monaco-list-row')].map(R);
      const bottom = rows.length ? Math.max(...rows.map((r) => r.y + r.h)) : b.y;
      const room = b.y + b.h - bottom;
      return room > 40 ? { x: b.x + b.w * (0.3 + Math.random() * 0.4), y: bottom + Math.min(80, room / 2) } : null;
    },
    menuItem(re) {
      const rx = new RegExp(re);
      const roots = [...document.querySelectorAll('.context-view, .monaco-menu-container')];
      for (const root of roots.length ? roots : [document]) {
        const m = deepAll(root, '.action-item').find((i) => rx.test((i.textContent || '').trim()) && !i.classList.contains('disabled') && shown(i));
        if (m) return R(m);
      }
      return null;
    },
    popup: () => !!document.querySelector('.suggest-widget.visible, .parameter-hints-widget.visible'),
    quick() { const q = document.querySelector('.quick-input-widget'); return !!q && q.style.display !== 'none' && shown(q); },
    focus() {
      const a = active();
      if (!a || a === document.body) return 'none';
      if (a.closest('.terminal, .xterm')) return 'terminal';
      if (a.closest('.quick-input-widget')) return 'quick';
      const c = a.closest('.editor-group-container');
      if (c && a.closest('.monaco-editor')) return 'editor:' + groups().indexOf(c);
      if (a.closest('.explorer-folders-view')) return /INPUT|TEXTAREA/.test(a.tagName) ? 'explorer-input' : 'explorer';
      if (a.closest('.search-view')) return 'search';
      return 'other';
    },
    activity(label) {
      const a = [...document.querySelectorAll('.activitybar .action-item a')].find((x) => (x.getAttribute('aria-label') || '').startsWith(label));
      return a && shown(a) ? R(a) : null;
    },
    side: () => (shown(document.querySelector('.explorer-folders-view')) ? 'explorer' : shown(document.querySelector('.search-view')) ? 'search' : 'other'),
    terminal() { const t = [...document.querySelectorAll('.terminal-wrapper .xterm-screen, .xterm-screen')].find(shown); return t ? R(t) : null; },
  };
}

const KEYS = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
const PUNCT = { '`': ['Backquote', 192], '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], ' ': ['Space', 32] };

function keyInfo(k) {
  if (KEYS[k]) return { key: k, code: k, windowsVirtualKeyCode: KEYS[k] };
  if (/^[a-z]$/i.test(k)) return { key: k, code: 'Key' + k.toUpperCase(), windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) };
  if (/^[0-9]$/.test(k)) return { key: k, code: 'Digit' + k, windowsVirtualKeyCode: k.charCodeAt(0) };
  if (PUNCT[k]) return { key: k, code: PUNCT[k][0], windowsVirtualKeyCode: PUNCT[k][1] };
  return { key: k };
}

class Human {
  constructor(cdp, speed = 1, platform = process.platform) {
    this.cdp = cdp;
    this.speed = speed;
    this.platform = platform;
    this.mod = platform === 'darwin' ? 4 : 2; // Cmd : Ctrl
    this.x = 960; this.y = 540;
  }
  sleep(ms) { return pace(ms, this.speed); }
  async init() {
    const r = await this.cdp.send('Runtime.evaluate', { expression: `(${PAGE})(${JSON.stringify(this.platform)})` });
    if (r && r.exceptionDetails) throw new Error('page helper failed: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    await this.mouse('mouseMoved', this.x, this.y);
  }
  async q(fn, ...args) {
    const r = await this.cdp.send('Runtime.evaluate', { expression: `window.__h.${fn}(${args.map((a) => JSON.stringify(a)).join(',')})`, returnByValue: true });
    if (r && r.exceptionDetails && this.onError) this.onError(fn + ': ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r && r.result ? r.result.value : undefined;
  }
  mouse(type, x, y, extra = {}) {
    return this.cdp.send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), ...extra });
  }

  // Fitts-law timed, slightly curved, minimum-jerk path with a little tremor and occasional overshoot.
  async move(x, y, opts = {}) {
    const fx = this.x, fy = this.y, dx = x - fx, dy = y - fy, D = Math.hypot(dx, dy);
    if (D < 1) return;
    const w = opts.w || 14;
    const T = (80 + 130 * Math.log2(D / w + 1)) * (0.85 + rand() * 0.35);
    const over = D > 280 && rand() < 0.3;
    const ox = over ? x + (dx / D) * (D * 0.03 + rand() * 10) : x, oy = over ? y + (dy / D) * (D * 0.03 + rand() * 10) : y;
    const nx = -dy / D, ny = dx / D, bend = (rand() - 0.5) * Math.min(D * 0.3, 160);
    const c1 = [fx + dx * 0.3 + nx * bend, fy + dy * 0.3 + ny * bend], c2 = [fx + dx * 0.7 + nx * bend * 0.5, fy + dy * 0.7 + ny * bend * 0.5];
    const steps = Math.max(6, Math.round(T / 16));
    const extra = opts.buttons ? { buttons: opts.buttons, button: 'left' } : {};
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, s = t * t * t * (10 - 15 * t + 6 * t * t), u = 1 - s;
      const px = u * u * u * fx + 3 * u * u * s * c1[0] + 3 * u * s * s * c2[0] + s * s * s * ox;
      const py = u * u * u * fy + 3 * u * u * s * c1[1] + 3 * u * s * s * c2[1] + s * s * s * oy;
      const j = (1 - s) * 0.8;
      await this.mouse('mouseMoved', px + (rand() - 0.5) * j, py + (rand() - 0.5) * j, extra);
      await this.sleep(T / steps);
    }
    this.x = ox; this.y = oy;
    if (over) { await this.sleep(60 + rand() * 80); return this.move(x, y, { ...opts, w: 30 }); }
    this.x = x; this.y = y;
  }
  async click(x, y, { button = 'left', count = 1, modifiers = 0, w } = {}) {
    await this.move(x, y, { w });
    await this.sleep(60 + rand() * 120);
    for (let c = 1; c <= count; c++) {
      await this.mouse('mousePressed', this.x, this.y, { button, buttons: button === 'left' ? 1 : 2, clickCount: c, modifiers });
      await this.sleep(55 + rand() * 60);
      await this.mouse('mouseReleased', this.x, this.y, { button, buttons: 0, clickCount: c, modifiers });
      if (c < count) await this.sleep(70 + rand() * 60);
    }
  }
  async drag(x1, y1, x2, y2) {
    await this.move(x1, y1);
    await this.sleep(80 + rand() * 100);
    await this.mouse('mousePressed', this.x, this.y, { button: 'left', buttons: 1, clickCount: 1 });
    await this.sleep(90 + rand() * 80);
    await this.move(x2, y2, { buttons: 1, w: 8 });
    await this.sleep(120 + rand() * 120);
    await this.mouse('mouseReleased', this.x, this.y, { button: 'left', buttons: 0, clickCount: 1 });
  }
  async wheel(notches) {
    for (let i = 0; i < Math.abs(notches); i++) {
      await this.mouse('mouseWheel', this.x, this.y, { deltaX: 0, deltaY: Math.sign(notches) * 100 });
      await this.sleep(30 + rand() * 60);
    }
  }
  // Moves the pointer a little out of the way, the way people nudge it off the line they type on.
  async park() { await this.move(this.x + 60 + rand() * 160, this.y + (rand() - 0.3) * 120); }
  async drift() { await this.move(this.x + (rand() - 0.5) * 120, this.y + (rand() - 0.5) * 70, { w: 40 }); }

  // combo like "Mod+Shift+K", "ArrowDown", "Ctrl+G"; Mod = Ctrl (Cmd on macOS)
  async key(combo, times = 1, gap = 70) {
    const parts = combo.split('+');
    const k = parts.pop() || '+';
    const modifiers = parts.reduce((m, p) => m | ({ Alt: 1, Ctrl: 2, Meta: 4, Shift: 8, Mod: this.mod }[p] || 0), 0);
    const info = keyInfo(k);
    const text = !modifiers || modifiers === 8 ? (k === 'Enter' ? '\r' : k.length === 1 ? k : undefined) : undefined;
    for (let i = 0; i < times; i++) {
      await this.cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', modifiers, ...info, ...(text ? { text, unmodifiedText: text } : {}) });
      await this.sleep(25 + rand() * 40);
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...info });
      if (i < times - 1) await this.sleep(gap * (0.7 + rand() * 0.6));
    }
  }
  // one typed character; anything outside printable ASCII goes in the way an IME commits it
  async char(c) {
    if (c === '\n') return this.key('Enter');
    if (!/^[\x20-\x7e]$/.test(c)) return this.insert(c);
    const info = keyInfo(c);
    const modifiers = /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(c) ? 8 : 0;
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, ...info, key: c, text: c, unmodifiedText: c });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...info, key: c });
  }
  insert(text) { return this.cdp.send('Input.insertText', { text }); }
}

module.exports = { Human, pace };
