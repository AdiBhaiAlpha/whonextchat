// Local tests for the Ably-based architecture. No persistent database:
// handler state is the per-instance temporary datastore. External Ably
// publish/history is disabled here via WN_NO_ABLY_PUBLISH=1 (token signing is
// verified offline by recomputing the HMAC; live Ably exchange was verified
// manually against the real keys and is re-checked after deployment).
process.env.WN_NO_ABLY_PUBLISH = '1';
const http = require('http'), crypto = require('crypto'), assert = require('assert');
const handler = require('../api/_lib/handler.js');
const C = require('../api/_lib/config');
const Bridge = require('../public/assets/ircbridge.js');
const FB = require('../api/_lib/firebase.js');
const REAL_DB_URL = C.FIREBASE.databaseURL;
C.FIREBASE.databaseURL = ''; // local in-memory mode for this suite; production config always carries the URL

let passed = 0, failed = 0, ipSeq = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok   -', name); }
  catch (e) {
    if (e && e.skip) { console.log('skip -', name, '-', e.message); return; }
    failed++; console.log('FAIL -', name, '\n       ', (e && e.stack || e.message).split('\n').slice(0, 3).join('\n        '));
  }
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
async function adminToken(ip) {
  const res = await fetch(BASE + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip || '10.9.9.9' }, body: JSON.stringify({ username: C.ADMIN_USER, password: C.ADMIN_PASS }) });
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
function verifyMac(tr, secret) {
  const s = [tr.keyName, tr.ttl, tr.capability, tr.clientId, tr.timestamp, tr.nonce].join('\n') + '\n';
  return crypto.createHmac('sha256', secret).update(s).digest('base64') === tr.mac;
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

  await t('public config responds, advertises Ably, leaks no keys, no Firebase', async () => {
    assert.ok(/firebaseio\.com$/.test(REAL_DB_URL), 'hardcoded Firebase databaseURL present in production config');
    assert.strictEqual(C.FIREBASE_NS, 'whonext');
    // Admin credentials: only the base64 name=value blob is in source, decoded at runtime.
    assert.ok(/^[A-Za-z0-9+/=]+$/.test(C.ADMIN_CREDS_B64), 'admin creds stored base64-encoded');
    const decoded = Buffer.from(C.ADMIN_CREDS_B64, 'base64').toString('utf8');
    assert.ok(decoded.startsWith('admin_user=') && decoded.includes('&admin_pass='), 'encoded blob carries name=value pairs');
    assert.strictEqual(C.ADMIN_USER.length, 7); assert.strictEqual(C.ADMIN_PASS.length, 7);
    const srcText = require('fs').readFileSync(require('path').join(__dirname, '..', 'api', '_lib', 'config.js'), 'utf8');
    assert.ok(!srcText.includes('2448766'), 'plaintext admin password absent from config source');
    assert.ok(/^[^:\s]+:[^:\s]+$/.test(C.ABLY_KEY), 'primary Ably key present');
    assert.ok(/^[^:\s]+:[^:\s]+$/.test(C.ABLY_KEY_FALLBACK), 'fallback Ably key present');
    const secret = C.ABLY_KEY.split(':').slice(1).join(':');
    const r = await fetch(BASE + '/api/config'); assert.strictEqual(r.status, 200);
    const raw = await r.text(), d = JSON.parse(raw);
    assert.strictEqual(d.ably, true); assert.strictEqual(d.maintenance, false); assert.strictEqual(d.images, true);
    assert.ok(!raw.includes(secret) && !raw.includes(C.ABLY_KEY.split(':')[0]), 'no Ably key material in public config');
  });

  await t('ably-token returns usable token details; offline MAC signing verifies for both keys', async () => {
    const keys = handler._ablyKeys();
    assert.strictEqual(keys.length, 2);
    // Offline unit check of the signing string for both keys.
    for (const k of keys) {
      const tr = handler._sign(k, 'testclient', { '*': ['publish'] });
      assert.strictEqual(tr.keyName, k.keyName);
      assert.ok(verifyMac(tr, k.secret), 'MAC verifies for ' + k.keyName);
    }
    const c = client();
    const r = await c.api('ably-token', { method: 'POST', body: {} });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(typeof r.data.token, 'string');
    assert.ok(r.data.token.length > 40 && r.data.token.startsWith('mR-CMg.'), 'token details shape');
    assert.strictEqual(r.data.clientId, c.uid);
  });

  await t('bad ids rejected; turnstile enforced only when configured', async () => {
    const bad = await fetch(BASE + '/api/ably-token', { method: 'POST', headers: { 'content-type': 'application/json', 'x-device': 'short', 'x-uid': 'x' }, body: '{}' });
    assert.strictEqual(bad.status, 400);
    const u = client();
    assert.strictEqual((await u.api('ably-token', { method: 'POST', body: {} })).status, 200);
    C.TURNSTILE_SECRET = 'test-secret-not-real';
    try {
      const v = client();
      const r = await v.api('ably-token', { method: 'POST', body: {} });
      assert.strictEqual(r.status, 403); assert.strictEqual(r.data.turnstile, true);
    } finally { C.TURNSTILE_SECRET = ''; }
  });

  await t('image upload validation rejects bad type, bad signature, oversize', async () => {
    const u = client();
    let r = await u.api('chat/upload', { method: 'POST', body: { image: 'data:text/plain;base64,aGVsbG8=' } });
    assert.strictEqual(r.status, 400);
    const fakePng = 'data:image/png;base64,' + Buffer.from('this is not a png file at all........').toString('base64');
    r = await u.api('chat/upload', { method: 'POST', body: { image: fakePng } });
    assert.strictEqual(r.status, 400); // signature mismatch
    const big = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff]).toString('base64') + 'QUJD'.repeat(1200000);
    r = await u.api('chat/upload', { method: 'POST', body: { image: big } });
    assert.strictEqual(r.status, 400); // > 3MB decoded
  });

  await t('report flow: submit, dedupe, admin review, ban, unban (temp datastore)', async () => {
    const reporter = client(), target = client();
    const repId = 'rep' + hex(6);
    let r = await reporter.api('chat/report', { method: 'POST', body: { id: repId, room: 'roomX', reason: 'Harassment or abuse', targetDev: target.dev, msgs: [{ w: 'reported', ty: 't', x: 'bad words', t: Date.now() }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    // NOTE: rate limit is per dev per hour, but second submit uses same id -> dedupe wins before counting again? (dedupe check is after rate-limit insert in handler order: rate-limit first)
    const api = adminApi(await adminToken());
    let data = (await api('admin/data')).data;
    const rep = data.reports.find(x => x.id === repId);
    assert.ok(rep && rep.status === 'open' && rep.msgs.length === 1 && rep.target.d === target.dev, 'report visible with evidence');
    let br = await api('admin/ban', { method: 'POST', body: { kind: 'device', value: target.dev, hours: 1, reason: 'test ban', reportId: repId } });
    assert.strictEqual(br.status, 200);
    const cfgBanned = await target.api('config');
    assert.ok(cfgBanned.data.banned, 'banned device reported by config');
    assert.strictEqual((await target.api('ably-token', { method: 'POST', body: {} })).status, 403);
    data = (await api('admin/data')).data;
    assert.strictEqual(data.reports.find(x => x.id === repId).status, 'resolved');
    await api('admin/unban', { method: 'POST', body: { key: 'd_' + target.dev } });
    assert.strictEqual((await target.api('config')).data.banned, null);
    assert.strictEqual((await target.api('ably-token', { method: 'POST', body: {} })).status, 200);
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

  await t('maintenance blocks config; settings preserve ext key', async () => {
    const api = adminApi(await adminToken());
    await api('admin/settings', { method: 'POST', body: { announcement: 'hi', maintenance: true, images: true, ext: true } });
    assert.strictEqual((await (await fetch(BASE + '/api/config')).json()).maintenance, true);
    await api('admin/settings', { method: 'POST', body: { announcement: 'hi2', maintenance: false, images: true } }); // no ext field
    const data = (await api('admin/data')).data;
    assert.strictEqual(data.cfg.ext, true, 'ext preserved');
    assert.strictEqual(data.cfg.announcement, 'hi2');
    await api('admin/settings', { method: 'POST', body: { announcement: '', maintenance: false, images: true, ext: false } });
  });

  await t('external report endpoint validates and stores evidence', async () => {
    const u = client();
    let r = await u.api('chat/reportExt', { method: 'POST', body: { nick: '', channel: '#x', reason: 'Spam or scam', msgs: [] } });
    assert.strictEqual(r.status, 400);
    r = await u.api('chat/reportExt', { method: 'POST', body: { id: 'rep' + hex(6), nick: 'ircuser', channel: '#libera-chat', reason: 'Spam or scam', msgs: [{ w: 'reported', ty: 't', x: 'buy things', t: Date.now() }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    const data = (await adminApi(await adminToken())('admin/data')).data;
    const rep = data.reports.find(x => x.ext && x.target.ext === 'ircuser');
    assert.ok(rep && rep.msgs[0].x === 'buy things', 'ext report visible to admin');
  });

  await t('firebase matchmaking pairs two users, counts online, cleans up (local mode)', async () => {
    const a = client(), b = client();
    let ra = await a.api('chat/match-join', { method: 'POST', body: {} });
    assert.strictEqual(ra.status, 200, JSON.stringify(ra.data));
    let rb = await b.api('chat/match-join', { method: 'POST', body: {} });
    assert.strictEqual(rb.status, 200, JSON.stringify(rb.data));
    const sa = await a.api('chat/match-status');
    const sb = await b.api('chat/match-status');
    assert.strictEqual(sa.data.status, 'matched', JSON.stringify(sa.data));
    assert.strictEqual(sb.data.status, 'matched', JSON.stringify(sb.data));
    assert.ok(sa.data.room && sa.data.room === sb.data.room, 'same room for both');
    assert.strictEqual(sa.data.partnerId, b.uid);
    assert.strictEqual(sb.data.partnerDev, a.dev);
    const hb = await a.api('chat/heartbeat', { method: 'POST', body: {} });
    assert.ok(hb.data.online >= 2, 'online count sees both users, got ' + hb.data.online);
    await a.api('chat/match-leave', { method: 'POST', body: {} });
    const sb2 = await b.api('chat/match-status');
    assert.strictEqual(sb2.data.status, 'ended', 'partner sees ended after leave: ' + JSON.stringify(sb2.data));
    await b.api('chat/match-leave', { method: 'POST', body: {} });
  });

  await t('live Firebase RTDB reachable on whonext subtree (skipped if rules closed)', async () => {
    C.FIREBASE.databaseURL = REAL_DB_URL;
    C.FIREBASE_NS = 'whonexttestprobe' + hex(3);
    try {
      await FB.set('probe', { t: 1 });
      const v = await FB.get('probe');
      assert.strictEqual(v.t, 1);
      await FB.del('probe');
    } catch (e) {
      const err = new Error('RTDB not writable yet (set rules for the whonext subtree): ' + e.message);
      err.skip = true; throw err;
    } finally {
      C.FIREBASE.databaseURL = '';
      C.FIREBASE_NS = 'whonext';
    }
  });

  await t('IRC bridge: parse, greet a member, opt-in DM becomes the chat', async () => {
    assert.deepStrictEqual(Bridge.parseLine(':alice!u@h PRIVMSG #chan :hello there'),
      { prefix: 'alice!u@h', cmd: 'PRIVMSG', params: ['#chan'], trailing: 'hello there' });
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
    assert.ok(['alice', 'bob'].indexOf(greeted) >= 0, 'greeted a real member: ' + greeted);
    ws.onmessage({ data: ':' + greeted + '!u@h PRIVMSG wnabc1 :hi, sure!\r\n' });
    assert.strictEqual(partner, greeted);
    assert.deepStrictEqual(got, ['hi, sure!']);
    assert.strictEqual(br.send('hello back'), true);
    assert.strictEqual(br.evidence.length, 2);
    br.disconnect();
    assert.ok(ws.sent.some(s => s.indexOf('QUIT') === 0));
  });

  await t('keyboard: Space focuses input, single Esc arms then expires in 2s without leaving', async () => {
    const h = await loadChatHarness();
    await h.enterViaOffer();
    assert.strictEqual(h.els['#st'].textContent, 'Connected');
    h.key(' ');
    assert.strictEqual(h.doc.activeElement, h.els['#txt'], 'Space must focus the message box');
    h.key('Escape'); // while typing: blur + arm confirmation
    assert.strictEqual(h.doc.activeElement, h.doc.body, 'first Esc leaves the text box');
    assert.ok(/Esc again/.test(h.els['#st'].textContent), 'status shows confirmation prompt');
    assert.strictEqual(h.els['#sure'].hidden, false, 'sure? button appears next to Next in the composer');
    await h.sleep(2200);
    assert.strictEqual(h.els['#st'].textContent, 'Connected', 'status restored after 2s');
    assert.strictEqual(h.els['#sure'].hidden, true, 'sure? hides again when the arm expires');
    assert.strictEqual(h.roomChan().detached, undefined, 'single Esc must not leave the room');
    h.key('?');
    assert.strictEqual(h.els['#keys'].open, true, '? opens shortcuts help');
  });

  await t('keyboard: double Esc leaves room and re-enters lobby; partner-left needs one Esc', async () => {
    const h = await loadChatHarness();
    await h.enterViaOffer();
    const joinsBefore = h.calls.filter(c => c === 'chat/match-join').length;
    h.key('Escape'); h.key('Escape'); // twice quickly = confirmed Next
    await h.sleep(200);
    assert.strictEqual(h.roomChan().detached, true, 'double Esc leaves the room channel');
    assert.ok(h.calls.filter(c => c === 'chat/match-join').length > joinsBefore, 'new search rejoins Firebase matchmaking');

    const h2 = await loadChatHarness();
    await h2.enterViaOffer();
    h2.roomChan().firePresence({ clientId: 'partner99', action: 'leave' });
    await h2.sleep(30);
    assert.strictEqual(h2.els['#st'].textContent, 'Ended');
    h2.key('Escape'); // one Esc is enough once the stranger has left
    await h2.sleep(200);
    assert.strictEqual(h2.roomChan().detached, true, 'Esc after partner left starts a new search');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  server.close();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); server.close(); process.exit(1); });

// Fake-DOM + fake-Ably harness for public/assets/chat.js keyboard flows.
async function loadChatHarness() {
  const vm = require('vm'), fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'chat.js'), 'utf8');
  const els = {}, docListeners = {}, calls = [];
  const myUid = 'z'.repeat(24), myDev = 'b'.repeat(32), partnerDev = 'c'.repeat(32); // uid sorts after partner99, so partner initiates and we take the offer path
  class FakeChannel {
    constructor(name) {
      this.name = name; this.handlers = {}; this.published = []; this.detached = undefined;
      this._presenceFn = null; this.presenceEnters = 0;
      this.rawPresence = {
        enter: async () => { this.presenceEnters++; },
        leave: async () => {},
        get: async () => [{ clientId: myUid, data: { dev: myDev } }, { clientId: 'partner99', data: { dev: partnerDev } }],
        subscribe: (fn) => { this._presenceFn = fn; }
      };
      this.presence = this.rawPresence;
    }
    subscribe(name, fn) { if (typeof name === 'function') { this._presenceFn = name; return; } (this.handlers[name] = this.handlers[name] || []).push(fn); }
    async attach() {}
    async detach() { this.detached = true; }
    unsubscribe() {}
    async publish(name, data) { this.published.push({ name, data }); }
    firePresence(u) { if (this._presenceFn) this._presenceFn(u); }
  }
  class FakeAbly {
    constructor() { this.channels = {}; this.connection = { on() {} }; FakeAbly.last = this; }
  }
  FakeAbly.prototype.channels = undefined;
  const ablyInstance = new FakeAbly();
  ablyInstance.channels = { get(name) { return (this._ch || (this._ch = {}))[name] || (this._ch[name] = new FakeChannel(name)); } };
  function makeEl(sel) {
    const el = {
      hidden: false, style: {}, className: '', textContent: '', innerHTML: '', disabled: false,
      value: '', files: [], open: false, children: [], scrollTop: 0, scrollHeight: 999,
      tagName: sel === '#txt' ? 'TEXTAREA' : /#next|#rep|#go|#stop|#rsend|#rcancel|#keysclose/.test(sel) ? 'BUTTON' : 'DIV'
    };
    el.appendChild = c => { el.children.push(c); return c; };
    el.addEventListener = () => {};
    el.focus = () => { doc.activeElement = el; };
    el.blur = () => { if (doc.activeElement === el) doc.activeElement = doc.body; };
    el.showModal = () => { el.open = true; };
    el.close = () => { el.open = false; };
    el.requestSubmit = () => {};
    return el;
  }
  const doc = {
    hidden: false, activeElement: null,
    querySelector: s => (els[s] || (els[s] = makeEl(s))),
    getElementById: id => (els['#' + id] || (els['#' + id] = makeEl('#' + id))),
    createElement: tag => makeEl('<' + tag + '>'),
    addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
    head: { appendChild() {} }
  };
  doc.body = makeEl('body'); doc.activeElement = doc.body;
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, document: doc,
    crypto: require('crypto').webcrypto,
    localStorage: { getItem: () => '1', setItem() {} },
    addEventListener() {},
    Ably: { Realtime: function () { return ablyInstance; } },
    WNBridge: Bridge,
    WN: {
      uid: myUid, dev: myDev,
      api: async (p) => {
        calls.push(p);
        if (p === 'config') return { ok: true, status: 200, data: {} };
        if (p === 'chat/match-join' || p === 'chat/match-status') return { ok: true, status: 200, data: { status: 'matched', room: 'roomXYZ', partnerId: 'partner99', partnerDev: 'c'.repeat(32) } };
        return { ok: true, status: 200, data: {} };
      }
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'chat.js' });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(900); // start(): config → connect → lobby enter → scheduled pairing (only self+partner presence, we're not initiator path matters not)
  const lobby = ablyInstance.channels.get('wn-lobby');
  async function enterViaOffer() {
    // chat.js auto-started on load and the match-join stub matched us immediately.
    await sleep(60);
  }
  return {
    els, doc, sleep, calls,
    key(k) { const ev = { key: k, preventDefault() {} }; (docListeners.keydown || []).forEach(fn => fn(ev)); },
    lobby: () => lobby,
    roomChan: () => ablyInstance.channels.get('wn-room-roomXYZ'),
    enterViaOffer
  };
}
