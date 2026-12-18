// Firebase Realtime Database REST adapter (namespace-scoped).
// Used for coordination/persistence: presence (online count), matchmaking
// queue/rooms, bans, reports, settings. Message transport stays on Ably.
// If FIREBASE.databaseURL is empty this falls back to in-memory storage for
// LOCAL DEV/TESTS ONLY — production config always carries the hardcoded URL,
// so the fallback can never trigger on Vercel with this config.
const C = require('./config');
const mem = global.__wnFbMem || (global.__wnFbMem = { d: {}, n: 0 });
const base = () => ((C.FIREBASE && C.FIREBASE.databaseURL) || '').replace(/\/$/, '');
const ns = () => C.FIREBASE_NS || 'whonext';
const isFb = () => !!base();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clone = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

async function rq(method, p, body, extraHeaders) {
  const qs = C.FIREBASE_SECRET ? '?auth=' + encodeURIComponent(C.FIREBASE_SECRET) : '';
  const url = `${base()}/${ns()}${p ? '/' + p : ''}.json${qs}`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, {
        method,
        headers: Object.assign({ 'content-type': 'application/json' }, extraHeaders || {}),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
      });
      if (r.status === 412) { const e = new Error('etag mismatch'); e.code = 'ETAG_MISMATCH'; throw e; }
      if (!r.ok) { const e = new Error('db ' + r.status); e.status = r.status; throw e; }
      const text = await r.text();
      return { data: text ? JSON.parse(text) : null, etag: r.headers.get('etag') };
    } catch (e) {
      if (e.code === 'ETAG_MISMATCH') throw e;
      lastErr = e;
      if (e.status && e.status < 500) throw e; // 4xx (rules) will not fix themselves
      if (attempt < 2) await sleep(150 * (attempt + 1) + Math.random() * 100);
    }
  }
  throw lastErr;
}

// --- in-memory (local dev/tests only, when databaseURL is empty) ---
function loc(p, create) {
  const ks = p.split('/').filter(Boolean), last = ks.pop();
  let o = mem.d;
  for (const k of ks) {
    if (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k])) { if (!create) return [null]; o[k] = {}; }
    o = o[k];
  }
  return [o, last];
}
function memGet(p) { const [o, k] = p ? loc(p) : [mem.d, null]; return p ? (o ? clone(o[k]) : null) : clone(mem.d); }
function memSet(p, v) {
  if (!p) { mem.d = (v && typeof v === 'object') ? clone(v) : {}; return; }
  const [o, k] = loc(p, true);
  if (v === null || v === undefined) delete o[k]; else o[k] = clone(v);
}

module.exports = {
  get configured() { return isFb(); },
  async get(p) { if (isFb()) return (await rq('GET', p)).data; return memGet(p); },
  async set(p, v) { if (isFb()) await rq('PUT', p, v); else memSet(p, v); },
  async patch(p, v) {
    if (isFb()) await rq('PATCH', p, v);
    else { const [o, k] = loc(p, true); o[k] = Object.assign({}, typeof o[k] === 'object' && o[k] && !Array.isArray(o[k]) ? o[k] : {}, clone(v)); }
  },
  async del(p) { if (isFb()) await rq('DELETE', p); else memSet(p, null); },
  async push(p, v) {
    if (isFb()) return (await rq('POST', p, v)).data.name;
    const id = Date.now().toString(36) + (mem.n++).toString(36).padStart(5, '0') + Math.random().toString(36).slice(2, 4);
    memSet(p + '/' + id, v); return id;
  },
  async multi(updates) {
    if (isFb()) { await rq('PATCH', '', updates); return; }
    for (const p of Object.keys(updates)) memSet(p, updates[p]);
  },
  // Atomic read-modify-write via ETag compare-and-swap (Firebase) or a
  // synchronous step (in-memory). fn must be sync; return undefined to abort.
  async transact(p, fn, tries) {
    if (isFb()) {
      let last;
      for (let i = 0; i < (tries || 6); i++) {
        const gr = await rq('GET', p, undefined, { 'X-Firebase-ETag': 'true' });
        const nv = fn(clone(gr.data));
        if (nv === undefined) return { committed: false, value: gr.data };
        try {
          await rq('PUT', p, nv, gr.etag ? { 'If-Match': gr.etag } : {});
          return { committed: true, value: nv };
        } catch (e) { if (e.code !== 'ETAG_MISMATCH') throw e; }
        last = gr.data;
      }
      return { committed: false, value: last };
    }
    const cur = memGet(p);
    const nv = fn(clone(cur));
    if (nv === undefined) return { committed: false, value: cur };
    memSet(p, nv);
    return { committed: true, value: nv };
  }
};
