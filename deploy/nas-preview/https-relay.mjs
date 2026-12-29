import { createServer, request } from 'node:http';
import { isIPv4 } from 'node:net';

// For a same-host TLS proxy whose existing upstream is a specific NAS address.
const { RELAY_IP: ip, RELAY_HOST: host } = process.env;
if (!isIPv4(ip) || ip === '0.0.0.0' || !host) throw new Error('Set RELAY_IP and RELAY_HOST');
const routes = /^(GET \/admin\/(accounts|agents)|POST \/admin\/(login|accounts|logout|password)|GET \/v1\/(me|agents|devices|livesync|preferences|bookmarks|plugins|reminders|skills|nightly|nightly\/schedule)|POST \/v1\/(login|turn|stop|preferences|bookmarks|plugins|reminders|skills|livesync|nightly\/schedule)|DELETE \/v1\/devices\/[0-9a-f-]{36})$/;
const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Connection', 'close');
  const reject = code => res.writeHead(code).end('{}');
  if (req.headers.host !== host) return reject(421);
  const sync = req.url.startsWith('/v1/couch/');
  const download = req.method === 'GET' && /^\/(admin(\/|\/app\.js|\/style\.css)?|install(\/(OBSB|obsb-chat|previous)\.zip)?|v1\/releases(\/[a-f0-9]{64})?)$/.test(req.url);
  const chats = req.method === 'GET' && /^\/v1\/chats(\/[0-9a-f-]{36})?$/.test(req.url);
  if (!sync && !download && !chats && !routes.test(req.method + ' ' + req.url)) return reject(404);
  const headers = {};
  // Never forward a client-supplied origin. The TLS host is pinned above.
  if (download && req.url === '/install/OBSB.zip') headers['x-obsb-install-origin'] = 'https://' + host;
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
  if (sync || download) {
    for (const key of ['accept', 'content-length', 'if-none-match', 'if-match']) {
      if (req.headers[key]) headers[key] = req.headers[key];
    }
    const remote = request({ host: '127.0.0.1', port: 14160, path: req.url,
      method: req.method, headers, agent: false }, reply => {
      for (const key of ['content-type', 'etag', 'content-disposition', 'referrer-policy', 'content-security-policy', 'x-content-type-options']) {
        if (reply.headers[key]) res.setHeader(key, reply.headers[key]);
      }
      res.writeHead(reply.statusCode);
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    res.once('close', () => remote.destroy());
    req.on('error', () => remote.destroy());
    remote.on('error', () => {
      if (!res.headersSent && !res.destroyed) reject(502);
      else res.destroy();
    });
    req.pipe(remote);
    return;
  }
  const chunks = [];
  let size = 0;
  req.on('error', () => res.destroy());
  req.on('data', chunk => {
    size += chunk.length;
    if (size > 128 * 1024) {
      if (!res.headersSent) reject(413);
    } else chunks.push(chunk);
  });
  req.on('end', () => {
    if (res.headersSent || res.destroyed) return;
    if (size && req.method !== 'POST') return reject(400);
    headers['content-length'] = size;
    const upstream = request({ host: '127.0.0.1', port: 14160, path: req.url,
      method: req.method, headers, agent: false }, reply => {
      res.writeHead(reply.statusCode);
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    res.once('close', () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent && !res.destroyed) reject(502);
    });
    upstream.end(Buffer.concat(chunks));
  });
});
server.on('connection', socket => {
  // Ignore all forwarding headers. Only accept connections from the NAS itself.
  if (socket.remoteAddress !== ip && socket.remoteAddress !== '127.0.0.1') socket.destroy();
});
server.listen(14096, ip);
