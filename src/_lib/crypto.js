// 微信三种模式共用的 sha1 签名：sha1(sort([...parts]).join(""))。
// 明文模式传 [token, timestamp, nonce]。值都是 ASCII，PHP sort 与 JS 默认排序一致。

export async function sha1Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-1', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function wechatSignature(parts) {
  return sha1Hex([...parts].sort().join(''));
}

// 6 位数字验证码。crypto.getRandomValues 足够，登录码不要求密码学均匀。
export function randomDigits(n = 6) {
  const arr = new Uint8Array(n);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b % 10).join('');
}

// 高熵一次性 token（授权码 / access_token）。
export function randomToken(bytes = 24) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}
