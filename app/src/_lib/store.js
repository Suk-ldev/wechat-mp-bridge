// 所有键都有 TTL，独立于博客缓存。验证码不覆盖；发码和换码分别用 Redis 原子操作。
import { randomInt } from 'node:crypto';
import { randomToken } from './crypto.js';

const PREFIX = 'wechat-bridge:v1:';
const CHALLENGE_SECONDS = 600;
const AUTH_SECONDS = 300;
export const TOKEN_SECONDS = 3600;
export const key = (type, id) => PREFIX + type + ':' + id;

export async function createChallenge(env) {
  const proof = randomToken();
  for (let i = 0; i < 12; i++) {
    const code = String(randomInt(1000000)).padStart(6, '0');
    const reserved = await env.redis.set(key('ch', code), JSON.stringify({ proof }),
      { NX: true, EX: CHALLENGE_SECONDS });
    if (reserved === 'OK') return { code, proof };
  }
  throw Error('No challenge available');
}

export async function getChallenge(env, code, proof) {
  if (!/^[a-f0-9]{48}$/.test(proof)) return null;
  const raw = await env.redis.get(key('ch', code));
  if (!raw) return null;
  const entry = JSON.parse(raw);
  if (entry.proof !== proof) return null;
  return { code: entry.auth_code || '' };
}

// 重试同一条微信消息不得重发新授权码，也不能由第二个微信用户替换首个发送者。
const MATCH = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local item = cjson.decode(raw)
if item.openid then
  if item.openid == ARGV[1] then return 1 end
  return 2
end
if not redis.call('SET', KEYS[2], ARGV[1], 'NX', 'EX', ARGV[3]) then return 2 end
item.openid = ARGV[1]
item.auth_code = ARGV[2]
redis.call('SET', KEYS[1], cjson.encode(item), 'KEEPTTL')
return 1`;

export async function matchChallenge(env, code, openid) {
  const auth = randomToken();
  const result = await env.redis.eval(MATCH, {
    keys: [key('ch', code), key('auth', auth)],
    arguments: [openid, auth, String(AUTH_SECONDS)],
  });
  return { exists: result !== 0, matched: result === 1 };
}

const EXCHANGE = `
local openid = redis.call('GET', KEYS[1])
if not openid then return 0 end
if not redis.call('SET', KEYS[2], openid, 'NX', 'EX', ARGV[1]) then return 0 end
redis.call('DEL', KEYS[1])
return 1`;

export async function exchangeCode(env, code) {
  if (!/^[a-f0-9]{48}$/.test(code)) return null;
  const token = randomToken();
  const changed = await env.redis.eval(EXCHANGE, {
    keys: [key('auth', code), key('token', token)],
    arguments: [String(TOKEN_SECONDS)],
  });
  return changed === 1 ? token : null;
}

export function getAccessToken(env, token) {
  return /^[a-f0-9]{48}$/.test(token) ? env.redis.get(key('token', token)) : null;
}
