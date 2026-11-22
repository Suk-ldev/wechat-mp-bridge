// 登录态存储。D1（SQLite）强一致：webhook 写进去的「已命中」立刻就能被轮询读到，
// 没有 KV 那 60 秒的最终一致延迟。

import { randomToken } from './crypto.js';

function db(env) {
  if (!env?.DB) throw new Error('D1 未绑定：请在 wrangler.jsonc 里绑 binding 名为 DB 的数据库');
  return env.DB;
}

function now() {
  return Math.floor(Date.now() / 1000);
}

async function getJson(env, key) {
  const row = await db(env)
    .prepare('SELECT value FROM state WHERE key = ? AND exp > ?')
    .bind(key, now())
    .first();
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

async function putJson(env, key, value) {
  await db(env)
    .prepare('INSERT OR REPLACE INTO state (key, value, exp) VALUES (?, ?, ?)')
    .bind(key, JSON.stringify(value), typeof value?.exp === 'number' ? value.exp : 0)
    .run();
}

const CHALLENGE_TTL = 10 * 60; // 验证码 10 分钟
const AUTH_TTL = 5 * 60; // 授权码 5 分钟，Casdoor 换 token 用
const TOKEN_TTL = 3600; // access_token 1 小时

// ---- 验证码（challenge）：authorize 写入，webhook 填 openid + auth_code，status 轮询 ----

export function createChallenge(env, code, state, redirectUri, clientId) {
  return putJson(env, `ch_${code}`, {
    openid: '',
    state,
    redirect_uri: redirectUri,
    client_id: clientId,
    auth_code: '',
    exp: now() + CHALLENGE_TTL,
  });
}

export async function getChallenge(env, code) {
  return getJson(env, `ch_${code}`);
}

// webhook 命中：填 openid 并发放一次性授权码。返回 { matched, authCode }。
export async function matchChallenge(env, code, openid) {
  const challenge = await getJson(env, `ch_${code}`);
  if (!challenge) return { matched: false, authCode: '' };
  if (challenge.openid !== '' && challenge.openid !== openid) {
    return { matched: false, authCode: '' };
  }

  let authCode = challenge.auth_code || '';
  // 授权码在首次命中时生成一次，webhook 被重放时复用同一个，不重复发码。
  if (!authCode) {
    authCode = randomToken();
    await putJson(env, `auth_${authCode}`, { openid, exp: now() + AUTH_TTL, used: false });
  }
  await putJson(env, `ch_${code}`, { ...challenge, openid, auth_code: authCode });
  return { matched: true, authCode };
}

// ---- 授权码（auth code）：/status 拿它去换 access_token，一次性 ----

export async function consumeAuthCode(env, code) {
  const value = await getJson(env, `auth_${code}`);
  if (!value || value.used || !value.openid) return null;
  await putJson(env, `auth_${code}`, { ...value, used: true });
  return value.openid;
}

// ---- access_token：/userinfo 凭它拿 openid ----

export async function mintAccessToken(env, openid) {
  const token = randomToken();
  await putJson(env, `token_${token}`, { openid, exp: now() + TOKEN_TTL });
  return token;
}

export async function getAccessToken(env, token) {
  const value = await getJson(env, `token_${token}`);
  return value ? value.openid : null;
}
