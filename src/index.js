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
// 登录码：带「登录/验证」前缀一定当登录；纯数字只有当它命中一个进行中的挑战码才算登录，
// 否则放行转发（可能是搜文章或时光机内容）。
const LOGIN_RE = /^(登录|验证)?\s*([0-9]{4,8})$/i;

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

  // 登录类消息：带前缀一定当登录；纯数字只有命中进行中的挑战码才算登录，否则转发（搜文章等）。
  if (msgType.toLowerCase() === 'text') {
    const m = content.match(LOGIN_RE);
    if (m) {
      const code = m[2];
      const prefixed = !!m[1];
      const hasChallenge = !!(await getChallenge(env, code));
      if (prefixed || hasChallenge) {
        const { matched } = await matchChallenge(env, code, openid);
        return reply(matched ? '登录成功！请返回网页继续。' : '验证码无效或已过期，请回到网页重新获取。');
      }
      // 纯数字且没有对应挑战码 → 落回转发（搜文章 / 时光机）
    }
  }

  // 其余消息原样转发给博客时光机。
  return forward(env, body, url, ctx);
}

// 把原始请求（同一 query 串 + 同一 body）POST 给博客 /api/wechat/mp。
// 博客用同一个公众号 Token 重新验签，所以转发是透明的。微信 5 秒超时，所以转发
// 设 4 秒超时：超时则先回空体 ack（避免微信重试），再把转发丢到 waitUntil 后台补做。
async function forward(env, body, url, ctx) {
  // 绑定博客前端 Worker，由它校验回源身份并转发到 NAS。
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

  // 二维码内联成 data URI：页面不依赖外链，一次请求全到手。
  const qr = await getQrDataUri(env?.WECHAT_MP_QR_URL || '');
  return new Response(page(code, qr, redirectUri, state), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=UTF-8', 'cache-control': 'no-store' },
  });
}

// 抓取二维码转 base64 data URI；用 Cloudflare 边缘缓存（7 天）加速后续请求。
async function getQrDataUri(qrUrl) {
  if (!qrUrl) return '';
  try {
    const resp = await fetch(qrUrl, { cf: { cacheTtl: 604800, cacheEverything: true } });
    if (!resp.ok) return '';
    const mime = resp.headers.get('content-type') || 'image/jpeg';
    const buf = new Uint8Array(await resp.arrayBuffer());
    return `data:${mime};base64,${bytesToBase64(buf)}`;
  } catch {
    return '';
  }
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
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

  // 每秒检查一次。缩短单次等待，给移动网络断开后的浏览器重连留出余量。
  const deadline = Date.now() + 6000;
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

function page(code, qr, redirectUri, state) {
  const qrBlock = qr
    ? `<img class="qr" src="${qr}" alt="公众号二维码" />`
    : `<div class="qr qr-empty">暂无二维码</div>`;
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
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
         font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
         background: #f5f6f7; color: #1f2329; }
  .card { background: #fff; color: #1f2329; border-radius: 16px; padding: 28px 24px 20px;
          width: min(92vw, 380px); text-align: center; box-shadow: 0 10px 40px rgba(0,0,0,.08); }
  .title { font-size: 20px; font-weight: 700; margin: 0 0 2px; }
  .sub { font-size: 13px; color: #6b7280; margin: 0 0 16px; }
  .qr { width: 200px; height: 200px; object-fit: contain; margin: 0 auto 8px;
        border-radius: 10px; background: #fff; }
  .qr-empty { display: grid; place-items: center; background: #f3f4f6; color: #9ca3af; font-size: 13px; }
  .step { font-size: 13px; color: #6b7280; margin: 0 0 12px; }
  .code-row { display: flex; align-items: center; justify-content: center; gap: 12px; margin: 10px 0 6px; }
  .code { font-size: 42px; font-weight: 800; letter-spacing: .1em; line-height: 1;
          font-variant-numeric: tabular-nums; }
  .copy { border: 1px solid #d1d5db; background: transparent; color: inherit; border-radius: 8px;
          padding: 7px 14px; font-size: 13px; cursor: pointer; transition: transform .12s; }
  .copy:active { transform: scale(.95); }
  .send-hint { font-size: 15px; margin: 4px 0 2px; }
  .send-hint b { color: #0a7d44; font-weight: 700; }
  .note { font-size: 12px; color: #9ca3af; margin: 0 0 16px; }
  .status { font-size: 14px; min-height: 20px; color: #6b7280; }
  .status.err { color: #d93025; }
  .status.ok { color: #0a7d44; }
  .check { margin-top: 10px; padding: 8px 12px; border: none; background: none;
           color: inherit; font-size: 14px; text-decoration: underline; cursor: pointer; }
  .check:disabled { opacity: .55; cursor: wait; }

  @media (prefers-color-scheme: dark) {
    body { background: #111318; color: #e6e8ee; }
    .card { background: #1b1e26; color: #e6e8ee; box-shadow: 0 10px 40px rgba(0,0,0,.5); }
    .sub, .step, .status { color: #9ca3af; }
    .send-hint b { color: #3ddc84; }
    .note { color: #6b7280; }
    .copy { border-color: #3a3f4b; }
    .qr, .qr-empty { background: #fff; }
  }
</style>
</head>
<body>
  <div class="card">
    <h1 class="title">微信订阅号登录</h1>
    <p class="sub">用公众号验证身份，无需密码</p>
    ${qrBlock}
    <p class="step">① 微信扫码关注公众号</p>
    <p class="step">② 在公众号对话框发送验证码</p>
    <div class="code-row">
      <span class="code">${code}</span>
      <button class="copy" id="copyBtn" type="button">复制</button>
    </div>
    <p class="send-hint">发送 <b>登录${code}</b></p>
    <p class="note">直接发数字 ${code} 也可以</p>
    <div class="status" id="status" role="status">等待发送…</div>
    <button type="button" class="check" id="checkBtn">已发送，立即检查</button>
  </div>
<script>
const code = ${JSON.stringify(code)};
const state = ${safeState};
const redirectUri = ${safeRedirect};
const statusEl = document.getElementById('status');
const copyBtn = document.getElementById('copyBtn');
let finished = false;

function setStatus(text, err) {
  statusEl.textContent = text;
  statusEl.className = err ? 'status err' : (finished ? 'status ok' : 'status');
}

copyBtn.addEventListener('click', async () => {
  const text = '登录' + code;
  const done = () => { copyBtn.textContent = '已复制'; setTimeout(() => { copyBtn.textContent = '复制'; }, 1500); };
  try {
    await navigator.clipboard.writeText(text);
    done();
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
      done();
    } catch {
      setStatus('复制失败，请手动输入', true);
    }
  }
});

function redirectWith(authCode) {
  const target = new URL(redirectUri, location.origin);
  target.searchParams.set('code', authCode);
  if (state) target.searchParams.set('state', state);
  location.href = target.toString();
}

// 切到微信后浏览器可能冻结原来的请求。回来时重新查一次当前状态，
// 只让最新请求更新页面，即使旧请求不响应 abort 也不会重复跳转。
const checkBtn = document.getElementById('checkBtn');
let current = null;
let retryTimer;

function pause() {
  clearTimeout(retryTimer);
  if (current) {
    clearTimeout(current.timer);
    current.controller.abort();
    current = null;
  }
  checkBtn.disabled = false;
}

async function check(immediate) {
  if (finished || document.hidden || current) return;
  const req = { controller: new AbortController(), immediate };
  current = req;
  checkBtn.disabled = immediate;
  if (immediate) setStatus('正在确认登录…');
  req.timer = setTimeout(() => req.controller.abort(), immediate ? 5000 : 10000);
  try {
    const response = await fetch('/status?code=' + encodeURIComponent(code) + (immediate ? '' : '&wait=1'), {
      signal: req.controller.signal, cache: 'no-store',
    });
    if (!response.ok) throw new Error('status');
    const data = await response.json();
    if (current !== req) return;
    if (!data.ok) throw new Error('status');
    if (data.status === 'success' && data.code) {
      finished = true;
      checkBtn.hidden = true;
      setStatus('登录成功，正在跳转…');
      redirectWith(data.code);
    } else if (data.status === 'expired') {
      finished = true;
      checkBtn.hidden = true;
      setStatus('验证码已过期，请关闭页面重新登录', true);
    } else if (data.status === 'pending') {
      setStatus('等待发送…');
      retryTimer = setTimeout(() => check(false), 0);
    } else {
      throw new Error('status');
    }
  } catch {
    if (current !== req || finished) return;
    setStatus('暂时无法确认，正在重试…', true);
    retryTimer = setTimeout(() => check(true), 1000);
  } finally {
    clearTimeout(req.timer);
    if (current === req) {
      current = null;
      checkBtn.disabled = false;
    }
  }
}

function refreshStatus() {
  if (finished || document.hidden || current?.immediate) return;
  pause();
  check(true);
}

document.addEventListener('visibilitychange', () => document.hidden ? pause() : refreshStatus());
window.addEventListener('pagehide', pause);
window.addEventListener('pageshow', event => { if (event.persisted) refreshStatus(); });
window.addEventListener('focus', refreshStatus);
window.addEventListener('online', refreshStatus);
checkBtn.addEventListener('click', refreshStatus);
check(false);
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
