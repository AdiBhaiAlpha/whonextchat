const crypto = require('crypto');
const C = require('./config');
const mac = s => crypto.createHmac('sha256', C.TOKEN_SECRET).update(s).digest('base64url');
const h = s => crypto.createHash('sha256').update(String(s)).digest();
exports.safeEq = (a, b) => crypto.timingSafeEqual(h(a), h(b));
exports.sign = () => {
  const p = Buffer.from(JSON.stringify({ u: C.ADMIN_USER, iat: Date.now(), exp: Date.now() + C.SESSION_HOURS * 36e5 })).toString('base64url');
  return p + '.' + mac(p);
};
exports.verify = t => {
  try {
    const parts = String(t || '').split('.');
    if (parts.length !== 2) return false;
    const [p, m] = parts;
    const a = Buffer.from(m), b = Buffer.from(mac(p));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    return payload.u === C.ADMIN_USER && payload.exp > Date.now();
  } catch (e) { return false; }
};
