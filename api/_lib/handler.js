// Shared handler for every /api/* route (exact-path entry files in api/ delegate here).
// Data layer: Firebase Realtime Database (hardcoded config, `whonext` namespace)
// for presence/online count, matchmaking, bans, reports and settings.
// Transport layer: Ably room channels carry the actual chat messages.
// The only ephemeral state left in this process is short-window rate-limit
// counters and a 10s ban/online read cache.
const crypto = require('crypto');
const C = require('./config'), A = require('./auth'), FB = require('./firebase');
const L = C.LIMITS;
const now = () => Date.now();
const key = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
const rid = (n) => crypto.randomBytes(n || 8).toString('hex');
const ROOM_ID = () => 'r' + now().toString(36) + rid(4);
const REPORT_REASONS = ['Harassment or abuse', 'Sexual or explicit content', 'Spam or scam', 'Possible minor', 'Hate or violence', 'Other'];
const QUEUE_TTL = 30000, PRESENCE_TTL = 45000;

const temp = global.__wnTemp || (global.__wnTemp = { rl: {}, tsOk: {}, banCache: {}, onlineCache: null });
function rateLimit(bucket, limit, windowMs) {
  const w = Math.floor(now() / windowMs) * windowMs;
  let r = temp.rl[bucket];
  if (!r || r.w !== w) r = temp.rl[bucket] = { n: 0, w };
  if (r.n >= limit) return false;
  r.n++; return true;
}
async function banOf(dev, ip) {
  for (const bk of ['d_' + key(dev), 'i_' + key(ip)]) {
    let e = temp.banCache[bk];
    if (!e || e.t < now() - 10000) e = temp.banCache[bk] = { t: now(), v: await FB.get('bans/' + bk) };
    if (e.v && (!e.v.until || e.v.until > now())) return e.v;
  }
  return null;
}
async function getCfg() { return (await FB.get('cfg')) || {}; }
async function countOnline(force) {
  if (!force && temp.onlineCache && temp.onlineCache.t > now() - 3000) return temp.onlineCache.n;
  const pres = (await FB.get('presence')) || {};
  const stale = [];
  let n = 0;
  for (const [k, v] of Object.entries(pres)) {
    if (v && v.t > now() - PRESENCE_TTL) n++; else stale.push(k);
  }
  if (stale.length) { const upd = {}; stale.slice(0, 25).forEach(k => { upd['presence/' + k] = null; }); FB.multi(upd).catch(() => {}); }
  temp.onlineCache = { t: now(), n };
  return n;
}
function extPublic(cfg) {
  const enabled = cfg.ext !== undefined ? !!cfg.ext : !!C.EXT.ENABLED_DEFAULT;
  return (enabled && !!C.EXT.IRC_WS_URL) ? { ws: C.EXT.IRC_WS_URL, channel: C.EXT.IRC_CHANNEL, waitMs: C.EXT.WAIT_MS || 12000 } : null;
}
function validId(c) { return /^[a-f0-9]{16,64}$/i.test(c.dev || '') && /^[a-f0-9]{16,80}$/i.test(c.uid || ''); }
function sanitizeMsgs(list) {
  return (Array.isArray(list) ? list : []).slice(-40).map(m => ({
    w: m && (m.w === 'reported' || m.w === 'target') ? 'reported' : 'reporter',
    ty: m && m.ty === 'i' && /^https:\/\/i\.ibb\.co\//.test(m.x || '') ? 'i' : 't',
    x: String((m && m.x) || '').replace(/\0/g, '').slice(0, 1000),
    t: Number(m && m.t) || now()
  }));
}

// ---------- Ably token signing/exchange (primary key, then fallback) ----------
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
  const s = [tr.keyName, tr.ttl, tr.capability, tr.clientId, tr.timestamp, tr.nonce].join('\n') + '\n';
  tr.mac = crypto.createHmac('sha256', k.secret).update(s).digest('base64');
  return tr;
}
async function getToken(clientId, capabilityObj) {
  let lastErr;
  for (const k of ablyKeys()) {
    try {
      const r = await fetch('https://rest.ably.io/keys/' + encodeURIComponent(k.keyName) + '/requestToken', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(signTokenRequest(k, clientId, capabilityObj)),
        signal: AbortSignal.timeout(8000)
      });
      if (!r.ok) throw new Error('ably token ' + r.status);
      return await r.json();
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no Ably key configured');
}
async function turnstileOk(token, ip, dev, uid) {
  if (!C.TURNSTILE_SECRET) return true;
  const okKey = key(uid) + '_' + key(dev);
  if (temp.tsOk[okKey] && temp.tsOk[okKey] > now() - 50 * 60000) return true;
  if (!token) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({ secret: C.TURNSTILE_SECRET, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000)
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.success === true) { temp.tsOk[okKey] = now(); return true; }
    return false;
  } catch (e) { return false; }
}

// ---------- matchmaking (Firebase queue + ETag CAS claim) ----------
async function fbLeave(uid) {
  const u = await FB.get('users/' + uid);
  await FB.del('queue/' + uid);
  await FB.del('users/' + uid);
  await FB.del('presence/' + uid);
  if (u && u.room) {
    const r = await FB.get('rooms/' + u.room);
    if (r && !r.ended) await FB.patch('rooms/' + u.room, { ended: now() });
    else if (r) await FB.del('rooms/' + u.room);
  }
  return u || null;
}
async function tryMatchFB(uid, dev, ip, lastPartner, joinT) {
  const qs = (await FB.get('queue')) || {};
  const fresh = Object.entries(qs).filter(([k, v]) => k !== uid && v && v.dev !== dev && v.t > now() - QUEUE_TTL)
    .sort((a, b) => a[1].t - b[1].t);
  // Prefer someone new; only rematch the previous partner if they are the only
  // option and we have already waited a while.
  let pool = fresh.filter(([k]) => k !== lastPartner);
  if (!pool.length && now() - (joinT || 0) > 30000) pool = fresh;
  for (const [k, qv] of pool.slice(0, 8)) {
    const pu = await FB.get('users/' + k);
    if (!pu || pu.room || pu.dev !== qv.dev) { await FB.del('queue/' + k); continue; }
    const claim = await FB.transact('queue/' + k, cur => (cur && cur.dev === qv.dev && cur.t > now() - QUEUE_TTL) ? null : undefined);
    if (!claim.committed) continue;
    const rid2 = ROOM_ID();
    const roomDoc = { a: k, b: uid, ad: pu.dev, ai: pu.ip, bd: dev, bi: ip, t: now() };
    await FB.set('rooms/' + rid2, roomDoc);
    const okP = await FB.transact('users/' + k, cur => (cur && !cur.room && cur.dev === pu.dev) ? Object.assign({}, cur, { room: rid2 }) : undefined);
    if (!okP.committed) { await FB.del('rooms/' + rid2); continue; }
    const okMe = await FB.transact('users/' + uid, cur => (cur && !cur.room) ? Object.assign({}, cur, { room: rid2 }) : undefined);
    if (!okMe.committed) {
      await FB.del('rooms/' + rid2);
      await FB.transact('users/' + k, cur => (cur && cur.room === rid2) ? Object.assign({}, cur, { room: null }) : undefined);
      return null;
    }
    await FB.del('queue/' + uid);
    return { room: rid2, partnerId: k, partnerDev: pu.dev };
  }
  return null;
}
async function touchUser(uid, fields) {
  await FB.transact('users/' + uid, cur => {
    if (!cur) return undefined;
    return (now() - (cur.t || 0) > 8000) ? Object.assign({}, cur, fields) : undefined;
  });
}

async function chat(c, k) {
  if (!validId(c)) return [400, { error: 'Bad request' }];
  const bn = await banOf(c.dev, c.ip);
  if (bn) return [403, { banned: true, reason: bn.reason || '', until: bn.until || 0 }];
  const { uid, dev, ip, b } = c;

  if (k === 'POST chat/match-join' || k === 'GET chat/match-status' || k === 'POST chat/match-leave' || k === 'POST chat/heartbeat') {
    if (k === 'POST chat/match-leave') { await fbLeave(uid); return [200, { ok: true }]; }
    if (k === 'POST chat/heartbeat') {
      await FB.set('presence/' + uid, { t: now(), dev });
      await touchUser(uid, { t: now() });
      return [200, { ok: true, online: await countOnline(true) }];
    }
    if (k === 'POST chat/match-join') {
      const cfg = await getCfg();
      if (cfg.maintenance) return [503, { maintenance: true }];
      if (!rateLimit('join/ip/' + ip, 30, 60000) || !rateLimit('join/dev/' + dev, 12, 60000)) return [429, { error: 'Too many requests. Please wait a minute.' }];
      if (!(await turnstileOk(b.turnstile || '', ip, dev, uid))) return [403, { turnstile: true, error: 'Bot check failed. Please try again.' }];
      const prev = await fbLeave(uid);
      const lastPartner = /^[a-f0-9]{16,80}$/i.test(String(b.lastPartner || '')) ? String(b.lastPartner) : (prev && prev.lastPartner) || null;
      const joinT = now();
      await FB.set('users/' + uid, { room: null, t: joinT, joinT, dev, ip, lastPartner });
      await FB.set('queue/' + uid, { t: joinT, dev });
      await FB.set('presence/' + uid, { t: joinT, dev });
      const m = await tryMatchFB(uid, dev, ip, lastPartner, joinT);
      if (m) return [200, Object.assign({ status: 'matched' }, m)];
      return [200, { status: 'waiting', online: await countOnline() }];
    }
    // GET chat/match-status (searching poll)
    const u = await FB.get('users/' + uid);
    if (!u) return [200, { status: 'idle' }];
    await FB.set('presence/' + uid, { t: now(), dev });
    if (u.room) {
      const r = await FB.get('rooms/' + u.room);
      const partnerId = r ? (r.a === uid ? r.b : r.a) : null;
      const pu = partnerId ? await FB.get('users/' + partnerId) : null;
      if (!r || !partnerId || !pu || pu.room !== u.room) {
        if (r) await FB.patch('rooms/' + u.room, { ended: now() }).catch(() => {});
        return [200, { status: 'ended', room: u.room }];
      }
      return [200, { status: 'matched', room: u.room, partnerId, partnerDev: r.a === uid ? r.bd : r.ad }];
    }
    await touchUser(uid, { t: now() });
    await FB.transact('queue/' + uid, cur => (cur && now() - (cur.t || 0) > 8000) ? { t: now(), dev } : (cur ? undefined : { t: now(), dev }));
    const m = await tryMatchFB(uid, dev, ip, u.lastPartner || null, u.joinT || now());
    if (m) return [200, Object.assign({ status: 'matched' }, m)];
    return [200, { status: 'waiting', online: await countOnline() }];
  }

  if (k === 'POST chat/upload') {
    const cfg = await getCfg();
    if (cfg.images === false) return [403, { error: 'Image sharing is turned off right now.' }];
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
    await FB.set('reports/' + id, rep); // set-by-id deduplicates retried submits
    return [200, { ok: true, id }];
  }
  return [404, { error: 'Not found' }];
}

async function admin(c, k) {
  const b = c.b;
  if (k === 'POST admin/login') {
    const lk = 'lg/' + key(c.ip);
    const lock = await FB.get(lk);
    if (lock && lock.until > now()) return [429, { error: 'Too many attempts. Try again in a few minutes.' }];
    const okU = A.safeEq(b.username, C.ADMIN_USER), okP = A.safeEq(b.password, C.ADMIN_PASS);
    if (!(okU && okP)) {
      await FB.transact(lk, cur => {
        const n = ((cur && cur.until > now()) ? 0 : (cur ? cur.n || 0 : 0)) + 1;
        return { n: n >= 5 ? 0 : n, until: n >= 5 ? now() + 9e5 : 0 };
      });
      return [401, { error: 'Incorrect username or password.' }];
    }
    await FB.del(lk);
    return [200, { token: A.sign() }];
  }
  if (!A.verify(c.auth)) return [401, { error: 'Unauthorized' }];

  if (k === 'GET admin/data') {
    const repObj = (await FB.get('reports')) || {};
    const reports = Object.entries(repObj).map(([id, v]) => Object.assign({ id }, v)).filter(r => r.t).sort((x, y) => y.t - x.t).slice(0, 200);
    const banObj = (await FB.get('bans')) || {};
    const bl = Object.entries(banObj).map(([kk, v]) => Object.assign({ key: kk }, v)).sort((x, y) => y.t - x.t);
    const cfg = await getCfg();
    return [200, {
      reports, bans: bl, cfg,
      ext: { enabled: cfg.ext !== undefined ? !!cfg.ext : !!C.EXT.ENABLED_DEFAULT, urlSet: !!C.EXT.IRC_WS_URL, channel: C.EXT.IRC_CHANNEL, waitMs: C.EXT.WAIT_MS || 12000 },
      stats: {
        open: reports.filter(r => r.status === 'open').length, total: reports.length,
        bans: bl.filter(x => !x.until || x.until > now()).length, online: await countOnline()
      }
    }];
  }
  if (k === 'POST admin/report') {
    if (b.action === 'delete') { await FB.del('reports/' + key(b.id)); return [200, { ok: true }]; }
    if (!['open', 'resolved', 'dismissed'].includes(b.status)) return [400, { error: 'Bad status' }];
    const r = await FB.transact('reports/' + key(b.id), cur => cur ? Object.assign({}, cur, { status: b.status, hist: (cur.hist || []).concat([{ status: b.status, t: now() }]) }) : undefined);
    return r.committed ? [200, { ok: true }] : [404, { error: 'Report not found' }];
  }
  if (k === 'POST admin/ban') {
    const type = b.kind === 'ip' ? 'ip' : 'device', value = String(b.value || '').trim().slice(0, 64);
    const valid = type === 'ip' ? /^[0-9a-fA-F.:]{2,45}$/.test(value) : /^[a-f0-9]{8,64}$/i.test(value);
    if (!value || !valid) return [400, { error: type === 'ip' ? 'Enter a valid IP address.' : 'Enter a valid device ID.' }];
    const hrs = Math.min(24 * 365, Math.max(0, +b.hours || 0)), bk = (type === 'ip' ? 'i_' : 'd_') + key(value);
    await FB.set('bans/' + bk, { type, value, until: hrs ? now() + hrs * 36e5 : 0, reason: String(b.reason || '').slice(0, 200), t: now() });
    delete temp.banCache[bk];
    if (b.reportId) await FB.patch('reports/' + key(b.reportId), { status: 'resolved' }).catch(() => {});
    return [200, { ok: true }];
  }
  if (k === 'POST admin/unban') {
    const bk = key(b.key); await FB.del('bans/' + bk); delete temp.banCache[bk];
    return [200, { ok: true }];
  }
  if (k === 'POST admin/settings') {
    const patch = { announcement: String(b.announcement || '').slice(0, 300), maintenance: !!b.maintenance, images: b.images !== false };
    if (b.ext !== undefined) patch.ext = !!b.ext;
    await FB.patch('cfg', patch);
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
      const cfg = await getCfg();
      const bn = (c.dev && c.ip) ? await banOf(c.dev, c.ip) : null;
      out = [200, {
        announcement: cfg.announcement || '', maintenance: !!cfg.maintenance,
        images: cfg.images !== false, ably: true, firebase: FB.configured,
        turnstileSiteKey: C.TURNSTILE_SITEKEY || '',
        ext: extPublic(cfg),
        online: await countOnline(),
        banned: bn ? { reason: bn.reason || '', until: bn.until || 0 } : null
      }];
    } else if (k === 'POST ably-token') {
      if (!validId(c)) return sendRes(res, 400, { error: 'Bad request' });
      const bn = await banOf(c.dev, c.ip);
      if (bn) return sendRes(res, 403, { banned: true, reason: bn.reason || '', until: bn.until || 0 });
      if (!rateLimit('tok/ip/' + c.ip, L.TOKEN_PER_MIN_IP, 60000) || !rateLimit('tok/uid/' + c.uid, L.TOKEN_PER_MIN_UID, 60000)) {
        return sendRes(res, 429, { error: 'Too many requests. Please wait a minute.' });
      }
      if (!(await turnstileOk(body.turnstile || '', c.ip, c.dev, c.uid))) {
        return sendRes(res, 403, { turnstile: true, error: 'Bot check failed. Please try again.' });
      }
      if (!ablyKeys().length) return sendRes(res, 503, { error: 'Realtime is not configured.' });
      const capability = { '*': ['subscribe', 'publish', 'presence', 'history'] };
      try {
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
