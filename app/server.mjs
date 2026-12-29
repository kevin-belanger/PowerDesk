import http from 'node:http';
import { readFile, mkdir, writeFile, rename, link, unlink } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(process.env.DATA_DIR || resolve(here, '../data'));
const version = (await readFile(resolve(here, 'VERSION'), 'utf8')).trim();
const port = Number(process.env.PORT || 8080);
const startTime = Date.now();
await mkdir(dataDir, { recursive: true });
const notePath = resolve(dataDir, 'note.json');
const updateDir = resolve(dataDir, 'update');
await mkdir(updateDir, { recursive: true });
const requestPath = resolve(updateDir, 'request');
const revision = process.env.POWERDESK_REVISION || 'standalone';
const updateBusy = new Set(['checking', 'applying', 'rollback']);

async function getUpdate() {
  const result = { state: 'offline', version, current: '', latest: '', availableVersion: '', message: 'Service de mise à jour indisponible.', online: false, pending: false };
  try {
    const raw = await readFile(resolve(updateDir, 'status'), 'utf8');
    const [state, current, latest, availableVersion, message, stamp] = raw.trimEnd().split('\n');
    const heartbeat = await readFile(resolve(updateDir, 'heartbeat'), 'utf8').catch(() => '0');
    const now = Date.now() / 1000;
    const online = now - Math.max(Number(heartbeat) || 0, Number(stamp) || 0) < 95;
    if (!online) return result;
    const pending = await readFile(requestPath, 'utf8').then(() => true, () => false);
    if (state === 'current' && availableVersion && availableVersion !== version) {
      return { state: 'manual', current, latest, availableVersion, version, online, pending, message: 'Le code local est à jour, mais le serveur utilise une ancienne version. Lance sh powerdesk restart.' };
    }
    return { state, current, latest, availableVersion, message, version, online, pending };
  } catch { return result; }
}

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}
async function requestUpdate(req, res) {
  if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'JSON requis' });
  if (!sameOrigin(req)) return json(res, 403, { error: 'Origine non autorisée' });
  const body = await readJson(req);
  if (!['check', 'apply'].includes(body?.action)) return json(res, 400, { error: 'Action invalide' });
  const status = await getUpdate();
  if (!status.online) return json(res, 503, { error: 'Service de mise à jour indisponible' });
  if (status.pending || updateBusy.has(status.state)) return json(res, 409, { error: 'Une opération est déjà en cours' });
  if (body.action === 'apply' && (status.state !== 'available' || !/^[a-f0-9]{40}$/.test(body.commit || '') || body.commit !== status.latest)) {
    return json(res, 409, { error: 'La version proposée a changé. Vérifie à nouveau.' });
  }
  const temp = resolve(updateDir, 'request.' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, body.action + ' ' + (body.action === 'apply' ? body.commit : '') + '\n', { mode: 0o644 });
    await link(temp, requestPath);
  } catch (err) {
    if (err.code === 'EEXIST') return json(res, 409, { error: 'Une opération est déjà en cours' });
    throw err;
  } finally { await unlink(temp).catch(() => {}); }
  return json(res, 202, { accepted: true });
}

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};
const json = (res, status, body) => {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};
async function getNote() {
  try { return JSON.parse(await readFile(notePath, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return { text: '', savedAt: null }; throw err; }
}
async function readJson(req) {
  let size = 0; const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 96_000) throw Object.assign(new Error('Requête trop volumineuse'), { status: 413 });
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw Object.assign(new Error('JSON invalide'), { status: 400 }); }
}

const server = http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/api/health') return json(res, 200, { status: 'ok', version });
    if (req.method === 'GET' && path === '/api/system') return json(res, 200, {
      version, runtime: process.version, platform: process.platform, arch: process.arch,
      uptime: Math.floor((Date.now() - startTime) / 1000),
      memoryMiB: Math.round(process.memoryUsage().rss / 1048576),
      host: os.hostname(), startedAt: new Date(startTime).toISOString()
    });
    if (req.method === 'GET' && path === '/api/update') return json(res, 200, await getUpdate());
    if (req.method === 'POST' && path === '/api/update') return await requestUpdate(req, res);
    if (req.method === 'GET' && path === '/api/note') return json(res, 200, await getNote());
    if (req.method === 'PUT' && path === '/api/note') {
      // Seuls les clients JSON de même origine sont pris en charge.
      if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'JSON requis' });
      const origin = req.headers.origin;
      if (origin) {
        let same = false;
        try { same = new URL(origin).host === req.headers.host; } catch {}
        if (!same) return json(res, 403, { error: 'Origine non autorisée' });
      }
      const body = await readJson(req);
      if (typeof body?.text !== 'string' || body.text.length > 20_000) return json(res, 400, { error: 'Texte invalide (maximum 20 000 caractères)' });
      const data = { text: body.text, savedAt: new Date().toISOString() };
      const tmp = notePath + '.' + randomUUID() + '.tmp';
      await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
      await rename(tmp, notePath);
      return json(res, 200, data);
    }
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = await readFile(resolve(here, 'public/index.html'));
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
      return res.end(html);
    }
    return json(res, 404, { error: 'Introuvable' });
  } catch (err) {
    console.error(err.message);
    if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : 'Erreur interne' });
    else res.end();
  }
});
server.listen(port, '0.0.0.0', async () => {
  console.log('PowerDesk ' + version + ' sur le port ' + port);
  // Le service updater vérifie ce marqueur après un véritable démarrage du serveur.
  if (revision !== 'standalone') {
    const tmp = resolve(updateDir, 'active.' + randomUUID());
    try {
      await writeFile(tmp, revision + '\n');
      await rename(tmp, resolve(updateDir, 'active'));
    } catch (err) { console.error('Marqueur de démarrage : ' + err.message); }
  }
});
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('Arrêt du serveur Web demandé');
  const deadline = setTimeout(() => {
    console.log('Fermeture forcée des connexions HTTP restantes');
    server.closeAllConnections();
    process.exit(0);
  }, 2000);
  deadline.unref();
  server.close(() => {
    clearTimeout(deadline);
    process.exit(0);
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
