'use strict';
// Payload shapes from each agent's hook docs (2026-12): Gemini CLI, Codex, Copilot, Cursor.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { patchFiles, unapply } = require('../scripts/hook');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook.js');
const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });
const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recoding-agents-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, '.recoding'));
  fs.writeFileSync(path.join(dir, '.recoding', 'active'), '');
  return dir;
};
const run = (dir, agent, ev, env = {}) => {
  const e = { ...process.env, ...env };
  delete e.CLAUDE_PROJECT_DIR; delete e.GEMINI_PROJECT_DIR;
  return spawnSync(process.execPath, [HOOK, '--agent', agent], { input: JSON.stringify(ev), env: { ...e, ...env }, encoding: 'utf8' });
};
const events = (dir) => {
  const f = path.join(dir, '.recoding', 'timeline.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};
const bases = (dir) => {
  const b = path.join(dir, '.recoding', 'base');
  return fs.existsSync(b) ? fs.readdirSync(b).map((f) => JSON.parse(fs.readFileSync(path.join(b, f), 'utf8'))) : [];
};

test('gemini cli: BeforeTool/AfterTool with its tool names; stdout is JSON', () => {
  const dir = setup(), file = path.join(dir, 'a.js');
  fs.writeFileSync(file, 'old\n');
  const env = { GEMINI_PROJECT_DIR: dir };
  const common = { session_id: 's', transcript_path: '', cwd: dir, timestamp: '2026-12-07T00:00:00Z' };
  const pre = run(dir, 'gemini', { ...common, hook_event_name: 'BeforeTool', tool_name: 'replace', tool_input: { file_path: file, old_string: 'old', new_string: 'new' } }, env);
  assert.strictEqual(pre.stdout, '{}');
  fs.writeFileSync(file, 'new\n');
  run(dir, 'gemini', { ...common, hook_event_name: 'AfterTool', tool_name: 'replace', tool_input: { file_path: file }, tool_response: { llmContent: 'ok', returnDisplay: 'ok' } }, env);
  run(dir, 'gemini', { ...common, hook_event_name: 'AfterTool', tool_name: 'read_file', tool_input: { file_path: 'a.js', start_line: 3 }, tool_response: {} }, env);
  run(dir, 'gemini', { ...common, hook_event_name: 'AfterTool', tool_name: 'grep_search', tool_input: { pattern: 'new' }, tool_response: {} }, env);
  run(dir, 'gemini', { ...common, hook_event_name: 'AfterTool', tool_name: 'run_shell_command', tool_input: { command: 'npm test' }, tool_response: { llmContent: 'x', returnDisplay: 'pass 3' } }, env);
  assert.deepStrictEqual(events(dir).map((e) => e.type), ['edit', 'read', 'search', 'cmd']);
  assert.strictEqual(events(dir)[1].offset, 3);
  assert.strictEqual(events(dir)[3].output, 'pass 3');
  assert.strictEqual(bases(dir)[0].content, 'old\n');
});

test('codex: apply_patch edits every file in the patch; Bash commands', () => {
  const dir = setup();
  fs.writeFileSync(path.join(dir, 'a.py'), 'x = 1\n');
  const patch = '*** Begin Patch\n*** Update File: a.py\n@@\n-x = 1\n+x = 2\n*** Add File: b.py\n+y = 1\n*** End Patch';
  const common = { session_id: 's', cwd: dir, model: 'm', turn_id: 't', tool_use_id: 'u', permission_mode: 'default' };
  run(dir, 'codex', { ...common, hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch } });
  fs.writeFileSync(path.join(dir, 'a.py'), 'x = 2\n');
  fs.writeFileSync(path.join(dir, 'b.py'), 'y = 1\n');
  run(dir, 'codex', { ...common, hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: patch }, tool_response: 'Success' });
  run(dir, 'codex', { ...common, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'pytest -q' }, tool_response: '1 passed' });
  assert.deepStrictEqual(events(dir).map((e) => [e.type, e.file || e.command]), [['edit', 'a.py'], ['edit', 'b.py'], ['cmd', 'pytest -q']]);
  assert.deepStrictEqual(bases(dir).map((b) => [b.file, b.content]).sort(), [['a.py', 'x = 1\n'], ['b.py', null]]);
  assert.deepStrictEqual(patchFiles('*** Update File: src/x.js\n*** Move to: src/y.js'), ['src/x.js', 'src/y.js']);
});

test('copilot: camelCase payload with toolArgs as a JSON string; PascalCase form too', () => {
  const dir = setup(), file = path.join(dir, 'c.ts');
  fs.writeFileSync(file, 'let a = 1;\n');
  const pre = run(dir, 'copilot', { sessionId: 's', timestamp: 1, cwd: dir, toolName: 'edit', toolArgs: JSON.stringify({ path: file }), hook_event_name: undefined, hookEvent: 'x' });
  assert.strictEqual(pre.stdout, '{}');
  // camelCase payloads carry no event name: recoding installs the PascalCase events, which do
  run(dir, 'copilot', { hook_event_name: 'PreToolUse', session_id: 's', cwd: dir, tool_name: 'Edit', tool_input: { path: file } });
  fs.writeFileSync(file, 'let a = 2;\n');
  run(dir, 'copilot', { hook_event_name: 'PostToolUse', session_id: 's', cwd: dir, tool_name: 'Edit', tool_input: { path: file }, tool_result: { result_type: 'success', text_result_for_llm: 'ok' } });
  run(dir, 'copilot', { hook_event_name: 'PostToolUse', session_id: 's', cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm run build' }, tool_result: { result_type: 'success', text_result_for_llm: 'built' } });
  assert.deepStrictEqual(events(dir).map((e) => e.type), ['edit', 'cmd']);
  assert.strictEqual(events(dir)[1].output, 'built');
  assert.strictEqual(bases(dir)[0].content, 'let a = 1;\n');
});

test('cursor: afterFileEdit rebuilds the old file from its edits', () => {
  const dir = setup(), file = path.join(dir, 'd.js');
  fs.writeFileSync(file, 'const a = 2;\nconst b = 3;\n');
  const common = { conversation_id: 'c', generation_id: 'g', workspace_roots: [dir] };
  run(dir, 'cursor', { ...common, hook_event_name: 'afterFileEdit', file_path: file, edits: [{ old_string: 'const a = 1;', new_string: 'const a = 2;' }, { old_string: 'b = 0', new_string: 'b = 3' }] });
  const r = run(dir, 'cursor', { ...common, hook_event_name: 'beforeReadFile', file_path: file, content: '' });
  assert.strictEqual(r.stdout, '{"permission":"allow"}');
  run(dir, 'cursor', { ...common, hook_event_name: 'afterShellExecution', command: 'npm test', output: 'ok' });
  assert.deepStrictEqual(events(dir).map((e) => e.type), ['edit', 'read', 'cmd']);
  assert.strictEqual(bases(dir)[0].content, 'const a = 1;\nconst b = 0;\n');
  assert.strictEqual(unapply('x', [{ old_string: 'a', new_string: 'zz' }]), null, 'unknown edit leaves no baseline');
});

const CLI = path.join(__dirname, '..', 'scripts', 'recoding.js');
const cli = (dir, ...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, encoding: 'utf8' });

test('init merges into existing agent configs, the installed hook finds its project, uninstall restores', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recoding-init-'));
  const mine = { hooks: { BeforeTool: [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: './guard.sh' }] }] }, theme: 'dark' };
  fs.mkdirSync(path.join(dir, '.gemini'));
  fs.writeFileSync(path.join(dir, '.gemini', 'settings.json'), JSON.stringify(mine));
  for (const a of ['gemini', 'codex', 'copilot', 'cursor']) {
    assert.strictEqual(cli(dir, 'init', '--agent', a).status, 0);
    assert.strictEqual(cli(dir, 'init', '--agent', a).status, 0, 'init twice is fine');
  }
  const g = JSON.parse(fs.readFileSync(path.join(dir, '.gemini', 'settings.json'), 'utf8'));
  assert.strictEqual(g.theme, 'dark');
  assert.strictEqual(g.hooks.BeforeTool.length, 2, 'user hook kept, ours added once');
  const cmd = JSON.parse(fs.readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8')).hooks.PostToolUse[0].hooks[0].command;

  // the installed copy, run from a subfolder with no project env var (like Codex)
  cli(dir, 'start');
  fs.mkdirSync(path.join(dir, 'sub'));
  const bin = cmd.match(/"([^"]+)"/)[1];
  const env = { ...process.env }; delete env.CLAUDE_PROJECT_DIR; delete env.GEMINI_PROJECT_DIR;
  spawnSync(process.execPath, [bin, '--agent', 'codex'], { input: JSON.stringify({ hook_event_name: 'PostToolUse', cwd: path.join(dir, 'sub'), tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: 'ok' }), env });
  assert.deepStrictEqual(events(dir).map((e) => e.command), ['make']);

  assert.strictEqual(cli(dir, 'init', '--agent', 'nope').status, 1);
  for (const a of ['gemini', 'codex', 'copilot', 'cursor']) assert.strictEqual(cli(dir, 'uninstall', '--agent', a).status, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.gemini', 'settings.json'), 'utf8')), mine);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8')), {});
  assert.ok(!fs.existsSync(path.join(dir, '.github', 'hooks', 'recoding.json')));
  assert.ok(!fs.existsSync(path.join(dir, '.cursor', 'hooks.json')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('watch records edits made by anything, with the old content as baseline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recoding-watch-'));
  fs.writeFileSync(path.join(dir, 'w.js'), 'one\n');
  fs.writeFileSync(path.join(dir, '.env'), 'X=1\n');
  cli(dir, 'start');
  const { spawn } = require('child_process');
  const p = spawn(process.execPath, [CLI, 'watch'], { cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  await new Promise((res) => p.stdout.once('data', res));
  fs.writeFileSync(path.join(dir, 'w.js'), 'two\n');
  fs.writeFileSync(path.join(dir, '.env'), 'X=2\n');
  fs.mkdirSync(path.join(dir, 'node_modules')); fs.writeFileSync(path.join(dir, 'node_modules', 'x.js'), 'x');
  for (let i = 0; i < 50 && !events(dir).length; i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 500));
  const gone = new Promise((r) => p.once('exit', r));
  p.kill();
  await gone;
  assert.deepStrictEqual(events(dir).map((e) => [e.file, e.content]), [['w.js', 'two\n']]);
  assert.strictEqual(bases(dir)[0].content, 'one\n');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
