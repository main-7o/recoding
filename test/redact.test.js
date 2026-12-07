'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { redact, isSecretFile, MASK } = require('../scripts/redact');

test('masks common token formats', () => {
  const fake = {
    anthropic: 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
    github: 'ghp_1234567890abcdefghijklmnopqrstuvwxyzAB',
    aws: 'AKIAABCDEFGHIJKLMNOP',
    slack: 'xoxb-1234567890-abcdefghij',
  };
  for (const [k, v] of Object.entries(fake)) {
    const out = redact(`using ${v} now`);
    assert.ok(!out.includes(v), k + ' leaked');
    assert.ok(out.includes(MASK), k + ' not masked');
  }
  assert.strictEqual(redact('Authorization: Bearer abcdefghijklmnop1234'), 'Authorization: Bearer ' + MASK);
  assert.ok(!redact('-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----').includes('MIIEow'));
});

test('masks credential assignments but leaves ordinary code alone', () => {
  assert.strictEqual(redact('API_KEY=super-secret-value-123'), 'API_KEY=' + MASK);
  assert.strictEqual(redact('"password": "hunter2hunter2"'), `"password": "${MASK}"`);
  const code = [
    'const apiKey = process.env.API_KEY;',
    'const token = getToken();',
    'token = accessToken;',
    'if (password.length < 8) return;',
    'export const MAX_TOKENS = 4096;',
  ].join('\n');
  assert.strictEqual(redact(code), code);
});

test('knows which files are secret', () => {
  for (const f of ['.env', '.env.local', 'config/.env.production', 'certs/server.pem', 'id_rsa', '.npmrc', 'secrets.yaml', 'credentials.json'])
    assert.ok(isSecretFile(f), f);
  for (const f of ['.env.example', '.env.sample', 'src/env.js', 'keyboard.js', 'README.md', 'src/credentialsForm.tsx'])
    assert.ok(!isSecretFile(f), f);
});
