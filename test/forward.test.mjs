import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import bridge from '../src/index.js';
import { wechatSignature } from '../src/_lib/crypto.js';

test('non-login messages use the authenticated blog frontend binding', async () => {
  const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url)));
  assert.equal(config.services.find(s => s.binding === 'BLOG').service, 'imsuk-frontend');
  assert.equal(config.d1_databases[0].database_name, 'wechat-mp-bridge');
  const token = 'test-only';
  const signature = await wechatSignature([token, '1', 'nonce']);
  const query = '?timestamp=1&nonce=nonce&signature=' + signature;
  const body = '<xml><MsgType>event</MsgType><FromUserName>visitor</FromUserName></xml>';
  const forwarded = [];
  const env = {
    WECHAT_MP_TOKEN: token, ORIGIN_AUTH_TOKEN: 'test-origin',
    BLOG: {fetch: async req => {forwarded.push(req); return new Response('<xml/>');}},
  };
  const request = new Request('https://mp.imsuk.cn/wechat' + query, {method: 'POST', body});
  const result = await bridge.fetch(request, env);
  assert.equal(await result.text(), '<xml/>');
  assert.equal(forwarded.length, 1);
  const [req] = forwarded;
  assert.equal(req.url, 'https://origin.imsuk.cn/api/wechat/mp' + query);
  assert.equal(req.headers.get('X-Origin-Auth'), 'test-origin');
  assert.equal(req.method, 'POST');
  assert.equal(await req.text(), body);
});
