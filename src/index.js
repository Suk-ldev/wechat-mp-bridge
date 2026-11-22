// 微信订阅号桥接 —— Cloudflare Worker 入口。
//
// 一个公众号同时干两件事：
//   1. 登录：用户发「登录123456」→ 走标准 OAuth2（Casdoor 用 Custom provider 对接）
//   2. 转发：其它所有消息原样转发给博客时光机 /api/wechat/mp

import { fail, ok, reqEnv, xml } from './_lib/http.js';
import { randomDigits, wechatSignature } from './_lib/crypto.js';
import { buildTextReply, field } from './_lib/xml.js';
import {
  consumeAuthCode,
  createChallenge,
  getAccessToken,
  getChallenge,
  matchChallenge,
  mintAccessToken,
} from './_lib/store.js';

// 「登录12345」「验证88877」这类才进登录；其它全部转发给时光机。
const LOGIN_RE = /^(登录|验证)\s*([0-9]{4,8})$/i;

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname.replace(/\/+$/u, '') || '/';
    switch (path) {
      case '/wechat':
        return handleWechat(request, env, ctx);
      case '/authorize':
        return handleAuthorize(request, env);
      case '/status':
        return handleStatus(request, env);
      case '/token':
        return handleToken(request, env);
      case '/userinfo':
        return handleUserinfo(request, env);
      default:
        return fail(404, 'not_found', '接口不存在');
    }
  },
};

// ---- 公众号回调：GET 验签，POST 消息（登录 vs 转发） ----

async function handleWechat(request, env, ctx) {
  const url = new URL(request.url);
  const token = reqEnv(env, 'WECHAT_MP_TOKEN');
  const signature = url.searchParams.get('signature') ?? '';
  const timestamp = url.searchParams.get('timestamp') ?? '';
  const nonce = url.searchParams.get('nonce') ?? '';

  if (request.method === 'GET') {
    const echostr = url.searchParams.get('echostr') ?? '';
    const expected = await wechatSignature([token, timestamp, nonce]);
    if (signature !== expected) return new Response('signature mismatch', { status: 403 });
    return new Response(echostr, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=UTF-8', 'cache-control': 'private, no-store' },
    });
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
  }

  const expected = await wechatSignature([token, timestamp, nonce]);
  if (signature !== expected) return new Response('signature mismatch', { status: 403 });

  const body = await request.text();
  const msgType = field(body, 'MsgType');
  const content = field(body, 'Content');
  const openid = field(body, 'FromUserName');
  const account = field(body, 'ToUserName');
  const reply = (text) => xml(buildTextReply(openid, account, text));

  // 登录类消息：命中验证码就标记 openid，否则提示无效。
  if (msgType.toLowerCase() === 'text' && LOGIN_RE.test(content)) {
    const code = content.match(LOGIN_RE)[2];
    const { matched } = await matchChallenge(env, code, openid);
    return reply(matched ? '登录成功！请返回网页继续。' : '验证码无效或已过期，请回到网页重新获取。');
  }

  // 其余消息原样转发给博客时光机。
  return forward(env, body, url, ctx);
}

// 把原始请求（同一 query 串 + 同一 body）POST 给博客 /api/wechat/mp。
// 博客用同一个公众号 Token 重新验签，所以转发是透明的。微信 5 秒超时，所以转发
// 设 4 秒超时：超时则先回空体 ack（避免微信重试），再把转发丢到 waitUntil 后台补做。
async function forward(env, body, url, ctx) {
  // 直连博客后端 Worker（Service Binding），走 Cloudflare 内网，不过 DNS/EdgeOne。
  const targetUrl = `https://origin.imsuk.cn/api/wechat/mp${url.search}`;
  const headers = { 'content-type': 'text/xml; charset=UTF-8' };
  const originAuth = env?.ORIGIN_AUTH_TOKEN;
  if (originAuth) headers['X-Origin-Auth'] = originAuth;

  const doFetch = () =>
    env?.BLOG
      ? env.BLOG.fetch(new Request(targetUrl, { method: 'POST', headers, body }))
      : fetch(targetUrl, { method: 'POST', headers, body });

  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const resp = await (env?.BLOG
      ? env.BLOG.fetch(new Request(targetUrl, { method: 'POST', headers, body, signal: controller.signal }))
      : fetch(targetUrl, { method: 'POST', headers, body, signal: controller.signal }));
    clearTimeout(timer);
    const text = await resp.text();
    return xml(text, resp.status);
  } catch (error) {
    clearTimeout(timer);
    // 超时也要让博客收到这条消息：丢到后台补发（博客按 MsgId 去重，不会重复处理）
    if (ctx) {
      ctx.waitUntil(doFetch().catch(() => undefined));
    }
    return xml('');
  }
}

// ---- OAuth2 /authorize：二维码 + 验证码 + 轮询 ----

async function handleAuthorize(request, env) {
  const url = new URL(request.url);
  const responseType = url.searchParams.get('response_type') ?? '';
  const clientId = url.searchParams.get('client_id') ?? '';
  const redirectUri = url.searchParams.get('redirect_uri') ?? '';
  const state = url.searchParams.get('state') ?? '';

  if (responseType !== 'code') return errorPage('response_type 必须是 code');
  if (clientId !== reqEnv(env, 'OAUTH_CLIENT_ID')) return errorPage('client_id 不匹配');
  if (redirectUri !== reqEnv(env, 'OAUTH_REDIRECT_URI')) return errorPage('redirect_uri 不匹配');

  const code = randomDigits(6);
  await createChallenge(env, code, state, redirectUri, clientId);

  const qrUrl = env?.WECHAT_MP_QR_URL || '';
  return new Response(page(code, qrUrl, redirectUri, state), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=UTF-8', 'cache-control': 'no-store' },
  });
}

// ---- OAuth2 /status：轮询验证码是否命中。wait=1 时长轮询，服务端挂着等命中即返回 ----

async function handleStatus(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code') ?? '';
  if (!/^[0-9]{4,8}$/.test(code)) return fail(400, 'bad_code', 'code 非法');
  const wait = url.searchParams.get('wait') === '1';

  // 立即查一次
  let challenge = await getChallenge(env, code);
  if (!challenge) return ok({ status: 'expired' });
  if (challenge.openid !== '' && challenge.auth_code !== '') {
    return ok({ status: 'success', code: challenge.auth_code });
  }
  if (!wait) return ok({ status: 'pending' });

  // 长轮询：最多挂 20 秒，每 1 秒查一次，命中立刻返回
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(1000);
    challenge = await getChallenge(env, code);
    if (!challenge) return ok({ status: 'expired' });
    if (challenge.openid !== '' && challenge.auth_code !== '') {
      return ok({ status: 'success', code: challenge.auth_code });
    }
  }
  return ok({ status: 'pending' });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- OAuth2 /token：授权码换 access_token ----

async function handleToken(request, env) {
  const form = new URLSearchParams(await request.text());
  if (form.get('grant_type') !== 'authorization_code') {
    return fail(400, 'bad_grant', 'grant_type 必须是 authorization_code');
  }

  let clientId = form.get('client_id') ?? '';
  let clientSecret = form.get('client_secret') ?? '';
  const basic = basicAuth(request);
  if (!clientId && basic) {
    clientId = basic.id;
    clientSecret = basic.secret;
  }

  if (clientId !== reqEnv(env, 'OAUTH_CLIENT_ID') || clientSecret !== reqEnv(env, 'OAUTH_CLIENT_SECRET')) {
    return fail(401, 'bad_client', 'client 凭据不匹配');
  }

  const authCode = form.get('code') ?? '';
  if (!authCode) return fail(400, 'bad_code', '缺少 code');

  const openid = await consumeAuthCode(env, authCode);
  if (!openid) return fail(400, 'bad_code', 'code 无效或已过期');

  const accessToken = await mintAccessToken(env, openid);
  return ok({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600 });
}

// ---- OAuth2 /userinfo：Bearer token 换用户 ----

async function handleUserinfo(request, env) {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+([A-Za-z0-9]+)$/.exec(header);
  if (!match) return fail(401, 'unauthorized', '缺少 Bearer token');

  const openid = await getAccessToken(env, match[1]);
  if (!openid) return fail(401, 'unauthorized', 'token 无效或已过期');

  return ok({
    id: openid,
    username: 'wx_' + openid,
    displayName: '微信用户',
  });
}

function basicAuth(request) {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/.exec(header);
  if (!match) return null;
  try {
    const decoded = atob(match[1]);
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return { id: decoded.slice(0, idx), secret: decoded.slice(idx + 1) };
  } catch {
    return null;
  }
}

function page(code, qrUrl, redirectUri, state) {
  const qr = qrUrl ? `<img class="qr" src="${qrUrl}" alt="公众号二维码" />` : '';
  const safeState = JSON.stringify(state);
  const safeRedirect = JSON.stringify(redirectUri);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>微信订阅号登录</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         background: #f5f6f7; color: #1f2329; }
  .card { background: #fff; color: #1f2329; border-radius: 14px; padding: 28px 26px;
          width: min(92vw, 360px); text-align: center; box-shadow: 0 8px 30px rgba(0,0,0,.08); }
  .qr { width: 220px; height: 220px; object-fit: contain; margin: 6px auto 14px; }
  .code { font-size: 34px; font-weight: 700; letter-spacing: .3em; margin: 14px 0 4px;
          font-variant-numeric: tabular-nums; }
  .hint { font-size: 13px; color: #6b7280; margin: 8px 0 2px; }
  .status { font-size: 13px; margin-top: 14px; min-height: 18px; color: #6b7280; }
  .status.err { color: #d93025; }
</style>
</head>
<body>
  <div class="card">
    <h1 style="font-size:18px;margin:0 0 4px">微信订阅号登录</h1>
    ${qr}
    <div class="hint">关注公众号后，在对话框发送</div>
    <div class="code">登录${code}</div>
    <div class="hint">发送成功后本页面将自动跳转</div>
    <div class="status" id="status">等待发送…</div>
  </div>
<script>
const code = ${JSON.stringify(code)};
const state = ${safeState};
const redirectUri = ${safeRedirect};
const statusEl = document.getElementById('status');
let finished = false;

function setStatus(text, err) {
  statusEl.textContent = text;
  statusEl.className = err ? 'status err' : 'status';
}

function redirectWith(authCode) {
  const target = new URL(redirectUri, location.origin);
  target.searchParams.set('code', authCode);
  if (state) target.searchParams.set('state', state);
  location.href = target.toString();
}

// 长轮询：服务端挂着等命中，命中立刻返回，不依赖浏览器后台标签页的定时器。
let polling = false;
async function loop() {
  if (finished || polling) return;
  polling = true;
  try {
    while (!finished) {
      let res;
      try {
        res = await fetch('/status?code=' + encodeURIComponent(code) + '&wait=1').then((r) => r.json());
      } catch (e) {
        setStatus('网络异常，重试中…');
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (res.ok && res.status === 'success' && res.code) {
        finished = true;
        setStatus('登录成功，正在跳转…');
        redirectWith(res.code);
        break;
      }
      if (res.status === 'expired') {
        finished = true;
        setStatus('验证码已过期，请关闭页面重新登录', true);
        break;
      }
      setStatus('等待发送…');
    }
  } finally {
    polling = false;
  }
}
loop();
document.addEventListener('visibilitychange', () => { if (!document.hidden) loop(); });
window.addEventListener('focus', loop);
</script>
</body>
</html>`;
}

function errorPage(message) {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>登录失败</title><p>${message}</p>`,
    { status: 400, headers: { 'content-type': 'text/html; charset=UTF-8' } },
  );
}
