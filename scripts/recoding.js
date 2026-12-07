#!/usr/bin/env node
// recoding CLI: start | stop | status | render [--dry-run] [--speed N | --target 5m] [--out FILE] [--keep]
//               | watch | init --agent cursor|gemini|codex|copilot | uninstall --agent NAME
// Run from the project directory (or set CLAUDE_PROJECT_DIR).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const planner = require('../player/planner');
const { connect } = require('../player/cdp');
const { redact, isSecretFile } = require('./redact');

const ROOT = path.resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd()); // relative (e.g. '.') would make the workspace the temp folder itself
const DIR = path.join(ROOT, '.recoding');
const PLAYER = path.join(__dirname, '..', 'player');
const EXCLUDE = new Set(['.git', '.recoding', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out', 'target', '.next', '.nuxt', 'coverage', '.idea', '.vs']);

const DEFAULTS = {
  speed: 1,               // >1 replays faster (all delays are divided by it)
  fps: 30,
  output: 'recoding.mp4', // relative to the project root
  width: 1920,            // video size; VS Code is laid out at exactly this size
  height: 1080,
  background: true,       // keep the VS Code window off-screen while recording (Windows; Xvfb on Linux)
  codePath: 'code',       // VS Code CLI
  codeExe: null,          // VS Code app executable; found next to the CLI when null
  ffmpegPath: 'ffmpeg',
  reads: true,            // replay files Claude read as browsing/scrolling
  searches: true,         // replay Grep as the Search panel
  commands: true,         // replay shell commands in the terminal
  planner: {},            // cpm, typoRate, thinkRate, reviseRate, peekRate, importsLater, pasteChars
  prompts: {},            // terminal prompt per shell: { "bash": "...", "powershell": "..." }
  vscodeSettings: {},     // extra VS Code settings (theme, font size, ...)
};

const die = (m) => { console.error('recoding: ' + m); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

function config() {
  const f = path.join(DIR, 'config.json');
  let user = {};
  if (fs.existsSync(f)) { try { user = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { die('bad .recoding/config.json: ' + e.message); } }
  const c = { ...DEFAULTS, ...user };
  if (opt('--speed')) c.speed = Number(opt('--speed'));
  if (opt('--out')) c.output = opt('--out');
  if (!(c.speed > 0)) die('speed must be a positive number');
  const t = opt('--target') || (c.targetMinutes && !opt('--speed') ? String(c.targetMinutes) : ''); // --speed on the command line beats the config target
  if (t) {
    if (opt('--speed') && opt('--target')) die('use either --speed or --target, not both');
    const m = /^(\d+(?:\.\d+)?)\s*(s|m|min)?$/i.exec(t.trim());
    if (!m || !(Number(m[1]) > 0)) die(`bad target "${t}" (examples: 5m, 90s, 3)`);
    c.target = Number(m[1]) * (/^s$/i.test(m[2] || '') ? 1000 : 60000);
  }
  return c;
}

// --target: shorter takes more pasting of long insertions first, then a faster replay (capped, then not).
function fitTarget(events, base, c) {
  if (!c.target) return;
  const first = c.planner.pasteChars || planner.DEFAULTS.pasteChars;
  let ms = 0;
  for (const pc of [first, 3000, 1500, 800].filter((x) => x <= first)) {
    c.planner = { ...c.planner, pasteChars: pc };
    ms = estimate(events, base, { ...c, speed: 1 });
    if (ms / c.target <= 4) break;
  }
  c.speed = Math.max(1, Math.round((ms / c.target) * 10) / 10);
  console.log(`recoding: target ${fmt(c.target)} -> speed ${c.speed}, typing at most ${c.planner.pasteChars} chars per insertion`);
}

function load() {
  const tl = path.join(DIR, 'timeline.jsonl');
  const events = !fs.existsSync(tl) ? [] : fs.readFileSync(tl, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; } // a torn last line must not kill the render
  });
  events.sort((a, b) => a.t - b.t);
  const base = {};
  const bd = path.join(DIR, 'base');
  if (fs.existsSync(bd)) for (const f of fs.readdirSync(bd)) {
    try { const b = JSON.parse(fs.readFileSync(path.join(bd, f), 'utf8')); if (!isSecretFile(b.file)) base[b.file] = b.content; } catch {}
  }
  // timelines recorded before secret files were skipped may still hold them
  return { events: events.filter((e) => !(e.file && isSecretFile(e.file))), base };
}

function filterEvents(events, c) {
  // multi-line scripts and heredocs are how tools write files, not something people type
  const typed = (e) => !e.command.includes('\n') && e.command.length <= 300;
  return events.filter((e) => e.type === 'edit' || (e.type === 'read' && c.reads) || (e.type === 'search' && c.searches) || (e.type === 'cmd' && c.commands && typed(e)));
}

function estimate(events, base, c) {
  const state = { ...base };
  let ms = 0, n = 0;
  for (const e of events) {
    if (e.type === 'edit') {
      const before = e.file in state ? state[e.file] || '' : readOr(path.join(ROOT, e.file));
      // + opening the file, which the plan doesn't time
      const acts = planner.plan(before, e.content, { ...c.planner, seed: ++n, file: e.file });
      // the player's own caret travel (arrows, clicks, scrolling) per move/select: ~2.3s measured on a 1920x1080 render
      ms += planner.duration(acts) * 1.15 + acts.filter((a) => a.k === 'move' || a.k === 'select').length * 2300 + 4000;
      state[e.file] = e.content;
    } else if (e.type === 'read') ms += 8000;
    else if (e.type === 'search') ms += 6000;
    else if (e.type === 'cmd') ms += 4000 + e.command.length * 150 + Math.min(5000, (e.output || '').split('\n').length * 80);
  }
  return ms / c.speed;
}

const readOr = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const fmt = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}m ${s % 60}s`; };

// ---------- vsix (zip, stored entries) ----------
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf);
  let crc = ~0;
  for (const b of buf) { crc ^= b; for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1; }
  return ~crc >>> 0;
}
function zip(entries) {
  const locals = [], centrals = [];
  let off = 0;
  for (const { name, data } of entries) {
    const n = Buffer.from(name, 'utf8'), crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(0, 10); h.writeUInt16LE(0x21, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26); h.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10); cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0x21, 14); cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(n.length, 28);
    cd.writeUInt32LE(off, 42);
    locals.push(h, n, data); centrals.push(cd, n);
    off += 30 + n.length + data.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}
function buildVsix(out) {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLAYER, 'package.json'), 'utf8'));
  const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}" />
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" /></Assets>
</PackageManifest>`;
  const types = '<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json" /><Default Extension=".js" ContentType="application/javascript" /><Default Extension=".vsixmanifest" ContentType="text/xml" /></Types>';
  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(types) },
    { name: 'extension.vsixmanifest', data: Buffer.from(manifest) },
    ...fs.readdirSync(PLAYER).filter((f) => /\.(js|json)$/.test(f)).map((f) => ({ name: 'extension/' + f, data: fs.readFileSync(path.join(PLAYER, f)) })),
  ];
  fs.writeFileSync(out, zip(entries));
}

// ---------- processes ----------
const winQ = (s) => '"' + String(s).replace(/"/g, '""') + '"';
// cmd.exe breaks %~dp0 inside a .cmd invoked as a quoted bare name ("code"), so quote only real paths.
const winBin = (b) => (/[\s"]/.test(b) ? winQ(b) : b);
// `code` is a .cmd on Windows, which needs a shell; pass one quoted string to avoid arg-splitting surprises.
function spawnCode(bin, argv, opts) {
  if (process.platform !== 'win32') return spawn(bin, argv, opts);
  return spawn([winBin(bin), ...argv.map(winQ)].join(' '), { ...opts, shell: true });
}
const exited = (p) => new Promise((r) => { if (p.exitCode !== null) r(p.exitCode); else p.on('close', r); });

const WIN = process.platform === 'win32', MAC = process.platform === 'darwin';

// The VS Code app itself (not the CLI wrapper), launched directly so it takes Chromium switches.
function findCodeExe(c) {
  if (c.codeExe) return fs.existsSync(c.codeExe) ? c.codeExe : null;
  const cands = [];
  const r = spawnSync(WIN ? 'where' : 'which', [c.codePath], { encoding: 'utf8' });
  for (const cli of (r.stdout || '').split(/\r?\n/).filter(Boolean)) {
    let real = cli;
    try { real = fs.realpathSync(cli); } catch {}
    const bin = path.dirname(real);
    if (WIN) cands.push(path.join(bin, '..', 'Code.exe'), path.join(bin, '..', 'Code - Insiders.exe'));
    // the CLI lives in <App>.app/Contents/Resources/app/bin
    else if (MAC) cands.push(path.join(bin, '../../../MacOS/Electron'), path.join(bin, '../../../MacOS/Code'));
    else cands.push(path.join(bin, '..', 'code'), path.join(bin, '..', 'code-insiders'));
  }
  if (WIN) cands.push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'));
  else if (MAC) for (const a of ['/Applications', path.join(os.homedir(), 'Applications')]) cands.push(`${a}/Visual Studio Code.app/Contents/MacOS/Electron`, `${a}/Visual Studio Code.app/Contents/MacOS/Code`);
  else cands.push('/usr/share/code/code', '/snap/code/current/usr/share/code/code');
  return cands.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

const WIN32 = `Add-Type @'
using System; using System.Runtime.InteropServices;
public class RW {
  public delegate bool EP(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EP cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
`;
const ps = (script) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN32 + script], { encoding: 'utf8' }).stdout || '';
const winForeground = () => ps('[RW]::GetForegroundWindow().ToInt64()').trim();
// Moves VS Code's window(s) off-screen and hands focus back to the window the user had in front.
function winHide(pid, w, h, fg) {
  const out = ps(`$global:n = 0
[RW]::EnumWindows({ param($h, $l) $p = 0; [void][RW]::GetWindowThreadProcessId($h, [ref]$p); if ($p -eq ${pid} -and [RW]::IsWindowVisible($h)) { [void][RW]::SetWindowPos($h, [IntPtr]1, -${w + 6000}, 0, ${w}, ${h}, 0x0010); $global:n++ }; $true }, [IntPtr]::Zero) | Out-Null
${/^\d+$/.test(fg || '') && fg !== '0' ? `[void][RW]::SetForegroundWindow([IntPtr]${fg})` : ''}
$global:n`);
  return Number(out.trim().split(/\s+/).pop()) || 0;
}

// Records the page itself through the DevTools screencast, so nothing else on screen can get in.
async function capture(cdp, file, c) {
  const ff = spawn(c.ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(c.fps), '-c:v', 'mjpeg', '-i', '-',
    '-vf', `scale=${c.width}:${c.height}:force_original_aspect_ratio=decrease,pad=${c.width}:${c.height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-movflags', '+faststart', file], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '', last = null, written = 0, lagged = false;
  ff.stderr.on('data', (d) => (err += d));
  ff.stdin.on('error', () => {});
  cdp.on((m, p) => {
    if (m !== 'Page.screencastFrame') return;
    last = Buffer.from(p.data, 'base64');
    cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: c.width, maxHeight: c.height, everyNthFrame: 1 });
  const t0 = Date.now();
  // the screencast only sends frames when something changes; repeat the latest one at a fixed rate
  const timer = setInterval(() => {
    if (!last) return;
    // ffmpeg falling behind: don't queue without bound; the catch-up below repeats the newest frame, so length stays right
    if (ff.stdin.writableLength > 64 * 1024 * 1024) { lagged = true; return; }
    const due = Math.floor(((Date.now() - t0) * c.fps) / 1000);
    for (; written < due; written++) ff.stdin.write(last);
  }, 1000 / c.fps / 2);
  return {
    async stop() {
      clearInterval(timer);
      if (lagged) console.log('recoding: the encoder fell behind at times; some in-between frames were dropped');
      await cdp.send('Page.stopScreencast').catch(() => {});
      ff.stdin.end();
      await Promise.race([exited(ff), sleep(120000)]);
      if (ff.exitCode === null) ff.kill();
      return ff.exitCode === 0 ? null : err || 'ffmpeg exited with ' + ff.exitCode;
    },
  };
}
const fakeHome = WIN ? 'C:\\Users\\dev' : '/home/dev';
const fakeRoot = (name) => (WIN ? `${fakeHome}\\projects\\${name}` : `${fakeHome}/projects/${name}`);

function prompts(c, name) {
  const p = WIN
    ? { powershell: `PS ${fakeRoot(name)}> `, bash: `\x1b[32mdev@workstation \x1b[35mMINGW64 \x1b[33m~/projects/${name}\x1b[0m\r\n$ ` }
    : { powershell: `PS ${fakeRoot(name)}> `, bash: `\x1b[1;32mdev@workstation\x1b[0m:\x1b[1;34m~/projects/${name}\x1b[0m$ ` };
  return { ...p, ...c.prompts };
}

// Recorded command output contains real paths (and the user name); swap them for the fake ones.
function scrubber(name) {
  const variants = (p, to) => {
    const fwd = p.replace(/\\/g, '/');
    const list = [p, fwd, p.replace(/\//g, '\\'), fwd.replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase())];
    return [...new Set(list)].map((v) => [new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), WIN ? 'gi' : 'g'), to]);
  };
  const rules = [...variants(path.resolve(ROOT), fakeRoot(name)), ...variants(os.homedir(), fakeHome)];
  return (s) => rules.reduce((t, [re, to]) => t.replace(re, () => to), String(s || ''));
}

// Waits for the player to finish. Fails only when VS Code is gone or stops sending its heartbeat,
// so a long but healthy replay is never cut off by a guessed timeout.
async function waitDone(files, isGone, limit) {
  const t0 = Date.now();
  let seen = t0;
  for (;;) {
    if (fs.existsSync(files.doneFile)) return null;
    if (isGone()) return 'VS Code closed before the replay finished';
    // compare the file's age, not its text: a read can land mid-write and see an empty file
    try { seen = Math.max(seen, fs.statSync(files.beatFile).mtimeMs); } catch {}
    if (Date.now() - seen > 90000) return 'the player stopped responding';
    if (Date.now() - t0 > limit) return 'the replay took far longer than expected';
    await sleep(500);
  }
}

async function waitFile(f, ms, alsoStop) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fs.existsSync(f)) return true;
    if (alsoStop && alsoStop()) return false;
    await sleep(200);
  }
  return false;
}

// ---------- commands ----------
function start() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, '.gitignore'), '*\n'); // keep recordings out of git without touching the user's .gitignore
  if (flag('--fresh')) {
    fs.rmSync(path.join(DIR, 'timeline.jsonl'), { force: true });
    fs.rmSync(path.join(DIR, 'base'), { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(DIR, 'active'), new Date().toISOString());
  console.log('recoding: recording ON for ' + ROOT + (flag('--fresh') ? ' (fresh timeline)' : ''));
}

function stop() {
  fs.rmSync(path.join(DIR, 'active'), { force: true });
  console.log('recoding: recording OFF. Run "render" to make the video.');
}

function status() {
  const { events, base } = load();
  const c = config();
  const by = {};
  for (const e of events) by[e.type] = (by[e.type] || 0) + 1;
  console.log(`recording: ${fs.existsSync(path.join(DIR, 'active')) ? 'ON' : 'OFF'}`);
  console.log(`events: ${events.length} ${JSON.stringify(by)}`);
  console.log(`files touched: ${Object.keys(base).length}`);
  const ev = filterEvents(events, c);
  fitTarget(ev, base, c);
  const last = events.length ? new Date(events[events.length - 1].t).toLocaleString() : 'never';
  console.log(`last event: ${last}`);
  console.log(`estimated video length: ${fmt(estimate(ev, base, c))} at speed ${c.speed}`);
}

async function render() {
  const c = config();
  const { events: all, base } = load();
  const events = filterEvents(all, c);
  if (!events.some((e) => e.type === 'edit')) die('nothing recorded yet. Run "start" before coding.');
  fitTarget(events, base, c);
  const est = estimate(events, base, c);
  console.log(`recoding: ${events.length} events, estimated ${fmt(est)} of video`);
  if (flag('--dry-run')) return;
  if (flag('--html')) {
    const name = path.basename(ROOT);
    const out = path.resolve(ROOT, opt('--out') || c.output.replace(/\.[^./\\]+$/, '') + '.html');
    const { buildHtml } = require('./html');
    fs.writeFileSync(out, buildHtml({ name, events, base, root: ROOT, plannerOpts: c.planner, speed: c.speed, redact, scrub: scrubber(name), prompt: prompts(c, name).bash.replace(/\x1b\[[0-9;]*m/g, '') }));
    const outList = path.join(DIR, 'outputs'); // keep it out of later videos' explorer, like rendered videos
    if (!readOr(outList).split(/\r?\n/).some((l) => l && path.resolve(ROOT, l) === out)) { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(outList, path.relative(ROOT, out) + '\n'); }
    console.log(`recoding: done -> ${out} (${Math.round(fs.statSync(out).size / 1024)} KB; open it in a browser or host it as a static page)`);
    return;
  }

  const probe = (bin, a) => {
    const r = process.platform === 'win32' ? spawnSync([winBin(bin), ...a].join(' '), { shell: true }) : spawnSync(bin, a);
    return !r.error && r.status === 0;
  };
  if (!probe(c.ffmpegPath, ['-version'])) die(`ffmpeg not found ("${c.ffmpegPath}"). Install it (winget install ffmpeg / brew install ffmpeg / apt install ffmpeg) or set ffmpegPath in .recoding/config.json.`);
  if (!probe(c.codePath, ['--version'])) die(`VS Code CLI not found ("${c.codePath}"). Put "code" on PATH or set codePath in .recoding/config.json.`);
  const exe = findCodeExe(c);
  if (!exe) die('could not find the VS Code application next to the "code" CLI. Set codeExe in .recoding/config.json.');
  if (typeof WebSocket === 'undefined') die('Node.js 22 or newer is required for rendering (this is ' + process.version + ').');

  const name = path.basename(ROOT);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recoding-'));
  let ok = false;
  try {
    ok = await renderIn(tmp, name, c, events, base, est, exe);
  } finally { // the temp copy holds the user's project: never leave it behind unless asked
    if (flag('--keep')) console.log('recoding: kept temp files in ' + tmp);
    else fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (!ok) process.exitCode = 1;
}

async function renderIn(tmp, name, c, events, base, est, exe) {
  // Input can't keep up past ~2x (every key is a DevTools round trip), so faster videos are
  // replayed at <=2x and sped up afterwards by a whole factor, which drops frames evenly (no judder).
  const squeeze = c.speed <= 2 ? 1 : Math.ceil(c.speed / 2), play = c.speed / squeeze;
  const ws = path.join(tmp, name), rec = path.join(tmp, '.rec');
  fs.mkdirSync(rec);
  const outAbs = path.resolve(ROOT, c.output);
  // videos rendered earlier (under any name) must not show up in the replayed explorer
  const outList = path.join(DIR, 'outputs');
  const pastOutputs = new Set(readOr(outList).split('\n').filter(Boolean).map((p) => path.resolve(ROOT, p)));
  console.log('recoding: preparing workspace ' + ws);
  fs.cpSync(ROOT, ws, {
    recursive: true,
    filter: (src) => {
      if (path.resolve(src) === outAbs || pastOutputs.has(path.resolve(src))) return false;
      if (EXCLUDE.has(path.basename(src)) && src !== ROOT) return false;
      try { return fs.statSync(src).size < 50 * 1024 * 1024; } catch { return false; }
    },
  });
  for (const [f, content] of Object.entries(base)) { // rewind touched files to how they were before Claude
    const p = path.join(ws, f);
    if (content === null) fs.rmSync(p, { force: true });
    else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, redact(content)); }
  }

  const counts = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : (counts[e.name] = (counts[e.name] || 0) + 1); };
  walk(ws);
  for (const f of new Set(events.filter((e) => e.type === 'edit' && !fs.existsSync(path.join(ws, e.file))).map((e) => e.file))) counts[path.basename(f)] = (counts[path.basename(f)] || 0) + 1;

  const port = await freePort();
  const files = { readyFile: path.join(rec, 'ready'), goFile: path.join(rec, 'go'), doneFile: path.join(rec, 'done'), logFile: path.join(rec, 'player.log'), beatFile: path.join(rec, 'beat') };
  const scriptPath = path.join(rec, 'script.json');
  const scrub = scrubber(name);
  fs.writeFileSync(scriptPath, JSON.stringify({
    projectName: name, ...files, port, speed: play, planner: c.planner, prompts: prompts(c, name),
    dupNames: Object.keys(counts).filter((k) => counts[k] > 1),
    events: events.map(({ t, ...e }) => (e.type === 'cmd' ? { ...e, command: scrub(redact(e.command)), output: scrub(redact(e.output)) }
      : e.type === 'edit' ? { ...e, content: redact(e.content) } : e)),
  }));

  const ud = path.join(rec, 'user-data'), ext = path.join(rec, 'extensions'), vsix = path.join(rec, 'recoding-player.vsix');
  buildVsix(vsix);
  const env = { ...process.env };
  // inherited from a VS Code terminal they'd hand the install and the launch to the user's own VS Code
  for (const k of Object.keys(env)) if (/^(ELECTRON_|VSCODE_)/.test(k)) delete env[k];
  const inst = spawnCode(c.codePath, ['--user-data-dir', ud, '--extensions-dir', ext, '--install-extension', vsix, '--force'], { stdio: 'ignore', env });
  if ((await exited(inst)) !== 0) throw new Error('could not install the player extension into the isolated VS Code profile');
  fs.mkdirSync(path.join(ud, 'User'), { recursive: true });
  fs.writeFileSync(path.join(ud, 'User', 'settings.json'), JSON.stringify({
    'recoding.script': scriptPath,
    'workbench.startupEditor': 'none',
    'security.workspace.trust.enabled': false,
    'window.newWindowDimensions': c.background ? 'default' : 'maximized',
    'window.restoreWindows': 'none',
    'window.titleBarStyle': 'custom',
    'window.menuStyle': 'custom', // menus drawn in the page, so they are recorded and clickable
    // keystrokes must produce exactly the planned text: no auto-closing, auto-indent or accept-on-Enter
    'editor.editContext': false,
    'editor.autoClosingBrackets': 'never',
    'editor.autoClosingQuotes': 'never',
    'editor.autoClosingComments': 'never',
    'editor.autoSurround': 'never',
    'editor.autoClosingOvertype': 'never',
    'editor.autoClosingDelete': 'never',
    'editor.autoIndent': 'none',
    'editor.formatOnType': false,
    'editor.formatOnPaste': false,
    'editor.formatOnSave': false,
    'editor.acceptSuggestionOnEnter': 'off',
    'editor.acceptSuggestionOnCommitCharacter': false,
    'editor.tabCompletion': 'off',
    'editor.inlineSuggest.enabled': false,
    'editor.inlayHints.enabled': 'off',
    'editor.linkedEditing': false,
    'editor.dragAndDrop': false,
    'editor.stickyScroll.enabled': false,
    'editor.wordWrap': 'off',
    'editor.lineNumbers': 'on',
    'html.autoClosingTags': false,
    'javascript.autoClosingTags': false,
    'typescript.autoClosingTags': false,
    'emmet.triggerExpansionOnTab': false,
    'files.trimTrailingWhitespace': false,
    'files.insertFinalNewline': false,
    'explorer.compactFolders': false,
    'workbench.editor.enablePreviewFromQuickOpen': false,
    'workbench.editor.empty.hint': 'hidden',
    'window.confirmBeforeClose': 'never',
    'files.hotExit': 'off',
    'files.autoSave': 'off',
    'update.mode': 'manual', // 'none' pins an "Updates Disabled" hover on screen
    'update.showReleaseNotes': false,
    'telemetry.telemetryLevel': 'off',
    'workbench.tips.enabled': false,
    'workbench.enableExperiments': false,
    'workbench.welcomePage.walkthroughs.openOnInstall': false,
    'workbench.editor.enablePreview': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'extensions.ignoreRecommendations': true,
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'chat.disableAIFeatures': true,
    'chat.commandCenter.enabled': false,
    'git.openRepositoryInParentFolders': 'never',
    'terminal.integrated.enablePersistentSessions': false,
    'terminal.integrated.confirmOnExit': 'never',
    'terminal.integrated.confirmOnKill': 'never',
    ...c.vscodeSettings,
    // the player finds lines by their numbers; these can't be overridden
    'recoding.script': scriptPath,
    'editor.lineNumbers': 'on',
  }, null, 2));

  const vsArgs = ['--user-data-dir', ud, '--extensions-dir', ext, `--remote-debugging-port=${port}`,
    // keep painting while hidden or covered by other windows
    '--disable-features=CalculateNativeWinOcclusion', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling',
    '--disable-workspace-trust', '--skip-release-notes', '--skip-welcome', '--new-window', ws];
  let bin = exe, argv = vsArgs;
  if (!WIN && !MAC && c.background && spawnSync('which', ['xvfb-run']).status === 0) {
    bin = 'xvfb-run';
    argv = ['-a', '-s', `-screen 0 ${c.width}x${c.height}x24`, exe, ...vsArgs];
  }
  const fg = WIN && c.background ? winForeground() : null;
  console.log(c.background && (WIN || bin === 'xvfb-run')
    ? 'recoding: rendering in the background - you can keep using your computer'
    : 'recoding: rendering - the VS Code window is being recorded; you can work in other windows');
  const code = spawn(bin, argv, { env, stdio: 'ignore' });
  let codeGone = false;
  code.on('close', () => (codeGone = true));
  code.on('error', (e) => { codeGone = true; console.error('recoding: could not start VS Code: ' + e.message); });

  let cdp = null, cap = null, ok = false, problem = null;
  const tmpVideo = path.join(rec, 'video.mp4');
  const stopAll = async () => {
    if (cap) { const e = await cap.stop(); cap = null; if (e) console.error('recoding: ffmpeg: ' + e); }
    if (cdp) { cdp.close(); cdp = null; }
  };
  process.on('SIGINT', async () => {
    await stopAll();
    try { code.kill(); } catch {}
    if (!flag('--keep')) { await sleep(1500); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
    process.exit(130);
  });

  try {
    cdp = await connect(port, 120000);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: c.width, height: c.height, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (WIN && c.background) {
      let moved = 0;
      for (let i = 0; i < 20 && !(moved = winHide(code.pid, c.width, c.height, fg)); i++) await sleep(500);
      if (!moved) console.warn('recoding: could not move the VS Code window off-screen; it is still recorded correctly');
    }
    if (!(await waitFile(files.readyFile, 180000, () => codeGone))) throw new Error('VS Code did not start the player');
    cap = await capture(cdp, tmpVideo, c);
    await sleep(800);
    fs.writeFileSync(files.goFile, '1');
    console.log('recoding: recording...');
    problem = await waitDone(files, () => codeGone, est * squeeze * 3 + 600000);
    ok = !problem && readOr(files.doneFile) === 'ok';
  } catch (e) {
    problem = e.message; // still save whatever was recorded
  } finally {
    await stopAll();
    if (!codeGone) await Promise.race([exited(code), sleep(15000)]);
    if (!codeGone) try { code.kill(); } catch {}
  }

  const logTxt = readOr(files.logFile);
  if (logTxt) console.log('recoding: player log:\n' + logTxt);
  if (!fs.existsSync(tmpVideo)) throw new Error(problem || 'no video was produced');
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const write = (to) => {
    if (squeeze <= 1.001) return fs.copyFileSync(tmpVideo, to);
    const r = spawnSync(c.ffmpegPath, ['-y', '-loglevel', 'error', '-i', tmpVideo, '-vf', `setpts=PTS/${squeeze}`, '-r', String(c.fps),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', to], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('ffmpeg could not speed up the video: ' + (r.stderr || r.error));
  };
  let out = outAbs;
  try { write(out); } catch (e) { // e.g. the old video is open in a player
    out = outAbs.replace(/(\.\w+)?$/, `-${Date.now()}$1`);
    console.warn(`recoding: could not write ${outAbs} (${e.message.split('\n')[0]}), saving as ${out}`);
    write(out);
  }
  if (!pastOutputs.has(path.resolve(out))) fs.appendFileSync(outList, path.relative(ROOT, out) + '\n');
  if (problem) console.error('recoding: ' + problem + ' - the video has everything up to that point');
  console.log(`recoding: ${ok ? 'done' : 'finished with errors'} -> ${out}`);
  return ok;
}

function agentCmd(which) {
  const agent = opt('--agent');
  if (!agent) die(`usage: recoding ${which} --agent cursor|gemini|codex|copilot`);
  const r = require('./agents')[which](ROOT, agent);
  if (which === 'init') console.log(`recoding: hook added to ${r.file}. ${r.note}\nThen: "recoding start", code with ${agent}, "recoding stop", "recoding render".`);
  else console.log(r.removed ? `recoding: hook removed from ${r.file}${r.deleted ? ' (file deleted)' : ''}` : `recoding: no ${r.file} here`);
}

// For agents without hooks, or your own typing: records file edits only (no reads or commands).
function watch() {
  const crypto = require('crypto');
  const snap = new Map(), timers = new Map();
  const skip = (rel) => rel.split('/').some((p) => EXCLUDE.has(p)) || isSecretFile(rel);
  const text = (abs) => { try { const st = fs.statSync(abs); if (!st.isFile() || st.size > 2 * 1024 * 1024) return undefined; const s = fs.readFileSync(abs, 'utf8'); return s.includes('\0') ? undefined : s; } catch { return null; } };
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name), rel = path.relative(ROOT, abs).split(path.sep).join('/');
      if (skip(rel)) continue;
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) { const s = text(abs); if (typeof s === 'string') snap.set(rel, s); }
    }
  };
  walk(ROOT);
  const seen = (rel) => {
    const now = text(path.join(ROOT, rel));
    if (now === undefined || now === null || now === snap.get(rel)) return;
    if (fs.existsSync(path.join(DIR, 'active'))) {
      fs.mkdirSync(path.join(DIR, 'base'), { recursive: true });
      const id = crypto.createHash('sha1').update(rel).digest('hex');
      try { fs.writeFileSync(path.join(DIR, 'base', id + '.json'), JSON.stringify({ file: rel, content: snap.has(rel) ? snap.get(rel) : null }), { flag: 'wx' }); } catch {}
      fs.appendFileSync(path.join(DIR, 'timeline.jsonl'), JSON.stringify({ t: Date.now(), type: 'edit', file: rel, content: now }) + '\n');
      console.log('recoding: edit ' + rel);
    }
    snap.set(rel, now);
  };
  fs.watch(ROOT, { recursive: true }, (_, name) => {
    if (!name) return;
    const rel = String(name).split(path.sep).join('/');
    if (skip(rel)) return;
    clearTimeout(timers.get(rel));
    timers.set(rel, setTimeout(() => seen(rel), 300)); // editors write in bursts
  });
  console.log(`recoding: watching ${snap.size} files in ${ROOT} (edits are recorded while "recoding start" is on; Ctrl+C to quit)`);
}

const cmds = { start, stop, status, render, watch, init: () => agentCmd('init'), uninstall: () => agentCmd('uninstall') };
const fn = cmds[args[0]];
if (!fn) die('usage: recoding <start [--fresh] | stop | status | render [--dry-run] [--speed N | --target 5m] [--out FILE] [--keep] | watch | init --agent NAME | uninstall --agent NAME>');
Promise.resolve(fn()).catch((e) => die(e.message));
