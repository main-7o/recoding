#!/usr/bin/env node
// Claude Code hook: appends what Claude does to <project>/.recoding/timeline.jsonl
// while recording is active (.recoding/active exists). Must never break Claude's tools,
// so every failure is swallowed and the hook always exits 0.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Read-only inspection commands Claude uses as tools; a human would look in the editor instead.
const TOOLY = /^(cat|head|tail|less|more|grep|egrep|rg|find|sed|awk|wc|which|where|file|stat|Get-Content|gc|Select-String|sls|Get-Command|Test-Path|Resolve-Path)\b/i;
const MAX_TEXT = 2 * 1024 * 1024; // skip snapshots of huge files

function main(input) {
  const ev = JSON.parse(input);
  const root = process.env.CLAUDE_PROJECT_DIR || ev.cwd || process.cwd();
  const dir = path.join(root, '.recoding');
  if (!fs.existsSync(path.join(dir, 'active'))) return;

  const ti = ev.tool_input || {};
  const rel = (p) => {
    if (!p) return null;
    const r = path.relative(root, path.resolve(root, p));
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return null;
    const f = r.split(path.sep).join('/');
    return f.startsWith('.recoding/') || f.startsWith('.git/') ? null : f;
  };
  const readText = (abs) => {
    try {
      const st = fs.statSync(abs);
      if (st.size > MAX_TEXT) return undefined;
      const s = fs.readFileSync(abs, 'utf8');
      return s.includes('\0') ? undefined : s; // binary
    } catch { return null; } // missing
  };
  const append = (obj) => fs.appendFileSync(path.join(dir, 'timeline.jsonl'), JSON.stringify({ t: Date.now(), ...obj }) + '\n');

  const tool = ev.tool_name;
  const isEdit = /^(Write|Edit|MultiEdit)$/.test(tool);

  if (ev.hook_event_name === 'PreToolUse') {
    if (!isEdit) return;
    const f = rel(ti.file_path);
    if (!f) return;
    const content = readText(path.join(root, f));
    if (content === undefined) return;
    fs.mkdirSync(path.join(dir, 'base'), { recursive: true });
    const id = crypto.createHash('sha1').update(f).digest('hex');
    try {
      // 'wx' = only the first touch of a file records its baseline (race-free)
      fs.writeFileSync(path.join(dir, 'base', id + '.json'), JSON.stringify({ file: f, content }), { flag: 'wx' });
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    return;
  }

  if (ev.hook_event_name !== 'PostToolUse') return;

  if (isEdit) {
    const f = rel(ti.file_path);
    if (!f) return;
    const content = readText(path.join(root, f));
    if (typeof content === 'string') append({ type: 'edit', file: f, content });
  } else if (tool === 'Read') {
    const f = rel(ti.file_path);
    if (f) append({ type: 'read', file: f, offset: ti.offset || 1, limit: ti.limit || 0 });
  } else if (tool === 'Grep') {
    if (ti.pattern) append({ type: 'search', query: String(ti.pattern) });
  } else if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(ti.command || '').trim();
    if (!cmd || TOOLY.test(cmd) || cmd.includes('recoding.js')) return;
    const r = ev.tool_response || {};
    let out = typeof r === 'string' ? r : [r.stdout, r.stderr].filter(Boolean).join('\n');
    if (!out && typeof r === 'object' && r.output) out = String(r.output);
    append({ type: 'cmd', shell: tool === 'PowerShell' ? 'powershell' : 'bash', command: cmd, output: String(out || '').slice(0, 200000) });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (buf += d));
process.stdin.on('end', () => {
  try { main(buf); } catch (e) {
    try { process.stderr.write('[recoding] ' + e.message + '\n'); } catch {}
  }
  process.exit(0);
});
