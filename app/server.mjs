import http from 'node:http';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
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
server.listen(port, '0.0.0.0', () => console.log('PowerDesk ' + version + ' sur le port ' + port));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
