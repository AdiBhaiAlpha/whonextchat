// Storage adapter: Firebase Realtime Database over REST in production.
// In-memory storage exists ONLY for local development/tests: on Vercel
// production (VERCEL_ENV=production, or VERCEL=1 outside `vercel dev`) a missing
// FIREBASE_DB_URL is a loud 503, never a silent per-instance fallback, because
// serverless instances do not share memory and matching would break.
//
// Firebase specifics used here:
//  - ETag conditional requests (GET with X-Firebase-ETag, PUT with If-Match)
//    give compare-and-swap, which is how the matching queue is claimed atomically.
//  - A multi-path PATCH at the database root applies several paths in one
//    request (null deletes), used to publish a room + user updates together.
//  - Push IDs are chronological, so `since()` ordering by key is time order.
const C = require('./config');
const mem = global.__wn || (global.__wn = { d: {}, n: 0 });
const base = (C.FIREBASE_DB_URL || '').replace(/\/$/, '');
const fb = !!base;
// Production = deployed on Vercel and not the local `vercel dev` emulator.
const isProd = process.env.VERCEL_ENV === 'production' ||
  (!!process.env.VERCEL && process.env.VERCEL_ENV !== 'development');
const storageConfigured = fb || !isProd;

function notConfigured() {
  const e = new Error('Storage is not configured: set FIREBASE_DB_URL in api/_lib/config.js (in-memory storage is local-only).');
  e.code = 'STORAGE_NOT_CONFIGURED';
  return e;
}
function assertConfigured() { if (!storageConfigured) throw notConfigured(); }

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function rq(method, p, body, q, extraHeaders) {
  assertConfigured();
  const qs = (C.FIREBASE_SECRET ? 'auth=' + encodeURIComponent(C.FIREBASE_SECRET) + '&' : '') + (q || '');
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`${base}/${p ? p + '.json' : '.json'}?${qs}`, {
        method,
        headers: Object.assign({ 'content-type': 'application/json' }, extraHeaders || {}),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
      });
      if (r.status === 412) { const e = new Error('etag mismatch'); e.code = 'ETAG_MISMATCH'; e.status = 412; throw e; }
      if (!r.ok) { const e = new Error('db ' + r.status); e.status = r.status; throw e; }
      const text = await r.text();
      return { data: text ? JSON.parse(text) : null, etag: r.headers.get('etag') };
    } catch (e) {
      if (e.code === 'ETAG_MISMATCH') throw e;
      lastErr = e;
      // Retry transient network errors and 5xx; 4xx (rules/permission) will not fix themselves.
      if (e.status && e.status < 500) throw e;
      if (attempt < 2) await sleep(150 * (attempt + 1) + Math.random() * 100);
    }
  }
  throw lastErr;
}
const clone = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

// --- in-memory implementation (local dev/tests only) ---
function loc(p, create) {
  const ks = p.split('/').filter(Boolean), last = ks.pop();
  let o = mem.d;
  for (const k of ks) {
    if (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k])) { if (!create) return [null]; o[k] = {}; }
    o = o[k];
  }
  return [o, last];
}
function memGet(p) { const [o, k] = loc(p); return o ? clone(o[k]) : null; }
function memSet(p, v) {
  const [o, k] = loc(p, true);
  if (v === null || v === undefined) delete o[k]; else o[k] = clone(v);
}

const store = {
  configured: storageConfigured,
  async get(p) { assertConfigured(); if (fb) return (await rq('GET', p)).data; return memGet(p); },
  async set(p, v) { assertConfigured(); if (fb) await rq('PUT', p, v); else memSet(p, v); },
  async patch(p, v) {
    assertConfigured();
    if (fb) return void (await rq('PATCH', p, v));
    const [o, k] = loc(p, true);
    o[k] = Object.assign({}, typeof o[k] === 'object' && o[k] && !Array.isArray(o[k]) ? o[k] : {}, clone(v));
  },
  async del(p) { assertConfigured(); if (fb) await rq('DELETE', p); else memSet(p, null); },
  // Apply several path writes/deletes together. On Firebase this is a single
  // multi-path PATCH; in memory it is one synchronous step.
  async multi(updates) {
    assertConfigured();
    if (fb) { await rq('PATCH', '', updates); return; }
    for (const p of Object.keys(updates)) memSet(p, updates[p]);
  },
  // Read value + ETag (Firebase) for conditional writes.
  async getETag(p) {
    assertConfigured();
    if (fb) { const r = await rq('GET', p, undefined, '', { 'X-Firebase-ETag': 'true' }); return { v: r.data, etag: r.etag }; }
    return { v: memGet(p), etag: null };
  },
  // Conditional put: only succeeds if the ETag still matches (412 = lost race).
  async putIfMatch(p, etag, v) {
    assertConfigured();
    if (fb) {
      try { await rq('PUT', p, v, '', etag ? { 'If-Match': etag } : {}); return true; }
      catch (e) { if (e.code === 'ETAG_MISMATCH') return false; throw e; }
    }
    memSet(p, v); return true;
  },
  // Atomic read-modify-write. fn(current) must be synchronous and pure-ish:
  // return the next value (null deletes), or undefined to abort without writing.
  // Returns { committed, value }. On Firebase this loops on ETag conflicts.
  async transact(p, fn, tries) {
    assertConfigured();
    if (fb) {
      let last;
      for (let i = 0; i < (tries || 6); i++) {
        const { v, etag } = await store.getETag(p);
        const nv = fn(clone(v));
        if (nv === undefined) return { committed: false, value: v };
        if (await store.putIfMatch(p, etag, nv)) return { committed: true, value: nv };
        last = v;
      }
      return { committed: false, value: last };
    }
    // In memory there is no await between read and write, so this is atomic
    // within the single Node process used for local dev/tests.
    const cur = memGet(p);
    const nv = fn(clone(cur));
    if (nv === undefined) return { committed: false, value: cur };
    memSet(p, nv);
    return { committed: true, value: nv };
  },
  async push(p, v) {
    assertConfigured();
    if (fb) return (await rq('POST', p, v)).data.name;
    const id = Date.now().toString(36) + (mem.n++).toString(36).padStart(5, '0') + Math.random().toString(36).slice(2, 4);
    memSet(p + '/' + id, v); return id;
  },
  // children of p with key greater than `after`, ordered by key (push ids are chronological)
  async since(p, after) {
    assertConfigured();
    const o = (fb
      ? (await rq('GET', p, undefined, after ? `orderBy=%22%24key%22&startAt=%22${encodeURIComponent(after)}%22` : '')).data
      : memGet(p)) || {};
    return Object.keys(o).sort().filter(k => !after || k > after).map(k => Object.assign({ id: k }, o[k]));
  }
};
module.exports = store;
