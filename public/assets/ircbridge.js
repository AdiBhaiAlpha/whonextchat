// Browser-side external-community bridge (WhoNext "always someone to talk to").
// Talks raw IRC lines over a WebSocket gateway (Kiwi webircgateway's
// /webirc/websocket/ engine). The browser tab holds the socket, so this works
// on plain static hosting (Vercel) with no server-side persistence.
// Pairing model: join a public channel, privately message a present member;
// only a member who replies is treated as the partner (opt-in). Everything the
// partner sends by private message is shown in the WhoNext UI as a 1-to-1 chat.
// The gateway must allowlist this site's origin (see README) — public gateways
// such as KiwiIRC/Libera webchat only allowlist their own domains.
(function (root) {
  'use strict';

  // Parse one IRC line: [:prefix] COMMAND params... [:trailing]
  function parseLine(line) {
    line = String(line || '').replace(/\r$/, '');
    var prefix = null, rest = line;
    if (rest.charAt(0) === ':') { var sp = rest.indexOf(' '); prefix = rest.slice(1, sp); rest = rest.slice(sp + 1); }
    var trailing = null, tIdx = rest.indexOf(' :');
    if (tIdx >= 0) { trailing = rest.slice(tIdx + 2); rest = rest.slice(0, tIdx); }
    var parts = rest.split(/\s+/).filter(Boolean);
    var cmd = (parts.shift() || '').toUpperCase();
    return { prefix: prefix, cmd: cmd, params: parts, trailing: trailing };
  }
  function nickOf(prefix) { if (!prefix) return ''; var i = prefix.indexOf('!'); return i >= 0 ? prefix.slice(0, i) : prefix; }

  function Bridge(opts) {
    this.wsUrl = opts.wsUrl; this.channel = opts.channel || '#libera-chat';
    this.nick = opts.nick || ('wn' + Math.random().toString(16).slice(2, 8));
    this.wsFactory = opts.wsFactory || function (u) { return new WebSocket(u); };
    this.onPartner = opts.onPartner || function () {};
    this.onMessage = opts.onMessage || function () {};
    this.onEnd = opts.onEnd || function () {};
    this.onFail = opts.onFail || function () {};
    this.members = []; this.partner = null; this.tried = {}; this.evidence = [];
    this.ws = null; this.buf = ''; this.alive = false; this.timer = null; this.tries = 0;
  }
  Bridge.prototype._send = function (line) { if (this.ws && this.ws.readyState === 1) this.ws.send(line + '\r\n'); };
  Bridge.prototype._privmsg = function (to, text) {
    var self = this;
    String(text).split(/\n/).forEach(function (chunk) {
      // IRC lines are capped well below 512 bytes once encoded; slice conservatively.
      while (chunk.length > 400) { self._send('PRIVMSG ' + to + ' :' + chunk.slice(0, 400)); chunk = chunk.slice(400); }
      if (chunk) self._send('PRIVMSG ' + to + ' :' + chunk);
    });
  };
  Bridge.prototype._log = function (who, text) {
    this.evidence.push({ w: who === this.partner ? 'reported' : 'reporter', ty: 't', x: String(text).slice(0, 1000), t: Date.now() });
    if (this.evidence.length > 200) this.evidence.splice(0, this.evidence.length - 200);
  };
  Bridge.prototype.start = function () {
    var self = this, ws;
    try { ws = this.wsFactory(this.wsUrl); } catch (e) { this.onFail('socket'); return; }
    this.ws = ws; this.alive = true;
    ws.onopen = function () {
      self._send('NICK ' + self.nick);
      self._send('USER ' + self.nick + ' 0 * :WhoNext Chat guest');
    };
    ws.onmessage = function (ev) { self._feed(String(ev.data || '')); };
    ws.onerror = function () { if (self.alive) self.onFail('socket'); };
    ws.onclose = function () { if (self.alive && !self.partner) self.onFail('closed'); };
  };
  Bridge.prototype._feed = function (data) {
    this.buf += data;
    var idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      var line = this.buf.slice(0, idx); this.buf = this.buf.slice(idx + 1);
      if (line) this._line(parseLine(line));
    }
  };
  Bridge.prototype._line = function (m) {
    var from = nickOf(m.prefix);
    if (m.cmd === 'PING') { this._send('PONG :' + (m.trailing || m.params[0] || 'irc')); return; }
    if (m.cmd === '001') { this._send('JOIN ' + this.channel); return; }
    if (m.cmd === '433') { this.nick += Math.floor(Math.random() * 9); this._send('NICK ' + this.nick); return; }
    if (m.cmd === '353') { // NAMES reply: collect present members
      var names = ((m.params[3] || '') + ' ' + (m.trailing || '')).split(/\s+/).filter(Boolean);
      names.forEach(function (n) { this.members.push(n.replace(/^[@+%~&]+/, '')); }, this);
      return;
    }
    if (m.cmd === '366') { this._pickPartner(); return; }
    if (m.cmd === 'PRIVMSG') {
      var target = m.params[0] || '', text = m.trailing || '';
      var isDm = target === this.nick;
      if (!isDm) return; // channel chatter is not our 1-to-1 conversation
      if (this.partner && from === this.partner) { this._log(from, text); this.onMessage(text); return; }
      if (!this.partner && this.tried[from]) { // a greeted member replied: opt-in complete
        this.partner = from; this._clearTimer();
        this._log(from, text); this.onPartner(from); this.onMessage(text);
      }
      return;
    }
    if (m.cmd === 'ERROR') { this.onFail('server'); }
  };
  Bridge.prototype._clearTimer = function () { if (this.timer) { clearTimeout(this.timer); this.timer = null; } };
  Bridge.prototype._pickPartner = function () {
    var self = this;
    if (!this.alive || this.partner) return;
    var cands = this.members.filter(function (n) {
      return n.toLowerCase() !== self.nick.toLowerCase() && !self.tried[n] && !/^(NickServ|ChanServ|MemoServ|HelpServ)\.?$/i.test(n);
    });
    if (!cands.length || this.tries >= 3) { this.onFail('nopartner'); return; }
    // Deterministic-ish rotation: shuffle so repeated shortfalls try different people.
    cands.sort(function () { return Math.random() - 0.5; });
    var pick = cands[0]; this.tried[pick] = true; this.tries++;
    this._privmsg(pick, 'Hi! I found you in ' + this.channel + ' through WhoNext Chat, a site that pairs strangers for a quick anonymous chat. If you are open to talking here, just reply to this message.');

    this.timer = setTimeout(function () { if (self.alive && !self.partner) self._pickPartner(); }, 25000);
  };
  Bridge.prototype.send = function (text) {
    if (!this.partner) return false;
    this._privmsg(this.partner, text); this._log(this.nick, text); return true;
  };
  Bridge.prototype.disconnect = function () {
    this.alive = false; this._clearTimer();
    try { this._send('PART ' + this.channel); this._send('QUIT :WhoNext Chat'); } catch (e) {}
    try { if (this.ws) this.ws.close(); } catch (e) {}
    this.ws = null; this.partner = null;
  };

  var api = { Bridge: Bridge, parseLine: parseLine, nickOf: nickOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WNBridge = api;
})(typeof window !== 'undefined' ? window : this);
