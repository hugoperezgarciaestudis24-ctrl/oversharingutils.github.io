const dns = require('node:dns/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const MAX_HTML_BYTES = 1_500_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;

function sendJson(res, status, value) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(value));
}

function methodNotAllowed(res, allowed) {
  res.setHeader('allow', allowed.join(', '));
  sendJson(res, 405, { error: 'Método no permitido.' });
}

function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return null;
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const octets = address.split('.').map(Number);
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a === 255) return false;
    return true;
  }
  if (family === 6) {
    const normalized = address.toLowerCase().split('%')[0];
    if (normalized === '::' || normalized === '::1') return false;
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice(7);
      if (net.isIP(mapped) === 4) return isPublicAddress(mapped);
    }
    const first = parseInt(normalized.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return false;
    if ((first & 0xffc0) === 0xfe80) return false;
    if ((first & 0xff00) === 0xff00) return false;
    if (normalized.startsWith('2001:db8:')) return false;
    return true;
  }
  return false;
}

async function resolvePublicHost(hostname) {
  const literalFamily = net.isIP(hostname);
  if (literalFamily) {
    if (!isPublicAddress(hostname)) throw new Error('No se permiten direcciones privadas o reservadas.');
    return [{ address: hostname, family: literalFamily }];
  }
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(record => !isPublicAddress(record.address))) {
    throw new Error('El dominio resuelve a una dirección privada o reservada.');
  }
  return records;
}

function makeCertificate(socket) {
  const cert = socket.getPeerCertificate();
  if (!cert || Object.keys(cert).length === 0) {
    return { status: 'missing', secure: false, message: 'El servidor no presentó un certificado HTTPS.' };
  }
  const validFrom = cert.valid_from || '';
  const validTo = cert.valid_to || '';
  const daysRemaining = validTo ? Math.floor((Date.parse(validTo) - Date.now()) / 86_400_000) : null;
  const name = value => value && typeof value === 'object'
    ? Object.entries(value).map(([key, item]) => key + '=' + String(item)).join(', ')
    : '';
  return {
    status: 'valid',
    secure: true,
    message: 'La conexión HTTPS se validó antes de descargar el HTML.',
    subject: name(cert.subject),
    issuer: name(cert.issuer),
    validFrom,
    validTo,
    protocol: socket.getProtocol?.() || '',
    fingerprint256: cert.fingerprint256 || '',
    daysRemaining
  };
}

async function requestOnce(url, records) {
  let lastError;
  // Some serverless regions cannot route to every address family returned by DNS.
  // All addresses have already passed the public-address check; retry them in order.
  for (const pinned of records) {
    try {
      return await requestPinnedAddress(url, pinned);
    } catch (error) {
      lastError = error;
      const retryableNetworkError = ['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ETIMEDOUT'].includes(error?.code) || error?.message === 'REQUEST_TIMEOUT';
      if (!retryableNetworkError) throw error;
    }
  }
  throw lastError || new Error('No se pudo conectar con la página.');
}

function requestPinnedAddress(url, pinned) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const transport = secure ? https : http;
    const agent = secure
      ? new https.Agent({
          keepAlive: false,
          lookup(_hostname, options, callback) {
            // Node's autoSelectFamily may request all addresses. A custom lookup
            // must return an array in that mode, even though this request pins one IP.
            if (options?.all) return callback(null, [{ address: pinned.address, family: pinned.family }]);
            callback(null, pinned.address, pinned.family);
          }
        })
      : new http.Agent({
          keepAlive: false,
          lookup(_hostname, options, callback) {
            if (options?.all) return callback(null, [{ address: pinned.address, family: pinned.family }]);
            callback(null, pinned.address, pinned.family);
          }
        });
    const request = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (secure ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      agent,
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9',
        'user-agent': 'OversharingUtils-Metadata-Scanner/1.0',
        'accept-encoding': 'identity'
      }
    }, response => {
      const certificate = secure ? makeCertificate(response.socket) : {
        status: 'not-applicable',
        secure: false,
        message: 'La página usa HTTP sin cifrar.'
      };
      const chunks = [];
      let size = 0;
      const announcedLength = Number(response.headers['content-length'] || 0);
      if (announcedLength > MAX_HTML_BYTES) {
        response.destroy();
        agent.destroy();
        return resolve({ status: response.statusCode || 0, headers: response.headers, body: '', certificate, tooLarge: true });
      }
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_HTML_BYTES) {
          response.destroy(new Error('HTML_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        agent.destroy();
        resolve({
          status: response.statusCode || 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          certificate,
          tooLarge: false
        });
      });
      response.on('error', error => {
        agent.destroy();
        if (error.message === 'HTML_TOO_LARGE') {
          resolve({ status: response.statusCode || 0, headers: response.headers, body: '', certificate, tooLarge: true });
        } else reject(error);
      });
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error('REQUEST_TIMEOUT')));
    request.on('error', error => {
      agent.destroy();
      reject(error);
    });
    request.end();
  });
}

async function fetchPublicHtml(input) {
  let url;
  try { url = new URL(input); } catch { throw new Error('Introduce una URL válida.'); }
  let certificate = null;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Solo se permiten direcciones HTTP o HTTPS.');
    if (url.username || url.password) throw new Error('La URL no puede incluir usuario ni contraseña.');
    if (url.port && !['80', '443'].includes(url.port)) throw new Error('Solo se permiten los puertos web 80 y 443.');
    const records = await resolvePublicHost(url.hostname);
    let response;
    try {
      response = await requestOnce(url, records);
    } catch (error) {
      if (url.protocol === 'https:' && /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(error.code || error.message || '')) {
        return {
          status: 0, url: url.href, metadata: null, certificateAnalysis: true,
          certificate: {
            status: 'invalid', secure: false,
            message: 'El certificado HTTPS no se pudo validar; no se descargó el HTML.',
            authorizationError: error.code || 'TLS_VALIDATION_FAILED'
          },
          fetchError: 'Se canceló la descarga porque el certificado HTTPS no es válido.'
        };
      }
      if (/REQUEST_TIMEOUT/.test(error.message || '')) throw new Error('La página tardó demasiado en responder.');
      throw new Error('No se pudo conectar con la página.');
    }
    certificate = response.certificate;
    const location = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      if (redirects === MAX_REDIRECTS) throw new Error('La página superó el máximo de redirecciones.');
      url = new URL(location, url);
      continue;
    }
    if (response.tooLarge) {
      return { status: response.status, url: url.href, metadata: null, certificateAnalysis: true, certificate, fetchError: 'El HTML supera el límite de 1,5 MB.' };
    }
    const contentType = String(response.headers['content-type'] || '').toLowerCase();
    if (response.status < 200 || response.status >= 300) {
      return { status: response.status, url: url.href, metadata: null, certificateAnalysis: true, certificate, fetchError: 'La página respondió con HTTP ' + response.status + '.' };
    }
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      return { status: response.status, url: url.href, metadata: null, certificateAnalysis: true, certificate, fetchError: 'La dirección no devolvió un documento HTML.' };
    }
    return {
      status: response.status, url: url.href, metadata: parseMetadata(response.body),
      certificateAnalysis: true, certificate
    };
  }
  throw new Error('No se pudo completar la descarga.');
}

function safeCodePoint(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : String.fromCharCode(0xfffd);
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]{1,6});/gi, (_all, code) => safeCodePoint(parseInt(code, 16)))
    .replace(/&#([0-9]{1,7});/g, (_all, code) => safeCodePoint(parseInt(code, 10)))
    .slice(0, 20_000);
}

function parseAttributes(tag) {
  const attrs = {};
  const source = tag.replace(/^<[^\s/>]+/, '').replace(/\/?>$/, '');
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = pattern.exec(source))) {
    const key = match[1].toLowerCase();
    if (!(key in attrs)) attrs[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

function textOnly(value) {
  return decodeEntities(String(value || '').replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function parseMetadata(html) {
  const metas = [];
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) metas.push(parseAttributes(match[0]));
  const first = (...keys) => {
    for (const key of keys) {
      const found = metas.find(meta => String(meta.name || meta.property || '').toLowerCase() === key);
      if (found && found.content) return found.content;
    }
    return '';
  };
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map(match => parseAttributes(match[0]));
  const canonical = links.find(link => String(link.rel || '').toLowerCase().split(/\s+/).includes('canonical'))?.href || '';
  const openGraph = [];
  const twitter = [];
  for (const meta of metas) {
    const key = String(meta.property || meta.name || '').toLowerCase();
    if (key.startsWith('og:') && meta.content) openGraph.push({ name: key, value: meta.content });
    if (key.startsWith('twitter:') && meta.content) twitter.push({ name: key, value: meta.content });
  }
  const images = [];
  for (const item of [...openGraph, ...twitter]) {
    if (item.name.endsWith(':image')) images.push({ name: item.name, src: item.value, value: item.value });
  }
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    if (images.length >= 100) break;
    const attrs = parseAttributes(match[0]);
    images.push({ name: 'alt de imagen', src: attrs.src || '', value: attrs.alt || '' });
  }
  const jsonLd = [];
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json')[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    if (jsonLd.length >= 10) break;
    jsonLd.push(match[1].trim().slice(0, 20_000));
  }
  const microdata = [];
  for (const match of html.matchAll(/<([a-z][\w:-]*)\b[^>]*\bitemprop\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi)) {
    if (microdata.length >= 100) break;
    const attrs = parseAttributes(match[0]);
    const name = attrs.itemprop;
    const value = attrs.content || attrs.href || attrs.src || attrs.value || '';
    if (name && value) microdata.push({ name, value });
  }
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  const htmlTag = html.match(/<html\b[^>]*>/i);
  return {
    title: titleMatch ? textOnly(titleMatch[1]) : '',
    description: first('description'),
    author: first('author'),
    openGraph, twitter,
    charset: first('charset') || metas.find(meta => meta.charset)?.charset || '',
    language: htmlTag ? parseAttributes(htmlTag[0]).lang || '' : '',
    viewport: first('viewport'),
    canonical: decodeEntities(canonical),
    robots: first('robots'),
    images, jsonLd, microdata
  };
}

function rateLimit(req, key, max = 12, windowMs = 60_000) {
  const now = Date.now();
  globalThis.__ovsuRateLimits ||= new Map();
  const map = globalThis.__ovsuRateLimits;
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map(value => value.trim()).filter(Boolean);
  const client = String(req.headers['x-real-ip'] || forwarded[forwarded.length - 1] || req.socket?.remoteAddress || 'unknown');
  const id = key + ':' + client;
  const current = map.get(id);
  if (!current || current.resetAt <= now) {
    map.set(id, { count: 1, resetAt: now + windowMs });
    if (map.size > 2000) for (const [entry, value] of map) if (value.resetAt <= now) map.delete(entry);
    return true;
  }
  if (current.count >= max) return false;
  current.count++;
  return true;
}

module.exports = {
  sendJson, methodNotAllowed, readBody, fetchPublicHtml, rateLimit
};
