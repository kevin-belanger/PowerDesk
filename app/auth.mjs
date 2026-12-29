import { randomBytes, scryptSync, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';

const ttl = 12 * 60 * 60;
const filename = dir => resolve(dir, 'auth.json');
const equal = (a,b) => a.length === b.length && timingSafeEqual(a,b);
export async function loadAdmin(dir) {
  const config = JSON.parse(await readFile(filename(dir), 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(config.secret) || !/^[a-f0-9]{32}$/.test(config.salt) || !/^[a-f0-9]{64}$/.test(config.hash)) throw Error('Configuration admin invalide');
  return config;
}
export async function createAdmin(dir, reset = false) {
  await mkdir(dir, { recursive:true });
  if (!reset) {
    try { await loadAdmin(dir); return null; }
    catch(e) { if(e.code !== 'ENOENT') throw e; }
  }
  const password = randomBytes(24).toString('base64url');
  const salt = randomBytes(16).toString('hex');
  const config = { salt, hash:scryptSync(password,salt,32).toString('hex'), secret:randomBytes(32).toString('hex') };
  const tmp = filename(dir)+'.'+randomBytes(8).toString('hex');
  await writeFile(tmp, JSON.stringify(config), {mode:0o600,flag:'wx'});
  await rename(tmp, filename(dir));
  return password;
}
export function verifyPassword(admin, password) {
  return typeof password === 'string' && password.length <= 256 && equal(scryptSync(password,admin.salt,32),Buffer.from(admin.hash,'hex'));
}
export function transport(req) {
  // Caddy remplace X-Forwarded-Proto; le port direct est lié à loopback.
  if (req.headers['x-forwarded-proto']==='https' || req.socket.encrypted) return 'https';
  if (!req.headers['x-forwarded-proto'] && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host||'')) return 'http';
  return null;
}
export function sameOrigin(req, required=false) {
  if (!req.headers.origin) return !required;
  const scheme=transport(req);
  return !!scheme && req.headers.origin === scheme+'://'+req.headers.host;
}
const sign = (admin, data) => createHmac('sha256',Buffer.from(admin.secret,'hex')).update(data).digest('base64url');
export function session(admin) {
  const data = (Math.floor(Date.now()/1000)+ttl)+'.'+randomBytes(18).toString('base64url');
  return data+'.'+sign(admin,data);
}
export function currentSession(admin,req) {
  if (!transport(req)) return null;
  const token = /(?:^|;\s*)powerpilot_session=([^;]+)/.exec(req.headers.cookie||'')?.[1]||'';
  if (!/^\d{10,12}\.[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [expires,nonce,signature]=token.split('.');
  if (Number(expires) <= Math.floor(Date.now()/1000) || !equal(Buffer.from(signature),Buffer.from(sign(admin,expires+'.'+nonce)))) return null;
  return {token,expires:Number(expires)};
}
export function cookie(req,token='') {
  return 'powerpilot_session='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+(token?ttl:0)+(transport(req)==='https'?'; Secure':'');
}
