(function () {
  var $ = function (s) { return document.querySelector(s); };
  var el = { gate: $('#gate'), find: $('#find'), ban: $('#ban'), msgs: $('#msgs'), form: $('#form'), st: $('#st'),
    rep: $('#rep'), next: $('#next'), txt: $('#txt'), file: $('#file'), dlg: $('#dlg'), imgb: $('#imgb') };
  var room = null, after = '', alive = false, busy = false, ended = false, seen = new Set();
  var gen = 0, switching = false, failStreak = 0, loopTimer = null, inflight = null;
  var extMode = false, extFailed = false, bridge = null, localSeq = 0;
  var turnWidget = null, turnToken = '', publicCfg = null;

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
    if (seen.has(m.id)) return; seen.add(m.id); if (String(m.id) > after && m.id.charAt(0) !== 'x') after = m.id;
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
    if (r.status === 403 && r.data.banned) {
      alive = false; stopBridge(); show('ban'); status('Restricted');
      $('#bm').textContent = (r.data.until ? 'Your access is suspended until ' + new Date(r.data.until).toLocaleString() + '. ' : 'Your access has been permanently restricted. ') +
        (r.data.reason ? 'Reason: ' + r.data.reason : 'This follows a violation of our Terms.');
      return true;
    }
    if (r.status === 503 && (r.data.maintenance || r.data.config)) {
      alive = false; stopBridge(); show('ban'); status('Paused'); $('#bt').textContent = 'Back soon';
      $('#bm').textContent = r.data.config ? 'WhoNext Chat is temporarily unavailable. Please try again shortly.' : 'WhoNext Chat is under maintenance. Please try again shortly.'; return true;
    }
    return false;
  }
  function reset() {
    room = null; after = ''; ended = false; extMode = false; seen.clear();
    el.msgs.innerHTML = ''; el.txt.disabled = false; el.imgb.style.opacity = ''; el.file.disabled = false;
    el.next.disabled = false; el.next.textContent = 'Next';
  }
  function stopBridge() { if (bridge) { try { bridge.disconnect(); } catch (e) {} bridge = null; } }

  // --- optional Cloudflare Turnstile (only rendered when a site key is configured) ---
  function initTurnstile() {
    WN.api('config').then(function (r) {
      publicCfg = r.data || {};
      var key = publicCfg.turnstileSiteKey;
      var box = document.getElementById('ts');
      if (!key || !box || !window.turnstile) return;
      try {
        turnWidget = window.turnstile.render(box, {
          sitekey: key, execution: 'execute', appearance: 'interaction-only',
          callback: function (t) { turnToken = t; }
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
      var done = false; var finish = function () { if (!done) { done = true; res(turnToken || ''); } };
      try {
        turnToken = '';
        window.turnstile.execute(turnWidget, { callback: function (t) { turnToken = t; finish(); } });
      } catch (e) { finish(); }
      setTimeout(finish, 6000);
    });
  }

  async function start() {
    if (switching) return;
    switching = true;
    try {
      alive = true; gen++; reset(); show('find'); status('Searching', 'warn');
      var tok = await turnstileToken();
      var r = await WN.api('chat/join', { method: 'POST', body: tok ? { turnstile: tok } : {} });
      if (blocked(r)) return;
      if (r.status === 403 && r.data.turnstile) { status('Bot check failed'); sys('Bot check failed. Please press Next to try again.'); }
      else if (!r.ok) status('Offline');
      kickLoop();
    } finally { switching = false; }
  }
  function kickLoop() { if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; } genLoop(); }
  async function genLoop() {
    var myGen = gen;
    if (alive && !document.hidden) { try { await poll(); } catch (e) {} }
    if (!alive || gen !== myGen) return;
    var delay = document.hidden ? 5000 : (failStreak ? Math.min(8000, 1500 * failStreak) : 1200);
    loopTimer = setTimeout(genLoop, delay);
  }
  function poll() {
    if (inflight) return inflight; // one sync at a time; manual polls join the same request
    var myGen = gen;
    inflight = (async function () {
      try {
        var r = await WN.api('chat/sync?room=' + (room || '') + '&after=' + encodeURIComponent(after));
        if (gen !== myGen || !alive) return;
        if (r.status === 0 || r.status >= 500) { failStreak = Math.min(failStreak + 1, 5); return; }
        failStreak = 0;
        if (blocked(r)) return;
        var d = r.data || {};
        if (d.status === 'waiting') {
          if (extMode) return; // bridge conversation continues in the background tab logic below
          status('Searching', 'warn');
          if (d.ext && !extFailed && window.WNBridge) startBridge(d.ext);
          return;
        }
        if (d.status === 'idle') {
          if (room) { if (!ended) { ended = true; sys('The connection was lost.'); status('Ended'); el.txt.disabled = true; el.imgb.style.opacity = '.4'; el.next.textContent = 'New chat'; } }
          else { var tk = await turnstileToken(); var jr = await WN.api('chat/join', { method: 'POST', body: tk ? { turnstile: tk } : {} }); if (blocked(jr)) return; }
          return;
        }
        if (d.status === 'chat' || d.status === 'ended') {
          if (extMode && d.status === 'chat') { // a real WhoNext user matched us meanwhile: prefer them
            stopBridge(); extMode = false; el.file.disabled = false; el.imgb.style.opacity = '';
            sys('A WhoNext user is available now — switching you to them.');
          }
          if (d.room !== room) { reset(); room = d.room; show('chat'); sys('You are connected to a stranger. Say hello, and never share personal details.'); status('Connected', 'ok'); }
          (d.msgs || []).forEach(add);
          if (d.status === 'ended' && !ended) {
            ended = true; if (extMode) { stopBridge(); extMode = false; }
            sys('The stranger has left.'); status('Ended'); el.txt.disabled = true; el.imgb.style.opacity = '.4'; el.next.textContent = 'New chat';
          }
        } else if (r.data && r.data.error) status('Offline');
      } finally { inflight = null; }
    })();
    return inflight;
  }

  function startBridge(ext) {
    extMode = true; extFailed = true; // only try once per search, even if it fails
    reset(); show('chat'); status('Connecting you', 'warn');
    sys('No WhoNext user is available yet. Connecting you with a volunteer from a public chat community…');
    el.txt.disabled = true; el.file.disabled = true; el.imgb.style.opacity = '.4';
    try {
      bridge = new window.WNBridge.Bridge({
        wsUrl: ext.ws, channel: ext.channel,
        onPartner: function (nick) {
          status('Connected', 'ok'); el.txt.disabled = false;
          sys('You are connected to a community guest. Say hello, and never share personal details.');
        },
        onMessage: function (text) { addLocal(text, false); },
        onEnd: function () {},
        onFail: function () {
          if (!extMode) return;
          extMode = false; stopBridge();
          el.txt.disabled = false; el.file.disabled = false; el.imgb.style.opacity = '';
          show('find'); status('Searching', 'warn');
        }
      });
      bridge.start();
    } catch (e) { extMode = false; show('find'); status('Searching', 'warn'); }
  }

  async function leave(keep) { stopBridge(); extMode = false; await WN.api('chat/leave', { method: 'POST', keepalive: !!keep }); }

  el.next.onclick = async function () {
    if (switching) return; // double-click / impatient double Next must not create two searches
    switching = true; el.next.disabled = true;
    alive = false; gen++;
    try { await leave(); } catch (e) {}
    switching = false;
    start();
  };
  $('#stop').onclick = async function () { alive = false; gen++; await leave(); show('gate'); status('Ready'); };
  window.addEventListener('pagehide', function () { if (alive) leave(true); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && alive) { if (loopTimer) { clearTimeout(loopTimer); genLoop(); } } });

  el.form.onsubmit = async function (e) {
    e.preventDefault();
    var t = el.txt.value.trim(); if (!t || ended || switching) return;
    el.txt.value = ''; el.txt.style.height = '';
    if (extMode && bridge && bridge.partner) {
      if (bridge.send(t)) addLocal(t, true); else { el.txt.value = t; sys('The community guest is not available.'); }
      return;
    }
    if (extMode) return; // bridge still connecting
    var cid = rid(8);
    var r = await WN.api('chat/send', { method: 'POST', body: { room: room, text: t, cid: cid } });
    if (blocked(r)) return;
    if (!r.ok) { if (!el.txt.value) el.txt.value = t; sys(r.data.error || 'Message not sent.'); }
    poll();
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
    if (!/^image\//.test(f.type)) return sys('Please choose an image file.');
    if (f.size > 12 * 1024 * 1024) return sys('That image is too large. Please choose a smaller one.');
    try {
      status('Uploading', 'warn');
      var r = await WN.api('chat/upload', { method: 'POST', body: { room: room, image: await shrink(f), cid: rid(8) } });
      if (blocked(r)) return;
      if (!r.ok) sys(r.data.error || 'Image upload failed.');
    } catch (e) { sys('That image could not be processed.'); }
    status('Connected', 'ok'); poll();
  };

  el.rep.onclick = function () { el.dlg.showModal(); };
  $('#rcancel').onclick = function () { el.dlg.close(); };
  $('#rsend').onclick = async function () {
    el.dlg.close();
    if (extMode && bridge && bridge.partner) {
      var r = await WN.api('chat/reportExt', { method: 'POST', body: {
        nick: bridge.partner, channel: bridge.channel, reason: $('#rs').value,
        msgs: bridge.evidence.slice(-40)
      }});
      sys(r.ok ? 'Report sent. Our moderators will review it. You can press Next to leave.' : (r.data.error || 'Report could not be sent.'));
      return;
    }
    var r2 = await WN.api('chat/report', { method: 'POST', body: { room: room, reason: $('#rs').value } });
    sys(r2.ok ? 'Report sent. Our moderators will review it. You can press Next to leave.' : (r2.data.error || 'Report could not be sent.'));
  };

  var ok = $('#ok'), go = $('#go');
  ok.onchange = function () { go.disabled = !ok.checked; };
  go.onclick = function () { try { localStorage.setItem('wn_ok', '1'); } catch (e) {} start(); };
  var accepted = false; try { accepted = localStorage.getItem('wn_ok') === '1'; } catch (e) {}
  initTurnstile();
  show('gate'); if (accepted) start();
})();
