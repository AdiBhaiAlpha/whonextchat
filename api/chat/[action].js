// Dynamic segment entry: Vercel routes /api/chat/<action> here (Hobby-safe:
// one function instead of seven). The shared handler reads the real path.
const h = require('../_lib/handler');
module.exports = (req, res) => h(req, res);
