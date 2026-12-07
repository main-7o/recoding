// `recoding init --agent X` / `recoding uninstall --agent X`: puts recoding's hook into another
// coding agent's project hook config (merged, never replacing what is there) and takes it out again.
// The hook is copied into .recoding/bin so the config keeps working wherever recoding itself lives.
'use strict';
const fs = require('fs');
const path = require('path');

const MARK = /[\\/]\.recoding[\\/]bin[\\/]hook\.js/;

const AGENTS = {
  gemini: {
    file: '.gemini/settings.json',
    note: 'Gemini CLI asks once before running new project hooks.',
    add: (cfg, cmd) => {
      cfg.hooks = cfg.hooks || {};
      const h = { name: 'recoding', type: 'command', command: cmd, timeout: 10000 };
      push(cfg.hooks, 'BeforeTool', { matcher: 'write_file|replace', hooks: [h] });
      push(cfg.hooks, 'AfterTool', { matcher: 'write_file|replace|read_file|grep_search|search_file_content|run_shell_command', hooks: [h] });
    },
  },
  codex: {
    file: '.codex/hooks.json',
    note: 'Codex skips new project hooks until you trust them: run /hooks in Codex and trust "recoding".',
    add: (cfg, cmd) => {
      cfg.hooks = cfg.hooks || {};
      const h = { type: 'command', command: cmd, timeout: 10 };
      push(cfg.hooks, 'PreToolUse', { matcher: 'apply_patch', hooks: [h] });
      push(cfg.hooks, 'PostToolUse', { matcher: 'apply_patch|Bash', hooks: [h] });
    },
  },
  copilot: {
    file: '.github/hooks/recoding.json', // its own file: Copilot reads every .github/hooks/*.json
    note: 'Repository hooks run in trusted workspaces (Copilot CLI, cloud agent, VS Code agent).',
    // PascalCase events make Copilot send Claude-style payloads (tool_name, tool_input, event name)
    add: (cfg, cmd) => {
      cfg.version = 1;
      cfg.hooks = cfg.hooks || {};
      push(cfg.hooks, 'PreToolUse', { type: 'command', command: cmd, timeoutSec: 10 });
      push(cfg.hooks, 'PostToolUse', { type: 'command', command: cmd, timeoutSec: 10 });
    },
  },
  cursor: {
    file: '.cursor/hooks.json',
    note: 'Cursor support follows its earlier hooks docs and has not been tried in Cursor itself yet.',
    add: (cfg, cmd) => {
      cfg.version = cfg.version || 1;
      cfg.hooks = cfg.hooks || {};
      for (const ev of ['afterFileEdit', 'beforeReadFile', 'afterShellExecution']) push(cfg.hooks, ev, { command: cmd });
    },
  },
};

const hasMark = (e) => MARK.test(String(e && e.command)) || (Array.isArray(e && e.hooks) && e.hooks.some(hasMark));
function push(hooks, ev, entry) {
  hooks[ev] = (hooks[ev] || []).filter((e) => !hasMark(e)); // re-running init replaces our entry
  hooks[ev].push(entry);
}

// Removes our entries (flat or nested in matcher groups); drops groups and events left empty.
function strip(cfg) {
  for (const ev of Object.keys(cfg.hooks || {})) {
    if (!Array.isArray(cfg.hooks[ev])) continue;
    cfg.hooks[ev] = cfg.hooks[ev].flatMap((e) => {
      if (MARK.test(String(e.command))) return [];
      if (Array.isArray(e.hooks)) { const rest = e.hooks.filter((h) => !MARK.test(String(h.command))); return rest.length ? [{ ...e, hooks: rest }] : []; }
      return [e];
    });
    if (!cfg.hooks[ev].length) delete cfg.hooks[ev];
  }
  if (cfg.hooks && !Object.keys(cfg.hooks).length) delete cfg.hooks;
  return cfg;
}

function readJson(f) {
  if (!fs.existsSync(f)) return {};
  const s = fs.readFileSync(f, 'utf8');
  if (!s.trim()) return {};
  try { return JSON.parse(s); } catch (e) { throw new Error(`${f} is not plain JSON (${e.message}); add the hook by hand`); }
}

const pick = (agent) => {
  if (!AGENTS[agent]) throw new Error(`unknown agent "${agent}" (cursor, gemini, codex, copilot)`);
  return AGENTS[agent];
};

function init(root, agent) {
  const a = pick(agent);
  const f = path.join(root, a.file);
  const cfg = readJson(f); // fail before touching anything
  const bin = path.join(root, '.recoding', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(root, '.recoding', '.gitignore'), '*\n');
  for (const n of ['hook.js', 'redact.js']) fs.copyFileSync(path.join(__dirname, n), path.join(bin, n));
  a.add(cfg, `node "${path.join(bin, 'hook.js')}" --agent ${agent}`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n');
  return { file: a.file, note: a.note };
}

function uninstall(root, agent) {
  const a = pick(agent);
  const f = path.join(root, a.file);
  if (!fs.existsSync(f)) return { file: a.file, removed: false };
  const cfg = strip(readJson(f));
  const left = Object.keys(cfg).filter((k) => k !== 'version');
  if (!left.length && (agent === 'copilot' || agent === 'cursor')) { fs.rmSync(f); return { file: a.file, removed: true, deleted: true }; }
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n');
  return { file: a.file, removed: true };
}

module.exports = { init, uninstall, strip, AGENTS };
