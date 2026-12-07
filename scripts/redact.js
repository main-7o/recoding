'use strict';
// Keeps secrets out of recordings: masks common token formats in text and names files that are
// never recorded at all. Used by the hook (before anything is written to disk) and by render.

const MASK = '[REDACTED]';
const RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, MASK],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, MASK],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASK],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, MASK],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, MASK],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g, `$1${MASK}`],
  // FOO_TOKEN=value, "API_KEY": "value" (literal values only, so process.env.API_KEY stays)
  // an unquoted value must look like a credential (letters and digits), so `token = accessToken;` stays
  [/(\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY)[A-Za-z0-9_]*["']?\s*[=:]\s*)(["']?)([A-Za-z0-9_\-+/=.]{8,})\2(?=[\s,;}\])]|$)/gim,
    (m, k, q, v) => (/^(process|os|import|config|env|settings)\./.test(v) || (!q && !(/\d/.test(v) && /[A-Za-z]/.test(v))) ? m : `${k}${q}${MASK}${q}`)],
];

const redact = (s) => RULES.reduce((t, [re, to]) => t.replace(re, to), String(s == null ? '' : s));

// .env and .env.local are secret; .env.example / .env.sample are meant to be shared
const SECRET_FILE = /(^|\/)(\.env(?!\.(example|sample|template|dist)$)(\..+)?|[^/]+\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pypirc|credentials(\.json)?|secrets?\.(json|ya?ml|toml))$/i;
const isSecretFile = (rel) => SECRET_FILE.test(rel);

module.exports = { redact, isSecretFile, MASK };
