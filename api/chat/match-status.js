// Exact-path route entry; shared logic lives in _lib/handler.js.
const h = require('../_lib/handler');
module.exports = (req, res) => { const u = new URL(req.url, 'http://x'); req.url = '/api/chat/match-status' + u.search; return h(req, res); };
