(function () {
  var $ = function (s) { return document.querySelector(s); };
  var el = { gate: $('#gate'), find: $('#find'), ban: $('#ban'), msgs: $('#msgs'), form: $('#form'), st: $('#st'),
    rep: $('#rep'), next: $('#next'), txt: $('#txt'), file: $('#file'), dlg: $('#dlg'), imgb: $('#imgb') };
  var room = null, after = '', alive = false, busy = false, ended = false, seen = new Set();

  function show(n) {
    ['gate', 'find', 'ban'].forEach(function (k) { el[k].hidden = k !== n; });
    el.msgs.hidden = el.form.hidden = n !== 'chat';
    el.rep.hidden = el.next.hidden = n !== 'chat';
  }
  function status(t, c) { el.st.textContent = t; el.st.className = 'pill ' + (c || ''); }
  function scroll() { el.msgs.scrollTop = el.msgs.scrollHeight; }
  function sys(t) { var d = document.createElement('div'); d.className = 'sys'; d.textContent = t; el.msgs.appendChild(d); scroll(); }
  function add(m) {
    if (seen.has(m.id)) return; seen.add(m.id); if (m.id > after) after = m.id;
    var d = document.createElement('div'); d.className = 'b ' + (m.me ? 'me' : 'st');
    if (m.ty === 'i') {
      if (!/^https:\/\/i\.ibb\.co\//.test(m.x)) return;
      var a = document.createElement('a'); a.href = m.x; a.target = '_blank'; a.rel = 'noopener noreferrer';
      var i = new Image(); i.src = m.x; i.alt = 'Shared image'; i.loading = 'lazy'; i.onload = scroll;
      a.appendChild(i); d.appendChild(a); d.classList.add('img');
    } else d.textContent = m.x;
    el.msgs.appendChild(d); scroll();
  }
  function blocked(r) {
    if (r.status === 403 && r.data.banned) {
      alive = false; show('ban'); status('Restricted');
      $('#bm').textContent = (r.data.until ? 'Your access is suspended until ' + new Date(r.data.until).toLocaleString() + '. ' : 'Your access has been permanently restricted. ') +
        (r.data.reason ? 'Reason: ' + r.data.reason : 'This follows a violation of our Terms.');
      return true;
    }
    if (r.status === 503 && r.data.maintenance) {
      alive = false; show('ban'); status('Paused'); $('#bt').textContent = 'Back soon';
      $('#bm').textContent = 'WhoNext Chat is under maintenance. Please try again shortly.'; return true;
    }
    return false;
  }
  function reset() { room = null; after = ''; ended = false; seen.clear(); el.msgs.innerHTML = ''; el.txt.disabled = false; el.imgb.style.opacity = ''; el.next.textContent = 'Next'; }

  async function start() {
    alive = true; reset(); show('find'); status('Searching', 'warn');
    var r = await WN.api('chat/join', { method: 'POST' });
    if (blocked(r)) return;
    if (!r.ok) { status('Offline'); }
    if (!loop.running) loop();
  }
  async function loop() {
    loop.running = true;
    if (alive && !busy) { busy = true; try { await poll(); } catch (e) {} busy = false; }
    if (alive) setTimeout(loop, document.hidden ? 4000 : 1200); else loop.running = false;
  }
  async function poll() {
    var r = await WN.api('chat/sync?room=' + (room || '') + '&after=' + encodeURIComponent(after));
    if (blocked(r)) return;
    var d = r.data;
    if (d.status === 'waiting') { status('Searching', 'warn'); return; }
    if (d.status === 'idle') {
      if (room) { if (!ended) { ended = true; sys('The connection was lost.'); status('Ended'); el.txt.disabled = true; el.next.textContent = 'New chat'; } }
      else await WN.api('chat/join', { method: 'POST' });
      return;
    }
    if (d.status === 'chat' || d.status === 'ended') {
      if (d.room !== room) { reset(); room = d.room; show('chat'); sys('You are connected to a stranger. Say hello, and never share personal details.'); status('Connected', 'ok'); }
      (d.msgs || []).forEach(add);
      if (d.status === 'ended' && !ended) { ended = true; sys('The stranger has left.'); status('Ended'); el.txt.disabled = true; el.next.textContent = 'New chat'; }
    }
  }
  async function leave(keep) { await WN.api('chat/leave', { method: 'POST', keepalive: !!keep }); }

  el.next.onclick = async function () { alive = false; await leave(); start(); };
  $('#stop').onclick = async function () { alive = false; await leave(); show('gate'); status('Ready'); };
  window.addEventListener('pagehide', function () { if (alive) leave(true); });

  el.form.onsubmit = async function (e) {
    e.preventDefault();
    var t = el.txt.value.trim(); if (!t || ended) return;
    el.txt.value = ''; el.txt.style.height = '';
    var r = await WN.api('chat/send', { method: 'POST', body: { room: room, text: t } });
    if (blocked(r)) return;
    if (!r.ok) sys(r.data.error || 'Message not sent.');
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
        c.getContext('2d').drawImage(i, 0, 0, c.width, c.height); URL.revokeObjectURL(u); res(c.toDataURL('image/jpeg', 0.82));
      };
      i.onerror = rej; i.src = u;
    });
  }
  el.file.onchange = async function () {
    var f = el.file.files[0]; el.file.value = '';
    if (!f || ended) return;
    if (!/^image\//.test(f.type)) return sys('Please choose an image file.');
    try {
      status('Uploading', 'warn');
      var r = await WN.api('chat/upload', { method: 'POST', body: { room: room, image: await shrink(f) } });
      if (blocked(r)) return;
      if (!r.ok) sys(r.data.error || 'Image upload failed.');
    } catch (e) { sys('That image could not be processed.'); }
    status('Connected', 'ok'); poll();
  };

  el.rep.onclick = function () { el.dlg.showModal(); };
  $('#rcancel').onclick = function () { el.dlg.close(); };
  $('#rsend').onclick = async function () {
    var r = await WN.api('chat/report', { method: 'POST', body: { room: room, reason: $('#rs').value } });
    el.dlg.close();
    sys(r.ok ? 'Report sent. Our moderators will review it. You can press Next to leave.' : (r.data.error || 'Report could not be sent.'));
  };

  var ok = $('#ok'), go = $('#go');
  ok.onchange = function () { go.disabled = !ok.checked; };
  go.onclick = function () { try { localStorage.setItem('wn_ok', '1'); } catch (e) {} start(); };
  var accepted = false; try { accepted = localStorage.getItem('wn_ok') === '1'; } catch (e) {}
  show('gate'); if (accepted) start();
})();
