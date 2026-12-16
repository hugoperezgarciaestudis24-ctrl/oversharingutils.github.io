const { sendJson, methodNotAllowed } = require('../lib/server');

module.exports = function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, ['GET', 'HEAD']);
  return sendJson(res, 200, { ok: true, runtime: 'vercel-node' });
};
