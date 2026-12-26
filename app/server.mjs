import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createClient } from '@redis/client';
import bridge from './src/index.js';
import { blogBinding } from './binding.mjs';

const ORIGIN = 'https://mp.imsuk.cn';
const cfg = JSON.parse(readFileSync('/private/settings.json', 'utf8'));
for (const k of ['OAUTH_CLIENT_ID','OAUTH_CLIENT_SECRET','OAUTH_REDIRECT_URI','WECHAT_MP_TOKEN',
  'ORIGIN_AUTH_TOKEN','REDIS_HOST','REDIS_PASSWORD']) if (!cfg[k]) throw Error('Incomplete settings');
if (new URL(cfg.OAUTH_REDIRECT_URI).protocol !== 'https:') throw Error('Expected TLS callback');
const image = readFileSync('/files/subscribe.img');
if (image.length < 500 || image.length > 1024 * 1024 || image.readUInt16BE() !== 0xffd8)
  throw Error('Missing subscription image');

const redis = createClient({
  socket: { host: cfg.REDIS_HOST, port: Number(cfg.REDIS_PORT || 6379), connectTimeout: 2000,
    reconnectStrategy: n => Math.min(500 * 2 ** Math.min(n, 4), 10000) },
  database: Number(cfg.REDIS_DATABASE || 0),
  username: cfg.REDIS_USERNAME || undefined, password: cfg.REDIS_PASSWORD,
  disableOfflineQueue: true, commandsQueueMaxLength: 512, commandOptions: { timeout: 1300 },
});
redis.on('error', () => {});
void redis.connect().catch(() => {});
const env = {
  WECHAT_MP_TOKEN: cfg.WECHAT_MP_TOKEN, OAUTH_CLIENT_ID: cfg.OAUTH_CLIENT_ID,
  OAUTH_REDIRECT_URI: cfg.OAUTH_REDIRECT_URI, OAUTH_CLIENT_SECRET: cfg.OAUTH_CLIENT_SECRET,
  qr: 'data:image/jpeg;base64,' + image.toString('base64'),
  redis, blog: blogBinding(cfg.ORIGIN_AUTH_TOKEN),
};

const security = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};
const server = createServer({ requestTimeout: 12000, headersTimeout: 9000, maxHeaderSize: 16384 },
  async (req, res) => {
    const fail = (status, text) => {
      if (!res.headersSent) res.writeHead(status, { ...security, 'content-type': 'text/plain; charset=utf-8' });
      res.end(text);
    };
    try {
      const path = req.url.split('?', 1)[0];
      if (!/^\/(?:wechat|authorize|status|token|userinfo)\/?$/.test(path))
        return fail(404, 'Not found');
      if (!['GET', 'POST'].includes(req.method)) return fail(405, 'Method not allowed');
      const url = new URL(req.url, ORIGIN);
      const headers = new Headers();
      for (const name of ['authorization', 'content-type', 'x-mp-flow']) {
        if (req.headers[name]) headers.set(name, req.headers[name]);
      }
      const limit = url.pathname.startsWith('/wechat') ? 256 * 1024 : 16 * 1024;
      if (Number(req.headers['content-length']) > limit) return fail(413, 'Too large');
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) return fail(413, 'Too large');
        chunks.push(chunk);
      }
      const abort = new AbortController();
      res.once('close', () => abort.abort());
      const response = await bridge.fetch(new Request(url, {
        method: req.method, headers, signal: abort.signal,
        body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      }), env);
      const payload = Buffer.from(await response.arrayBuffer());
      if (!res.destroyed) res.writeHead(response.status, { ...Object.fromEntries(response.headers), ...security }).end(payload);
    } catch {
      fail(503, 'Temporarily unavailable');
    }
  });
server.maxConnections = 512;
server.listen(8080, '0.0.0.0');

// Loopback inside the container only. No health or introspection URL on 8080.
const health = createServer(async (_, res) => {
  const ok = redis.isReady && await redis.ping().catch(() => null) === 'PONG';
  res.writeHead(ok ? 200 : 503).end(ok ? 'ok' : 'not ready');
});
health.listen(8081, '127.0.0.1');
process.on('SIGTERM', () => {
  health.close();
  server.close(() => { if (redis.isOpen) redis.destroy(); });
  setTimeout(() => process.exit(0), 10000).unref();
});
