import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import bridge from '../app/src/index.js';
import { wechatSignature } from '../app/src/_lib/crypto.js';
import { blogBinding } from '../app/binding.mjs';

const token = 'test-only';
async function message(text = 'example') {
  const signature = await wechatSignature([token,'1','nonce']);
  const query = '?timestamp=1&nonce=nonce&signature=' + signature;
  const body = '<xml><ToUserName><![CDATA[account]]></ToUserName><MsgType>text</MsgType>' +
    '<FromUserName>synthetic</FromUserName><Content><![CDATA[' + text + ']]></Content></xml>';
  const request = new Request('https://mp.imsuk.cn/wechat' + query, {method: 'POST', body});
  return { query, body, request };
}

test('non-login text is relayed once through the direct authenticated blog binding', async t => {
  const calls = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    calls.push({ host:req.headers.host, token:req.headers['x-origin-auth'], path:req.url,
      method:req.method, body:Buffer.concat(chunks).toString('utf8') });
    res.end('<xml>fixture</xml>');
  });
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { query,body,request }=await message('博客');
  const env={WECHAT_MP_TOKEN: token, blog: blogBinding('test-origin', '127.0.0.1',server.address().port)};
  const result=await bridge.fetch(request,env);
  assert.equal(await result.text(),'<xml>fixture</xml>');
  assert.deepEqual(calls,[{ host:'origin.imsuk.cn',token:'test-origin',method:'POST',path:'/api/wechat/mp'+query,body }]);
});

test('a forwarding failure returns useful XML without replay or leaking the error', async () => {
  for (const event of ['exception','empty','error']) {
    let calls=0;
    const env={WECHAT_MP_TOKEN:token, blog:async () => {
      calls++;
      if (event==='exception') throw Error('not-public');
      return event==='empty'?{status:200,text:''}:{status:502,text:'not-public'};
    }};
    const result=await bridge.fetch((await message()).request,env);
    const xml=await result.text();
    assert.match(xml,/稍后再试/);
    assert.doesNotMatch(xml,/not-public/);
    assert.equal(calls,1);
  }
});

test('prefixed invalid code is never sent to search, bare unrelated digits are',async()=>{
  let count=0;
  const env={WECHAT_MP_TOKEN:token, redis:{eval:async()=>0}, blog:async()=>{count++;return {status:200,text:'search'};}};
  assert.match(await (await bridge.fetch((await message('验证012345')).request,env)).text(),/已过期/);
  assert.equal(count,0);
  assert.equal(await (await bridge.fetch((await message('20991231')).request,env)).text(),'search');
  assert.equal(count,1);
});
