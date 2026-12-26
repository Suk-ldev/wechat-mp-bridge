// Local smoke check. Only synthetic IDs; never print callback URLs, keys,
// identifiers, OAuth payloads or live search text. Never follow redirects.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { wechatSignature } from '../app/src/_lib/crypto.js';
import { key } from '../app/src/_lib/store.js';

const require = createRequire(new URL('../app/package.json', import.meta.url));
const { createClient } = require('@redis/client');
const config = JSON.parse(readFileSync(new URL('../private/settings.json', import.meta.url)));
const redis = createClient({
  socket:{host:'127.0.0.1',port:Number(config.REDIS_PORT || 6379),connectTimeout:2000,reconnectStrategy:false},
  database:Number(config.REDIS_DATABASE || 0),username:config.REDIS_USERNAME || undefined,password:config.REDIS_PASSWORD,
  disableOfflineQueue:true,commandOptions:{timeout:1500},
});
redis.on('error',()=>{});
const read = (path,options={}) => fetch('http://127.0.0.1:18787' + path, {
  ...options, redirect:'error', signal:AbortSignal.timeout(9000),
});
const visitor = 'local_fixture_' + randomUUID().replaceAll('-','').slice(0,20);
const invoke = async (path, text) => {
  const timestamp = String(Math.floor(Date.now()/1000)), nonce = randomUUID().replaceAll('-','');
  const signature = await wechatSignature([config.WECHAT_MP_TOKEN,timestamp,nonce]);
  const params = new URLSearchParams({signature,nonce,timestamp});
  if (!text) {
    params.set('echostr','probe');
    return read(path+'?'+params);
  }
  const body = '<xml><ToUserName><![CDATA[gh_fixture]]></ToUserName><FromUserName><![CDATA[' + visitor +
    ']]></FromUserName><CreateTime>'+timestamp+'</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[' +
    text + ']]></Content></xml>';
  return read(path+'?'+params,{method:'POST',headers:{'Content-Type':'text/xml; charset=UTF-8'},body});
};
let stage='begin', ownCode, ownAuth, ownToken, proof;
function pass(ok,label) {
  if (!ok) throw Error('Failed: ' + label);
  console.log('ok:',label);
}
// Only inspect our synthetic login. No global key scan or stored user data.
async function expiry(kind, id, limit) {
  const seconds = await redis.ttl(key(kind, id));
  pass(seconds > 0 && seconds <= limit, kind + ' has a bounded lifetime');
  return seconds;
}
try {
  stage='Redis connection'; await redis.connect();
  stage='endpoint isolation';
  pass((await read('/healthz')).status===404, 'health is private');
  pass((await read('/wechat-bridge/authorize')).status===404, 'no proxy alias');
  pass((await read('/wechat')).status===403, 'unsigned callback refused');
  pass((await (await invoke('/wechat')).text())==='probe','callback verification');
  stage='authorize';
  const params=new URLSearchParams({response_type:'code',client_id:config.OAUTH_CLIENT_ID,
    redirect_uri:config.OAUTH_REDIRECT_URI,state:'fixture'});
  const page=await read('/authorize?'+params);
  const html=await page.text();
  pass(page.ok && page.headers.get('cache-control')?.includes('no-store'), 'private authorization page');
  pass(html.includes(readFileSync(new URL('../files/subscribe.img',import.meta.url)).toString('base64')),
    'embedded QR matches local bytes');
  ownCode=html.match(/const code = "(\d{6})";/)?.[1];
  proof=html.match(/const proof = "([0-9a-f]{48})";/)?.[1];
  pass(!!ownCode && !!proof, 'fresh isolated challenge');
  const originalTtl = await expiry('ch', ownCode, 600);
  stage='status';
  const status=async (headers={},extra='')=>(await read('/status?code='+ownCode+extra,{headers})).json();
  const headers={'X-MP-Flow':proof};
  pass((await status()).status==='expired','status requires page proof');
  pass((await status(headers)).status==='pending','new login pending');
  const waiting=status(headers,'&wait=1');
  const trial=await invoke('/wechat','登录'+ownCode);
  pass(trial.ok && (await trial.text()).includes('登录成功'), 'signed login callback');
  const result=await waiting;
  ownAuth=result.code;
  pass(result.status==='success' && !!ownAuth,'long poll completed');
  await expiry('auth', ownAuth, 300);
  await invoke('/wechat',ownCode);
  await expiry('ch', ownCode, originalTtl);
  pass((await status(headers)).code===ownAuth,'duplicate callback is idempotent');
  stage='token';
  const redeem=()=>read('/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'authorization_code',code:ownAuth,client_id:config.OAUTH_CLIENT_ID,
      client_secret:config.OAUTH_CLIENT_SECRET,redirect_uri:config.OAUTH_REDIRECT_URI})});
  const twins=await Promise.all([redeem(),redeem()]);
  pass(twins.filter(r=>r.status===200).length===1 && twins.some(r=>r.status===400),'single atomic token exchange');
  ownToken=(await twins.find(r=>r.ok).json()).access_token;
  pass(await redis.exists(key('auth',ownAuth)) === 0, 'redeemed authorization code removed');
  await expiry('token', ownToken, 3600);
  const me=await (await read('/userinfo',{headers:{Authorization:'Bearer '+ownToken}})).json();
  pass(me.ok && me.id===visitor && me.username==='wx_'+visitor && me.displayName==='微信用户','unchanged identity mapping');
  stage='visitor search';
  const started=Date.now();
  const answer=await invoke('/wechat','博客');
  const text=await answer.text();
  const ok=answer.ok && text.includes('篇相关的文章') && /https:\/\/imsuk\.cn\/archives\/\d+\//.test(text);
  console.log('search ms',Date.now()-started,'http',answer.status,'fallback',text.includes('暂时无法响应'),
    'no_matches',text.includes('没有找到相关'),'xml',text.startsWith('<xml>'));
  pass(ok,'visitor text returns article links');
  const numeric=await (await invoke('/wechat','20991231')).text();
  pass(numeric.includes('篇相关的文章') || numeric.includes('没有找到相关'),'unmatched digits reach blog search');
} catch {
  console.error('Smoke check failed at',stage); process.exitCode=1;
} finally {
  if (redis.isReady && ownCode && proof) {
    try {
      const own=JSON.parse(await redis.get(key('ch',ownCode)) || '{}');
      if (own.proof===proof) {
        await redis.del(key('ch',ownCode));
        if (ownAuth && await redis.get(key('auth',ownAuth))===visitor) await redis.del(key('auth',ownAuth));
        if (ownToken && await redis.get(key('token',ownToken))===visitor) await redis.del(key('token',ownToken));
        console.log('fixture cleanup complete');
      }
    } catch { console.error('Fixture cleanup deferred to TTL'); process.exitCode=1; }
  }
  if (redis.isOpen) redis.destroy();
}
