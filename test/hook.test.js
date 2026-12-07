'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook.js');
const hook = (dir, ev) => spawnSync(process.execPath, [HOOK], {
  input: JSON.stringify({ cwd: dir, ...ev }), env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, encoding: 'utf8',
});
const lines = (dir) => {
  const f = path.join(dir, '.recoding', 'timeline.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

test('records edits, baselines and commands only while active', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recoding-test-'));
  const file = path.join(dir, 'a.js');
  fs.writeFileSync(file, 'old\n');

  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: file } });
  assert.strictEqual(lines(dir).length, 0, 'inactive: nothing recorded');

  fs.mkdirSync(path.join(dir, '.recoding'));
  fs.writeFileSync(path.join(dir, '.recoding', 'active'), '');

  const pre = hook(dir, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file } });
  assert.strictEqual(pre.status, 0);
  fs.writeFileSync(file, 'new\n');
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file } });
  hook(dir, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file } }); // 2nd touch: baseline unchanged
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok', stderr: '' } });
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat a.js' }, tool_response: { stdout: 'new' } });
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: path.join(os.tmpdir(), 'outside.js') } });
  assert.strictEqual(hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Bash' }).status, 0, 'malformed input still exits 0');

  const ev = lines(dir);
  assert.deepStrictEqual(ev.map((e) => e.type), ['edit', 'cmd']);
  assert.strictEqual(ev[0].file, 'a.js');
  assert.strictEqual(ev[0].content, 'new\n');
  assert.strictEqual(ev[1].output, 'ok');
  const bases = fs.readdirSync(path.join(dir, '.recoding', 'base'));
  assert.strictEqual(bases.length, 1);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.recoding', 'base', bases[0]), 'utf8')).content, 'old\n');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('strips Code Mode cd prefixes and reminds about an active recording', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recoding-test-'));
  fs.mkdirSync(path.join(dir, '.recoding'));
  fs.writeFileSync(path.join(dir, '.recoding', 'active'), '2026-12-07T00:00:00Z');
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: "cd 'app' && npm test" }, tool_response: { stdout: 'ok', stderr: '' } });
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: "cd 'app' && cat a.js" }, tool_response: 'x' });
  assert.deepStrictEqual(lines(dir).map((e) => e.command), ['npm test']);
  assert.match(hook(dir, { hook_event_name: 'SessionStart' }).stdout, /recoding is recording/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('never records secret files or raw tokens', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recoding-test-'));
  fs.mkdirSync(path.join(dir, '.recoding'));
  fs.writeFileSync(path.join(dir, '.recoding', 'active'), '');
  const env = path.join(dir, '.env');
  fs.writeFileSync(env, 'A=1\n');
  hook(dir, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: env } });
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: env } });
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: env } });
  const tok = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzAB';
  hook(dir, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm run deploy' }, tool_response: { stdout: 'token ' + tok, stderr: '' } });
  const ev = lines(dir);
  assert.deepStrictEqual(ev.map((e) => e.type), ['cmd']);
  assert.ok(!ev[0].output.includes(tok));
  assert.ok(!fs.existsSync(path.join(dir, '.recoding', 'base')), 'no baseline for .env');
  fs.rmSync(dir, { recursive: true, force: true });
});
