// Single serverless function that handles every /api/* route (keeps within Vercel Hobby limits).
// All shared state lives in Firebase (store.js); nothing correctness-critical is kept
// in this process's memory, so concurrent serverless instances behave consistently.
const C = require('./_lib/config'), S = require('./_lib/store'), A = require('./_lib/auth');
const L = C.LIMITS;
const now = () => Date.now();
const key = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
const ROOM_ID = () => 'r' + now().toString(36) + Math.random().toString(36).slice(2, 8);
const REPORT_REASONS = ['Harassment or abuse', 'Sexual or explicit content', 'Spam or scam', 'Possible minor', 'Hate or violence', 'Other'];

// Read-through ban cache only (10s). Writes delete the local entry; other
// instances converge within 10s. Correctness never depends on it.
const bcache = {};
async function banOf(dev, ip) {
  for (const k of ['d_' + key(dev), 'i_' + key(ip)]) {
    let e = bcache[k];
    if (!e || e.t < now() - 10000) e = bcache[k] = { t: now(), v: await S.get('ban/' + k) };
    if (e.v && (!e.v.until || e.v.until > now())) return e.v;
  }
  return null;
}

// Fixed-window counter in Firebase via transact(), so limits hold across instances.
async function rateLimit(bucket, limit, windowMs) {
  const w = Math.floor(now() / windowMs) * windowMs;
  const r = await S.transact('rl/' + key(bucket), cur => {
    if (!cur || cur.w !== w) return { n: 1, w };
    if (cur.n >= limit) return undefined;
    return { n: cur.n + 1, w };
  });
  return r.committed;
}

// Refresh a heartbeat field at most every ~8s to cut Firebase writes from polling.
async function touch(path, fields) {
  const stale = (cur) => { if (!cur) return undefined; const t = fields.t; return (now() - (cur.t || 0) > 8000) ? Object.assign({}, cur, fields) : undefined; };
  await S.transact(path, stale);
}

async function wipeRoom(room) {
  await S.multi({ ['r/' + room]: null, ['m/' + room]: null, ['c/' + room]: null });
}

// Leave whatever the user is in. Idempotent and safe to run concurrently:
// the first leaver marks the room ended; the second leaver (or the end-of-life
// sweep in sync) deletes the room, its messages and its dedupe index.
async function leaveRoom(uid) {
  const u = await S.get('u/' + uid);
  await S.del('q/' + uid);
  if (!u) return;
  await S.del('u/' + uid);
  const room = u.room;
  if (!room) return;
  const r = await S.get('r/' + room);
  if (!r) return;
  if (r.ended) await wipeRoom(room);
  else await S.patch('r/' + room, { ended: now() });
}

// Atomic matching. The queue entry q/<partner> is the claim lock: exactly one
// caller can CAS-delete it via transact(). The winner then publishes the room
// and flips both user records with transact() checks (user must still exist,
// still be room-less, and still be the same device). Losers clean up their
// unpublished room doc and retry the next candidate.
async function tryMatch(uid, dev, ip) {
  const qs = (await S.get('q')) || {};
  const cands = Object.entries(qs)
    .filter(([k, v]) => k !== uid && v && v.dev !== dev && v.t > now() - L.QUEUE_TTL_MS)
    .sort((a, b) => a[1].t - b[1].t);
  for (const [k, qv] of cands.slice(0, 8)) {
    const pu = await S.get('u/' + k);
    if (!pu || pu.room || pu.dev !== qv.dev) { await S.del('q/' + k); continue; }
    const claim = await S.transact('q/' + k, cur => {
      if (!cur || cur.dev !== qv.dev || cur.t <= now() - L.QUEUE_TTL_MS) return undefined;
      return null; // delete = claimed
    });
    if (!claim.committed) continue;
    const rid = ROOM_ID();
    await S.set('r/' + rid, { a: k, b: uid, ad: pu.dev, ai: pu.ip, bd: dev, bi: ip, t: now() });
    const partnerOk = await S.transact('u/' + k, cur => (cur && !cur.room && cur.dev === pu.dev) ? Object.assign({}, cur, { room: rid }) : undefined);
    if (!partnerOk.committed) { await S.del('r/' + rid); continue; }
    const meOk = await S.transact('u/' + uid, cur => (cur && !cur.room) ? Object.assign({}, cur, { room: rid }) : undefined);
    if (!meOk.committed) {
      await S.del('r/' + rid);
      const locked = await S.get('u/' + k);
      if (locked && locked.room === rid) await S.transact('u/' + k, cur => (cur && cur.room === rid) ? Object.assign({}, cur, { room: null }) : undefined);
      const mine = await S.get('u/' + uid);
      return (mine && mine.room) || null; // someone else matched us first, or we left
    }
    await S.del('q/' + uid);
    return rid;
  }
  return null;
}

async function turnstileOk(token, ip) {
  if (!C.TURNSTILE_SECRET) return true; // disabled by owner choice (both keys empty)
  if (!token) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({ secret: C.TURNSTILE_SECRET, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000)
    });
    const j = await r.json().catch(() => ({}));
    return r.ok && j.success === true;
  } catch (e) { return false; } // fail closed when verification is configured but unreachable
}

async function extSettings() {
  const cfg = (await S.get('cfg')) || {};
  const enabled = cfg.ext !== undefined ? !!cfg.ext : !!C.EXT.ENABLED_DEFAULT;
  return { cfg, enabled: enabled && !!C.EXT.IRC_WS_URL, rawEnabled: enabled };
}

async function chat(c, k) {
  if (!/^[a-f0-9]{16,64}$/i.test(c.dev || '') || !/^[a-f0-9]{16,80}$/i.test(c.uid || '')) return [400, { error: 'Bad request' }];
  const bn = await banOf(c.dev, c.ip);
  if (bn) return [403, { banned: true, reason: bn.reason || '', until: bn.until || 0 }];
  const { uid, dev, ip, b } = c;

  if (k === 'POST chat/join') {
    const cfg = (await S.get('cfg')) || {};
    if (cfg.maintenance) return [503, { maintenance: true }];
    if (!(await rateLimit('join/ip/' + ip, L.JOIN_PER_MIN_IP, 60000))) return [429, { error: 'Too many requests. Please wait a minute.' }];
    if (!(await rateLimit('join/dev/' + dev, L.JOIN_PER_MIN_DEV, 60000))) return [429, { error: 'Too many requests. Please wait a minute.' }];
    if (C.TURNSTILE_SECRET && !(await turnstileOk(b.turnstile, ip))) return [403, { turnstile: true, error: 'Bot check failed. Please try again.' }];
    await leaveRoom(uid);
    await S.set('u/' + uid, { room: null, t: now(), joinT: now(), dev, ip });
    await S.set('q/' + uid, { t: now(), dev });
    const room = await tryMatch(uid, dev, ip);
    return [200, { ok: true, room: room || null }];
  }
  if (k === 'POST chat/leave') { await leaveRoom(uid); return [200, { ok: true }]; }

  const u = await S.get('u/' + uid);

  if (k === 'GET chat/sync') {
    if (!u) return [200, { status: 'idle' }];
    await touch('u/' + uid, { t: now() });
    let room = u.room;
    if (!room) {
      room = await tryMatch(uid, dev, ip);
      if (!room) {
        await touch('q/' + uid, { t: now(), dev });
        const ext = await extSettings();
        const canExt = ext.enabled && (now() - (u.joinT || now())) > (C.EXT.WAIT_MS || 12000);
        const out = { status: 'waiting' };
        if (canExt) out.ext = { ws: C.EXT.IRC_WS_URL, channel: C.EXT.IRC_CHANNEL };
        return [200, out];
      }
    }
    const r = await S.get('r/' + room);
    let ended = !r || !!r.ended;
    if (r && !ended) {
      const partner = r.a === uid ? r.b : r.b === uid ? r.a : null;
      const pu = partner ? await S.get('u/' + partner) : null;
      if (!partner || !pu || pu.room !== room || pu.t < now() - L.USER_STALE_MS) {
        await S.patch('r/' + room, { ended: now() }); ended = true;
      }
    }
    if (r && r.ended && now() - r.ended > L.ROOM_END_GRACE_MS) {
      await wipeRoom(room); // abandoned ended room: nobody came back to clean it
      return [200, { status: 'ended', room, msgs: [], gone: true }];
    }
    const list = r ? await S.since('m/' + room, c.q.get('after') || '') : [];
    return [200, { status: ended ? 'ended' : 'chat', room, msgs: list.map(m => ({ id: m.id, me: m.f === uid, ty: m.ty, x: m.x, t: m.t })) }];
  }

  // Everything below acts on the room the server has for this user right now;
  // the client-supplied room must match it and membership is re-checked.
  const inRoom = !!(u && u.room && u.room === b.room);
  async function memberRoom() {
    if (!inRoom) return null;
    const r = await S.get('r/' + u.room);
    if (!r || (r.a !== uid && r.b !== uid)) return null;
    return r;
  }
  // Idempotent send: claim the client message id first; a retry with the same
  // cid (double click, retry after a timeout) is acknowledged, not duplicated.
  async function claimCid(room) {
    const cid = key(b.cid);
    if (!/^[a-z0-9_-]{8,80}$/i.test(cid)) return true; // legacy clients without cid
    const r = await S.transact('c/' + room + '/' + cid, cur => cur ? undefined : { t: now(), f: uid });
    return r.committed;
  }

  if (k === 'POST chat/send') {
    const t = String(b.text || '').replace(/\0/g, '').trim().slice(0, 1000);
    if (!t || !inRoom) return [400, { error: 'Not in a chat' }];
    if (!(await rateLimit('send/' + uid, L.SEND_PER_10S, 10000))) return [429, { error: 'Slow down' }];
    const r = await memberRoom();
    if (!r) return [400, { error: 'Not in a chat' }];
    if (r.ended) return [409, { error: 'Chat ended' }];
    if (!(await claimCid(u.room))) return [200, { ok: true, dup: true }];
    await S.push('m/' + u.room, { f: uid, ty: 't', x: t, t: now() });
    return [200, { ok: true }];
  }

  if (k === 'POST chat/upload') {
    const cfg = (await S.get('cfg')) || {};
    if (cfg.images === false) return [403, { error: 'Image sharing is turned off right now.' }];
    const m = String(b.image || '').match(/^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!inRoom || !m) return [400, { error: 'Image is missing or unsupported.' }];
    const b64 = m[2].replace(/\s/g, '');
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length < 100 || bytes.length > L.IMAGE_MAX_BYTES) return [400, { error: 'Image is missing or too large.' }];
    // Magic-byte check: the declared type must match the actual file signature.
    const sig = bytes.subarray(0, 12);
    const okSig = m[1] === 'jpeg' ? (sig[0] === 0xff && sig[1] === 0xd8 && sig[2] === 0xff)
      : m[1] === 'png' ? (sig[0] === 0x89 && sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47)
      : m[1] === 'gif' ? (sig.subarray(0, 4).toString() === 'GIF8')
      : (sig.subarray(0, 4).toString() === 'RIFF' && sig.subarray(8, 12).toString() === 'WEBP');
    if (!okSig) return [400, { error: 'Image data does not match its type.' }];
    if (!(await rateLimit('upl/' + uid, L.UPLOAD_PER_MIN, 60000))) return [429, { error: 'Slow down' }];
    const r = await memberRoom();
    if (!r) return [400, { error: 'Not in a chat' }];
    if (r.ended) return [409, { error: 'Chat ended' }];
    if (!(await claimCid(u.room))) return [200, { ok: true, dup: true }];
    let resp;
    try {
      resp = await fetch('https://api.imgbb.com/1/upload?key=' + C.IMGBB_KEY, {
        method: 'POST', body: new URLSearchParams({ image: b64 }), signal: AbortSignal.timeout(9000)
      });
    } catch (e) { return [502, { error: 'Image upload failed. Try again.' }]; }
    const j = await resp.json().catch(() => ({}));
    const url = j && j.data && j.data.url;
    if (!resp.ok || !j.success || !/^https:\/\/i\.ibb\.co\//.test(url || '')) return [502, { error: 'Image upload failed. Try again.' }];
    await S.push('m/' + u.room, { f: uid, ty: 'i', x: url, t: now() });
    return [200, { ok: true }];
  }

  if (k === 'POST chat/report') {
    if (!inRoom) return [400, { error: 'Not in a chat' }];
    const r = await memberRoom();
    if (!r) return [404, { error: 'Chat is no longer available' }];
    if (!(await rateLimit('rep/' + dev, L.REPORT_PER_HOUR_DEV, 3600000))) return [429, { error: 'Too many reports. Please wait before reporting again.' }];
    // One open report per reporter per room (retried clicks do not spam admins).
    const dedupe = await S.transact('repby/' + key(dev) + '_' + key(u.room), (cur) => {
      if (cur && cur.t > now() - 3600000) return undefined;
      return { t: now() };
    });
    if (!dedupe.committed) return [200, { ok: true, dup: true }];
    const me = r.a === uid;
    const list = (await S.since('m/' + u.room, '')).slice(-40);
    const reason = REPORT_REASONS.includes(b.reason) ? b.reason : 'Other';
    await S.push('rep', {
      t: now(), room: u.room, reason, by: dev, byIp: ip,
      target: { d: me ? r.bd : r.ad, i: me ? r.bi : r.ai }, status: 'open',
      hist: [{ status: 'open', t: now() }],
      exp: now() + L.REPORT_RETENTION_DAYS * 86400000,
      msgs: list.map(mm => ({ w: mm.f === uid ? 'reporter' : 'reported', ty: mm.ty, x: mm.x, t: mm.t }))
    });
    return [200, { ok: true }];
  }

  if (k === 'POST chat/reportExt') {
    // Evidence for a bridge (external community) chat, captured by the client.
    if (!(await rateLimit('rep/' + dev, L.REPORT_PER_HOUR_DEV, 3600000))) return [429, { error: 'Too many reports. Please wait before reporting again.' }];
    const nick = String(b.nick || '').replace(/[^\w^`{|}\[\]-]/g, '').slice(0, 30);
    const channel = String(b.channel || '').slice(0, 50);
    if (!nick || !channel) return [400, { error: 'Missing report details' }];
    const msgs = (Array.isArray(b.msgs) ? b.msgs : []).slice(-40).map(mm => ({
      w: mm && mm.w === 'reported' ? 'reported' : 'reporter',
      ty: mm && mm.ty === 'i' && /^https:\/\/i\.ibb\.co\//.test(mm.x || '') ? 'i' : 't',
      x: String((mm && mm.x) || '').slice(0, 1000),
      t: Number(mm && mm.t) || now()
    }));
    const reason = REPORT_REASONS.includes(b.reason) ? b.reason : 'Other';
    await S.push('rep', {
      t: now(), room: 'ext', ext: true, reason, by: dev, byIp: ip,
      target: { ext: nick, channel }, status: 'open',
      hist: [{ status: 'open', t: now() }],
      exp: now() + L.REPORT_RETENTION_DAYS * 86400000,
      msgs
    });
    return [200, { ok: true }];
  }
  return [404, { error: 'Not found' }];
}

async function admin(c, k) {
  const b = c.b;
  if (k === 'POST admin/login') {
    const lk = 'lg/' + key(c.ip);
    const lock = await S.get(lk);
    if (lock && lock.until > now()) return [429, { error: 'Too many attempts. Try again in a few minutes.' }];
    const okU = A.safeEq(b.username, C.ADMIN_USER), okP = A.safeEq(b.password, C.ADMIN_PASS);
    if (!(okU && okP)) {
      // Count failures atomically: concurrent guesses cannot lose updates.
      await S.transact(lk, cur => {
        const n = ((cur && cur.until > now()) ? 0 : (cur ? cur.n || 0 : 0)) + 1;
        return { n: n >= 5 ? 0 : n, until: n >= 5 ? now() + 9e5 : 0 };
      });
      return [401, { error: 'Incorrect username or password.' }];
    }
    await S.del(lk);
    return [200, { token: A.sign() }];
  }
  if (!A.verify(c.auth)) return [401, { error: 'Unauthorized' }];

  if (k === 'GET admin/data') {
    const rep = (await S.get('rep')) || {}, bans = (await S.get('ban')) || {}, us = (await S.get('u')) || {};
    // Retention: drop expired evidence in small batches so one request stays cheap.
    const expired = Object.keys(rep).filter(id => rep[id] && rep[id].exp && rep[id].exp < now()).slice(0, 25);
    if (expired.length) { const upd = {}; expired.forEach(id => { upd['rep/' + id] = null; }); S.multi(upd).catch(() => {}); }
    const reports = Object.entries(rep).filter(([, v]) => v && !(v.exp && v.exp < now())).map(([id, v]) => Object.assign({ id }, v)).sort((x, y) => y.t - x.t).slice(0, 200);
    const bl = Object.entries(bans).map(([k2, v]) => Object.assign({ key: k2 }, v)).sort((x, y) => y.t - x.t);
    const cfg = (await S.get('cfg')) || {};
    const ext = await extSettings();
    return [200, {
      reports, bans: bl, cfg,
      ext: { enabled: ext.rawEnabled, urlSet: !!C.EXT.IRC_WS_URL, channel: C.EXT.IRC_CHANNEL, waitMs: C.EXT.WAIT_MS || 12000 },
      stats: {
        open: reports.filter(r => r.status === 'open').length, total: reports.length,
        bans: bl.filter(x => !x.until || x.until > now()).length,
        online: Object.values(us).filter(x => x && x.t > now() - 30000).length
      }
    }];
  }
  if (k === 'POST admin/report') {
    if (b.action === 'delete') { await S.del('rep/' + key(b.id)); return [200, { ok: true }]; }
    if (!['open', 'resolved', 'dismissed'].includes(b.status)) return [400, { error: 'Bad status' }];
    const r = await S.transact('rep/' + key(b.id), cur => {
      if (!cur) return undefined;
      return Object.assign({}, cur, { status: b.status, hist: (cur.hist || []).concat([{ status: b.status, t: now() }]) });
    });
    return r.committed ? [200, { ok: true }] : [404, { error: 'Report not found' }];
  }
  if (k === 'POST admin/ban') {
    const type = b.kind === 'ip' ? 'ip' : 'device', value = String(b.value || '').trim().slice(0, 64);
    const valid = type === 'ip' ? /^[0-9a-fA-F.:]{2,45}$/.test(value) : /^[a-f0-9]{8,64}$/i.test(value);
    if (!value || !valid) return [400, { error: type === 'ip' ? 'Enter a valid IP address.' : 'Enter a valid device ID.' }];
    const hrs = Math.min(24 * 365, Math.max(0, +b.hours || 0)), bk = (type === 'ip' ? 'i_' : 'd_') + key(value);
    await S.set('ban/' + bk, { type, value, until: hrs ? now() + hrs * 36e5 : 0, reason: String(b.reason || '').slice(0, 200), t: now() });
    delete bcache[bk];
    if (b.reportId) await S.patch('rep/' + key(b.reportId), { status: 'resolved' }).catch(() => {});
    return [200, { ok: true }];
  }
  if (k === 'POST admin/unban') {
    const bk = key(b.key); await S.del('ban/' + bk); delete bcache[bk];
    return [200, { ok: true }];
  }
  if (k === 'POST admin/settings') {
    // Patch (merge) instead of replacing cfg, so new keys like `ext` are never wiped.
    const patch = { announcement: String(b.announcement || '').slice(0, 300), maintenance: !!b.maintenance, images: b.images !== false };
    if (b.ext !== undefined) patch.ext = !!b.ext;
    await S.patch('cfg', patch);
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
    m: req.method, p: u.pathname.replace(/^\/api\/?/, '').replace(/\/$/, ''), q: u.searchParams,
    b: body,
    ip: String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '0').split(',')[0].trim().slice(0, 45),
    dev: String(req.headers['x-device'] || '').slice(0, 64), uid: key(req.headers['x-uid']),
    auth: String(req.headers.authorization || '').replace(/^Bearer /, '')
  };
  try {
    const k = c.m + ' ' + c.p;
    let out;
    if (k === 'GET config') {
      const g = (await S.get('cfg')) || {};
      const ext = await extSettings();
      out = [200, {
        announcement: g.announcement || '', maintenance: !!g.maintenance, images: g.images !== false,
        turnstileSiteKey: C.TURNSTILE_SITEKEY || '',
        ext: ext.enabled ? { waitMs: C.EXT.WAIT_MS || 12000 } : null
      }];
    } else if (c.p.startsWith('admin/')) out = await admin(c, k);
    else if (c.p.startsWith('chat/')) out = await chat(c, k);
    else out = [404, { error: 'Not found' }];
    sendRes(res, out[0], out[1]);
  } catch (e) {
    if (e && e.code === 'STORAGE_NOT_CONFIGURED') { sendRes(res, 503, { error: 'Server storage is not configured (set FIREBASE_DB_URL).', config: true }); return; }
    console.error('whonext api error', kSafe(c), e && e.message);
    sendRes(res, 500, { error: 'Server error' });
  }
};
function kSafe(c) { try { return c.m + ' ' + c.p; } catch (e) { return '?'; } }
