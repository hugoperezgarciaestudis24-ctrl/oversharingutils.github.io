const { sendJson, methodNotAllowed, readBody, rateLimit } = require('../lib/server');

const MODEL = 'gemini-3.5-flash-lite';
const MAX_IMAGE_BYTES = 2_000_000;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

function validImageSignature(buffer, mime) {
  if (mime === 'image/jpeg') return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === 'image/png') return buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === 'image/webp') return buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!rateLimit(req, 'gemini-image', 6, 60_000)) return sendJson(res, 429, { error: 'Has alcanzado el límite temporal de análisis. Espera un minuto y vuelve a intentarlo.' });

  const body = readBody(req);
  if (!body) return sendJson(res, 400, { error: 'La solicitud no contiene JSON válido.' });
  const imageData = typeof body.imageData === 'string' ? body.imageData : '';
  const mimeType = String(body.mimeType || '').toLowerCase();
  if (!ALLOWED_MIME.has(mimeType)) return sendJson(res, 400, { error: 'Formato de imagen no admitido.' });
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(imageData) || imageData.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8) {
    return sendJson(res, 413, { error: 'La imagen está vacía o supera el límite de 2 MB.' });
  }
  const bytes = Buffer.from(imageData, 'base64');
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || !validImageSignature(bytes, mimeType)) {
    return sendJson(res, 400, { error: 'La copia de imagen no es válida o supera el límite de 2 MB.' });
  }

  const apiKey = String(body.apiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey.length > 256) return sendJson(res, 503, { error: 'Configura tu clave de Gemini en Opciones avanzadas o en la variable GEMINI_API_KEY de Vercel.' });
  const language = ['es', 'ca', 'en'].includes(body.language) ? body.language : 'es';
  const languageName = language === 'ca' ? 'catalán' : language === 'en' ? 'English' : 'español';
  const prompt = [
    'Analiza esta imagen solo para privacidad y seguridad al compartirla.',
    'No intentes identificar a ninguna persona ni inferir su identidad.',
    'Describe brevemente la escena, texto legible que pueda revelar datos personales, y pistas visibles de ubicación. No afirmes una ubicación exacta sin evidencia inequívoca.',
    'Separa observaciones de inferencias, indica incertidumbre y ofrece dos o tres recomendaciones concretas antes de publicar.',
    'No inventes texto ni detalles. Responde en ' + languageName + ' en un único texto breve.'
  ].join(' ');

  try {
    const upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [
          { inline_data: { mime_type: mimeType, data: bytes.toString('base64') } },
          { text: prompt }
        ] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 700 }
      })
    });
    const data = await upstream.json().catch(() => null);
    if (!upstream.ok) {
      const status = upstream.status === 429 ? 429 : upstream.status === 401 || upstream.status === 403 ? 400 : 502;
      const message = upstream.status === 429
        ? 'Gemini ha alcanzado su cuota o límite temporal. Prueba más tarde.'
        : upstream.status === 401 || upstream.status === 403
          ? 'Gemini rechazó la clave. Comprueba que sea válida y tenga acceso a Gemini API.'
          : 'Gemini no pudo completar el análisis. Prueba de nuevo más tarde.';
      return sendJson(res, status, { error: message });
    }
    const text = (data?.candidates?.[0]?.content?.parts || []).map(part => part.text || '').join('\n').trim();
    if (!text) return sendJson(res, 502, { error: 'Gemini no devolvió un resultado de texto.' });
    return sendJson(res, 200, { text: text.slice(0, 8_000), model: MODEL });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return sendJson(res, timeout ? 504 : 502, { error: timeout ? 'El análisis tardó demasiado. Vuelve a intentarlo.' : 'No se pudo conectar con Gemini.' });
  }
};

module.exports.config = { api: { bodyParser: { sizeLimit: '3mb' } }, maxDuration: 30 };
