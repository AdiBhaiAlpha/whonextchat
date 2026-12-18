(async function () {
  if (!sessionStorage.getItem('wn_adm')) return location.replace('/admin/login');
  var $ = function (s) { return document.querySelector(s); }, dlg = $('#dlg'), db = $('#dbody');
  function h(t, a) {
    var e = document.createElement(t); a = a || {};
    Object.keys(a).forEach(function (k) {
      var v = a[k];
      if (k === 'class') e.className = v; else if (k.slice(0, 2) === 'on') e[k] = v;
      else if (k === 'value') e.value = v; else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
    });
    Array.prototype.slice.call(arguments, 2).forEach(function (c) { [].concat(c).forEach(function (x) { if (x != null && x !== false) e.append(x); }); });
    return e;
  }
  var fmt = function (t) { return t ? new Date(t).toLocaleString() : '-'; };
  var sh = function (s) { return s && s.length > 16 ? s.slice(0, 7) + '...' + s.slice(-5) : s || '-'; };
  var HRS = [['1 hour', 1], ['24 hours', 24], ['7 days', 168], ['30 days', 720], ['Permanent', 0]];
  var D, tab = 'reports', flt = 'open';

  function kick() { sessionStorage.removeItem('wn_adm'); location.replace('/admin/login'); }
  async function post(p, b) { var r = await WN.api(p, { method: 'POST', body: b, admin: true }); if (r.status === 401) kick(); return r; }
  async function load() { var r = await WN.api('admin/data', { admin: true }); if (r.status === 401) return kick(); D = r.data; render(); }
  var closeBtn = function () { return h('button', { class: 'btn btn-o sm', type: 'button', onclick: function () { dlg.close(); } }, 'Close'); };
  $('#out').onclick = kick;

  function openChat(r) {
    db.replaceChildren(
      h('h3', {}, 'Chat evidence'), h('p', { class: 'fine' }, fmt(r.t) + ' - ' + r.reason + (r.ext ? ' - external community chat with ' + ((r.target && r.target.ext) || 'guest') : '')),
      h('div', { class: 'tx' }, (r.msgs || []).length ? r.msgs.map(function (m) {
        var body = m.ty === 'i' && /^https:\/\/i\.ibb\.co\//.test(m.x) ? h('a', { href: m.x, target: '_blank', rel: 'noopener' }, h('img', { src: m.x, alt: 'Shared image' })) : m.x;
        return h('div', { class: 'b ' + (m.w === 'reported' ? 'st' : 'me') }, body, h('small', {}, (m.w === 'reported' ? 'Reported user' : 'Reporter') + ' - ' + fmt(m.t)));
      }) : h('p', { class: 'fine' }, 'No messages were captured.')),
      h('div', { class: 'row' }, closeBtn()));
    dlg.showModal();
  }

  function openBan(t) {
    var cd = h('input', { type: 'checkbox', checked: !!t.dev, id: 'bd' }), ci = h('input', { type: 'checkbox', checked: !!t.ip, id: 'bi' });
    var kind = h('select', {}, h('option', { value: 'device' }, 'Device ID'), h('option', { value: 'ip' }, 'IP address'));
    var val = h('input', { type: 'text', placeholder: 'Device ID or IP address' });
    var du = h('select', {}, HRS.map(function (x) { return h('option', { value: x[1] }, x[0]); }));
    du.value = 24;
    var rs = h('input', { type: 'text', placeholder: 'Reason (shown to the user)', maxlength: 200 });
    var err = h('div', { class: 'err' });
    var targets = t.manual ? [h('label', { class: 'f' }, 'Ban type'), kind, h('label', { class: 'f' }, 'Value'), val] : [
      h('label', { class: 'chk' }, cd, h('span', {}, 'Device ID: ' + sh(t.dev))),
      h('label', { class: 'chk' }, ci, h('span', {}, 'IP address: ' + (t.ip || '-')))];
    db.replaceChildren(h('h3', {}, t.manual ? 'Add a ban' : 'Suspend or ban'), targets,
      h('label', { class: 'f' }, 'Duration'), du, h('label', { class: 'f' }, 'Reason'), rs, err,
      h('div', { class: 'row' }, h('button', { class: 'btn btn-m', type: 'button', onclick: async function () {
        var jobs = t.manual ? [[kind.value, val.value.trim()]] : [cd.checked && t.dev ? ['device', t.dev] : null, ci.checked && t.ip ? ['ip', t.ip] : null].filter(Boolean);
        if (!jobs.length || !jobs[0][1]) { err.textContent = 'Choose at least one target.'; return; }
        for (var j of jobs) await post('admin/ban', { kind: j[0], value: j[1], hours: +du.value, reason: rs.value, reportId: t.reportId });
        dlg.close(); load();
      } }, 'Apply'), closeBtn()));
    dlg.showModal();
  }

  function reportCard(r) {
    var tg = r.target || {};
    return h('div', { class: 'item ' + r.status },
      h('h4', {}, r.reason, h('span', { class: 'badge ' + r.status }, r.status)),
      h('div', { class: 'meta' }, fmt(r.t)), h('div', { class: 'meta' }, 'Device: ' + sh(tg.d) + '  |  IP: ' + (tg.i || '-')),
      h('div', { class: 'row' },
        h('button', { class: 'btn btn-o sm', onclick: function () { openChat(r); } }, 'View chat'),
        h('button', { class: 'btn btn-m sm', onclick: function () { openBan({ dev: tg.d, ip: tg.i, reportId: r.id }); } }, 'Suspend / ban'),
        r.status !== 'resolved' ? h('button', { class: 'btn btn-o sm', onclick: async function () { await post('admin/report', { id: r.id, status: 'resolved' }); load(); } }, 'Resolve') : null,
        r.status === 'open' ? h('button', { class: 'btn btn-o sm', onclick: async function () { await post('admin/report', { id: r.id, status: 'dismissed' }); load(); } }, 'Dismiss') : null,
        r.status !== 'open' ? h('button', { class: 'btn btn-o sm', onclick: async function () { await post('admin/report', { id: r.id, status: 'open' }); load(); } }, 'Reopen') : null,
        h('button', { class: 'btn btn-o sm', onclick: async function () { if (window.confirm('Delete this report and its evidence permanently?')) { await post('admin/report', { id: r.id, action: 'delete' }); load(); } } }, 'Delete')));
  }

  function render() {
    var s = D.stats;
    $('#stats').replaceChildren.apply($('#stats'), [['Open reports', s.open], ['Total reports', s.total], ['Active bans', s.bans], ['Online now', s.online]]
      .map(function (x) { return h('div', {}, h('strong', {}, String(x[1])), h('span', {}, x[0])); }));
    $('#tabs').replaceChildren.apply($('#tabs'), [['reports', 'Reports'], ['bans', 'Bans'], ['settings', 'Site settings']].map(function (x) {
      return h('button', { class: tab === x[0] ? 'on' : '', onclick: function () { tab = x[0]; render(); } }, x[1]);
    }));
    var p = $('#panel'); p.replaceChildren();
    if (tab === 'reports') {
      var f = h('select', { onchange: function () { flt = f.value; render(); } }, ['open', 'resolved', 'dismissed', 'all'].map(function (v) { return h('option', { value: v }, v === 'all' ? 'All reports' : v[0].toUpperCase() + v.slice(1)); }));
      f.value = flt;
      var list = D.reports.filter(function (r) { return flt === 'all' || r.status === flt; });
      p.append(h('div', { class: 'toolbar' }, f, h('button', { class: 'btn btn-o sm', onclick: load }, 'Refresh')),
        list.length ? list.map(reportCard) : h('p', { class: 'fine' }, 'No reports in this view.'));
    } else if (tab === 'bans') {
      p.append(h('div', { class: 'toolbar' }, h('button', { class: 'btn btn-k sm', onclick: function () { openBan({ manual: true }); } }, 'Add ban')),
        D.bans.length ? D.bans.map(function (b) {
          var live = !b.until || b.until > Date.now();
          return h('div', { class: 'item ' + (live ? '' : 'dismissed') },
            h('h4', {}, (b.type === 'ip' ? 'IP ' : 'Device ') + sh(b.value), h('span', { class: 'badge ' + (live ? '' : 'dismissed') }, live ? (b.until ? 'Suspended' : 'Banned') : 'Expired')),
            h('div', { class: 'meta' }, (b.until ? 'Until ' + fmt(b.until) : 'Permanent') + (b.reason ? ' - ' + b.reason : '')),
            h('div', { class: 'row' }, h('button', { class: 'btn btn-o sm', onclick: async function () { await post('admin/unban', { key: b.key }); load(); } }, live ? 'Lift ban' : 'Remove')));
        }) : h('p', { class: 'fine' }, 'No bans yet.'));
    } else {
      var c = D.cfg || {};
      var an = h('input', { type: 'text', maxlength: 300, value: c.announcement || '', placeholder: 'Shown as a banner on the site (leave empty for none)' });
      var mt = h('input', { type: 'checkbox', checked: !!c.maintenance }), im = h('input', { type: 'checkbox', checked: c.images !== false });
      var extOn = D.ext ? D.ext.enabled : false;
      var ex = h('input', { type: 'checkbox', checked: extOn });
      var extNote = D.ext && !D.ext.urlSet ? ' (no gateway URL set in config.js — bridge stays off)' : '';
      var msg = h('div', { class: 'fine', style: 'margin-top:10px' });
      p.append(h('label', { class: 'f' }, 'Announcement banner'), an,
        h('label', { class: 'chk' }, mt, h('span', {}, 'Maintenance mode (blocks new chats)')),
        h('label', { class: 'chk', style: 'margin-top:-6px' }, im, h('span', {}, 'Allow image sharing in chats')),
        h('label', { class: 'chk', style: 'margin-top:-6px' }, ex, h('span', {}, 'External community fallback when no WhoNext user is available' + extNote)),
        h('button', { class: 'btn btn-k', onclick: async function () {
          var r = await post('admin/settings', { announcement: an.value, maintenance: mt.checked, images: im.checked, ext: ex.checked });
          msg.textContent = r.ok ? 'Settings saved.' : 'Could not save settings.';
        } }, 'Save settings'), msg);
    }
  }
  load(); setInterval(function () { if (!dlg.open && tab === 'reports') load(); }, 30000);
})();
