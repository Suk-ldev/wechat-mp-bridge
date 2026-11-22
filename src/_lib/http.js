// HTTP / env 工具（Cloudflare Worker 版）。

export function json(data, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function fail(status, code, message) {
  return json({ ok: false, code, message }, { status });
}

export function ok(data = {}) {
  return json({ ok: true, ...data });
}

export function reqEnv(env, key, fallback = '') {
  const value = env?.[key];
  if (value === undefined || value === null || String(value).trim() === '') {
    if (fallback !== '') return fallback;
    throw new Error(`缺少环境变量 ${key}`);
  }
  return String(value);
}

export function xml(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/xml; charset=UTF-8',
      'cache-control': 'private, no-store',
    },
  });
}
