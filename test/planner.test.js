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
    const acts = plan(TESTS, after, { seed, copyRate: seed % 2, completeRate: 1 });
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
