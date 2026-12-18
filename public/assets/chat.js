(function () {
  var $ = function (s) { return document.querySelector(s); };
  var el = { gate: $('#gate'), find: $('#find'), ban: $('#ban'), msgs: $('#msgs'), form: $('#form'), st: $('#st'),
    rep: $('#rep'), next: $('#next'), txt: $('#txt'), file: $('#file'), dlg: $('#dlg'), imgb: $('#imgb'), sure: $('#sure') };
  var myId = WN.uid;
  var room = null, alive = false, switching = false;
  var escArmUntil = 0, escTimer = null; // double-Esc confirmation window (2s)
  var extMode = false, extFailed = false, bridge = null, localSeq = 0, extCfg = null;
  var turnWidget = null, turnTokenVal = '', publicCfg = null;
  // Ably transport state
  var ably = null, lobby = null, roomChan = null, roomId = null, partnerId = null, partnerDev = null;
  var inRoom = false, ended = false, pendingOffer = null, offerTimer = null, pairTimer = null, extTimer = null;
  var offeredTo = {}, memberDevs = {}, transcript = [], waitingSince = 0, usingFallback = false;
  var lastPartnerId = null, searchTimer = null;
  var seen = new Set(), seenOffers = new Set();

  function show(n) {
    ['gate', 'find', 'ban'].forEach(function (k) { el[k].hidden = k !== n; });
    el.msgs.hidden = el.form.hidden = n !== 'chat';
    el.rep.hidden = el.next.hidden = n !== 'chat';
  }
  function status(t, c) { el.st.textContent = t; el.st.className = 'pill ' + (c || ''); }
  function scroll() { el.msgs.scrollTop = el.msgs.scrollHeight; }
  function sys(t) { var d = document.createElement('div'); d.className = 'sys'; d.textContent = t; el.msgs.appendChild(d); scroll(); }
  function rid(n) {
    var a = new Uint8Array(n); (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach(function (_, i) { a[i] = Math.random() * 256; });
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function add(m) {
    if (seen.has(m.id)) return; seen.add(m.id);
    var d = document.createElement('div'); d.className = 'b ' + (m.me ? 'me' : 'st');
    if (m.ty === 'i') {
      if (!/^https:\/\/i\.ibb\.co\//.test(m.x)) return;
      var a = document.createElement('a'); a.href = m.x; a.target = '_blank'; a.rel = 'noopener noreferrer';
      var i = new Image(); i.src = m.x; i.alt = 'Shared image'; i.loading = 'lazy'; i.onload = scroll;
      a.appendChild(i); d.appendChild(a); d.classList.add('img');
    } else d.textContent = m.x;
    el.msgs.appendChild(d); scroll();
  }
  function addLocal(text, me) { add({ id: 'x' + (++localSeq), me: me, ty: 't', x: text }); }
  function blocked(r) {
    if (r.data && r.data.banned) {
      alive = false; stopBridge(); show('ban'); status('Restricted');
      $('#bm').textContent = (r.data.until ? 'Your access is suspended until ' + new Date(r.data.until).toLocaleString() + '. ' : 'Your access has been permanently restricted. ') +
        (r.data.reason ? 'Reason: ' + r.data.reason : 'This follows a violation of our Terms.');
      return true;
    }
    if (r.data && r.data.maintenance) {
      alive = false; stopBridge(); show('ban'); status('Paused'); $('#bt').textContent = 'Back soon';
      $('#bm').textContent = 'WhoNext Chat is under maintenance. Please try again shortly.'; return true;
    }
    return false;
  }
  function reset() {
    disarmEsc(false);
    room = null; ended = false; seen.clear();
    el.msgs.innerHTML = ''; el.txt.disabled = false; el.imgb.style.opacity = ''; el.file.disabled = false;
    el.next.disabled = false; el.next.textContent = 'Next';
  }
  function stopBridge() { if (bridge) { try { bridge.disconnect(); } catch (e) {} bridge = null; } }

  // --- keyboard mode (no mouse needed) ---
  function currentStatus() {
    if (ended) return ['Ended', ''];
    if (inRoom) return ['Connected', 'ok'];
    if (extMode) return (bridge && bridge.partner) ? ['Connected', 'ok'] : ['Connecting you', 'warn'];
    return ['Searching', 'warn'];
  }
  function disarmEsc(restore) {
    if (el.sure) el.sure.hidden = true;
    if (escTimer) { clearTimeout(escTimer); escTimer = null; }
    var was = escArmUntil > 0; escArmUntil = 0;
    if (restore && was && alive && !el.form.hidden) { var s = currentStatus(); status(s[0], s[1]); }
  }
  function armOrConfirm() {
    if (Date.now() < escArmUntil) { disarmEsc(false); nextChat(); return; }
    escArmUntil = Date.now() + 2000;
    if (el.sure) el.sure.hidden = false; // the "sure?" confirm button next to Next
    status('Esc again to find a new stranger', 'warn');
    if (escTimer) clearTimeout(escTimer);
    escTimer = setTimeout(function () { disarmEsc(true); }, 2000); // not confirmed in 2s: first Esc is cancelled
  }
  function focusInput() { disarmEsc(true); try { el.txt.focus(); } catch (e) {} }
  var keysDlg = $('#keys'), keysCloseBtn = $('#keysclose');
  if (keysCloseBtn) keysCloseBtn.onclick = function () { if (keysDlg) keysDlg.close(); };
  function showKeys() { if (keysDlg && keysDlg.showModal) { try { keysDlg.showModal(); } catch (e) {} } }
  document.addEventListener('keydown', function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (el.dlg && el.dlg.open) return; // native Esc closes the report dialog
    if (keysDlg && keysDlg.open) { if (e.key === 'Escape') keysDlg.close(); return; }
    var ae = document.activeElement;
    var typing = ae === el.txt || ae === el.file || (ae && (ae.tagName === 'SELECT' || ae.tagName === 'INPUT'));
    if (e.key === 'Escape') {
      if (!el.find.hidden) { e.preventDefault(); cancelSearch(); return; } // searching: Esc cancels
      if (el.form.hidden) return; // gate/ban screens: native behaviour is enough
      e.preventDefault();
      if (ended) { disarmEsc(false); nextChat(); return; } // chat already over: one Esc is enough
      if (typing && ae === el.txt) { try { ae.blur(); } catch (x) {} } // first Esc leaves the text box…
      armOrConfirm(); // …and arms (or confirms) Next
      return;
    }
    if (typing || el.form.hidden) return; // letters/space type normally while typing
    if (ae && ae.tagName === 'BUTTON') return; // Space/Enter activates the focused button natively
    if (e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      if (ended) { disarmEsc(false); nextChat(); } else focusInput();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (ended) { disarmEsc(false); nextChat(); } else focusInput();
    } else if (e.key === 'n' || e.key === 'N') {
      if (ended) { disarmEsc(false); nextChat(); } else armOrConfirm();
    } else if (e.key === 'r' || e.key === 'R') {
      if (!extMode || (bridge && bridge.partner)) { try { el.dlg.showModal(); } catch (x) {} }
    } else if (e.key === '?' || e.key === 'h' || e.key === 'H') {
      showKeys();
    }
  });

  // --- optional Cloudflare Turnstile (only rendered when a site key is configured) ---
  function initTurnstile() {
    WN.api('config').then(function (r) {
      publicCfg = r.data || {};
      var key2 = publicCfg.turnstileSiteKey;
      var box = document.getElementById('ts');
      if (!key2 || !box || !window.turnstile) return;
      try {
        turnWidget = window.turnstile.render(box, {
          sitekey: key2, execution: 'execute', appearance: 'interaction-only',
          callback: function (t) { turnTokenVal = t; }
        });
      } catch (e) { turnWidget = null; }
    });
    if (publicCfg === null) {
      var s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js'; s.async = true;
      s.onload = initTurnstile; document.head.appendChild(s);
    }
  }
  function turnstileToken() {
    if (!turnWidget || !window.turnstile) return Promise.resolve('');
    return new Promise(function (res) {
      var done = false; var finish = function () { if (!done) { done = true; res(turnTokenVal || ''); } };
      try {
        turnTokenVal = '';
        window.turnstile.execute(turnWidget, { callback: function (t) { turnTokenVal = t; finish(); } });
      } catch (e) { finish(); }
      setTimeout(finish, 6000);
    });
  }

  // --- Ably transport: lobby presence pairing + per-room channel ---
  function connectAbly() {
    if (ably) return ably;
    var opts = { authUrl: '/api/ably-token', authMethod: 'POST', authHeaders: { 'x-device': WN.dev, 'x-uid': WN.uid } };
    var ap = {};
    if (usingFallback) ap.fallback = '1';
    if (turnTokenVal) ap.turnstile = turnTokenVal;
    if (Object.keys(ap).length) opts.authParams = ap;
    // Ably v3 (@ably/pubsub-device, required by MAU-pricing accounts) exposes
    // createClient; v2 exposes Realtime. Support both, prefer v3.
    ably = (typeof Ably.createClient === 'function') ? Ably.createClient(opts) : new Ably.Realtime(opts);
    if (ably.connection && typeof ably.connection.on === 'function') ably.connection.on('failed', function () {
      if (!usingFallback) { // primary Ably key rejected: retry once with the fallback key
        usingFallback = true;
        try { ably.close(); } catch (e) {}
        ably = null; lobby = null;
        if (alive) { connectAbly(); enterLobby(); }
      } else { status('Offline'); }
    });
    return ably;
  }
  function renderAbly(data, fromId) {
    if (!data || !data.cid || !inRoom) return;
    var id = 'm' + data.cid;
    if (seen.has(id)) return; // own echo / history overlap: render + transcript only once
    add({ id: id, me: data.f === myId, ty: data.ty, x: data.x });
    transcript.push({ cid: data.cid, f: data.f || fromId, ty: data.ty, x: data.x, t: data.t || Date.now() });
    if (transcript.length > 300) transcript.splice(0, transcript.length - 300);
  }
  function onRoomPresence(u) {
    if (u.clientId === partnerId && (u.action === 'leave' || u.action === 'absent')) partnerLeft();
  }
  function partnerLeft() {
    if (!inRoom || ended) return;
    ended = true;
    sys('The stranger has left.'); status('Ended');
    el.txt.disabled = true; el.imgb.style.opacity = '.4'; el.next.textContent = 'New chat';
  }
  function clearOfferTimer() { if (offerTimer) { clearTimeout(offerTimer); offerTimer = null; } }
  async function leaveRoomChan() {
    if (!roomChan) return;
    var ch = roomChan; roomChan = null;
    try { await ch.presence.leave(); } catch (e) {}
    try { ch.unsubscribe(); } catch (e) {}
    try { await ch.detach(); } catch (e) {}
  }
  async function leaveCurrent() {
    clearOfferTimer(); pendingOffer = null;
    stopBridge(); extMode = false; stopExtWatch();
    await leaveRoomChan();
    roomId = null; partnerId = null; partnerDev = null; inRoom = false; transcript = [];
  }
  function enterChatState() {
    inRoom = true; pendingOffer = null; clearOfferTimer(); stopExtWatch(); stopSearchRetry();
    reset(); room = roomId;
    show('chat'); sys('You are connected to a stranger. Say hello, and never share personal details.'); status('Connected', 'ok');
    el.txt.disabled = false; el.file.disabled = false; el.imgb.style.opacity = '';
    if (roomChan && roomChan.history) { // fill anything broadcast before we finished subscribing
      roomChan.history({ limit: 50 }).then(function (h) {
        h.items.slice().reverse().forEach(function (m) { if (m.name === 'msg') renderAbly(m.data, m.clientId); });
      }).catch(function () {});
    }
  }
  function schedulePair() {
    if (pairTimer) return;
    pairTimer = setTimeout(function () { pairTimer = null; tryPair(); }, 250);
  }
  function schedulePairRetry(ms) {
    if (pairTimer) clearTimeout(pairTimer);
    pairTimer = setTimeout(function () { pairTimer = null; tryPair(); }, ms);
  }
  // While searching, re-check pairing every 2s: presence snapshots can be stale
  // and a single missed trigger would otherwise stall the match indefinitely.
  function startSearchRetry() {
    if (searchTimer) return;
    searchTimer = setInterval(function () { if (alive && !inRoom && !extMode) tryPair(); }, 2000);
  }
  function stopSearchRetry() { if (searchTimer) { clearInterval(searchTimer); searchTimer = null; } }
  async function tryPair() {
    if (!alive || inRoom || pendingOffer || extMode || !lobby) return;
    var members;
    try { members = await lobby.presence.get(); } catch (e) { return; }
    if (!alive || inRoom || pendingOffer || extMode) return; // state may have changed while awaiting
    members.forEach(function (m) { if (m.data && m.data.dev) memberDevs[m.clientId] = m.data.dev; });
    var pairs = window.WNCore.computePairs(members.map(function (m) { return m.clientId; }));
    var mine = null, i;
    for (i = 0; i < pairs.length; i++) if (pairs[i].a === myId || pairs[i].b === myId) mine = pairs[i];
    if (!mine || mine.initiator !== myId) return; // the lower id initiates; we wait for their offer
    var partner = mine.a === myId ? mine.b : mine.a;
    // Pressing Next means "someone new": avoid the previous partner while other
    // people are around. With only the two of you online, rematching is allowed.
    if (partner === lastPartnerId && members.length > 2) { schedulePairRetry(1000); return; }
    if (offeredTo[partner] && Date.now() - offeredTo[partner] < 15000) {
      // Cooldown still running: schedule a retry for when it expires instead of
      // silently giving up (no presence event may arrive to re-trigger us).
      schedulePairRetry(15000 - (Date.now() - offeredTo[partner]) + 100);
      return;
    }
    initiateOffer(partner);
  }
  async function initiateOffer(partner) {
    var r = 'r' + rid(6);
    pendingOffer = { room: r, to: partner }; offeredTo[partner] = Date.now();
    roomId = r; partnerId = partner; partnerDev = memberDevs[partner] || null;
    try {
      roomChan = ably.channels.get('wn-room-' + r);
      await roomChan.attach();
      roomChan.subscribe('accept', function (msg) {
        if (pendingOffer && pendingOffer.room === r && msg.clientId === partner) enterChatState();
      });
      roomChan.subscribe('msg', function (msg) { renderAbly(msg.data, msg.clientId); });
      roomChan.presence.subscribe(onRoomPresence);
      await roomChan.presence.enter({ dev: WN.dev });
      await lobby.publish('offer', { room: r, from: myId, to: partner });
      offerTimer = setTimeout(async function () {
        if (pendingOffer && pendingOffer.room === r) {
          pendingOffer = null; await leaveRoomChan();
          if (roomId === r) { roomId = null; partnerId = null; }
          schedulePair();
        }
      }, 4000); // short: a dead/ghost partner costs at most one 4s cycle before we re-pair
    } catch (e) { pendingOffer = null; await leaveRoomChan(); }
  }
  async function catchUpOffers() {
    try {
      var h = await lobby.history({ limit: 30 });
      var nowT = Date.now();
      for (var i = h.items.length - 1; i >= 0; i--) {
        var m = h.items[i];
        if (m.name === 'offer' && m.data && m.data.to === myId && nowT - (m.timestamp || 0) < 20000) {
          onOffer({ data: m.data, clientId: m.clientId });
        }
      }
    } catch (e) {}
  }
  async function onOffer(msg) {
    var d = msg.data || {};
    if (d.to !== myId || msg.clientId !== d.from || inRoom || pendingOffer || extMode) return;
    if (d.room && seenOffers.has(d.room)) return; // live + history catch-up must not double-accept
    if (d.room) seenOffers.add(d.room);
    roomId = d.room; partnerId = d.from;
    try {
      var ms = await lobby.presence.get();
      ms.forEach(function (m) { if (m.data && m.data.dev) memberDevs[m.clientId] = m.data.dev; });
    } catch (e) {}
    if (partnerId === lastPartnerId && ((typeof ms !== 'undefined' && ms && ms.length) || 0) > 2) {
      roomId = null; partnerId = null; return; // previous partner: decline while alternatives exist
    }
    partnerDev = memberDevs[partnerId] || null;
    try {
      roomChan = ably.channels.get('wn-room-' + roomId);
      await roomChan.attach();
      roomChan.subscribe('msg', function (m) { renderAbly(m.data, m.clientId); });
      roomChan.presence.subscribe(onRoomPresence);
      await roomChan.presence.enter({ dev: WN.dev });
      enterChatState();
      await roomChan.publish('accept', { room: roomId });
    } catch (e) { await leaveRoomChan(); }
  }
  async function enterLobby() {
    if (!ably || !alive) return;
    try {
      if (!lobby) {
        lobby = ably.channels.get('wn-lobby');
        lobby.subscribe('offer', function (msg) { onOffer(msg); });
        lobby.presence.subscribe(function (u) {
          if (u.clientId && u.data && u.data.dev) memberDevs[u.clientId] = u.data.dev;
          // A member (re)entering the lobby is available again: forget any old
          // offer cooldown for them so re-pairing after Next is not blocked.
          if (u.clientId && (u.action === 'enter' || u.action === 'present' || u.action === 'update')) delete offeredTo[u.clientId];
          schedulePair();
        });
      }
      await lobby.attach();
      await lobby.presence.enter({ dev: WN.dev });
      waitingSince = Date.now(); extFailed = false;
      catchUpOffers(); // an offer published before our subscription attached would otherwise be missed until timeout
      startExtWatch(); startSearchRetry(); schedulePair();
    } catch (e) { status('Offline'); sys('Could not connect. Please press Next to retry.'); }
  }
  function startExtWatch() {
    stopExtWatch();
    extTimer = setInterval(function () {
      if (alive && !inRoom && !extMode && !extFailed && extCfg && Date.now() - waitingSince > (extCfg.waitMs || 12000)) startBridge(extCfg);
    }, 1000);
  }
  function stopExtWatch() { if (extTimer) { clearInterval(extTimer); extTimer = null; } }

  function startBridge(ext) {
    extMode = true; extFailed = true; // only try once per search, even if it fails
    reset(); show('chat'); status('Connecting you', 'warn');
    sys('No WhoNext user is available yet. Connecting you with a volunteer from a public chat community…');
    el.txt.disabled = true; el.file.disabled = true; el.imgb.style.opacity = '.4';
    try {
      bridge = new window.WNBridge.Bridge({
        wsUrl: ext.ws, channel: ext.channel,
        onPartner: function () {
          status('Connected', 'ok'); el.txt.disabled = false;
          sys('You are connected to a community guest. Say hello, and never share personal details.');
        },
        onMessage: function (text) { addLocal(text, false); },
        onEnd: function () {},
        onFail: function () {
          if (!extMode) return;
          extMode = false; stopBridge();
          el.txt.disabled = false; el.file.disabled = false; el.imgb.style.opacity = '';
          waitingSince = Date.now(); show('find'); status('Searching', 'warn');
        }
      });
      bridge.start();
    } catch (e) { extMode = false; show('find'); status('Searching', 'warn'); }
  }

  async function nextChat() {
    if (switching) return; // double-click / impatient double Next must not create two searches
    switching = true; el.next.disabled = true; disarmEsc(false);
    if (partnerId) lastPartnerId = partnerId; // "Next" means someone new, not the same stranger again
    try { await leaveCurrent(); } catch (e) {}
    reset(); show('find'); status('Searching', 'warn');
    alive = true; switching = false;
    enterLobby();
  }
  async function cancelSearch() {
    if (switching) return;
    switching = true; alive = false; disarmEsc(false); stopSearchRetry();
    try { await leaveCurrent(); if (lobby) await lobby.presence.leave(); } catch (e) {}
    switching = false; show('gate'); status('Ready');
  }
  async function start() {
    if (switching) return;
    switching = true;
    try {
      alive = true; reset(); show('find'); status('Searching', 'warn');
      var cfgR = await WN.api('config');
      var d = cfgR.data || {};
      if (d.banned && blocked({ data: { banned: true, reason: d.banned.reason, until: d.banned.until } })) return;
      if (d.maintenance && blocked({ data: { maintenance: true } })) return;
      extCfg = d.ext || null;
      turnTokenVal = await turnstileToken();
      if (typeof Ably === 'undefined') { status('Offline'); sys('Realtime library could not be loaded.'); return; }
      connectAbly();
      await enterLobby();
    } finally { switching = false; }
  }

  el.next.onclick = nextChat;
  if (el.sure) el.sure.onclick = function () { disarmEsc(false); nextChat(); }; // click "sure?" = second Esc
  $('#stop').onclick = cancelSearch;
  window.addEventListener('pagehide', function () { if (ably) { try { ably.close(); } catch (e) {} } });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && alive && !inRoom && !extMode) schedulePair(); });

  el.form.onsubmit = async function (e) {
    e.preventDefault();
    var t = el.txt.value.trim(); if (!t || ended || switching) return;
    el.txt.value = ''; el.txt.style.height = '';
    if (extMode && bridge && bridge.partner) {
      if (bridge.send(t)) addLocal(t, true); else { el.txt.value = t; sys('The community guest is not available.'); }
      return;
    }
    if (extMode || !inRoom || !roomChan) return; // bridge still connecting, or not paired yet
    var data = { cid: rid(8), f: myId, ty: 't', x: t, t: Date.now() };
    try { await roomChan.publish('msg', data); renderAbly(data, myId); }
    catch (err) { if (!el.txt.value) el.txt.value = t; sys('Message not sent.'); }
  };
  el.txt.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); el.form.requestSubmit(); } });
  el.txt.addEventListener('input', function () { el.txt.style.height = 'auto'; el.txt.style.height = Math.min(el.txt.scrollHeight, 110) + 'px'; });

  function shrink(f) {
    return new Promise(function (res, rej) {
      var u = URL.createObjectURL(f), i = new Image();
      i.onload = function () {
        var s = Math.min(1, 1280 / Math.max(i.width, i.height)), c = document.createElement('canvas');
        c.width = Math.round(i.width * s); c.height = Math.round(i.height * s);
        c.getContext('2d').drawImage(i, 0, 0, c.width, c.height); URL.revokeObjectURL(u);
        var out = c.toDataURL('image/jpeg', 0.82), q = 0.82;
        while (out.length > 2600000 && q > 0.45) { q -= 0.12; out = c.toDataURL('image/jpeg', q); } // stay under the server limit
        if (out.length > 3900000) { rej(new Error('too big')); return; }
        res(out);
      };
      i.onerror = rej; i.src = u;
    });
  }
  el.file.onchange = async function () {
    var f = el.file.files[0]; el.file.value = '';
    if (!f || ended) return;
    if (extMode) return sys('Images are not available with community guests.');
    if (!inRoom || !roomChan) return sys('You are not connected to a chat yet.');
    if (!/^image\//.test(f.type)) return sys('Please choose an image file.');
    if (f.size > 12 * 1024 * 1024) return sys('That image is too large. Please choose a smaller one.');
    var cid = rid(8);
    try {
      status('Uploading', 'warn');
      var r = await WN.api('chat/upload', { method: 'POST', body: { image: await shrink(f), cid: cid } });
      if (blocked(r)) return;
      if (!r.ok || !r.data.url) { sys(r.data.error || 'Image upload failed.'); }
      else {
        var data = { cid: cid, f: myId, ty: 'i', x: r.data.url, t: Date.now() };
        await roomChan.publish('msg', data); renderAbly(data, myId);
      }
    } catch (e) { sys('That image could not be processed or sent.'); }
    var s = currentStatus(); status(s[0], s[1]);
  };

  el.rep.onclick = function () { el.dlg.showModal(); };
  $('#rcancel').onclick = function () { el.dlg.close(); };
  $('#rsend').onclick = async function () {
    el.dlg.close();
    if (extMode && bridge && bridge.partner) {
      var r = await WN.api('chat/reportExt', { method: 'POST', body: {
        id: 'rep' + rid(8), nick: bridge.partner, channel: bridge.channel, reason: $('#rs').value,
        msgs: bridge.evidence.slice(-40)
      }});
      sys(r.ok ? 'Report sent. Our moderators will review it. You can press Next to leave.' : (r.data.error || 'Report could not be sent.'));
      return;
    }
    var msgs = transcript.slice(-40).map(function (m) {
      return { w: m.f === myId ? 'reporter' : 'reported', ty: m.ty, x: m.x, t: m.t };
    });
    var r2 = await WN.api('chat/report', { method: 'POST', body: {
      id: 'rep' + rid(8), room: roomId, reason: $('#rs').value, targetDev: partnerDev, msgs: msgs
    }});
    sys(r2.ok ? 'Report sent. Our moderators will review it. You can press Next to leave.' : (r2.data.error || 'Report could not be sent.'));
  };

  var ok = $('#ok'), go = $('#go');
  ok.onchange = function () { go.disabled = !ok.checked; };
  go.onclick = function () { try { localStorage.setItem('wn_ok', '1'); } catch (e) {} start(); };
  var accepted = false; try { accepted = localStorage.getItem('wn_ok') === '1'; } catch (e) {}
  initTurnstile();
  show('gate'); if (accepted) start();
})();
