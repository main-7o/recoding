// `recoding render --html`: the same human-like replay as a single HTML page (Monaco editor from
// a CDN) instead of a video. No VS Code or ffmpeg needed; host it anywhere or open it locally.
'use strict';
const fs = require('fs');
const path = require('path');
const planner = require('../player/planner');

// Plan every edit and pack the actions small: runs of typed characters become one op.
function timeline({ events, base, root, plannerOpts, redact, scrub }) {
  const files = {}, state = {};
  const known = (f) => {
    if (f in state) return;
    let s = null;
    if (f in base) s = base[f];
    else { try { s = fs.readFileSync(path.join(root, f), 'utf8'); } catch {} }
    state[f] = s === null ? null : planner.norm(redact(s));
    files[f] = state[f];
  };
  const steps = [];
  let seed = 0;
  for (const e of events) {
    if (e.type === 'edit') {
      known(e.file);
      const after = planner.norm(redact(e.content));
      const ops = [];
      for (const a of planner.plan(state[e.file] || '', after, { ...plannerOpts, seed: ++seed, file: e.file })) {
        const d = Math.round(a.d || 0), last = ops[ops.length - 1];
        if (a.k === 'check' || a.k === 'save') continue;
        if (a.k === 'ins' && a.t.length === 1 && last && last[0] === 'i') { last[1] += a.t; last[2].push(d); continue; }
        if (a.k === 'ins' && a.t.length === 1) ops.push(['i', a.t, [d]]);
        else if (a.k === 'ins' || a.k === 'complete') ops.push(['t', a.t, d]);
        else if (a.k === 'paste') ops.push(['p', a.t === undefined ? null : a.t, d]);
        else if (a.k === 'move') ops.push(['m', a.pos.line, a.pos.ch, d]);
        else if (a.k === 'select') ops.push(['s', a.from.line, a.from.ch, a.to.line, a.to.ch, d]);
        else if (a.k === 'copy') ops.push(['c', d]);
        else if (a.k === 'del') ops.push(['d', d]);
        else if (a.k === 'bs') ops.push(['b', d]);
        else if (a.k === 'peek') ops.push(['k', a.line, d]);
        else if (a.k === 'replace') ops.push(['r', a.from, a.to, d]);
        else if (a.k === 'pause') ops.push(['w', d]);
      }
      steps.push({ type: 'edit', file: e.file, ops, after });
      state[e.file] = after;
    } else if (e.type === 'read') {
      known(e.file);
      if (state[e.file] !== null) steps.push({ type: 'read', file: e.file, line: Math.max(0, (e.offset || 1) - 1) });
    } else if (e.type === 'search') steps.push({ type: 'search', query: e.query });
    else if (e.type === 'cmd') steps.push({ type: 'cmd', command: scrub(redact(e.command)), output: scrub(redact(e.output || '')).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') });
  }
  return { files, steps };
}

function buildHtml(opts) {
  const data = { name: opts.name, speed: opts.speed, prompt: opts.prompt, ...timeline(opts) };
  const json = JSON.stringify(data).replace(/</g, String.fromCharCode(92) + 'u003c'); // "<" as a JSON escape: no </script> inside the data block
  return fs.readFileSync(path.join(__dirname, '..', 'player', 'web.html'), 'utf8')
    .replace('__TITLE__', () => esc(opts.name) + ' - recoding')
    .replace('__DATA__', () => json);
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

module.exports = { buildHtml, timeline };
