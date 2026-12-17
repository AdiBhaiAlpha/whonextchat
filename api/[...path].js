// Single serverless function that handles every /api/* route (keeps within Vercel Hobby limits).
const C = require('./_lib/config'), S = require('./_lib/store'), A = require('./_lib/auth');
const now = () => Date.now();
const key = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
const bcache = {}, lastSend = {};

async function banOf(dev, ip) {
  for (const k of ['d_' + key(dev), 'i_' + key(ip)]) {
    let e = bcache[k];
    if (!e || e.t < now() - 10000) e = bcache[k] = { t: now(), v: await S.get('ban/' + k) };
    if (e.v && (!e.v.until || e.v.until > now())) return e.v;
  }
  return null;
}

async function leaveRoom(uid) {
  const u = await S.get('u/' + uid);
  if (u && u.room) {
    const r = await S.get('r/' + u.room);
    if (r && r.ended) { await S.del('r/' + u.room); await S.del('m/' + u.room); } // second person left: wipe chat
    else if (r) await S.patch('r/' + u.room, { ended: now() });
  }
  await S.del('u/' + uid); await S.del('q/' + uid);
}

// Only the user with the larger id claims, which prevents two users claiming each other at once.
async function tryMatch(uid, dev, ip) {
  const qs = (await S.get('q')) || {};
  const cands = Object.entries(qs)
    .filter(([k, v]) => k < uid && v.dev !== dev && v.t > now() - 15000)
    .sort((a, b) => a[1].t - b[1].t);
  for (const [k] of cands) {
    const pu = await S.get('u/' + k);
    if (!pu || pu.room) { await S.del('q/' + k); continue; }
    const rid = 'r' + now().toString(36) + Math.random().toString(36).slice(2, 6);
    await S.del('q/' + k); await S.del('q/' + uid);
    await S.set('r/' + rid, { a: k, b: uid, ad: pu.dev, ai: pu.ip, bd: dev, bi: ip, t: now() });
    await S.patch('u/' + k, { room: rid }); await S.patch('u/' + uid, { room: rid });
    return rid;
  }
  return null;
}

async function chat(c, k) {
  if (c.dev.length < 8 || c.uid.length < 8) return [400, { error: 'Bad request' }];
  const bn = await banOf(c.dev, c.ip);
  if (bn) return [403, { banned: true, reason: bn.reason || '', until: bn.until || 0 }];
  const { uid, dev, ip, b } = c;

  if (k === 'POST chat/join') {
    const cfg = (await S.get('cfg')) || {};
    if (cfg.maintenance) return [503, { maintenance: true }];
    await leaveRoom(uid);
    await S.set('u/' + uid, { room: null, t: now(), dev, ip });
    await S.set('q/' + uid, { t: now(), dev });
    await tryMatch(uid, dev, ip);
    return [200, { ok: true }];
  }
  if (k === 'POST chat/leave') { await leaveRoom(uid); return [200, { ok: true }]; }

  const u = await S.get('u/' + uid);

  if (k === 'GET chat/sync') {
    if (!u) return [200, { status: 'idle' }];
    await S.patch('u/' + uid, { t: now() });
    let room = u.room;
    if (!room) {
      room = await tryMatch(uid, dev, ip);
      if (!room) { await S.patch('q/' + uid, { t: now(), dev }); return [200, { status: 'waiting' }]; }
    }
    const r = await S.get('r/' + room);
    let ended = !r || !!r.ended;
    if (r && !ended) {
      const pu = await S.get('u/' + (r.a === uid ? r.b : r.a));
      if (!pu || pu.t < now() - 40000) { await S.patch('r/' + room, { ended: now() }); ended = true; }
    }
    const list = r ? await S.since('m/' + room, c.q.get('after') || '') : [];
    return [200, { status: ended ? 'ended' : 'chat', room, msgs: list.map(m => ({ id: m.id, me: m.f === uid, ty: m.ty, x: m.x, t: m.t })) }];
  }

  const inRoom = u && u.room && u.room === b.room;
  if (k === 'POST chat/send') {
    const t = String(b.text || '').trim().slice(0, 1000);
    if (!t || !inRoom) return [400, { error: 'Not in a chat' }];
    if (lastSend[uid] > now() - 300) return [429, { error: 'Slow down' }];
    if (Object.keys(lastSend).length > 5000) for (const x in lastSend) delete lastSend[x];
    lastSend[uid] = now();
    const r = await S.get('r/' + u.room);
    if (!r || r.ended) return [409, { error: 'Chat ended' }];
    await S.push('m/' + u.room, { f: uid, ty: 't', x: t, t: now() });
    return [200, { ok: true }];
  }

  if (k === 'POST chat/upload') {
    const cfg = (await S.get('cfg')) || {};
    if (cfg.images === false) return [403, { error: 'Image sharing is turned off right now.' }];
    const img = String(b.image || '').replace(/^data:image\/[a-z+]+;base64,/, '');
    if (!inRoom || img.length < 100 || img.length > 4200000) return [400, { error: 'Image is missing or too large.' }];
    const r = await S.get('r/' + u.room);
    if (!r || r.ended) return [409, { error: 'Chat ended' }];
    const resp = await fetch('https://api.imgbb.com/1/upload?key=' + C.IMGBB_KEY, {
      method: 'POST', body: new URLSearchParams({ image: img }), signal: AbortSignal.timeout(25000)
    });
    const j = await resp.json().catch(() => ({}));
    if (!j.success || !j.data || !j.data.url) return [502, { error: 'Image upload failed. Try again.' }];
    await S.push('m/' + u.room, { f: uid, ty: 'i', x: j.data.url, t: now() });
    return [200, { ok: true }];
  }

  if (k === 'POST chat/report') {
    if (!inRoom) return [400, { error: 'Not in a chat' }];
    const r = await S.get('r/' + u.room);
    if (!r) return [404, { error: 'Chat is no longer available' }];
    const me = r.a === uid;
    const list = (await S.since('m/' + u.room, '')).slice(-40);
    await S.push('rep', {
      t: now(), room: u.room, reason: String(b.reason || 'Other').slice(0, 120), by: dev,
      target: { d: me ? r.bd : r.ad, i: me ? r.bi : r.ai }, status: 'open',
      msgs: list.map(m => ({ w: m.f === uid ? 'reporter' : 'reported', ty: m.ty, x: m.x, t: m.t }))
    });
    return [200, { ok: true }];
  }
  return [404, { error: 'Not found' }];
}

async function admin(c, k) {
  const b = c.b;
  if (k === 'POST admin/login') {
    const lk = 'lg/' + key(c.ip), l = (await S.get(lk)) || { n: 0 };
    if (l.until > now()) return [429, { error: 'Too many attempts. Try again in a few minutes.' }];
    const okU = A.safeEq(b.username, C.ADMIN_USER), okP = A.safeEq(b.password, C.ADMIN_PASS);
    if (!(okU && okP)) {
      const n = (l.n || 0) + 1;
      await S.set(lk, { n: n >= 5 ? 0 : n, until: n >= 5 ? now() + 9e5 : 0 });
      return [401, { error: 'Incorrect username or password.' }];
    }
    await S.del(lk);
    return [200, { token: A.sign() }];
  }
  if (!A.verify(c.auth)) return [401, { error: 'Unauthorized' }];

  if (k === 'GET admin/data') {
    const rep = (await S.get('rep')) || {}, bans = (await S.get('ban')) || {}, us = (await S.get('u')) || {};
    const reports = Object.entries(rep).map(([id, v]) => Object.assign({ id }, v)).sort((x, y) => y.t - x.t).slice(0, 200);
    const bl = Object.entries(bans).map(([k2, v]) => Object.assign({ key: k2 }, v)).sort((x, y) => y.t - x.t);
    return [200, {
      reports, bans: bl, cfg: (await S.get('cfg')) || {},
      stats: {
        open: reports.filter(r => r.status === 'open').length, total: reports.length,
        bans: bl.filter(x => !x.until || x.until > now()).length,
        online: Object.values(us).filter(x => x && x.t > now() - 30000).length
      }
    }];
  }
  if (k === 'POST admin/report') {
    if (!['open', 'resolved', 'dismissed'].includes(b.status)) return [400, { error: 'Bad status' }];
    await S.patch('rep/' + key(b.id), { status: b.status });
    return [200, { ok: true }];
  }
  if (k === 'POST admin/ban') {
    const type = b.kind === 'ip' ? 'ip' : 'device', value = String(b.value || '').trim().slice(0, 64);
    if (!value) return [400, { error: 'Value required' }];
    const hrs = Math.max(0, +b.hours || 0), bk = (type === 'ip' ? 'i_' : 'd_') + key(value);
    await S.set('ban/' + bk, { type, value, until: hrs ? now() + hrs * 36e5 : 0, reason: String(b.reason || '').slice(0, 200), t: now() });
    delete bcache[bk];
    if (b.reportId) await S.patch('rep/' + key(b.reportId), { status: 'resolved' });
    return [200, { ok: true }];
  }
  if (k === 'POST admin/unban') {
    const bk = key(b.key); await S.del('ban/' + bk); delete bcache[bk];
    return [200, { ok: true }];
  }
  if (k === 'POST admin/settings') {
    await S.set('cfg', { announcement: String(b.announcement || '').slice(0, 300), maintenance: !!b.maintenance, images: b.images !== false });
    return [200, { ok: true }];
  }
  return [404, { error: 'Not found' }];
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const u = new URL(req.url, 'http://x');
  const c = {
    m: req.method, p: u.pathname.replace(/^\/api\/?/, '').replace(/\/$/, ''), q: u.searchParams,
    b: req.body && typeof req.body === 'object' ? req.body : {},
    ip: String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '0').split(',')[0].trim(),
    dev: String(req.headers['x-device'] || '').slice(0, 64), uid: key(req.headers['x-uid']),
    auth: String(req.headers.authorization || '').replace(/^Bearer /, '')
  };
  try {
    const k = c.m + ' ' + c.p;
    let out;
    if (k === 'GET config') {
      const g = (await S.get('cfg')) || {};
      out = [200, { announcement: g.announcement || '', maintenance: !!g.maintenance, images: g.images !== false }];
    } else if (c.p.startsWith('admin/')) out = await admin(c, k);
    else if (c.p.startsWith('chat/')) out = await chat(c, k);
    else out = [404, { error: 'Not found' }];
    res.status(out[0]).json(out[1]);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
};
