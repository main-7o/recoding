'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { plan, typing, simulate, duration, diffHunks } = require('../player/planner');

const SRC = `import fs from 'fs';
import path from 'path';
import { join } from 'path';

// helpers
export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export class Store {
  constructor(dir) {
    this.dir = dir;
  }

  get(key) {
    return readJson(path.join(this.dir, key + '.json'));
  }
}
`;

function mutate(s, r) {
  const lines = s.split('\n');
  for (let n = 0; n < 4; n++) {
    const i = Math.floor(r() * lines.length);
    const op = r();
    if (op < 0.3) lines.splice(i, 1);
    else if (op < 0.6) lines.splice(i, 0, '  const x' + n + ' = await load(' + n + '); // 한글 주석');
    else lines[i] = (lines[i] || '').replace(/[a-z]+/, 'renamedThing');
  }
  return lines.join('\n');
}

test('replaying the plan reproduces the target text exactly', () => {
  let seed = 7;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const cases = [
    ['', SRC],
    [SRC, ''],
    [SRC, SRC.replace('readJson', 'loadJson')],
    [SRC.replace(/\n/g, '\r\n'), SRC + '\nexport default Store;\n'],
    ['a\nb\nc', 'a\nB\nc\nd'],
    ['x', 'y'],
  ];
  for (let i = 0; i < 60; i++) cases.push([SRC, mutate(SRC, r)]);
  for (const [before, after] of cases) {
    for (const s of [1, 2, 3, 99]) {
      const acts = plan(before, after, { seed: s, typoRate: 0.2, reviseRate: 0.3, peekRate: 0.3, copyRate: s % 2, completeRate: 0.8 });
      assert.strictEqual(simulate(before, acts), after.replace(/\r\n/g, '\n'));
    }
  }
});

test('no-op edits produce no actions', () => {
  assert.deepStrictEqual(plan(SRC, SRC), []);
});

test('typing a new file is human paced and includes corrections', () => {
  const acts = plan('', SRC, { seed: 3, typoRate: 0.1 });
  const ms = duration(acts);
  // 420 cpm ≈ 143 ms/char; pauses add more
  assert.ok(ms > SRC.length * 100, 'too fast: ' + ms);
  assert.ok(acts.some((a) => a.k === 'bs'), 'expected some backspaces');
});

test('lockfiles and huge insertions are pasted, not typed', () => {
  const big = 'x'.repeat(50) + '\n';
  const acts = plan('', big.repeat(10), { file: 'package-lock.json' });
  assert.deepStrictEqual(acts.filter((a) => a.k === 'ins' || a.k === 'paste').map((a) => a.k), ['paste']);
});

test('diffHunks finds a single localized hunk', () => {
  const h = diffHunks('a\nb\nc\n', 'a\nX\nc\n');
  assert.deepStrictEqual(h, [{ start: 2, oldLen: 2, text: 'X\n' }]);
});

const TESTS = `const { add } = require('./calc');

test('adds small numbers', () => {
  assert.strictEqual(add(1, 2), 3);
});
`;

test('similar lines get copy-pasted and edited, long identifiers autocompleted', () => {
  const after = TESTS + "\ntest('adds big numbers', () => {\n  assert.strictEqual(add(1000, 2000), 3000);\n});\n";
  let copies = 0, completes = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const acts = plan(TESTS, after, { seed, copyRate: seed % 2, completeRate: 1, blockRate: 0 });
    assert.strictEqual(simulate(TESTS, acts), after);
    copies += acts.filter((a) => a.k === 'copy').length;
    completes += acts.filter((a) => a.k === 'complete').length;
  }
  assert.ok(copies > 0, 'expected copy-paste');
  assert.ok(completes > 0, 'expected autocomplete');
});

test('word replacement selects the word; whole-line removal selects lines', () => {
  const src = 'let total = 0;\nlet count = 1;\nlet extra = 2;\n';
  for (let seed = 1; seed <= 10; seed++) {
    for (const after of [src.replace('count', 'items'), src.replace('let count = 1;\n', '')]) {
      const acts = plan(src, after, { seed, typoRate: 0 });
      assert.strictEqual(simulate(src, acts), after);
    }
  }
  const lines = plan(src, src.replace('let count = 1;\n', ''), { seed: 1 });
  assert.ok(lines.some((a) => a.k === 'select' && a.how === 'lines'));
});

test('typing() reproduces a command line with corrections', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const acts = typing('npm run test -- --watch', { seed, typoRate: 0.3 });
    assert.strictEqual(simulate('', acts), 'npm run test -- --watch');
  }
});

test('similar blocks are copied, pasted and edited instead of retyped', () => {
  const fn = (i) => `export function handler${i}(req, res) {\n  const id = req.params.id${i};\n  res.json({ ok: true, id, n: ${i} });\n}\n`;
  const before = fn(0) + '\n';
  const after = Array.from({ length: 12 }, (_, i) => fn(i)).join('\n') + '\n';
  const acts = plan(before, after, { seed: 3 });
  assert.strictEqual(simulate(before, acts), after);
  assert.ok(acts.filter((a) => a.how === 'block').length >= 8, 'most handlers copied as blocks');
  for (let seed = 1; seed <= 30; seed++) { // blocks pasted in the middle, with slips, reordered neighbours
    const mid = fn(0) + '\n' + fn(1) + '\n';
    const tgt = fn(0) + '\n' + fn(7).replace('ok: true', 'ok: false') + '\n' + fn(1) + '\nconst done = 1;\n';
    const o = { seed, typoRate: 0.2, reviseRate: 0.3, peekRate: 0.3, copyRate: seed % 2 };
    assert.strictEqual(simulate(mid, plan(mid, tgt, o)), tgt);
    assert.strictEqual(simulate(tgt, plan(tgt, mid + tgt, o)), mid + tgt);
  }
  const typed = duration(plan(before, after, { seed: 3, blockRate: 0 }));
  assert.ok(duration(acts) < typed * 0.6, 'block copy is much faster than typing every line');
});

test('long insertions type a head and paste the rest, with no cliff at pasteChars', () => {
  const body = (n) => Array.from({ length: n }, (_, i) => `const value${i} = compute(${i}, 'x');`).join('\n') + '\n';
  const d = (s) => { const acts = plan('', s, { seed: 5, blockRate: 0 }); assert.strictEqual(simulate('', acts), s); return duration(acts); };
  const small = d(body(150)), big = d(body(400)), huge = d(body(1200));
  assert.ok(body(150).length < 6000 && body(400).length > 6000);
  assert.ok(big >= small * 0.9, 'just over the limit is not suddenly instant');
  assert.ok(huge < big * 1.5, 'beyond the limit, extra text is pasted');
});

test('big refactors: renames go through replace-all, moved code is cut and pasted', () => {
  const gen = (n) => Array.from({ length: n }, (_, i) => (i % 20 === 0 ? `function block${i}(a, b) {` : i % 20 === 19 ? '}\n' : `  const v${i} = helperValue(a, ${i}) + b;`)).join('\n') + '\n';
  const big = gen(2000), lines = big.split('\n');
  const moved = [...lines.slice(400, 441), ...lines.slice(0, 400), ...lines.slice(441)].join('\n');
  let some = big;
  for (let k = 0; k < 50; k++) some = some.split(`v${k * 37 + 1} `).join(`renamed${k} `);
  for (const [after, maxSec] of [[big.split('helperValue').join('computeThing'), 30], [moved, 30], [moved.split('helperValue').join('computeThing'), 40], [some, 400]]) {
    const t0 = Date.now();
    const acts = plan(big, after, { seed: 2 });
    assert.ok(Date.now() - t0 < 3000, 'planning stays fast');
    assert.strictEqual(simulate(big, acts), after);
    assert.ok(duration(acts) / 1000 < maxSec, `video ${Math.round(duration(acts) / 1000)}s <= ${maxSec}s`);
  }
});
