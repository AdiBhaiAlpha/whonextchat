(function () {
  function rid(n) {
    var a = new Uint8Array(n); (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach(function (_, i) { a[i] = Math.random() * 256; });
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  var dev = null;
  try { dev = localStorage.getItem('wn_dev'); } catch (e) {}
  if (!dev) { var m = document.cookie.match(/(?:^|; )wn_dev=([a-f0-9]{16,})/); dev = m && m[1]; }
  if (!dev || dev.length < 16) dev = rid(16);
  try { localStorage.setItem('wn_dev', dev); } catch (e) {}
  document.cookie = 'wn_dev=' + dev + ';max-age=63072000;path=/;SameSite=Lax';
  var uid = null;
  try { uid = sessionStorage.getItem('wn_uid'); if (!uid) sessionStorage.setItem('wn_uid', uid = rid(12)); } catch (e) { uid = rid(12); }

  window.WN = {
    dev: dev, uid: uid,
    api: async function (p, o) {
      o = o || {};
      var h = { 'content-type': 'application/json', 'x-device': dev, 'x-uid': uid };
      if (o.admin) h.authorization = 'Bearer ' + (sessionStorage.getItem('wn_adm') || '');
      try {
        var ctl = ('AbortController' in window) ? new AbortController() : null;
        var timer = ctl ? setTimeout(function () { ctl.abort(); }, o.timeout || 12000) : null;
        var r;
        try {
          r = await fetch('/api/' + p, { method: o.method || 'GET', headers: h, body: o.body ? JSON.stringify(o.body) : undefined, keepalive: !!o.keepalive, signal: ctl ? ctl.signal : undefined });
        } finally { if (timer) clearTimeout(timer); }
        var d = {}; try { d = await r.json(); } catch (e) {}
        return { ok: r.ok, status: r.status, data: d };
      } catch (e) { return { ok: false, status: 0, data: {} }; }
    }
  };

  // Clicking any Start button counts as accepting the 18+ / Terms notice shown next to it.
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href="/chat"]');
    if (a) try { localStorage.setItem('wn_ok', '1'); } catch (x) {}
  });

  var n = document.getElementById('notice');
  function applyConfig(d) {
    if (n && d.announcement) { n.textContent = d.announcement; n.hidden = false; }
    var on = document.getElementById('onlineNow');
    if (on && typeof d.online === 'number') { on.textContent = '● ' + d.online + ' online now'; on.hidden = false; }
  }
  if (n) {
    WN.api('config').then(function (r) { if (r.data) applyConfig(r.data); });
    if (document.getElementById('onlineNow')) setInterval(function () { WN.api('config').then(function (r) { if (r.data) applyConfig(r.data); }); }, 30000);
  }
})();
