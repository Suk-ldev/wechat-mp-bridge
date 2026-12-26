import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import bridge from '../app/src/index.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

async function loginPage(slash = '') {
  const client = 'test';
  const redirect = 'https://app.invalid/callback';
  const query = new URLSearchParams({
    response_type: 'code', client_id: client, redirect_uri: redirect, state: 'fixture',
  });
  const href = 'https://bridge.invalid/authorize' + slash + '?' + query;
  const page = await bridge.fetch(new Request('https://bridge.invalid/authorize?' + query), {
    OAUTH_CLIENT_ID: client, OAUTH_REDIRECT_URI: redirect,
    redis: {set: async () => 'OK'}, qr: 'data:image/jpeg;base64,dGVzdA==',
  });
  const html = await page.text();
  const document = new EventTarget(), window = new EventTarget();
  const elements = {};
  document.getElementById = id => elements[id] ??= new EventTarget();
  const calls = [], jumps = [], timers = new Map();
  let seq = 0;
  const context = {
    URL, document, window, AbortController,
    location: {origin:'https://bridge.invalid', get href() { return href; }, set href(url) { jumps.push(url); }},
    fetch(url, options) {
      return new Promise((resolve, reject) => {
        calls.push({url, headers:options.headers, signal:options.signal, reject, respond(data, status = 200) {
          resolve(Response.json(data, {status}));
        }});
      });
    },
    setTimeout(fn, ms) { timers.set(++seq, {fn, ms}); return seq; },
    clearTimeout(key) { timers.delete(key); },
  };
  vm.runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], context);
  const tick = ms => {
    const entry = [...timers].find(([, item]) => item.ms === ms);
    assert.ok(entry, 'missing timer ' + ms);
    timers.delete(entry[0]);
    entry[1].fn();
  };
  return {
    calls, jumps, tick, window, elements, timers,
    visibility(hidden) { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); },
  };
}

test('returning from WeChat starts one immediate check even if the old request is stuck', async () => {
  const p = await loginPage();
  assert.match(p.calls[0].url, /&wait=1$/);
  p.visibility(true);
  assert.ok(p.calls[0].signal.aborted);
  p.visibility(false);
  p.window.dispatchEvent(new Event('focus'));
  p.window.dispatchEvent(new Event('online'));
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[1].url, p.calls[0].url.replace('&wait=1', ''));
  p.calls[1].respond({ok:true, status:'success', code:'fixture'});
  await flush();
  p.calls[0].respond({ok:true, status:'success', code:'obsolete'});
  await flush();
  p.window.dispatchEvent(new Event('focus'));
  assert.deepEqual(p.jumps, ['https://app.invalid/callback?code=fixture&state=fixture']);
  assert.ok(p.elements.checkBtn.hidden);
  assert.equal(p.timers.size, 0);
});

test('a restored page and manual refresh ignore late failures and stop on expiration', async () => {
  const p = await loginPage();
  p.window.dispatchEvent(new Event('pagehide'));
  p.window.dispatchEvent(Object.assign(new Event('pageshow'), {persisted:true}));
  p.calls[1].respond({ok:true, status:'pending'});
  await flush();
  p.tick(0);
  assert.match(p.calls[2].url, /&wait=1$/);
  p.elements.checkBtn.dispatchEvent(new Event('click'));
  assert.ok(p.calls[2].signal.aborted);
  p.calls[2].reject(new Error('offline'));
  p.calls[3].respond({ok:true, status:'expired'});
  await flush();
  assert.match(p.elements.status.textContent, /已过期/);
  p.window.dispatchEvent(new Event('online'));
  assert.equal(p.calls.length, 4);
  assert.equal(p.timers.size, 0);
  assert.equal(p.jumps.length, 0);
});

test('timeout or HTTP error gives feedback and retries without a duplicate loop', async () => {
  const p = await loginPage();
  p.tick(10000);
  assert.ok(p.calls[0].signal.aborted);
  p.calls[0].reject(new Error('aborted'));
  await flush();
  p.tick(1000);
  assert.doesNotMatch(p.calls[1].url, /wait=1/);
  p.calls[1].respond({ok:false}, 503);
  await flush();
  assert.match(p.elements.status.textContent, /重试/);
  p.window.dispatchEvent(new Event('focus'));
  assert.equal(p.timers.size, 1);
  p.calls[2].respond({ok:true, status:'success', code:'fixture'});
  await flush();
  assert.equal(p.jumps.length, 1);
  assert.equal(p.timers.size, 0);
});

test('polling follows the public route and keeps the private proof out of URLs', async () => {
  for (const slash of ['', '/']) {
    const page = await loginPage(slash);
    assert.equal(page.calls.length, 1);
    const { url, headers } = page.calls[0];
    assert.equal(new URL(url).pathname, '/status');
    assert.match(headers['X-MP-Flow'], /^[0-9a-f]{48}$/);
    assert.equal(url.includes(headers['X-MP-Flow']), false);
  }
});
