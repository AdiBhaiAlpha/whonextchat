// Shared handler for every /api/* route (exact-path entry files in api/ delegate here).
// Realtime (matching presence, rooms, messages) runs client↔Ably directly;
// this function only signs Ably tokens, proxies image uploads to ImgBB, and
// serves config/admin/reports/bans from a TEMPORARY per-instance datastore
// (owner decision: no persistent/active database). Temp data (bans, reports,
// settings, rate-limit counters) lives in this process's memory and may be
// lost on cold start or differ between concurrent instances — reports are
// additionally published to the Ably `wn-admin` channel so the dashboard can
// recover recent ones from Ably history. Confirmed tradeoff, by design.
const crypto = require('crypto');
const C = require('./config'), A = require('./auth');
const L = C.LIMITS;
const now = () => Date.now();
const key = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
const rid = (n) => crypto.randomBytes(n || 8).toString('hex');
const NO_ABLY = !!process.env.WN_NO_ABLY_PUBLISH; // tests: stay offline/local-only

const DB = global.__wnTemp || (global.__wnTemp = {
  bans: {}, reports: [], cfg: {}, rl: {}, loginFails: {}, tsOk: {},
  ablyTok: null // cached server token {token, exp}
});

// ---------- temporary datastore helpers (per-instance, ephemeral) ----------
function rateLimit(bucket, limit, windowMs) {
  const w = Math.floor(now() / windowMs) * windowMs;
  let r = DB.rl[bucket];
  if (!r || r.w !== w) r = DB.rl[bucket] = { n: 0, w };
  if (r.n >= limit) return false;
  r.n++; return true;
}
function banOf(dev, ip) {
  for (const bk of ['d_' + key(dev), 'i_' + key(ip)]) {
    const e = DB.bans[bk];
    if (e && (!e.until || e.until > now())) return e;
  }
  return null;
}
const REPORT_REASONS = ['Harassment or abuse', 'Sexual or explicit content', 'Spam or scam', 'Possible minor', 'Hate or violence', 'Other'];
function sanitizeMsgs(list) {
  return (Array.isArray(list) ? list : []).slice(-40).map(m => ({
    w: m && (m.w === 'reported' || m.w === 'target') ? 'reported' : 'reporter',
    ty: m && m.ty === 'i' && /^https:\/\/i\.ibb\.co\//.test(m.x || '') ? 'i' : 't',
    x: String((m && m.x) || '').replace(/\0/g, '').slice(0, 1000),
    t: Number(m && m.t) || now()
  }));
}

// ---------- Ably ----------
function ablyKeys() {
  return [C.ABLY_KEY, C.ABLY_KEY_FALLBACK].filter(Boolean).map(k => {
    const i = k.indexOf(':'), keyName = i > 0 ? k.slice(0, i) : k, secret = i > 0 ? k.slice(i + 1) : '';
    return { full: k, keyName, secret };
  }).filter(k => k.keyName && k.secret);
}
function signTokenRequest(k, clientId, capabilityObj, ttl) {
  const tr = {
    keyName: k.keyName, ttl: ttl || 3600000,
    capability: JSON.stringify(capabilityObj),
    clientId: String(clientId || 'wn-anon').slice(0, 128),
    timestamp: now(), nonce: C._randomNonce()
  };
  // Ably signing string: each field on its own line, trailing newline after nonce; base64 HMAC-SHA256.
  const s = [tr.keyName, tr.ttl, tr.capability, tr.clientId, tr.timestamp, tr.nonce].join('\n') + '\n';
  tr.mac = crypto.createHmac('sha256', k.secret).update(s).digest('base64');
  return tr;
}
async function exchangeToken(k, tr) {
  const r = await fetch('https://rest.ably.io/keys/' + encodeURIComponent(k.keyName) + '/requestToken', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tr),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error('ably token ' + r.status);
  return r.json();
}
async function getToken(clientId, capabilityObj, fallbackOnly) {
  const keys = ablyKeys();
  const ordered = fallbackOnly ? keys.slice().reverse() : keys;
  let lastErr;
  for (const k of ordered) {
    try { return await exchangeToken(k, signTokenRequest(k, clientId, capabilityObj)); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no Ably key configured');
}
// Cached server token for REST publish/history (explicit channels only).
async function serverToken() {
  if (DB.ablyTok && DB.ablyTok.exp > now() + 60000) return DB.ablyTok.token;
  const cap = { 'wn-admin': ['publish', 'subscribe', 'history'], 'wn-bans': ['publish', 'subscribe', 'history'], 'wn-lobby': ['history'] };
  const t = await getToken('whonext-server', cap);
  DB.ablyTok = { token: t.token, exp: t.expires || now() + 3000000 };
  return t.token;
}
async function ablyPublish(channel, name, data) {
  if (NO_ABLY) return false;
  try {
    const token = await serverToken();
    const r = await fetch('https://rest.ably.io/channels/' + encodeURIComponent(channel) + '/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ name, data }), signal: AbortSignal.timeout(8000)
    });
    return r.ok;
  } catch (e) { return false; }
}
async function ablyHistory(channel, limit) {
  if (NO_ABLY) return [];
  try {
    const token = await serverToken();
    const r = await fetch('https://rest.ably.io/channels/' + encodeURIComponent(channel) + '/history?limit=' + (limit || 100), {
      headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return [];
    const items = await r.json();
    return Array.isArray(items) ? items : [];
  } catch (e) { return []; }
}

async function turnstileOk(token, ip, dev, uid) {
  if (!C.TURNSTILE_SECRET) return true;
  // Renewals reuse the SDK auth flow (stale single-use tokens): accept a recent
  // successful verification for this uid+dev instead of re-verifying.
  const okKey = key(uid) + '_' + key(dev);
  if (DB.tsOk[okKey] && DB.tsOk[okKey] > now() - 50 * 60000) return true;
  if (!token) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({ secret: C.TURNSTILE_SECRET, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000)
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.success === true) { DB.tsOk[okKey] = now(); return true; }
    return false;
  } catch (e) { return false; }
}

function extPublic() {
  const enabled = DB.cfg.ext !== undefined ? !!DB.cfg.ext : !!C.EXT.ENABLED_DEFAULT;
  return (enabled && !!C.EXT.IRC_WS_URL) ? { ws: C.EXT.IRC_WS_URL, channel: C.EXT.IRC_CHANNEL, waitMs: C.EXT.WAIT_MS || 12000 } : null;
}
function validId(c) { return /^[a-f0-9]{16,64}$/i.test(c.dev || '') && /^[a-f0-9]{16,80}$/i.test(c.uid || ''); }

async function chat(c, k) {
  if (!validId(c)) return [400, { error: 'Bad request' }];
  const bn = banOf(c.dev, c.ip);
  if (bn) return [403, { banned: true, reason: bn.reason || '', until: bn.until || 0 }];
  const { uid, dev, ip, b } = c;

  if (k === 'POST chat/upload') {
    if (DB.cfg.images === false) return [403, { error: 'Image sharing is turned off right now.' }];
    const m = String(b.image || '').match(/^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!m) return [400, { error: 'Image is missing or unsupported.' }];
    const b64 = m[2].replace(/\s/g, '');
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length < 100 || bytes.length > L.IMAGE_MAX_BYTES) return [400, { error: 'Image is missing or too large.' }];
    const sig = bytes.subarray(0, 12);
    const okSig = m[1] === 'jpeg' ? (sig[0] === 0xff && sig[1] === 0xd8 && sig[2] === 0xff)
      : m[1] === 'png' ? (sig[0] === 0x89 && sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47)
      : m[1] === 'gif' ? (sig.subarray(0, 4).toString() === 'GIF8')
      : (sig.subarray(0, 4).toString() === 'RIFF' && sig.subarray(8, 12).toString() === 'WEBP');
    if (!okSig) return [400, { error: 'Image data does not match its type.' }];
    if (!rateLimit('upl/' + uid, L.UPLOAD_PER_MIN, 60000)) return [429, { error: 'Slow down' }];
    let resp;
    try {
      resp = await fetch('https://api.imgbb.com/1/upload?key=' + C.IMGBB_KEY, {
        method: 'POST', body: new URLSearchParams({ image: b64 }), signal: AbortSignal.timeout(9000)
      });
    } catch (e) { return [502, { error: 'Image upload failed. Try again.' }]; }
    const j = await resp.json().catch(() => ({}));
    const url = j && j.data && j.data.url;
    if (!resp.ok || !j.success || !/^https:\/\/i\.ibb\.co\//.test(url || '')) return [502, { error: 'Image upload failed. Try again.' }];
    return [200, { ok: true, url }];
  }

  if (k === 'POST chat/report' || k === 'POST chat/reportExt') {
    if (!rateLimit('rep/' + dev, L.REPORT_PER_HOUR_DEV, 3600000)) return [429, { error: 'Too many reports. Please wait before reporting again.' }];
    const reason = REPORT_REASONS.includes(b.reason) ? b.reason : 'Other';
    const id = /^[a-z0-9_-]{6,40}$/i.test(String(b.id || '')) ? String(b.id) : 'rep' + rid(8);
    if (DB.reports.some(r => r.id === id)) return [200, { ok: true, dup: true }];
    let rep;
    if (k.endsWith('reportExt')) {
      const nick = String(b.nick || '').replace(/[^\w^`{|}\[\]-]/g, '').slice(0, 30);
      const channel = String(b.channel || '').slice(0, 50);
      if (!nick || !channel) return [400, { error: 'Missing report details' }];
      rep = { id, t: now(), room: 'ext', ext: true, reason, by: dev, byIp: ip, target: { ext: nick, channel }, status: 'open', msgs: sanitizeMsgs(b.msgs) };
    } else {
      const targetDev = /^[a-f0-9]{8,64}$/i.test(String(b.targetDev || '')) ? String(b.targetDev) : '';
      rep = { id, t: now(), room: String(b.room || '').slice(0, 40), reason, by: dev, byIp: ip, target: { d: targetDev }, status: 'open', msgs: sanitizeMsgs(b.msgs) };
    }
    rep.hist = [{ status: 'open', t: rep.t }];
    DB.reports.unshift(rep);
    if (DB.reports.length > 200) DB.reports.length = 200;
    ablyPublish('wn-admin', 'report', rep).catch(() => {});
    return [200, { ok: true }];
  }
  return [404, { error: 'Not found' }];
}

async function admin(c, k) {
  const b = c.b;
  if (k === 'POST admin/login') {
    const lk = key(c.ip), lock = DB.loginFails[lk];
    if (lock && lock.until > now()) return [429, { error: 'Too many attempts. Try again in a few minutes.' }];
    const okU = A.safeEq(b.username, C.ADMIN_USER), okP = A.safeEq(b.password, C.ADMIN_PASS);
    if (!(okU && okP)) {
      const n = ((lock && lock.until > now()) ? 0 : (lock ? lock.n || 0 : 0)) + 1;
      DB.loginFails[lk] = { n: n >= 5 ? 0 : n, until: n >= 5 ? now() + 9e5 : 0 };
      return [401, { error: 'Incorrect username or password.' }];
    }
    delete DB.loginFails[lk];
    return [200, { token: A.sign() }];
  }
  if (!A.verify(c.auth)) return [401, { error: 'Unauthorized' }];

  if (k === 'GET admin/data') {
    // Merge this instance's temp reports with recent Ably history (oldest→newest
    // so status updates apply in order); temp records win by id.
    const byId = new Map();
    const hist = await ablyHistory('wn-admin', 100);
    hist.slice().reverse().forEach(m => {
      const d = m && m.data; if (!d || !d.id) return;
      if (m.name === 'report') byId.set(d.id, d);
      else if (m.name === 'report-status') { const r = byId.get(d.id); if (r) r.status = d.status; }
    });
    DB.reports.forEach(r => byId.set(r.id, r));
    const reports = Array.from(byId.values()).filter(r => r && r.t).sort((x, y) => y.t - x.t).slice(0, 200);
    const bl = Object.entries(DB.bans).map(([kk, v]) => Object.assign({ key: kk }, v)).sort((x, y) => y.t - x.t);
    return [200, {
      reports, bans: bl, cfg: DB.cfg,
      ext: { enabled: DB.cfg.ext !== undefined ? !!DB.cfg.ext : !!C.EXT.ENABLED_DEFAULT, urlSet: !!C.EXT.IRC_WS_URL, channel: C.EXT.IRC_CHANNEL, waitMs: C.EXT.WAIT_MS || 12000 },
      stats: {
        open: reports.filter(r => r.status === 'open').length, total: reports.length,
        bans: bl.filter(x => !x.until || x.until > now()).length, online: 0 // presence is client-side; see README
      }
    }];
  }
  if (k === 'POST admin/report') {
    if (b.action === 'delete') {
      const i = DB.reports.findIndex(r => r.id === String(b.id));
      if (i >= 0) DB.reports.splice(i, 1);
      ablyPublish('wn-admin', 'report-status', { id: String(b.id || '').slice(0, 40), status: 'deleted' }).catch(() => {});
      return [200, { ok: true }];
    }
    if (!['open', 'resolved', 'dismissed'].includes(b.status)) return [400, { error: 'Bad status' }];
    const r = DB.reports.find(x => x.id === String(b.id));
    if (r) { r.status = b.status; r.hist = (r.hist || []).concat([{ status: b.status, t: now() }]); }
    ablyPublish('wn-admin', 'report-status', { id: String(b.id || '').slice(0, 40), status: b.status }).catch(() => {});
    return [200, { ok: true }];
  }
  if (k === 'POST admin/ban') {
    const type = b.kind === 'ip' ? 'ip' : 'device', value = String(b.value || '').trim().slice(0, 64);
    const valid = type === 'ip' ? /^[0-9a-fA-F.:]{2,45}$/.test(value) : /^[a-f0-9]{8,64}$/i.test(value);
    if (!value || !valid) return [400, { error: type === 'ip' ? 'Enter a valid IP address.' : 'Enter a valid device ID.' }];
    const hrs = Math.min(24 * 365, Math.max(0, +b.hours || 0)), bk = (type === 'ip' ? 'i_' : 'd_') + key(value);
    const rec = { type, value, until: hrs ? now() + hrs * 36e5 : 0, reason: String(b.reason || '').slice(0, 200), t: now() };
    DB.bans[bk] = rec;
    ablyPublish('wn-bans', 'ban', Object.assign({ key: bk }, rec)).catch(() => {});
    if (b.reportId) { const r = DB.reports.find(x => x.id === String(b.reportId)); if (r) r.status = 'resolved'; }
    return [200, { ok: true }];
  }
  if (k === 'POST admin/unban') {
    const bk = key(b.key); delete DB.bans[bk];
    ablyPublish('wn-bans', 'unban', { key: bk }).catch(() => {});
    return [200, { ok: true }];
  }
  if (k === 'POST admin/settings') {
    DB.cfg.announcement = String(b.announcement || '').slice(0, 300);
    DB.cfg.maintenance = !!b.maintenance;
    DB.cfg.images = b.images !== false;
    if (b.ext !== undefined) DB.cfg.ext = !!b.ext;
    return [200, { ok: true }];
  }
  return [404, { error: 'Not found' }];
}

function sendRes(res, code, obj) {
  if (typeof res.status === 'function' && typeof res.json === 'function') { res.status(code).json(obj); return; }
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const u = new URL(req.url, 'http://x');
  let body = (req.body && typeof req.body === 'object') ? req.body : {};
  if (typeof req.body === 'string') { try { body = JSON.parse(req.body); } catch (e) { body = {}; } }
  const c = {
    m: req.method, p: u.pathname.replace(/^\/api\/?/, '').replace(/\/$/, ''), q: u.searchParams, b: body,
    ip: String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '0').split(',')[0].trim().slice(0, 45),
    dev: String(req.headers['x-device'] || '').slice(0, 64), uid: key(req.headers['x-uid']),
    auth: String(req.headers.authorization || '').replace(/^Bearer /, '')
  };
  try {
    const k = c.m + ' ' + c.p;
    let out;
    if (k === 'GET config') {
      const bn = (c.dev && c.ip) ? banOf(c.dev, c.ip) : null;
      out = [200, {
        announcement: DB.cfg.announcement || '', maintenance: !!DB.cfg.maintenance,
        images: DB.cfg.images !== false, ably: true,
        turnstileSiteKey: C.TURNSTILE_SITEKEY || '',
        ext: extPublic(),
        banned: bn ? { reason: bn.reason || '', until: bn.until || 0 } : null
      }];
    } else if (k === 'POST ably-token') {
      if (!validId(c)) return sendRes(res, 400, { error: 'Bad request' });
      const bn = banOf(c.dev, c.ip);
      if (bn) return sendRes(res, 403, { banned: true, reason: bn.reason || '', until: bn.until || 0 });
      if (!rateLimit('tok/ip/' + c.ip, L.TOKEN_PER_MIN_IP, 60000) || !rateLimit('tok/uid/' + c.uid, L.TOKEN_PER_MIN_UID, 60000)) {
        return sendRes(res, 429, { error: 'Too many requests. Please wait a minute.' });
      }
      if (!(await turnstileOk(body.turnstile || c.q.get('turnstile') || '', c.ip, c.dev, c.uid))) {
        return sendRes(res, 403, { turnstile: true, error: 'Bot check failed. Please try again.' });
      }
      if (!ablyKeys().length) return sendRes(res, 503, { error: 'Realtime is not configured.' });
      // Wildcard channel "*" is required: this Ably version does not match wn-* patterns for publish.
      const capability = { '*': ['subscribe', 'publish', 'presence', 'history'] };
      try {
        // Exchange the signed request server-side (primary key, then fallback) and
        // return TokenDetails: both SDK v2 and v3 accept {token,...} from authUrl,
        // while a {tokenRequest:{...}} wrapper is rejected by v3.
        const t = await getToken(c.uid, capability);
        out = [200, { token: t.token, expires: t.expires, issued: t.issued, capability: t.capability, clientId: t.clientId }];
      } catch (e) { out = [502, { error: 'Realtime unavailable. Please try again.' }]; }
    } else if (c.p.startsWith('admin/')) out = await admin(c, k);
    else if (c.p.startsWith('chat/')) out = await chat(c, k);
    else out = [404, { error: 'Not found' }];
    sendRes(res, out[0], out[1]);
  } catch (e) {
    console.error('whonext api error', c.m + ' ' + c.p, e && e.message);
    sendRes(res, 500, { error: 'Server error' });
  }
};
// Exposed for local tests only (not used by Vercel routing).
module.exports._sign = signTokenRequest;
module.exports._ablyKeys = ablyKeys;
