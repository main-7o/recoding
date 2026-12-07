'use strict';
// Runs the web player's own script against a tiny fake Monaco + DOM and checks the replay ends
// with exactly the recorded files, whatever point it is seeked to first.
const test = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const { buildHtml } = require('../scripts/html');

class Range {
  constructor(sl, sc, el, ec) { [this.startLineNumber, this.startColumn, this.endLineNumber, this.endColumn] = (sl < el || (sl === el && sc <= ec)) ? [sl, sc, el, ec] : [el, ec, sl, sc]; }
  getStartPosition() { return { lineNumber: this.startLineNumber, column: this.startColumn }; }
  static fromPositions(a, b) { return new Range(a.lineNumber, a.column, b.lineNumber, b.column); }
}
class Model {
  constructor(v) { this.v = v; }
  getValue() { return this.v; } setValue(v) { this.v = v; } setEOL() {}
  getOffsetAt(p) { const ls = this.v.split('\n'); let o = 0; for (let i = 0; i < p.lineNumber - 1; i++) o += ls[i].length + 1; return o + p.column - 1; }
  getPositionAt(o) { const before = this.v.slice(0, o).split('\n'); return { lineNumber: before.length, column: before[before.length - 1].length + 1 }; }
  getValueInRange(r) { return this.v.slice(this.getOffsetAt({ lineNumber: r.startLineNumber, column: r.startColumn }), this.getOffsetAt({ lineNumber: r.endLineNumber, column: r.endColumn })); }
  applyEdits(es) { for (const { range: r, text } of es) { const a = this.getOffsetAt({ lineNumber: r.startLineNumber, column: r.startColumn }), b = this.getOffsetAt({ lineNumber: r.endLineNumber, column: r.endColumn }); this.v = this.v.slice(0, a) + text + this.v.slice(b); } }
}
const el = () => ({ textContent: '', style: {}, value: '', children: [], dataset: {}, options: [], classList: { toggle() {} }, append(c) { this.children.push(c); if (c.isOption) this.options.push(c); }, setAttribute() {} });

function load(html) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const els = {};
  let model = null, sel = new Range(1, 1, 1, 1);
  const editor = {
    setModel(m) { model = m; }, getModel: () => model,
    setPosition(p) { sel = new Range(p.lineNumber, p.column, p.lineNumber, p.column); },
    getPosition: () => ({ lineNumber: sel.endLineNumber, column: sel.endColumn }),
    setSelection(r) { sel = r; }, getSelection: () => sel,
    revealPositionInCenterIfOutsideViewport() {}, revealPositionInCenter() {}, revealLineInCenter() {}, revealLineNearTop() {},
  };
  const ctx = {
    document: { getElementById: (id) => (els[id] = els[id] || el()), createElement: el, addEventListener() {} },
    Option: function (t) { return { ...el(), isOption: true, value: t, textContent: t }; },
    performance: { now: () => 0 }, requestAnimationFrame() {},
    monaco: { Range, Uri: { file: (f) => f }, editor: { create: () => editor, createModel: (v) => new Model(v), EndOfLineSequence: { LF: 0 } } },
    require: Object.assign((deps, cb) => cb(), { config() {} }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const s of scripts) vm.runInContext(s, ctx);
  return ctx.recodingReplay;
}

test('web player replays to exactly the recorded files', () => {
  const fn = (i) => `export function handler${i}(req, res) {\n  const id = req.params.id${i};\n  res.json({ ok: true, id, n: ${i} });\n}\n`;
  const store = (name) => `const cache = new Map();\n\nfunction userKey(id) {\n  return ${name}('user', id);\n}\n\nfunction postKey(id) {\n  return ${name}('post', id);\n}\n\nfunction tagKey(id) {\n  return ${name}('tag', id);\n}\n\nmodule.exports = { userKey, postKey, tagKey };\n`;
  const moved = (s) => { const i = s.indexOf('function userKey'), j = s.indexOf('function postKey'); const b = s.slice(i, j); s = s.slice(0, i) + s.slice(j); const k = s.indexOf('module.exports'); return s.slice(0, k) + b + s.slice(k); };
  const routes = [0, 1, 2, 3, 4].map(fn).join('\n');
  const final = { 'src/routes.js': routes, 'src/store.js': moved(store('fetchItem')), 'README.md': '# x\r\n' };
  const events = [
    { type: 'read', file: 'README.md', offset: 1 },
    { type: 'edit', file: 'src/routes.js', content: fn(0) },
    { type: 'edit', file: 'src/routes.js', content: routes },
    { type: 'cmd', command: 'npm test', output: 'ok\r\n\x1b[32m100%\x1b[0m' },
    { type: 'search', query: 'loadItem' },
    { type: 'edit', file: 'src/store.js', content: moved(store('fetchItem')) },
  ];
  const html = buildHtml({ name: 'demo</script>', events, base: { 'src/routes.js': null, 'src/store.js': store('loadItem'), 'README.md': '# x\r\n' }, root: '/nonexistent', plannerOpts: {}, speed: 2, redact: (s) => s, scrub: (s) => s, prompt: '$ ' });
  assert.ok(!html.includes('demo</script>'), 'project name cannot break out of the page');
  const r = load(html);
  for (const at of [0.37, 0.8, 0.12, 1]) {
    r.seek(r.total * at);
    if (at === 1) for (const [f, v] of Object.entries(final)) assert.strictEqual(r.files()[f], v.replace(/\r\n/g, '\n'), f);
  }
  assert.strictEqual(r.fixes(), 0, 'replay never needed its safety net');
});
