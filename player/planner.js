'use strict';
// Turns "file content before -> after" into a human-looking sequence of editor actions.
// It decides *what* a person would do (where to go, what to select, what to type, where they
// slip and correct themselves); player/extension.js decides *how* (mouse, keys, scrolling).
// Positions are {line, ch} on LF-normalized text so they map 1:1 onto VS Code positions
// regardless of EOL. Pure and seeded, so `simulate` can prove the plan reproduces the file.

const DEFAULTS = {
  cpm: 420,            // characters per minute while typing
  typoRate: 0.03,      // chance per letter of a slip (wrong key, swapped/doubled/missed letter)
  thinkRate: 0.05,     // chance per line of a pause before starting it
  reviseRate: 0.025,   // chance per line of deleting the tail and retyping it
  peekRate: 0.012,     // chance per line of scrolling up to look at earlier code
  completeRate: 0.5,   // chance of finishing a known long identifier via autocomplete
  copyRate: 0.6,       // chance of copy-pasting a similar line from above and editing it
  importsLater: 0.6,   // chance, for new files, of adding the last imports after the body
  blockRate: 0.8,      // chance of copy-pasting a similar multi-line block (function, test) and editing it
  pasteChars: 6000,    // an insertion longer than this has its first ~pasteChars typed and the rest pasted
  seed: 1,
};

const IMPORT = /^\s*(import\b|from\s+\S+\s+import\b|(const|let|var)\s+[\w{}\s,]+=\s*require\(|#include\b|using\s+[\w.]+;|use\s+[\w:]+|require\s|package\s)/;
const BLOCK = /^\s*(export\s+)?(async\s+)?(function|def|class|interface|type|enum|struct|impl|fn|func|public|private|protected|static|describe|it|test)\b/;
const GENERATED = /(\.lock|-lock\.json|\.min\.(js|css)|\.map|\.svg|\.csv|\.snap)$/i;
const FAST = new Set('function return const let var if else for while import from export class def self this true false null None async await new public private static void int string print console log'.split(' '));
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const WORD = /^[A-Za-z_$][\w$]*$/;

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const norm = (s) => (s || '').replace(/\r\n?/g, '\n');

function lineCol(text, off) {
  let line = 0, last = -1;
  for (let i = text.indexOf('\n'); i !== -1 && i < off; i = text.indexOf('\n', i + 1)) { line++; last = i; }
  return { line, ch: off - last - 1 };
}

function splitLines(s) { return s.match(/[^\n]*\n|[^\n]+$/g) || []; }

function affix(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return [p, s];
}

// Line diff -> hunks [{start, oldLen, text}] with offsets into `b`, ascending.
function diffHunks(b, a) {
  const bl = splitLines(b), al = splitLines(a);
  const bOff = [0];
  for (const l of bl) bOff.push(bOff[bOff.length - 1] + l.length);
  let p = 0;
  while (p < bl.length && p < al.length && bl[p] === al[p]) p++;
  let s = 0;
  while (s < bl.length - p && s < al.length - p && bl[bl.length - 1 - s] === al[al.length - 1 - s]) s++;
  const B = bl.slice(p, bl.length - s), A = al.slice(p, al.length - s);
  const n = B.length, m = A.length, w = m + 1;
  let L = null;
  // shortcut: LCS table only up to 4M cells; bigger rewrites become one replace hunk.
  if (n && m && n * m <= 4e6) {
    L = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        L[i * w + j] = B[i] === A[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  }
  const hunks = [];
  let cur = null, i = 0, j = 0;
  while (i < n || j < m) {
    if (L && i < n && j < m && B[i] === A[j]) {
      if (cur) { hunks.push(cur); cur = null; }
      i++; j++; continue;
    }
    if (!cur) cur = { start: bOff[p + i], oldLen: 0, text: '' };
    if (j >= m || (i < n && (!L || L[(i + 1) * w + j] >= L[i * w + j + 1]))) { cur.oldLen += B[i].length; i++; }
    else { cur.text += A[j]; j++; }
  }
  if (cur) hunks.push(cur);
  return hunks;
}

// For a brand-new file: hold back the last 1-3 import lines so they get added after the body,
// the way people go back up to add an import once they need it.
function holdBackImports(a, r) {
  const lines = a.split('\n');
  const idx = [];
  for (let i = 0; i < Math.min(lines.length, 60); i++) {
    const l = lines[i];
    if (IMPORT.test(l)) idx.push(i);
    else if (l.trim() && !/^\s*(\/\/|#|\/\*|\*|--|'use )/.test(l)) break;
  }
  if (idx.length < 2 || idx[idx.length - 1] >= lines.length - 2) return null;
  const k = 1 + Math.floor(r() * Math.min(3, idx.length - 1));
  const drop = new Set(idx.slice(-k));
  return lines.filter((_, i) => !drop.has(i)).join('\n');
}

function neighbour(c, r) {
  const low = c.toLowerCase();
  for (const row of ROWS) {
    const i = row.indexOf(low);
    if (i < 0) continue;
    const opts = [row[i - 1], row[i + 1]].filter(Boolean);
    const n = opts[Math.floor(r() * opts.length)];
    return c === low ? n : n.toUpperCase();
  }
  return c;
}

// Keystroke-level typing of a single-line string: speed bursts on familiar words, slips that get
// noticed and fixed, autocomplete for long identifiers that already exist in the file.
function typist(o, r, acts, known) {
  const base = 60000 / o.cpm;
  const delay = (c, prev, fast) => {
    let d = base * Math.exp((r() + r() + r() - 1.5) * 0.6) * (fast ? 0.7 : 1);
    if (/[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(c)) d *= 1.35;
    if (c === ' ') d *= 0.85;
    if (c === ' ' && /[.,;:)]/.test(prev)) d += base * 0.6;
    if (r() < 0.012) d += 400 + r() * 1200; // brief hesitation
    return d;
  };
  const bs = (n, d0) => { for (let k = 0; k < n; k++) acts.push({ k: 'bs', d: k === 0 ? d0 : 45 + r() * 45 }); };
  const chars = (s, fast) => {
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const d = delay(c, s[i - 1] || '', fast);
      if (/[a-z]/i.test(c) && r() < o.typoRate) {
        const kind = r();
        const nextLetters = (n) => s.slice(i + 1, i + 1 + n).replace(/[^a-z].*$/i, '');
        if (kind < 0.5) { // neighbouring key, maybe noticed a letter or two later
          const extra = nextLetters(Math.floor(r() * 3));
          acts.push({ k: 'ins', t: neighbour(c, r), d });
          for (const x of extra) acts.push({ k: 'ins', t: x, d: base * 0.8 });
          acts.push({ k: 'pause', d: 250 + r() * 600 });
          bs(1 + extra.length, 120 + r() * 120);
        } else if (kind < 0.7 && /[a-z]/i.test(s[i + 1] || '')) { // swapped letters
          acts.push({ k: 'ins', t: s[i + 1], d }, { k: 'ins', t: c, d: base * 0.7 }, { k: 'pause', d: 300 + r() * 500 });
          bs(2, 150 + r() * 100);
        } else if (kind < 0.85) { // doubled letter
          acts.push({ k: 'ins', t: c, d }, { k: 'ins', t: c, d: base * 0.5 }, { k: 'pause', d: 250 + r() * 450 });
          bs(1, 120 + r() * 100);
          continue;
        } else { // missed a letter, noticed after the next few
          const extra = nextLetters(1 + Math.floor(r() * 2));
          if (extra) {
            for (const x of extra) acts.push({ k: 'ins', t: x, d: base * 0.9 });
            acts.push({ k: 'pause', d: 300 + r() * 600 });
            bs(extra.length, 130 + r() * 100);
          }
        }
        acts.push({ k: 'ins', t: c, d: base * (0.9 + r() * 0.4) });
        continue;
      }
      acts.push({ k: 'ins', t: c, d });
    }
  };
  return (s) => {
    let i = 0;
    while (i < s.length) {
      const m = /[A-Za-z_$]/.test(s[i]) && !/[\w$]/.test(s[i - 1] || '') && s.slice(i).match(/^[A-Za-z_$][\w$]*/);
      if (!m) { chars(s[i], false); i++; continue; }
      const w = m[0];
      if (w.length >= 6 && known.has(w) && r() < o.completeRate) {
        const k = 2 + Math.floor(r() * 3);
        chars(w.slice(0, k), false);
        acts.push({ k: 'pause', d: 250 + r() * 600 }); // eyes on the suggestion list
        acts.push({ k: 'complete', t: w.slice(k), d: 100 + r() * 150 });
      } else chars(w, FAST.has(w));
      if (w.length >= 4) known.add(w);
      i += w.length;
    }
  };
}

// Deletes text[ds, ds+dl) like a person: hold backspace, double-click a word, select lines, or select a range.
function deleteRange(text, ds, dl, willType, r, acts, at = (p) => p) {
  const gone = text.slice(ds, ds + dl);
  const from = at(lineCol(text, ds)), to = at(lineCol(text, ds + dl));
  const wordAlone = WORD.test(gone) && !/[\w$]/.test(text[ds - 1] || '') && !/[\w$]/.test(text[ds + dl] || '');
  if (wordAlone && willType && r() < 0.7) {
    acts.push({ k: 'select', how: 'word', from, to, d: 250 + r() * 400 });
    acts.push({ k: 'del', type: true });
  } else if (from.ch === 0 && to.ch === 0 && to.line > from.line) {
    acts.push({ k: 'select', how: 'lines', from, to, d: 300 + r() * 500 });
    acts.push({ k: 'del', d: 150 + r() * 200 });
  } else if (dl <= 30 && !gone.includes('\n')) {
    acts.push({ k: 'move', pos: to });
    for (let n = 0; n < dl; n++) acts.push({ k: 'bs', d: n === 0 ? 120 + r() * 150 : dl > 6 ? 30 + r() * 12 : 70 + r() * 60 }); // held key repeats
  } else {
    acts.push({ k: 'select', how: 'range', from, to, d: 400 + r() * 700 });
    acts.push({ k: 'del', d: 150 + r() * 200 });
  }
  return text.slice(0, ds) + text.slice(ds + dl);
}

function typeText(ins, text, startOff, o, r, acts) {
  const base = 60000 / o.cpm;
  const cut = ins.length > o.pasteChars ? ins.lastIndexOf('\n', o.pasteChars) + 1 : 0;
  if (cut > 0 && !GENERATED.test(o.file || '')) { // long insertion: type the head, paste the rest (no all-or-nothing cliff)
    typeText(ins.slice(0, cut), text, startOff, o, r, acts);
    acts.push({ k: 'pause', d: 800 + r() * 1500 });
    acts.push({ k: 'paste', t: ins.slice(cut), d: 250 });
    return;
  }
  if (ins.length > o.pasteChars || GENERATED.test(o.file || '') || /[^\n]{400}/.test(ins)) {
    acts.push({ k: 'pause', d: 800 + r() * 1500 });
    acts.push({ k: 'paste', t: ins, d: 250 });
    return;
  }
  const known = new Set((text.match(/[A-Za-z_$][\w$]{5,}/g) || []));
  const type = typist(o, r, acts, known);
  const pieces = ins.split('\n');
  const start = lineCol(text, startOff);
  const above = text.split('\n').slice(Math.max(0, start.line - 80), start.line).map((l, i, arr) => ({ line: start.line - arr.length + i, text: l }));
  let prevBlank = startOff === 0 || /\n\s*\n$/.test(text.slice(0, startOff));
  for (let li = 0; li < pieces.length; li++) {
    let body = pieces[li];
    const line = start.line + li;
    const atLineStart = li > 0 || start.ch === 0;
    let indent = '';
    if (atLineStart) {
      indent = body.match(/^[ \t]*/)[0];
      if (indent) { acts.push({ k: 'ins', t: indent, d: 30 + r() * 60 }); body = body.slice(indent.length); } // auto-indent look
      if (body && r() < (BLOCK.test(body) && prevBlank ? 0.5 : o.thinkRate)) acts.push({ k: 'pause', d: 800 + r() * 3200 });
    }
    // A full line much like one above: copy it, paste, fix the differences.
    const full = atLineStart && li < pieces.length - 1 && body.length >= 14;
    let cand = null;
    if (full) {
      let best = 0.6;
      for (let k = above.length - 1; k >= 0; k--) {
        const t = above[k].text.trimStart();
        if (t.length < 10) continue;
        const [p, s] = affix(t, body);
        const score = (p + s) / Math.max(t.length, body.length);
        if (score > best) { best = score; cand = { line: above[k].line, ch: above[k].text.length - t.length, text: t }; }
      }
    }
    if (cand && r() < o.copyRate) {
      const ch0 = indent.length;
      acts.push({ k: 'select', how: 'line', from: { line: cand.line, ch: cand.ch }, to: { line: cand.line, ch: cand.ch + cand.text.length }, d: 300 + r() * 500 });
      acts.push({ k: 'copy', d: 150 + r() * 200 });
      acts.push({ k: 'move', pos: { line, ch: ch0 }, d: 250 + r() * 300 });
      acts.push({ k: 'paste', d: 150 + r() * 150 });
      const [p, s] = affix(cand.text, body);
      const oldMid = cand.text.length - p - s, newMid = body.slice(p, body.length - s);
      if (oldMid || newMid) {
        acts.push({ k: 'move', pos: { line, ch: ch0 + cand.text.length - s }, look: true, d: 300 + r() * 600 });
        const lineText = indent + cand.text;
        if (oldMid) deleteRange(lineText, ch0 + p, oldMid, !!newMid, r, acts, (q) => ({ line, ch: q.ch }));
        if (newMid) type(newMid);
      }
      acts.push({ k: 'move', pos: { line, ch: ch0 + body.length }, d: 150 + r() * 300 });
    } else {
      type(body);
      if (body.length > 12 && r() < o.reviseRate) {
        const k = 3 + Math.floor(r() * Math.min(10, body.length - 4));
        acts.push({ k: 'pause', d: 500 + r() * 1000 });
        for (let n = 0; n < k; n++) acts.push({ k: 'bs', d: n === 0 ? 150 : 40 + r() * 30 });
        acts.push({ k: 'pause', d: 300 + r() * 600 });
        type(body.slice(-k));
      }
    }
    if (full || li < pieces.length - 1) above.push({ line, text: indent + body });
    if (li < pieces.length - 1) {
      acts.push({ k: 'ins', t: '\n', d: base * (1 + r() * 2) });
      if (line > 20 && r() < o.peekRate) acts.push({ k: 'peek', line: Math.floor(r() * (line - 10)), d: 1200 + r() * 2500 });
      if (li % 25 === 24 && r() < 0.5) acts.push({ k: 'save', d: 200 + r() * 300 }); // habitual Ctrl+S
    }
    prevBlank = !body.trim();
  }
}

// How alike two line blocks are (0..1); same first-line indent and similar length required.
function blockScore(src, dst) {
  const ind = (l) => l.match(/^[ \t]*/)[0];
  if (ind(src[0]) !== ind(dst[0]) || Math.abs(src.length - dst.length) > Math.max(1, dst.length >> 2)) return 0;
  let same = 0;
  for (let k = 0; k < Math.min(src.length, dst.length); k++) {
    const a = src[k].trim(), b = dst[k].trim();
    const [p, s] = affix(a, b);
    same += a === b ? 1 : (p + s) / Math.max(a.length, b.length, 1);
  }
  return same / Math.max(src.length, dst.length);
}

// Inserts `ins` at text[ds]. A new block (function, test case, ...) that looks like one already in
// the file is done the way people do it: copy that block, paste, then edit the differences.
function insertText(ins, text, ds, o, r, acts) {
  const pieces = ins.split('\n');
  for (let li = 0, off = 0; li < pieces.length; off += pieces[li].length + 1, li++) {
    if (!o.blockRate || !(li > 0 || ds === 0 || text[ds - 1] === '\n') || !BLOCK.test(pieces[li])) continue;
    let e = li + 1;
    while (e < pieces.length && pieces[e].trim()) e++;
    const dst = pieces.slice(li, e), blockText = dst.join('\n') + (e < pieces.length ? '\n' : '');
    if (dst.length < 3 || blockText.length < 80) continue;
    const pre = ins.slice(0, off), cur = text.slice(0, ds) + pre + text.slice(ds);
    const lines = cur.split('\n');
    let best = 0.7, src = null;
    for (let j = 0; j < lines.length; j++) {
      if (!BLOCK.test(lines[j])) continue;
      let e2 = j + 1;
      while (e2 < lines.length && lines[e2].trim()) e2++;
      if (e2 >= lines.length) continue; // the line after it must exist to select whole lines
      const sc = blockScore(lines.slice(j, e2), dst);
      if (sc > best) { best = sc; src = [j, e2]; }
    }
    if (!src || r() >= o.blockRate) continue;
    if (pre) typeText(pre, text, ds, o, r, acts);
    const p = ds + pre.length, clip = lines.slice(src[0], src[1]).join('\n') + '\n';
    acts.push({ k: 'select', how: 'block', from: { line: src[0], ch: 0 }, to: { line: src[1], ch: 0 }, d: 400 + r() * 600 });
    acts.push({ k: 'copy', d: 150 + r() * 200 });
    acts.push({ k: 'move', pos: lineCol(cur, p), d: 300 + r() * 400 });
    acts.push({ k: 'paste', d: 150 + r() * 150 });
    const want = cur.slice(0, p) + blockText + cur.slice(p), sub = { ...o, blockRate: 0 };
    let t = cur.slice(0, p) + clip + cur.slice(p);
    // fix line by line: a line diff would merge neighbouring changed lines into one big retype
    const L0 = lineCol(cur, p).line, src0 = lines.slice(src[0], src[1]);
    if (src0.length === dst.length) for (let k = 0; k < dst.length; k++) {
      if (src0[k] === dst[k]) continue;
      const tl = t.split('\n');
      tl[L0 + k] = dst[k];
      t = planStage(t, tl.join('\n'), sub, r, acts);
    }
    if (t !== want) planStage(t, want, sub, r, acts);
    const end = p + blockText.length, rest = ins.slice(off + blockText.length);
    if (rest) acts.push({ k: 'move', pos: lineCol(want, end), d: 200 + r() * 300 }); // editing left the caret inside the block
    return insertText(rest, want, end, o, r, acts);
  }
  if (ins) typeText(ins, text, ds, o, r, acts);
  return text.slice(0, ds) + ins + text.slice(ds);
}

function planStage(text, target, o, r, acts) {
  let delta = 0;
  for (const h of diffHunks(text, target)) {
    const off = h.start + delta;
    const old = text.slice(off, off + h.oldLen);
    const [p, s] = affix(old, h.text);
    let ds = off + p, ins = h.text.slice(p, h.text.length - s);
    const dl = old.length - p - s;
    // New lines go in from the end of the line above (End, Enter, type) rather than by typing at
    // the start of the next line and pushing it down; same resulting text.
    const ls = text.lastIndexOf('\n', ds - 1) + 1, indent = text.slice(ls, ds);
    if (!dl && ls > 0 && /^[ \t]*$/.test(indent) && ins.endsWith('\n' + indent) && r() < 0.85) {
      ins = '\n' + indent + ins.slice(0, ins.length - indent.length - 1);
      ds = ls - 1;
    }
    acts.push({ k: 'move', pos: lineCol(text, ds + dl), look: true, d: 500 + r() * 1500 });
    if (dl) text = deleteRange(text, ds, dl, !!ins, r, acts);
    if (ins) {
      if (dl && acts[acts.length - 1].k === 'bs' && ins.length > 3 && r() < 0.2) acts.push({ k: 'pause', d: 600 + r() * 1500 }); // think before retyping
      text = insertText(ins, text, ds, o, r, acts);
    }
    delta += h.text.length - h.oldLen;
  }
  if (text.length < 300000) acts.push({ k: 'check', t: text });
  return text;
}

const cost = (text, target) => diffHunks(text, target).reduce((n, h) => n + h.oldLen + h.text.length, 0);

// Refactors people don't do by hand: an identifier renamed in many places goes through
// Find/Replace (Ctrl+H, replace all); a run of lines moved elsewhere is cut and pasted.
function refactor(text, target, r, acts) {
  for (let round = 0; round < 5; round++) {
    const hunks = diffHunks(text, target);
    const pairs = new Map();
    for (const h of hunks) {
      const ol = text.slice(h.start, h.start + h.oldLen).split('\n'), nl = h.text.split('\n');
      if (ol.length !== nl.length) continue;
      for (let k = 0; k < ol.length; k++) {
        let [p, s] = affix(ol[k], nl[k]);
        while (p > 0 && /[\w$]/.test(ol[k][p - 1])) p--;
        while (s > 0 && /[\w$]/.test(ol[k][ol[k].length - s])) s--;
        const x = ol[k].slice(p, ol[k].length - s), y = nl[k].slice(p, nl[k].length - s);
        if (WORD.test(x) && WORD.test(y)) pairs.set(x + ' ' + y, (pairs.get(x + ' ' + y) || 0) + 1);
      }
    }
    const before = cost(text, target);
    let done = false;
    for (const [pair, n] of [...pairs].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
      if (n < 3) break;
      const [x, y] = pair.split(' ');
      const t2 = text.split(x).join(y); // what case-sensitive replace-all does
      if (cost(t2, target) < before * 0.7) {
        acts.push({ k: 'replace', from: x, to: y, d: 600 + r() * 1200 }, { k: 'check', t: t2 });
        text = t2; done = true; break;
      }
    }
    if (done) continue;
    // a deleted run of whole lines that reappears verbatim elsewhere: cut and paste it
    // (the line diff often splits a move as a rotation: same lines, different start)
    const key = (s) => s.split('\n').sort().join('\n');
    let del = null, ins = null;
    for (const h of hunks) {
      const old = text.slice(h.start, h.start + h.oldLen);
      if (!h.oldLen || h.text || old.split('\n').length <= 4 || !old.endsWith('\n') || !(h.start === 0 || text[h.start - 1] === '\n')) continue;
      ins = hunks.find((g) => !g.oldLen && g.text.length === old.length && key(g.text) === key(old));
      if (ins) { del = h; break; }
    }
    if (!del) break;
    const moved = text.slice(del.start, del.start + del.oldLen);
    const rest = text.slice(0, del.start) + text.slice(del.start + del.oldLen);
    const near = ins.start > del.start ? ins.start - del.oldLen : ins.start;
    // paste where the result matches the target exactly, else at the start of the line nearest the insertion
    let at = rest.lastIndexOf('\n', near - 1) + 1;
    for (let q = Math.max(0, near - moved.length - 1); q <= Math.min(rest.length, near + moved.length); q++) {
      if ((q === 0 || rest[q - 1] === '\n') && rest.slice(0, q) + moved + rest.slice(q) === target) { at = q; break; }
    }
    acts.push({ k: 'select', how: 'block', from: lineCol(text, del.start), to: lineCol(text, del.start + del.oldLen), d: 500 + r() * 800 });
    acts.push({ k: 'copy', d: 150 + r() * 200 }, { k: 'del', d: 200 + r() * 300 });
    acts.push({ k: 'move', pos: lineCol(rest, at), look: true, d: 600 + r() * 900 }, { k: 'paste', d: 200 + r() * 200 });
    text = rest.slice(0, at) + moved + rest.slice(at);
  }
  return text;
}

function plan(before, after, opts) {
  const o = { ...DEFAULTS, ...opts };
  const r = rng(o.seed);
  const b = norm(before), a = norm(after);
  const acts = [];
  if (b === a) return acts;
  const stages = [];
  if (!b && r() < o.importsLater) { const mid = holdBackImports(a, r); if (mid) stages.push(mid); }
  stages.push(a);
  let text = b ? refactor(b, a, r, acts) : b;
  for (const t of stages) text = planStage(text, t, o, r, acts);
  acts.push({ k: 'save', d: 300 + r() * 700 });
  return acts;
}

// Keystrokes for a one-line string (terminal commands, Ctrl+P queries): ins/bs/pause only.
function typing(s, opts) {
  const o = { ...DEFAULTS, completeRate: 0, ...opts };
  const acts = [];
  typist(o, rng(o.seed), acts, new Set())(s);
  return acts;
}

// Applies actions to a plain string exactly the way the player applies them to the editor.
function simulate(before, acts) {
  let text = norm(before), cur = { line: 0, ch: 0 }, sel = null, clip = '';
  const off = (p) => { let o = 0; for (let l = 0; l < p.line; l++) o = text.indexOf('\n', o) + 1; return o + p.ch; };
  const insert = (t) => {
    const o = off(cur);
    text = text.slice(0, o) + t + text.slice(o);
    cur = lineCol(text, o + t.length);
  };
  for (const a of acts) {
    if (a.k === 'move') { cur = a.pos; sel = null; }
    else if (a.k === 'select') { sel = a; cur = a.to; }
    else if (a.k === 'copy') clip = text.slice(off(sel.from), off(sel.to));
    else if (a.k === 'del') { text = text.slice(0, off(sel.from)) + text.slice(off(sel.to)); cur = sel.from; sel = null; }
    else if (a.k === 'ins' || a.k === 'complete') insert(a.t);
    else if (a.k === 'paste') insert(a.t !== undefined ? a.t : clip);
    else if (a.k === 'bs') { const o = off(cur); text = text.slice(0, o - 1) + text.slice(o); cur = lineCol(text, o - 1); }
    else if (a.k === 'replace') text = text.split(a.from).join(a.to);
    else if (a.k === 'check' && a.t !== text) throw new Error('plan drifted from its own checkpoint');
  }
  return text;
}

const duration = (acts) => acts.reduce((n, a) => n + (a.d || 0), 0);

module.exports = { plan, typing, simulate, duration, diffHunks, norm, DEFAULTS };
