// Local integration tests (no Firebase, no network except loopback).
// Run: npm test   (in-memory store is used only because this is not Vercel production)
const http = require('http'), crypto = require('crypto'), assert = require('assert');
const { execFileSync } = require('child_process');
const handler = require('../api/[...path].js');
const C = require('../api/_lib/config');
const S = require('../api/_lib/store');
const Bridge = require('../public/assets/ircbridge.js');

let passed = 0, failed = 0, ipSeq = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok   -', name); }
  catch (e) { failed++; console.log('FAIL -', name, '\n       ', (e && e.stack || e.message).split('\n').slice(0, 3).join('\n        ')); }
}
const hex = n => crypto.randomBytes(n).toString('hex');
function client() {
  const c = { uid: hex(12), dev: hex(16), ip: '10.0.' + (++ipSeq) + '.1' };
  c.api = async (p, o) => {
    o = o || {};
    const res = await fetch(BASE + '/api/' + p, {
      method: o.method || 'GET',
      headers: Object.assign({ 'content-type': 'application/json', 'x-device': c.dev, 'x-uid': c.uid, 'x-forwarded-for': c.ip }, o.headers || {}),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    let d = {}; try { d = await res.json(); } catch (e) {}
    return { ok: res.ok, status: res.status, data: d };
  };
  return c;
}
async function join(c) { const r = await c.api('chat/join', { method: 'POST', body: {} }); assert.strictEqual(r.status, 200, 'join failed ' + JSON.stringify(r.data)); return r; }
async function sync(c, after) { const r = await c.api('chat/sync?after=' + encodeURIComponent(after || '')); return r.data; }
async function pair() { // two fresh users matched to each other
  for (let attempt = 0; attempt < 3; attempt++) {
    const a = client(), b = client();
    await join(a); await join(b);
    const sa = await sync(a), sb = await sync(b);
    if (sa.status === 'chat' && sb.status === 'chat' && sa.room === sb.room) return { a, b, room: sa.room };
    await a.api('chat/leave', { method: 'POST' }); await b.api('chat/leave', { method: 'POST' });
  }
  throw new Error('could not pair test users');
}
async function adminToken(ip) {
  const c = { ip: ip || '10.9.9.9' };
  const res = await fetch(BASE + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': c.ip }, body: JSON.stringify({ username: C.ADMIN_USER, password: C.ADMIN_PASS }) });
  const d = await res.json();
  assert.strictEqual(res.status, 200, 'admin login ' + JSON.stringify(d));
  return d.token;
}
function adminApi(token, ip) {
  return async (p, o) => {
    o = o || {};
    const res = await fetch(BASE + '/api/' + p, { method: o.method || 'GET', headers: Object.assign({ 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-forwarded-for': ip || '10.9.9.9' }, o.headers || {}), body: o.body ? JSON.stringify(o.body) : undefined });
    let d = {}; try { d = await res.json(); } catch (e) {}
    return { ok: res.ok, status: res.status, data: d };
  };
}

const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', ch => data += ch);
  req.on('end', () => { try { req.body = data ? JSON.parse(data) : {}; } catch (e) { req.body = {}; } handler(req, res); });
});
let BASE;
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  BASE = 'http://127.0.0.1:' + server.address().port;

  await t('public config responds', async () => {
    const r = await fetch(BASE + '/api/config'); assert.strictEqual(r.status, 200);
    const d = await r.json(); assert.strictEqual(d.maintenance, false); assert.strictEqual(d.images, true);
  });

  await t('two users match and exchange messages in order, no duplicates on retry', async () => {
    const { a, b } = await pair();
    const cid = hex(8);
    let r = await a.api('chat/send', { method: 'POST', body: { room: (await sync(a)).room, text: 'hello there', cid } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    // retry with same cid (double click / timeout retry)
    r = await a.api('chat/send', { method: 'POST', body: { room: (await sync(a)).room, text: 'hello there', cid } });
    assert.strictEqual(r.status, 200);
    const sb = await sync(b);
    assert.strictEqual(sb.msgs.length, 1, 'expected exactly 1 message, got ' + sb.msgs.length);
    assert.strictEqual(sb.msgs[0].x, 'hello there'); assert.strictEqual(sb.msgs[0].me, false);
    const sa2 = await sync(a, sb.msgs[0].id);
    assert.strictEqual(sa2.msgs.length, 0, 'after cursor must not redeliver');
    await a.api('chat/leave', { method: 'POST' }); await b.api('chat/leave', { method: 'POST' });
  });

  await t('same device never matches itself', async () => {
    const dev = hex(16), u1 = client(), u2 = client(); u1.dev = dev; u2.dev = dev;
    await join(u1); await join(u2);
    assert.strictEqual((await sync(u1)).status, 'waiting');
    assert.strictEqual((await sync(u2)).status, 'waiting');
    await u1.api('chat/leave', { method: 'POST' }); await u2.api('chat/leave', { method: 'POST' });
  });

  await t('20 concurrent joins produce 10 disjoint rooms', async () => {
    const users = Array.from({ length: 20 }, () => client());
    await Promise.all(users.map(u => join(u)));
    const rooms = new Map();
    for (let round = 0; round < 4; round++) {
      for (const u of users) { const s = await sync(u); if (s.status === 'chat' && !rooms.has(u.uid)) rooms.set(u.uid, s.room); }
      if (rooms.size === 20) break;
    }
    assert.strictEqual(rooms.size, 20, 'all users matched, got ' + rooms.size);
    const distinct = new Set(rooms.values());
    assert.strictEqual(distinct.size, 10, 'expected 10 rooms got ' + distinct.size);
    const perRoom = {}; for (const r of rooms.values()) perRoom[r] = (perRoom[r] || 0) + 1;
    for (const r in perRoom) assert.strictEqual(perRoom[r], 2, 'room ' + r + ' has ' + perRoom[r] + ' users');
    await Promise.all(users.map(u => u.api('chat/leave', { method: 'POST' })));
  });

  await t('simultaneous Next requests leave user in at most one new room', async () => {
    const { a, b, room } = await pair();
    await Promise.all([join(a), join(a), join(a), join(a), join(a)]);
    const sa = await sync(a);
    const oldDoc = await S.get('r/' + room);
    assert.ok(!oldDoc || oldDoc.ended || sa.room !== room, 'old room must not still be a live pair');
    const sb = await sync(b);
    assert.notStrictEqual(sb.status, 'chat', 'abandoned partner must not still see a live chat');
    await a.api('chat/leave', { method: 'POST' }); await b.api('chat/leave', { method: 'POST' });
  });

  await t('partner leaving ends chat; second leave wipes room and messages', async () => {
    const { a, b, room } = await pair();
    await a.api('chat/send', { method: 'POST', body: { room, text: 'secret', cid: hex(8) } });
    await a.api('chat/leave', { method: 'POST' });
    assert.strictEqual((await sync(b)).status, 'ended');
    await b.api('chat/leave', { method: 'POST' });
    assert.strictEqual(await S.get('r/' + room), null, 'room wiped');
    assert.strictEqual(await S.get('m/' + room), null, 'messages wiped');
  });

  await t('stale queue entry is not matched; stale partner ends the room', async () => {
    const f = client(); await join(f);
    await S.patch('q/' + f.uid, { t: Date.now() - 60000 });
    await S.patch('u/' + f.uid, { t: Date.now() - 60000 });
    const g = client(); await join(g);
    assert.strictEqual((await sync(g)).status, 'waiting', 'stale user must not be matched');
    await g.api('chat/leave', { method: 'POST' }); await f.api('chat/leave', { method: 'POST' });
    const { a, b } = await pair();
    await S.patch('u/' + b.uid, { t: Date.now() - 90000 }); // simulate vanished partner
    assert.strictEqual((await sync(a)).status, 'ended');
    await a.api('chat/leave', { method: 'POST' }); await b.api('chat/leave', { method: 'POST' });
  });

  await t('send rate limit kicks in', async () => {
    const { a, b, room } = await pair();
    let got429 = false;
    for (let i = 0; i < 26; i++) {
      const r = await a.api('chat/send', { method: 'POST', body: { room, text: 'spam ' + i, cid: hex(8) } });
      if (r.status === 429) { got429 = true; break; }
    }
    assert.ok(got429, 'expected a 429');
    await a.api('chat/leave', { method: 'POST' }); await b.api('chat/leave', { method: 'POST' });
  });

  await t('report flow: submit, dedupe, admin review, ban, unban', async () => {
    const { a, b, room } = await pair();
    await b.api('chat/send', { method: 'POST', body: { room, text: 'bad words', cid: hex(8) } });
    let r = await a.api('chat/report', { method: 'POST', body: { room, reason: 'Harassment or abuse' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    r = await a.api('chat/report', { method: 'POST', body: { room, reason: 'Harassment or abuse' } });
    assert.strictEqual(r.data.dup, true, 'second report in same room deduped');
    const tok = await adminToken();
    const api = adminApi(tok);
    const data = (await api('admin/data')).data;
    const rep = data.reports.find(x => x.room === room);
    assert.ok(rep && rep.status === 'open' && rep.msgs.length === 1, 'report in admin data with evidence');
    assert.strictEqual(rep.target.d, b.dev);
    // ban the reported device for 1h, then they are blocked everywhere
    let br = await api('admin/ban', { method: 'POST', body: { kind: 'device', value: b.dev, hours: 1, reason: 'test ban', reportId: rep.id } });
    assert.strictEqual(br.status, 200);
    const blocked = await b.api('chat/join', { method: 'POST', body: {} });
    assert.strictEqual(blocked.status, 403); assert.strictEqual(blocked.data.banned, true);
    const after = (await api('admin/data')).data;
    assert.strictEqual(after.reports.find(x => x.id === rep.id).status, 'resolved');
    await api('admin/unban', { method: 'POST', body: { key: 'd_' + b.dev } });
    assert.strictEqual((await b.api('chat/join', { method: 'POST', body: {} })).status, 200);
    await a.api('chat/leave', { method: 'POST' }); await b.api('chat/leave', { method: 'POST' });
  });

  await t('admin auth: wrong password 401, lockout after 5 failures', async () => {
    const ip = '10.8.8.8';
    async function login(password) {
      const res = await fetch(BASE + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ username: C.ADMIN_USER, password }) });
      return res.status;
    }
    for (let i = 0; i < 5; i++) assert.strictEqual(await login('wrong-' + i), 401);
    assert.strictEqual(await login(C.ADMIN_PASS), 429, 'locked out even with correct password');
    assert.strictEqual((await adminApi('bogus-token', ip)('admin/data')).status, 401);
  });

  await t('maintenance blocks joins; settings patch preserves other keys', async () => {
    const api = adminApi(await adminToken());
    await api('admin/settings', { method: 'POST', body: { announcement: 'hi', maintenance: true, images: true, ext: true } });
    const u = client();
    assert.strictEqual((await u.api('chat/join', { method: 'POST', body: {} })).status, 503);
    await api('admin/settings', { method: 'POST', body: { announcement: 'hi2', maintenance: false, images: true } }); // no ext field
    const cfg = await S.get('cfg');
    assert.strictEqual(cfg.ext, true, 'ext key preserved by patch-style settings');
    assert.strictEqual(cfg.announcement, 'hi2');
    await api('admin/settings', { method: 'POST', body: { announcement: '', maintenance: false, images: true, ext: false } });
  });

  await t('image upload validation rejects bad type, bad signature, oversize', async () => {
    const { a, b, room } = await pair();
    const uidRoom = room;
    let r = await a.api('chat/upload', { method: 'POST', body: { room: uidRoom, image: 'data:text/plain;base64,aGVsbG8=', cid: hex(8) } });
    assert.strictEqual(r.status, 400);
    const fakePng = 'data:image/png;base64,' + Buffer.from('this is not a png file at all........').toString('base64');
    r = await a.api('chat/upload', { method: 'POST', body: { room: uidRoom, image: fakePng, cid: hex(8) } });
    assert.strictEqual(r.status, 400); // signature mismatch
    const big = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff]).toString('base64') + 'QUJD'.repeat(1200000);
    r = await a.api('chat/upload', { method: 'POST', body: { room: uidRoom, image: big, cid: hex(8) } });
    assert.strictEqual(r.status, 400); // > 3MB decoded
    r = await a.api('chat/upload', { method: 'POST', body: { room: 'r_notmyroom', image: fakePng, cid: hex(8) } });
    assert.strictEqual(r.status, 400); // wrong room
    await a.api('chat/leave', { method: 'POST' }); await b.api('chat/leave', { method: 'POST' });
  });

  await t('external report endpoint validates and stores evidence', async () => {
    const u = client();
    let r = await u.api('chat/reportExt', { method: 'POST', body: { nick: '', channel: '#x', reason: 'Spam or scam', msgs: [] } });
    assert.strictEqual(r.status, 400);
    r = await u.api('chat/reportExt', { method: 'POST', body: { nick: 'ircuser', channel: '#libera-chat', reason: 'Spam or scam', msgs: [{ w: 'reported', ty: 't', x: 'buy things', t: Date.now() }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    const data = (await adminApi(await adminToken())('admin/data')).data;
    const rep = data.reports.find(x => x.ext && x.target.ext === 'ircuser');
    assert.ok(rep && rep.msgs[0].x === 'buy things', 'ext report visible to admin');
  });

  await t('turnstile: disabled by default; enforced when secret configured', async () => {
    const u = client();
    assert.strictEqual((await u.api('chat/join', { method: 'POST', body: {} })).status, 200);
    await u.api('chat/leave', { method: 'POST' });
    C.TURNSTILE_SECRET = 'test-secret-not-real';
    try {
      const v = client();
      const r = await v.api('chat/join', { method: 'POST', body: {} });
      assert.strictEqual(r.status, 403); assert.strictEqual(r.data.turnstile, true);
    } finally { C.TURNSTILE_SECRET = ''; }
  });

  await t('bad device/user ids are rejected', async () => {
    const res = await fetch(BASE + '/api/chat/join', { method: 'POST', headers: { 'content-type': 'application/json', 'x-device': 'short', 'x-uid': 'x' }, body: '{}' });
    assert.strictEqual(res.status, 400);
  });

  await t('IRC bridge: parse, greet a member, opt-in DM becomes the chat', async () => {
    assert.deepStrictEqual(Bridge.parseLine(':alice!u@h PRIVMSG #chan :hello there'),
      { prefix: 'alice!u@h', cmd: 'PRIVMSG', params: ['#chan'], trailing: 'hello there' });
    assert.strictEqual(Bridge.parseLine('PING :abc').cmd, 'PING');
    class FakeWS {
      constructor() { this.sent = []; this.readyState = 1; FakeWS.last = this; }
      send(s) { this.sent.push(s); }
      close() { this.readyState = 3; }
    }
    let partner = null; const got = [];
    const br = new Bridge.Bridge({
      wsUrl: 'wss://example.invalid/ws', channel: '#test', nick: 'wnabc1', wsFactory: u => new FakeWS(),
      onPartner: n => { partner = n; }, onMessage: t => got.push(t), onFail: () => { throw new Error('unexpected bridge fail'); }
    });
    br.start(); const ws = FakeWS.last;
    ws.onopen(); // a real WebSocket fires this once connected
    assert.ok(ws.sent.some(s => s.indexOf('NICK wnabc1') === 0));
    ws.onmessage({ data: ':srv 001 wnabc1 :welcome\r\n' });
    assert.ok(ws.sent.some(s => s.indexOf('JOIN #test') === 0));
    ws.onmessage({ data: ':srv 353 wnabc1 = #test :wnabc1 alice bob NickServ\r\n:srv 366 wnabc1 #test :End\r\n' });
    const greet = ws.sent.find(s => s.indexOf('PRIVMSG') === 0);
    assert.ok(greet, 'a greeting DM was sent');
    const greeted = greet.split(' ')[1];
    assert.ok(['alice', 'bob'].indexOf(greeted) >= 0, 'greeted a real member, not self/services: ' + greeted);
    ws.onmessage({ data: ':' + greeted + '!u@h PRIVMSG wnabc1 :hi, sure!\r\n' });
    assert.strictEqual(partner, greeted);
    assert.deepStrictEqual(got, ['hi, sure!']);
    assert.strictEqual(br.send('hello back'), true);
    assert.ok(ws.sent.some(s => s.indexOf('PRIVMSG ' + greeted + ' :hello back') === 0));
    assert.strictEqual(br.evidence.length, 2);
    br.disconnect();
    assert.ok(ws.sent.some(s => s.indexOf('QUIT') === 0));
  });

  await t('production without FIREBASE_DB_URL fails loudly (503), no in-memory fallback', async () => {
    const script = `
      const http=require('http'); const h=require('./api/[...path].js');
      const s=http.createServer((req,res)=>{req.body={};h(req,res)});
      s.listen(0,'127.0.0.1',async()=>{ const p=s.address().port;
        const r=await fetch('http://127.0.0.1:'+p+'/api/config'); console.log(r.status); s.close(); });`;
    const out = execFileSync(process.execPath, ['-e', script], { cwd: require('path').join(__dirname, '..'), env: Object.assign({}, process.env, { VERCEL_ENV: 'production', VERCEL: '1' }), encoding: 'utf8', timeout: 30000 });
    assert.ok(out.trim().endsWith('503'), 'expected 503, got: ' + out);
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  server.close();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); server.close(); process.exit(1); });
