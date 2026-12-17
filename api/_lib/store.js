// Tiny storage adapter: Firebase RTDB over REST in production, in-memory fallback for local testing.
const C = require('./config');
const mem = global.__wn || (global.__wn = { d: {}, n: 0 });
const base = (C.FIREBASE_DB_URL || '').replace(/\/$/, '');
const fb = !!base;

async function rq(method, p, body, q) {
  const qs = (C.FIREBASE_SECRET ? 'auth=' + encodeURIComponent(C.FIREBASE_SECRET) + '&' : '') + (q || '');
  const r = await fetch(`${base}/${p}.json?${qs}`, {
    method, headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!r.ok) throw new Error('db ' + r.status);
  return r.json();
}
const clone = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
function loc(p, create) {
  const ks = p.split('/').filter(Boolean), last = ks.pop();
  let o = mem.d;
  for (const k of ks) {
    if (typeof o[k] !== 'object' || o[k] === null) { if (!create) return [null]; o[k] = {}; }
    o = o[k];
  }
  return [o, last];
}
const store = {
  async get(p) { if (fb) return rq('GET', p); const [o, k] = loc(p); return o ? clone(o[k]) : null; },
  async set(p, v) { if (fb) return rq('PUT', p, v); const [o, k] = loc(p, true); o[k] = clone(v); },
  async patch(p, v) {
    if (fb) return rq('PATCH', p, v);
    const [o, k] = loc(p, true);
    o[k] = Object.assign({}, typeof o[k] === 'object' && o[k] ? o[k] : {}, clone(v));
  },
  async del(p) { if (fb) return rq('DELETE', p); const [o, k] = loc(p); if (o) delete o[k]; },
  async push(p, v) {
    if (fb) return (await rq('POST', p, v)).name;
    const id = Date.now().toString(36) + (mem.n++).toString(36).padStart(5, '0');
    await store.set(p + '/' + id, v); return id;
  },
  // children of p with key greater than `after`, ordered by key (push ids are chronological)
  async since(p, after) {
    const o = (fb
      ? await rq('GET', p, undefined, after ? `orderBy=%22%24key%22&startAt=%22${encodeURIComponent(after)}%22` : '')
      : await store.get(p)) || {};
    return Object.keys(o).sort().filter(k => !after || k > after).map(k => Object.assign({ id: k }, o[k]));
  }
};
module.exports = store;
