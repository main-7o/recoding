'use strict';
// Replays a recorded session in VS Code the way a person works: mouse and keyboard only (sent as
// real input events through the DevTools protocol), files opened from tabs, Ctrl+P or the
// explorer, new files made from the explorer's context menu, reference files kept open to the
// side, code reached by wheel-scrolling and clicking, commands typed into the terminal.
// The VS Code API is used to *read* state (caret, visible lines, tabs) and as a silent fallback.
// Inactive unless the `recoding.script` setting points at a script written by scripts/recoding.js.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { plan, typing, norm } = require('./planner');
const { connect } = require('./cdp');
const { Human, pace } = require('./human');

let S, root, log, H;
const MAIN = 0, SIDE = 1;
const rand = Math.random;
const raw = (ms) => new Promise((r) => setTimeout(r, ms));
const sleep = (ms) => pace(ms, S.speed || 1);
const Pos = (l, c) => new vscode.Position(l, c);
const fileUri = (rel) => vscode.Uri.joinPath(root, ...rel.split('/'));
const same = (a, b) => !!a && !!b && a.fsPath.toLowerCase() === b.fsPath.toLowerCase();
let seed = 1;

async function exists(uri) { try { await vscode.workspace.fs.stat(uri); return true; } catch { return false; } }
async function until(fn, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await raw(60)) { const v = await fn(); if (v) return v; }
  return null;
}

// ---------- editor geometry ----------
const groupOf = (ed) => Math.max(0, (ed.viewColumn || 1) - 1);
const vis = (ed) => { const r = ed.visibleRanges[0]; return r ? { top: r.start.line, bot: r.end.line } : { top: 0, bot: 0 }; };
// How many lines fit on screen. visibleRanges stops at the last line of the file, so near the end
// of a file it would say the view is "full" when most of it is empty.
async function rows(ed) {
  const a = await H.q('editorArea', groupOf(ed));
  return a && a.lh ? Math.max(6, Math.floor(a.h / a.lh)) : Math.max(6, vis(ed).bot - vis(ed).top);
}
function visCol(ed, p) {
  const t = ed.document.lineAt(p.line).text, tab = Number(ed.options.tabSize) || 4;
  let v = 0;
  for (let i = 0; i < p.character && i < t.length; i++) v = t[i] === '\t' ? v + tab - (v % tab) : v + 1;
  return v;
}
const point = (ed, p, eol = false) => H.q('point', groupOf(ed), p.line, visCol(ed, p), eol);
const focused = async (ed) => (await H.q('focus')) === 'editor:' + groupOf(ed);

async function mouseInEditor(ed) {
  const a = await H.q('editorArea', groupOf(ed));
  if (!a) return;
  if (H.x > a.x + 20 && H.x < a.x + a.w - 40 && H.y > a.y + 20 && H.y < a.y + a.h - 20) return;
  await H.move(a.x + a.w * (0.35 + rand() * 0.35), a.y + a.h * (0.3 + rand() * 0.4), { w: 200 });
}

// Wheel-scrolls until `line` is on screen (centered, or near the top).
async function scrollTo(ed, line, where = 'center') {
  await mouseInEditor(ed);
  let lpn = 5, stuck = 0;
  const span = await rows(ed), last = ed.document.lineCount - 1;
  for (let i = 0; i < 40; i++) {
    const { top, bot } = vis(ed);
    const inView = line >= (top === 0 ? 0 : top + 1) && line <= (bot >= last ? bot : bot - 2);
    if (inView && (where !== 'top' || Math.abs(line - top - 2) <= span * 0.3)) return true;
    const diff = (where === 'top' ? line - 2 : line - Math.floor(span / 2)) - top;
    const n = Math.max(1, Math.min(6, Math.round(Math.abs(diff) / lpn))) * Math.sign(diff || 1);
    await H.wheel(n);
    await sleep(140 + rand() * 260);
    const t2 = vis(ed).top;
    if (t2 === top) { if (++stuck > 2) return inView; } else { stuck = 0; lpn = Math.max(1, Math.abs(t2 - top) / Math.abs(n)); }
  }
  return false;
}

async function closePopups() {
  if (await H.q('popup')) { await H.key('Escape'); await sleep(80 + rand() * 120); }
}

async function focusEditor(ed) {
  if (await focused(ed)) return;
  const p = await point(ed, ed.selection.active);
  if (p) await H.click(p.x + 1.5, p.y);
  else await H.key(`Mod+${groupOf(ed) + 1}`);
  await sleep(150);
}

async function horizontal(ed, to, eol) {
  const d = to.character - ed.selection.active.character;
  if (!d) return;
  if (eol && rand() < 0.9) return H.key('End');
  if (to.character === ed.document.lineAt(to.line).firstNonWhitespaceCharacterIndex && to.character > 0 && rand() < 0.7) return H.key('Home');
  if (Math.abs(d) <= 12) return H.key(d > 0 ? 'ArrowRight' : 'ArrowLeft', Math.abs(d), 45 + rand() * 25);
  const p = await point(ed, to);
  if (p) return H.click(p.x + 1.5, p.y);
  return H.key(d > 0 ? 'ArrowRight' : 'ArrowLeft', Math.abs(d), 35);
}

async function gotoLine(ed, line) {
  await H.key('Ctrl+G');
  await sleep(300 + rand() * 300);
  await typeKeys(String(line + 1));
  await sleep(200 + rand() * 300);
  await H.key('Enter');
  await sleep(250);
}

// Puts the caret at `to` like a person: arrows for short hops, otherwise scroll there and click.
async function moveCaret(ed, to, look = 0) {
  to = ed.document.validatePosition(to);
  const cur = ed.selection.active;
  if (cur.isEqual(to) && ed.selection.isEmpty) { if (look) await sleep(look * 0.4); return; }
  const len = ed.document.lineAt(to.line).text.length;
  const eol = len > 0 && to.character === len;
  const dl = to.line - cur.line;
  let how = 'keys';
  if ((await focused(ed)) && Math.abs(dl) <= 3 && rand() < 0.85) {
    await closePopups();
    if (dl) await H.key(dl > 0 ? 'ArrowDown' : 'ArrowUp', Math.abs(dl), 90);
    await horizontal(ed, to, eol);
  } else {
    const { top, bot } = vis(ed);
    if (Math.abs(to.line - top) > (bot - top) * 5 && rand() < 0.4 && (await focused(ed))) {
      how = 'goto';
      await gotoLine(ed, to.line);
      await horizontal(ed, to, eol);
    } else {
      const shown = await scrollTo(ed, to.line);
      if (look) await sleep(look);
      const p = await point(ed, to, eol);
      how = `click ${shown ? 'inview' : 'notinview'} ${p ? Math.round(p.x) + ',' + Math.round(p.y) : 'nopoint'} top=${vis(ed).top}`;
      if (p) {
        await H.click(p.x + (eol ? 0 : 1.5), p.y);
        if (rand() < 0.35) await H.park();
      } else await focusEditor(ed);
    }
  }
  await sleep(60);
  let now = ed.selection.active;
  if (ed.selection.isEmpty && now.line === to.line && now.character !== to.character && Math.abs(now.character - to.character) <= 4) {
    await H.key(now.character < to.character ? 'ArrowRight' : 'ArrowLeft', Math.abs(now.character - to.character), 70);
    await sleep(40);
    now = ed.selection.active;
  }
  if (!now.isEqual(to) || !ed.selection.isEmpty) { log(`caret corrected ${now.line}:${now.character} -> ${to.line}:${to.character} (from ${cur.line}:${cur.character}${ed.selection.isEmpty ? '' : ', had selection'}, ${how})`); ed.selection = new vscode.Selection(to, to); }
}

let pendingKill = 0, clip = '';
async function select(ed, a) {
  const from = Pos(a.from.line, a.from.ch), to = Pos(a.to.line, a.to.ch);
  if (a.how === 'word') {
    await scrollTo(ed, from.line);
    const mid = Pos(from.line, Math.floor((from.character + to.character) / 2));
    const p = await point(ed, mid);
    if (p) await H.click(p.x + 2, p.y, { count: 2 });
  } else if (a.how === 'line') {
    await moveCaret(ed, from);
    await H.key('Shift+End');
  } else if (a.how === 'lines' || a.how === 'block') { // block = whole lines picked up to copy
    const n = to.line - from.line;
    if (a.how === 'lines' && n <= 2 && rand() < 0.45) { // Ctrl+Shift+K on each line, applied at 'del'
      await moveCaret(ed, Pos(from.line, Math.min(ed.selection.active.character, ed.document.lineAt(from.line).text.length)));
      pendingKill = n;
      await sleep(a.d);
      return;
    }
    await moveCaret(ed, from);
    await H.key('Shift+ArrowDown', n, 80 + rand() * 60);
  } else {
    const pf = (await scrollTo(ed, from.line)) && (await point(ed, from));
    const pt = pf && (await point(ed, to));
    if (pf && pt) await H.drag(pf.x + 1.5, pf.y, pt.x + 1.5, pt.y);
    else {
      await moveCaret(ed, from);
      await scrollTo(ed, to.line);
      const p2 = await point(ed, to);
      if (p2) await H.click(p2.x + 1.5, p2.y, { modifiers: 8 });
    }
  }
  await sleep(80);
  if (!(ed.selection.anchor.isEqual(from) && ed.selection.active.isEqual(to))) { ed.selection = new vscode.Selection(from, to); log('selection corrected (' + a.how + ')'); }
  await sleep(a.d);
}

async function keepInView(ed) {
  const { top } = vis(ed), n = await rows(ed);
  if (n > 10 && ed.selection.active.line >= top + n - 4 && rand() < 0.6) {
    await mouseInEditor(ed);
    await H.wheel(2 + Math.floor(rand() * 3));
  }
}

async function play(ed, acts) {
  for (const a of acts) {
    switch (a.k) {
      case 'pause': await sleep(a.d); break;
      case 'move': await moveCaret(ed, Pos(a.pos.line, a.pos.ch), a.look ? a.d : 0); if (!a.look) await sleep(a.d || 0); break;
      case 'select': await select(ed, a); break;
      case 'del':
        if (pendingKill) { await H.key('Mod+Shift+K', pendingKill, 250); pendingKill = 0; }
        else if (!a.type) await H.key(rand() < 0.75 ? 'Backspace' : 'Delete');
        await sleep(a.d || 0);
        break;
      case 'copy': clip = ed.document.getText(ed.selection); await sleep(a.d); break; // Ctrl+C leaves no trace on screen; the real clipboard stays untouched
      case 'paste': {
        await sleep(a.d);
        const t = a.t !== undefined ? a.t : clip;
        if (t.length > 3000) { const sel = ed.selection; await ed.edit((eb) => eb.replace(sel, t)); }
        else await H.insert(t);
        break;
      }
      case 'ins':
        await sleep(a.d);
        if (a.t === '\n') { await closePopups(); await H.key('Enter'); await keepInView(ed); }
        else if (a.t.length === 1) await H.char(a.t);
        else await H.insert(a.t);
        break;
      case 'complete': await sleep(a.d); await H.insert(a.t); await sleep(60); await closePopups(); break;
      case 'bs': await sleep(a.d); await H.key('Backspace'); break;
      case 'peek': {
        const back = ed.selection.active.line;
        await sleep(200 + rand() * 300);
        await scrollTo(ed, a.line, 'top');
        await sleep(a.d);
        await scrollTo(ed, back);
        break;
      }
      case 'save': await sleep(a.d); await closePopups(); await H.key('Mod+S'); break;
      case 'replace': { // Ctrl+H, type both fields, replace all
        const want = norm(ed.document.getText()).split(a.from).join(a.to);
        await sleep(a.d);
        await closePopups();
        await vscode.commands.executeCommand('editor.actions.findWithArgs', { isRegex: false, matchWholeWord: false, isCaseSensitive: true, preserveCase: false });
        await sleep(250);
        await H.key('Mod+A');
        await typeKeys(a.from);
        await sleep(400 + rand() * 500);
        await H.key('Mod+H'); // from the find field this moves to the replace field
        await sleep(200);
        await H.key('Mod+A');
        await typeKeys(a.to);
        await sleep(700 + rand() * 900);
        await H.key('Mod+Alt+Enter');
        await sleep(600 + rand() * 600);
        await H.key('Escape');
        await sleep(200);
        if (norm(ed.document.getText()) !== want) {
          log('replace corrected');
          const all = new vscode.Range(Pos(0, 0), ed.document.lineAt(ed.document.lineCount - 1).range.end);
          await ed.edit((eb) => eb.replace(all, want));
        }
        break;
      }
      case 'check':
        if (norm(ed.document.getText()) !== a.t) {
          log('text corrected');
          const all = new vscode.Range(Pos(0, 0), ed.document.lineAt(ed.document.lineCount - 1).range.end);
          await ed.edit((eb) => eb.replace(all, a.t));
        }
        break;
    }
  }
}

async function typeKeys(s) {
  for (const a of typing(s, { ...S.planner, seed: seed++ })) {
    await sleep(a.d);
    if (a.k === 'ins') await H.char(a.t);
    else if (a.k === 'bs') await H.key('Backspace');
  }
}

// ---------- files and editor groups ----------
function groupHolding(uri) {
  for (const e of vscode.window.visibleTextEditors) if (same(e.document.uri, uri)) return groupOf(e);
  for (const g of vscode.window.tabGroups.all) if (g.tabs.some((t) => t.input && same(t.input.uri, uri))) return g.viewColumn - 1;
  return -1;
}

async function ensureExplorer() {
  if ((await H.q('side')) === 'explorer') return;
  const a = await H.q('activity', 'Explorer');
  if (a && rand() < 0.6) await H.click(a.x + a.w / 2, a.y + a.h / 2);
  else await H.key('Mod+Shift+E');
  await sleep(350);
}

async function locateRow(p) {
  for (let i = 0; i < 14; i++) {
    const ex = await H.q('explorer');
    if (!ex) return null;
    const r = ex.rows.find((x) => x.path === p);
    if (r && r.y >= ex.area.y && r.y + r.h <= ex.area.y + ex.area.h) return r;
    if (i === 0 && ex.rows.some((x) => p.startsWith(x.path + '/') || x.path === p)) continue;
    await H.move(ex.area.x + ex.area.w * 0.5, ex.area.y + ex.area.h * 0.5, { w: 150 });
    await H.wheel(i === 0 ? -15 : 3);
    await sleep(200);
  }
  return null;
}

async function expandTo(rel) {
  const parts = rel.split('/');
  let row = null;
  for (let i = 1; i <= parts.length; i++) {
    row = await locateRow(parts.slice(0, i).join('/'));
    if (!row) return null;
    if (i < parts.length && row.folder && !row.open) {
      await H.click(row.x + Math.min(row.w - 20, 24 + row.level * 8 + rand() * 60), row.y + row.h / 2);
      await sleep(250 + rand() * 250);
    }
  }
  return row;
}

async function explorerOpen(rel) {
  await ensureExplorer();
  const row = await expandTo(rel);
  if (!row) return false;
  await H.click(row.x + Math.min(row.w - 20, 30 + row.level * 8 + rand() * 60), row.y + row.h / 2);
  return true;
}

async function quickOpen(rel, side) {
  await H.key('Mod+P');
  if (!(await until(() => H.q('quick'), 2000))) return false;
  await sleep(250 + rand() * 300);
  const base = path.posix.basename(rel), dir = path.posix.dirname(rel);
  await typeKeys((S.dupNames || []).includes(base) && dir !== '.' ? path.posix.basename(dir) + '/' + base : base);
  await sleep(350 + rand() * 500);
  await H.key(side ? 'Mod+Enter' : 'Enter');
  return true;
}

// New file the human way: right-click the folder (or empty space) in the explorer, "New File...", type the name.
async function createFile(rel) {
  const parts = rel.split('/');
  let k = parts.length - 1;
  while (k > 0 && !(await exists(fileUri(parts.slice(0, k).join('/'))))) k--;
  const parent = parts.slice(0, k).join('/'), rest = parts.slice(k).join('/');
  await ensureExplorer();
  let pt = null;
  if (parent) {
    const row = await expandTo(parent);
    if (row) pt = { x: row.x + Math.min(row.w - 20, 40 + row.level * 8 + rand() * 60), y: row.y + row.h / 2 };
  } else pt = await H.q('explorerEmpty');
  if (!pt) return false;
  await H.click(pt.x, pt.y, { button: 'right' });
  const item = await until(() => H.q('menuItem', '^New File'), 1500);
  if (!item) { await H.key('Escape'); return false; }
  await sleep(300 + rand() * 400);
  await H.click(item.x + Math.min(item.w * 0.35, 70), item.y + item.h / 2);
  if (!(await until(async () => (await H.q('focus')) === 'explorer-input', 2000))) return false;
  await sleep(300 + rand() * 600);
  await typeKeys(rest);
  await sleep(250 + rand() * 400);
  await H.key('Enter');
  return !!(await until(() => exists(fileUri(rel)), 3000));
}

async function focusGroup(g) {
  const ag = vscode.window.tabGroups.activeTabGroup;
  if (!ag || ag.viewColumn - 1 === g || vscode.window.tabGroups.all.length <= g) return;
  const ed = vscode.window.visibleTextEditors.find((e) => groupOf(e) === g);
  if (ed) await focusEditor(ed); else await H.key(`Mod+${g + 1}`);
}

async function clickTab(rel, g) {
  const base = path.posix.basename(rel);
  const t = (await H.q('tabs', g)).filter((x) => x.name === base);
  if (t.length !== 1 || !t[0].full) return false;
  await H.click(t[0].x + t[0].w * (0.25 + rand() * 0.4), t[0].y + t[0].h / 2);
  return true;
}

async function show(rel, g, create) {
  const uri = fileUri(rel);
  const act = vscode.window.activeTextEditor;
  if (act && same(act.document.uri, uri) && groupOf(act) === g) { await focusEditor(act); return act; }
  const visible = vscode.window.visibleTextEditors.find((e) => same(e.document.uri, uri) && groupOf(e) === g);
  if (visible) { await focusEditor(visible); return visible; }
  if (create) {
    await focusGroup(MAIN);
    if (!(await createFile(rel))) { log('explorer create failed: ' + rel); await vscode.workspace.fs.writeFile(uri, new Uint8Array()); }
  } else if (g === SIDE && vscode.window.tabGroups.all.length < 2) {
    await quickOpen(rel, true);
  } else if (groupHolding(uri) === g && (await clickTab(rel, g))) {
    // tab click
  } else {
    await focusGroup(g);
    if (!(rand() < 0.5 && (await explorerOpen(rel)))) await quickOpen(rel, false);
  }
  let ed = await until(() => { const a = vscode.window.activeTextEditor; return a && same(a.document.uri, uri) ? a : null; }, 4000);
  if (!ed) { log('open corrected: ' + rel); ed = await vscode.window.showTextDocument(uri, { viewColumn: Math.min(g + 1, vscode.window.tabGroups.all.length + 1), preview: false }); }
  await sleep(300 + rand() * 400);
  return ed;
}

// Closes the side group by clicking its tabs' close buttons once the reference isn't needed.
async function closeSide() {
  for (let i = 0; i < 4 && vscode.window.tabGroups.all.length > 1; i++) {
    const t = (await H.q('tabs', SIDE)).find((x) => x.active) || (await H.q('tabs', SIDE))[0];
    if (!t) break;
    await H.move(t.x + t.w * 0.5, t.y + t.h / 2);
    await sleep(250 + rand() * 250);
    const again = (await H.q('tabs', SIDE)).find((x) => x.name === t.name);
    if (!again || !again.close) break;
    await H.click(again.close.x + again.close.w / 2, again.close.y + again.close.h / 2);
    await sleep(300 + rand() * 300);
  }
}

// ---------- terminal (a pseudo-terminal that shows the recorded output for the typed command) ----------
const terms = {};
function terminal(shell) {
  if (terms[shell]) return terms[shell];
  const em = new vscode.EventEmitter();
  const T = { buf: '', hist: [], onLine: null, shown: false, write: (s) => em.fire(s) };
  T.ready = new Promise((r) => (T.opened = r));
  const input = (d) => {
    if (d === '\x1b[A') { const last = T.hist[T.hist.length - 1] || ''; T.write('\b \b'.repeat(T.buf.length) + last); T.buf = last; return; }
    if (d === '\r') { T.write('\r\n'); const l = T.buf; T.buf = ''; if (T.onLine) T.onLine(l); return; }
    if (d === '\x7f' || d === '\b') { if (T.buf) { T.buf = T.buf.slice(0, -1); T.write('\b \b'); } return; }
    if (!/[\x00-\x1f]/.test(d)) { T.buf += d; T.write(d); }
  };
  T.t = vscode.window.createTerminal({ name: shell, pty: { onDidWrite: em.event, open: () => T.opened(), close() {}, handleInput: input } });
  return (terms[shell] = T);
}

// ---------- event handlers ----------
const handlers = {
  async edit(ev) {
    const uri = fileUri(ev.file);
    const isNew = !(await exists(uri));
    const held = groupHolding(uri);
    const ed = await show(ev.file, held >= 0 ? held : MAIN, isNew);
    try {
      await focusEditor(ed);
      await play(ed, plan(ed.document.getText(), ev.content, { ...S.planner, seed: seed++, file: ev.file }));
    } catch (e) { log('edit interrupted: ' + ev.file + ': ' + (e && e.stack)); }
    if (norm(ed.document.getText()) !== norm(ev.content)) {
      log('final text corrected: ' + ev.file);
      const all = new vscode.Range(Pos(0, 0), ed.document.lineAt(ed.document.lineCount - 1).range.end);
      await ed.edit((eb) => eb.replace(all, norm(ev.content)));
    }
    if (ed.document.isDirty) { await H.key('Mod+S'); await sleep(400); if (ed.document.isDirty) await ed.document.save(); }
  },

  async read(ev) {
    const uri = fileUri(ev.file);
    if (!(await exists(uri))) return;
    const held = vscode.window.visibleTextEditors.find((e) => same(e.document.uri, uri));
    const ed = held || (await show(ev.file, ev.ref ? SIDE : MAIN, false));
    const doc = ed.document;
    const start = Math.min(Math.max(0, (ev.offset || 1) - 1), doc.lineCount - 1);
    const end = ev.limit ? Math.min(doc.lineCount, start + ev.limit) : doc.lineCount;
    const dwell = (a, b) => { let n = 0; for (let l = a; l <= b && l < doc.lineCount; l++) if (doc.lineAt(l).text.trim()) n++; return Math.min(5000, Math.max(900, n * 110)); };
    await scrollTo(ed, start, start > 3 ? 'top' : 'center');
    let { top, bot } = vis(ed);
    await sleep(dwell(top, bot));
    for (let page = 0; bot < end - 1 && page < 6; page++) {
      if (rand() < 0.4) await H.drift();
      await mouseInEditor(ed);
      await H.wheel(2 + Math.floor(rand() * 3));
      await sleep(180);
      const nv = vis(ed);
      if (nv.bot === bot) break;
      if (rand() < 0.12) { await H.wheel(-1 - Math.floor(rand() * 2)); await sleep(900 + rand() * 1200); await H.wheel(2); }
      if (rand() < 0.12) { // double-click an identifier to see where else it's used
        const l = nv.top + Math.floor(rand() * (nv.bot - nv.top));
        const m = /[A-Za-z_]\w{3,}/.exec(doc.lineAt(Math.min(l, doc.lineCount - 1)).text);
        const p = m && (await point(ed, Pos(l, m.index + 1)));
        if (p) { await H.click(p.x + 2, p.y, { count: 2 }); await sleep(800 + rand() * 900); }
      }
      await sleep(dwell(bot, nv.bot));
      ({ top, bot } = vis(ed));
    }
  },

  async search(ev) {
    const q = ev.query.slice(0, 80);
    await H.key('Mod+Shift+F');
    await sleep(450 + rand() * 300);
    const isRegex = /[\\^$*+?()[\]{}|]/.test(q);
    if (isRegex !== !!handlers.regexOn) { await H.key(process.platform === 'darwin' ? 'Alt+Meta+R' : 'Alt+R'); handlers.regexOn = isRegex; await sleep(200); }
    await typeKeys(q);
    await sleep(250 + rand() * 300);
    await H.key('Enter');
    await sleep(1800 + rand() * 2200);
  },

  async cmd(ev) {
    const T = terminal(ev.shell);
    const prompt = S.prompts[ev.shell] || '$ ';
    if (!T.shown) {
      T.t.show(false);
      await T.ready;
      T.write(prompt);
      T.shown = true;
      await sleep(700);
    } else if ((await H.q('focus')) !== 'terminal') {
      const r = await H.q('terminal');
      if (r) await H.click(r.x + r.w * (0.3 + rand() * 0.4), r.y + r.h * (0.55 + rand() * 0.3), { w: 200 });
      else T.t.show(false);
      await sleep(300 + rand() * 300);
    }
    await sleep(400 + rand() * 700);
    const entered = new Promise((r) => (T.onLine = r));
    if (T.hist[T.hist.length - 1] === ev.command && rand() < 0.75) { await H.key('ArrowUp'); await sleep(350 + rand() * 450); }
    else await typeKeys(ev.command);
    await sleep(250 + rand() * 450);
    await H.key('Enter');
    if ((await Promise.race([entered, raw(3000).then(() => null)])) === null) { log('terminal input not received'); T.write('\r\n'); }
    T.hist.push(ev.command);
    await sleep(300 + rand() * 1100);
    // a progress bar redraws its line with \r: show only its final state
    let lines = String(ev.output || '').replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n').map((l) => l.slice(l.lastIndexOf('\r') + 1));
    if (lines.length === 1 && !lines[0]) lines = [];
    if (lines.length > 400) lines = ['...', ...lines.slice(-400)];
    for (const l of lines) { T.write(l + '\r\n'); await sleep(lines.length > 80 ? 6 : 20 + rand() * 50); }
    T.write(prompt);
    await sleep(1500 + Math.min(5000, lines.length * 60));
  },
};

// A read is a "reference" when the next edit is in another file: it stays open beside the editor.
function markReferences(events) {
  events.forEach((e, i) => {
    if (e.type !== 'read') return;
    const j = events.findIndex((x, k) => k > i && x.type === 'edit');
    e.ref = j > 0 && events[j].file !== e.file && !events.slice(i + 1, j).some((x) => x.type === 'read' && x.file === e.file);
  });
}

async function run() {
  root = vscode.workspace.workspaceFolders[0].uri;
  H = new Human(await connect(S.port), S.speed || 1);
  H.onError = (m) => log('page: ' + m);
  await H.init();
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('workbench.view.explorer');
  await vscode.commands.executeCommand('notifications.clearAll');
  await raw(2500);
  fs.writeFileSync(S.readyFile, '1');
  for (let i = 0; !fs.existsSync(S.goFile); i++) { if (i > 900) throw new Error('recorder never started'); await raw(100); }
  await raw(1000);
  markReferences(S.events);
  let sideSince = -1;
  const spent = {};
  for (let i = 0; i < S.events.length; i++) {
    const ev = S.events[i];
    try {
      if (vscode.window.tabGroups.all.length > 1 && sideSince >= 0 && i - sideSince > 6 && ev.type !== 'cmd' && rand() < 0.6) { await closeSide(); sideSince = -1; }
      if (ev.ref) sideSince = i;
      const t0 = Date.now();
      await handlers[ev.type](ev);
      spent[ev.type] = (spent[ev.type] || 0) + (Date.now() - t0) * (S.speed || 1);
    } catch (e) { log(ev.type + ' ' + (ev.file || '') + ': ' + (e && e.stack)); }
  }
  log('time per kind at 1x: ' + Object.entries(spent).map(([k, v]) => `${k} ${Math.round(v / 1000)}s`).join(', '));
  await sleep(2500);
}

exports.activate = async function () {
  const p = vscode.workspace.getConfiguration('recoding').get('script');
  if (!p || !fs.existsSync(p)) return;
  S = JSON.parse(fs.readFileSync(p, 'utf8'));
  log = (m) => fs.appendFileSync(S.logFile, new Date().toISOString() + ' ' + m + '\n');
  // lets the renderer tell "still working on a long edit" from "VS Code hung"
  const beat = setInterval(() => { try { fs.writeFileSync(S.beatFile, String(Date.now())); } catch {} }, 2000);
  let status = 'ok';
  try { await run(); } catch (e) { status = 'error'; log('fatal: ' + (e && e.stack)); }
  clearInterval(beat);
  fs.writeFileSync(S.doneFile, status);
  await raw(2500); // the recorder stops in the meantime
  for (const k of Object.keys(terms)) terms[k].t.dispose();
  await vscode.commands.executeCommand('workbench.action.quit');
};

exports.deactivate = () => {};
