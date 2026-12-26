import { parseEnv } from 'node:util';
import { chmodSync, chownSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';

const read = path => readFileSync(path, 'utf8');
try {
  const local = parseEnv(read(process.argv[2]));
  const blog = Object.fromEntries(read(process.argv[3])
    .split(/\r?\n/).filter(line => /^[A-Z_]+=/.test(line))
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=')+1)]));
  const selected = {};
  for (const name of ['OAUTH_CLIENT_ID','OAUTH_CLIENT_SECRET','OAUTH_REDIRECT_URI','WECHAT_MP_TOKEN','ORIGIN_AUTH_TOKEN']) {
    if (!local[name] || (['WECHAT_MP_TOKEN','ORIGIN_AUTH_TOKEN'].includes(name) && local[name] !== blog[name])) {
      throw Error('mismatch');
    }
    selected[name] = local[name];
  }
  for (const name of ['REDIS_HOST','REDIS_PORT','REDIS_USERNAME','REDIS_PASSWORD','REDIS_DATABASE']) {
    if (blog[name]) selected[name] = blog[name];
  }
  if (!selected.REDIS_HOST || !selected.REDIS_PASSWORD) throw Error('redis');
  const file = resolve(import.meta.dirname, '../private/settings.json');
  writeFileSync(file+'.new', JSON.stringify(selected), { mode: 0o600, flag: 'wx' });
  chmodSync(file+'.new', 0o600);
  chownSync(file+'.new', 1000, 1001);
  renameSync(file+'.new', file);
  console.log('Configuration imported and verified.');
} catch {
  console.error('Missing or inconsistent configuration, no changes made.');
  process.exitCode = 1;
}
