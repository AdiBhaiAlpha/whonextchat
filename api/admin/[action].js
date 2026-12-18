// Dynamic segment entry: Vercel routes /api/admin/<action> here (Hobby-safe:
// one function instead of six). The shared handler reads the real path.
const h = require('../_lib/handler');
module.exports = (req, res) => h(req, res);
