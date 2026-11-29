'use strict';
// Minimal Chrome DevTools Protocol client for the VS Code window (global fetch + WebSocket, Node 22+).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findPage(port) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return list.find((t) => t.type === 'page' && /workbench\.html/.test(t.url)) || null;
  } catch { return null; }
}

async function connect(port, timeout = 90000) {
  if (typeof WebSocket === 'undefined') throw new Error('this Node/VS Code has no global WebSocket (needs Node 22+)');
  let page = null;
  for (const end = Date.now() + timeout; !page; await sleep(250)) {
    if (Date.now() > end) throw new Error('no VS Code window appeared on the DevTools port');
    page = await findPage(port);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools connection failed')); });
  let id = 0;
  const pending = new Map(), listeners = new Set();
  ws.onmessage = (m) => {
    const d = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString());
    if (d.id) {
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.error) p.rej(new Error(d.error.message)); else p.res(d.result);
    } else for (const l of listeners) l(d.method, d.params);
  };
  ws.onclose = () => { for (const p of pending.values()) p.rej(new Error('DevTools connection closed')); pending.clear(); };
  return {
    send: (method, params = {}) => new Promise((res, rej) => {
      const i = ++id;
      pending.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params }));
    }),
    on: (fn) => listeners.add(fn),
    close: () => ws.close(),
  };
}

module.exports = { connect };
