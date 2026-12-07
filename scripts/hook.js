#!/usr/bin/env node
// Coding-agent hook: appends what the agent does to <project>/.recoding/timeline.jsonl
// while recording is active (.recoding/active exists). Must never break the agent's tools,
// so every failure is swallowed and the hook always exits 0.
// Claude Code by default; `--agent gemini|codex|copilot|cursor` reads that agent's payload.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { redact, isSecretFile } = require('./redact');

// Read-only inspection commands agents use as tools; a human would look in the editor instead.
const TOOLY = /^(cat|head|tail|less|more|grep|egrep|rg|find|sed|awk|wc|which|where|file|stat|Get-Content|gc|Select-String|sls|Get-Command|Test-Path|Resolve-Path)\b/i;
const MAX_TEXT = 2 * 1024 * 1024; // skip snapshots of huge files

const argAgent = () => { const i = process.argv.indexOf('--agent'); return i > 0 ? process.argv[i + 1] : 'claude'; };
const fileOf = (ti) => ti.file_path || ti.path || ti.filePath || ti.absolute_path || ti.target_file;
const outputOf = (r) => {
  if (r == null) return '';
  if (typeof r === 'string') return r;
  if (r.stdout !== undefined || r.stderr !== undefined) return [r.stdout, r.stderr].filter(Boolean).join('\n');
  return String(r.output ?? r.returnDisplay ?? r.llmContent ?? r.textResultForLlm ?? r.text_result_for_llm ?? '');
};

// Files touched by a Codex apply_patch ("*** Update File: x", "*** Add File: x", "*** Move to: y").
const patchFiles = (patch) => [...String(patch || '').matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map((m) => (m[1] || m[2]).trim());

// Every agent's payload -> { phase: 'pre'|'post'|'start', kind: 'edit'|'read'|'search'|'cmd', files, ... }
function normalize(ev, agent) {
  const name = ev.hook_event_name || '';
  const phase = /^(PreToolUse|BeforeTool|preToolUse|beforeReadFile)$/.test(name) ? 'pre'
    : /^(PostToolUse|AfterTool|postToolUse|afterFileEdit|afterShellExecution)$/.test(name) ? 'post'
    : /^(SessionStart|sessionStart)$/.test(name) ? 'start' : null;
  if (!phase) return null;
  if (phase === 'start') return { phase };
  let ti = ev.tool_input ?? ev.toolArgs ?? {};
  if (typeof ti === 'string') { try { ti = JSON.parse(ti); } catch { ti = { command: ti }; } }
  const tool = String(ev.tool_name || ev.toolName || '');
  const out = outputOf(ev.tool_response ?? ev.toolResult ?? ev.tool_result ?? ev.output);
  if (name === 'afterFileEdit') return { phase, kind: 'edit', files: [ev.file_path], edits: ev.edits || [] }; // Cursor
  if (name === 'beforeReadFile') return { phase: 'post', kind: 'read', files: [ev.file_path] };
  if (name === 'afterShellExecution') return { phase, kind: 'cmd', command: ev.command, output: out, shell: 'bash' };
  if (agent === 'codex' && tool === 'apply_patch') return { phase, kind: 'edit', files: patchFiles(ti.command || ti.patch || ti.input) };
  if (/^(Write|Edit|MultiEdit|write_file|replace|create|edit|str_replace|apply_patch)$/.test(tool)) return { phase, kind: 'edit', files: [fileOf(ti)] };
  if (/^(Read|read_file|view)$/.test(tool)) return { phase, kind: 'read', files: [fileOf(ti)], offset: ti.offset || ti.start_line || 1, limit: ti.limit || 0 };
  if (/^(Grep|grep_search|search_file_content|grep)$/.test(tool)) return ti.pattern ? { phase, kind: 'search', query: String(ti.pattern) } : null;
  if (/^(Bash|PowerShell|run_shell_command|bash|powershell|shell|exec_command)$/.test(tool)) {
    return { phase, kind: 'cmd', command: Array.isArray(ti.command) ? ti.command.join(' ') : ti.command, output: out, shell: /powershell/i.test(tool) ? 'powershell' : 'bash' };
  }
  return null;
}

// Cursor reports an edit after the fact with its replacements; undo them to get the file as it was.
function unapply(content, edits) {
  let s = content;
  for (const e of [...edits].reverse()) {
    if (typeof e.new_string !== 'string' || typeof e.old_string !== 'string') return null;
    const i = e.new_string ? s.lastIndexOf(e.new_string) : -1;
    if (i < 0) return null;
    s = s.slice(0, i) + e.old_string + s.slice(i + e.new_string.length);
  }
  return s;
}

function main(input, agent) {
  const ev = JSON.parse(input);
  // a copy installed by `recoding init` lives in <project>/.recoding/bin: that settles the root
  const own = path.basename(path.dirname(__dirname)) === '.recoding' ? path.dirname(path.dirname(__dirname)) : null;
  const root = own || process.env.CLAUDE_PROJECT_DIR || process.env.GEMINI_PROJECT_DIR || (ev.workspace_roots && ev.workspace_roots[0]) || ev.cwd || process.cwd();
  const dir = path.join(root, '.recoding');
  if (!fs.existsSync(path.join(dir, 'active'))) return;
  const n = normalize(ev, agent);
  if (!n) return;
  if (n.phase === 'start') { // so a forgotten recording doesn't go on silently (plain stdout is context only for Claude Code)
    if (agent === 'claude') process.stdout.write(`recoding is recording this project (since ${fs.readFileSync(path.join(dir, 'active'), 'utf8').trim()}). Follow the recoding skill while it is on; /recoding:stop turns it off.\n`);
    return;
  }

  const base = ev.cwd || root;
  const rel = (p) => {
    if (!p) return null;
    const r = path.relative(root, path.resolve(base, p));
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return null;
    const f = r.split(path.sep).join('/');
    return f.startsWith('.recoding/') || f.startsWith('.git/') || isSecretFile(f) ? null : f;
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
  const baseline = (f, content) => {
    fs.mkdirSync(path.join(dir, 'base'), { recursive: true });
    const id = crypto.createHash('sha1').update(f).digest('hex');
    try {
      // 'wx' = only the first touch of a file records its baseline (race-free)
      fs.writeFileSync(path.join(dir, 'base', id + '.json'), JSON.stringify({ file: f, content }), { flag: 'wx' });
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  };

  if (n.kind === 'edit') {
    for (const f of (n.files || []).map(rel).filter(Boolean)) {
      const content = readText(path.join(root, f));
      if (content === undefined) continue;
      if (n.phase === 'pre') { baseline(f, content); continue; }
      if (n.edits && typeof content === 'string') { const was = unapply(content, n.edits); if (was !== null) baseline(f, was); }
      if (typeof content === 'string') append({ type: 'edit', file: f, content });
    }
    return;
  }
  if (n.phase !== 'post') return;
  if (n.kind === 'read') {
    const f = rel(n.files[0]);
    if (f) append({ type: 'read', file: f, offset: n.offset || 1, limit: n.limit || 0 });
  } else if (n.kind === 'search') {
    append({ type: 'search', query: n.query });
  } else if (n.kind === 'cmd') {
    // Code Mode sends calls as "cd 'dir' && cmd"; a person would just type cmd
    const cmd = String(n.command || '').trim().replace(/^(cd\s+('[^']*'|"[^"]*"|[^\s;&|]+)\s*&&\s*)+/, '');
    if (!cmd || TOOLY.test(cmd) || cmd.includes('recoding.js') || /\brecoding\s+(start|stop|status|render|init)\b/.test(cmd)) return;
    append({ type: 'cmd', shell: n.shell, command: redact(cmd), output: redact(String(n.output || '').slice(0, 200000)) });
  }
}

if (require.main === module) {
  const agent = argAgent();
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (buf += d));
  process.stdin.on('end', () => {
    try { main(buf, agent); } catch (e) {
      try { process.stderr.write('[recoding] ' + e.message + '\n'); } catch {}
    }
    // Gemini CLI and Copilot parse stdout as JSON; Cursor expects a permission answer before reads
    if (agent === 'gemini' || agent === 'copilot') process.stdout.write('{}');
    if (agent === 'cursor') process.stdout.write(buf.includes('"beforeReadFile"') ? '{"permission":"allow"}' : '{}');
    process.exit(0);
  });
}

module.exports = { normalize, patchFiles, unapply };
