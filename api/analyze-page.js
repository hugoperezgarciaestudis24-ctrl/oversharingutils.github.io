const { sendJson, methodNotAllowed, readBody, fetchPublicHtml, rateLimit } = require('../lib/server');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!rateLimit(req, 'page-metadata', 12, 60_000)) return sendJson(res, 429, { error: 'Has alcanzado el límite temporal de análisis. Espera un minuto y vuelve a intentarlo.' });

  const body = readBody(req);
  if (!body || typeof body.url !== 'string' || body.url.length > 2_048) {
    return sendJson(res, 400, { error: 'Introduce una URL válida de hasta 2.048 caracteres.' });
  }
  try {
    const result = await fetchPublicHtml(body.url.trim());
    return sendJson(res, 200, result);
  } catch (error) {
    const message = String(error?.message || '');
    const invalidInput = /URL válida|HTTP o HTTPS|usuario ni contraseña|puertos web|direcciones privadas|dirección privada/i.test(message);
    return sendJson(res, invalidInput ? 400 : 502, { error: message || 'No se pudo analizar la página.' });
  }
};

module.exports.config = { api: { bodyParser: { sizeLimit: '8kb' } }, maxDuration: 40 };
