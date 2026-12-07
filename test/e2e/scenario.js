// End-to-end scenario: drives hook.js the way Claude Code would, covering edge cases, then you render it.
// usage: node test/e2e/scenario.js <empty-dir>   then in that dir: CLAUDE_PROJECT_DIR=. node scripts/recoding.js render
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const dir = path.resolve(process.argv[2] || die());
function die() { console.error("usage: node test/e2e/scenario.js <dir>"); process.exit(1); }
const HOOK = path.join(__dirname, "..", "..", "scripts", "hook.js"), CLI = path.join(__dirname, "..", "..", "scripts", "recoding.js");
if (fs.existsSync(dir) && fs.readdirSync(dir).length) { console.error('refusing to use a non-empty folder: ' + dir); process.exit(1); }
fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
fs.writeFileSync(path.join(dir, 'README.md'), '# stress\n\nEdge cases for recoding.\n');
fs.writeFileSync(path.join(dir, 'build', 'config.js'), 'module.exports = { target: "es2020" };\n');
fs.writeFileSync(path.join(dir, '.env'), 'PORT=3000\n');
const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
spawnSync(process.execPath, [CLI, 'start', '--fresh'], { env, cwd: dir });
const h = (ev) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: dir, ...ev }), env });
const f = (rel) => path.join(dir, rel);
const write = (rel, content, tool = 'Write') => {
  h({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { file_path: f(rel) } });
  fs.mkdirSync(path.dirname(f(rel)), { recursive: true });
  fs.writeFileSync(f(rel), content);
  h({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { file_path: f(rel) } });
};
const edit = (rel, fn) => write(rel, fn(fs.readFileSync(f(rel), 'utf8')), 'Edit');
const read = (rel) => h({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: f(rel) } });
const bash = (command, out) => h({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: out, stderr: '' } });

read('README.md');
// CRLF, tabs, non-ASCII comment and emoji
write('src/util.js', '// 문자열 도구 ✨\r\nfunction pad(s, n) {\r\n\treturn String(s).padStart(n, "0");\r\n}\r\n\r\nmodule.exports = { pad };\r\n');
// existing file inside an excluded folder name
edit('build/config.js', (s) => s.replace('es2020', 'es2022'));
// secrets in command output (fake values)
bash('npm run deploy', 'Deploying with key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789\nGITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyzAB\ndone');
// progress output with carriage returns and ANSI colours
bash('npm install', 'added 1 package\r\x1b[32m[####      ] 40%\x1b[0m\r[##########] 100%\nfound 0 vulnerabilities');
// secret file edit (fake value)
edit('.env', (s) => s + 'API_KEY=super-secret-value-123\n');
edit('src/util.js', (s) => s.replace('module.exports = { pad };', 'function trim(s) {\r\n\treturn String(s).trim();\r\n}\r\n\r\nmodule.exports = { pad, trim };'));
// deep new folder
write('src/lib/deep/x.ts', 'export const answer: number = 42;\n');
h({ hook_event_name: 'PostToolUse', tool_name: 'Grep', tool_input: { pattern: 'pad\\(' } });
// a long new file (~250 lines) to see how long typing takes
let big = '';
for (let i = 0; i < 50; i++) big += `export function handler${i}(req, res) {\n  const id = req.params.id;\n  res.json({ ok: true, id, n: ${i} });\n}\n\n`;
write('src/routes.js', big);
bash('node --test', 'ok 1 - pad\nok 2 - trim\n# pass 2');
// refactor: an identifier renamed everywhere (Find/Replace) and a function moved (cut/paste)
let store = 'const cache = new Map();\n\n';
for (const n of ['user', 'post', 'tag']) store += `function ${n}Key(id) {\n  const key = loadItem('${n}', id);\n  cache.set(key, loadItem(key));\n  return key;\n}\n\n`;
store += 'module.exports = { userKey, postKey, tagKey, loadItem };\n';
write('src/store.js', store);
edit('src/store.js', (s) => { s = s.split('loadItem').join('fetchItem'); const i = s.indexOf('function userKey'), j = s.indexOf('function postKey'); const blk = s.slice(i, j); s = s.slice(0, i) + s.slice(j); const k = s.indexOf('module.exports'); return s.slice(0, k) + blk + s.slice(k); });
bash('node --test', 'ok 3 - store\n# pass 3');
spawnSync(process.execPath, [CLI, 'stop'], { env, cwd: dir });
console.log('scenario ready in ' + dir);
