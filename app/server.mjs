import http from 'node:http';
import { readFile, mkdir, writeFile, rename, link, unlink } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadAdmin, verifyPassword, session, currentSession, cookie, sameOrigin, transport } from './auth.mjs';
import { createEnvironments } from './environments.mjs';
import { createSshManager } from './ssh.mjs';
import { createSharedFiles, createSharedMounts } from './shared.mjs';
import { createAiAccounts } from './ai-accounts.mjs';
import { createClaudeAccounts } from './claude-accounts.mjs';
import { createCodexAccounts } from './codex-accounts.mjs';
import { createAgents } from './agents.mjs';
import { createConnectors } from './connectors.mjs';
import { createHostSwap } from './host-swap.mjs';
import {createTranscription} from './transcription.mjs';
import { pipeline } from 'node:stream/promises';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(process.env.DATA_DIR || resolve(here, '../data'));
const version = (await readFile(resolve(here, 'VERSION'), 'utf8')).trim();
const port = Number(process.env.PORT || 8080);
const startTime = Date.now();
await mkdir(dataDir, { recursive: true });
const admin = await loadAdmin(dataDir);
const deps = resolve(process.env.POWERPILOT_DEPS_DIR || here);
const require = createRequire(resolve(deps,'package.json'));
const Docker = require('dockerode');
const { WebSocketServer, WebSocket } = require('ws');
const shared = await createSharedFiles(dataDir,process.env.POWERPILOT_HOST_DIR);
const docker = new Docker(process.env.POWERPILOT_TEST_DOCKER_PORT ? {host:'127.0.0.1',port:Number(process.env.POWERPILOT_TEST_DOCKER_PORT),protocol:'http'} : {socketPath:'/var/run/docker.sock'});
const environments=createEnvironments(docker,{sharedPath:shared.hostPath,dataDir});
const ssh = await createSshManager(dataDir,require('ssh2'),{hostAddress:process.env.POWERPILOT_HOST_SSH_HOST||'host.docker.internal'});
const hostSwap=createHostSwap(ssh);
const sharedMounts=await createSharedMounts(dataDir,ssh,{port:Number(process.env.POWERPILOT_SHARE_PORT||2222),scriptsDir:here});
const ai=await createAiAccounts(dataDir);
const claude=createClaudeAccounts(environments,ssh);
const codex=createCodexAccounts(environments,ssh,{version});
const connectors=await createConnectors(dataDir,{docker,hostDir:process.env.POWERPILOT_HOST_DIR||resolve(here,'..'),version});
const agents=await createAgents(dataDir,{docker,environments,ssh,version,connectors,maxConcurrent:Math.max(2,Math.min(12,Number.parseInt(process.env.POWERPILOT_MAX_CONCURRENT,10)||4)),sharedPath:shared.hostPath,hostDir:process.env.POWERPILOT_HOST_DIR||resolve(here,'..')});
const transcription=await createTranscription(dataDir,{docker,hostDir:process.env.POWERPILOT_HOST_DIR||resolve(here,'..'),WebSocket});
const wss = new WebSocketServer({noServer:true,maxPayload:65536,perMessageDeflate:false});
const revoked = new Map();
const sessions = req => {
  const own=currentSession(admin,req);
  for(const [token,expires] of revoked) if(expires<=Date.now()/1000)revoked.delete(token);
  return own&&!revoked.has(own.token)?own:null;
};
let loginAttempts=[], keyExportAttempts=[];
const notePath = resolve(dataDir, 'note.json');
const updateDir = resolve(dataDir, 'update');
await mkdir(updateDir, { recursive: true });
const requestPath = resolve(updateDir, 'request');
const revision = process.env.POWERPILOT_REVISION || 'standalone';
const updateBusy = new Set(['checking', 'applying', 'rollback']);

async function getUpdate() {
  const result = { state: 'offline', version, current: '', latest: '', availableVersion: '', message: 'Service de mise à jour indisponible.', online: false, pending: false, updatedAt: null };
  try {
    const raw = await readFile(resolve(updateDir, 'status'), 'utf8');
    const [state, current, latest, availableVersion, message, stamp] = raw.trimEnd().split('\n');
    const heartbeat = await readFile(resolve(updateDir, 'heartbeat'), 'utf8').catch(() => '0');
    const now = Date.now() / 1000;
    const updatedAt = Number(stamp)>0 && Number.isFinite(Number(stamp)) ? Number(stamp)*1000 : null;
    const online = now - Math.max(Number(heartbeat) || 0, Number(stamp) || 0) < 95;
    if (!online) return {...result,updatedAt};
    const pending = await readFile(requestPath, 'utf8').then(() => true, () => false);
    if (state === 'current' && availableVersion && availableVersion !== version) {
      return { state: 'manual', current, latest, availableVersion, version, online, pending, updatedAt, message: 'Le code local est à jour, mais le serveur utilise une ancienne version. Lance sh powerpilot restart.' };
    }
    return { state, current, latest, availableVersion, message, version, online, pending, updatedAt };
  } catch { return result; }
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

async function readAgentFile(req){
  const parts=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>8*1024*1024)throw Object.assign(Error('Taille maximale : 8 Mio.'),{status:413});parts.push(chunk);}
  return Buffer.concat(parts);
}
const assets = {
  '/assets/xterm.js': ['@xterm/xterm/lib/xterm.js','application/javascript'],
  '/assets/xterm.css': ['@xterm/xterm/css/xterm.css','text/css'],
  '/assets/addon-fit.js': ['@xterm/addon-fit/lib/addon-fit.js','application/javascript']
};
async function html(res,file) {
  const content=await readFile(resolve(here,'public',file));
  res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
  res.end(content);
}
async function sharedHostInfo(){
  const alias=await readFile(resolve(dataDir,'host-share.json'),'utf8').then(JSON.parse).catch(()=>null);
  return {hostPath:shared.hostPath,hostAlias:alias?.target===shared.hostPath?alias.state:null};
}
const server = http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/api/health') return json(res, 200, { status: 'ok', version });
    if(req.method==='POST'&&path==='/internal/agent-mcp'){
      const result=await agents.mcp(req.headers.authorization,await readJson(req));
      if(result===null){res.writeHead(204);return res.end();}
      return json(res,200,result);
    }
    if (!transport(req)) return json(res,403,{error:'HTTPS ou tunnel SSH requis'});
    if(req.method==='GET'&&path==='/auth/connectors/google/callback'){
      const origin=transport(req)+'://'+req.headers.host;
      const ok=await connectors.callback(new URL(req.url,'http://localhost').searchParams,origin+path);
      res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'"});
      return res.end('<!doctype html><html lang="fr"><meta charset="utf-8"><title>PowerPilot AI</title><h1>'+(ok?'Connexion Google terminée':'Connexion Google non terminée')+'</h1><p>Retourne dans PowerPilot AI et actualise les connecteurs. Vérifie l’URL de retour, les services activés, le client OAuth et les permissions accordées, notamment le niveau d’accès Google Drive choisi.</p></html>');
    }
    if(req.method==='GET'&&path==='/auth/callback'){
      if(req.headers['x-forwarded-proto']||!/^127\.0\.0\.1:\d+$/.test(req.headers.host||''))return json(res,403,{error:'Retour OAuth local uniquement'});
      const ok=await ai.callback(new URL(req.url,'http://localhost').searchParams,req.headers.host);
      res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'"});
      return res.end('<!doctype html><html lang="fr"><meta charset="utf-8"><title>PowerPilot AI</title><h1>'+ (ok?'Connexion terminée':'Connexion non terminée')+'</h1><p>Ferme cet onglet et retourne dans PowerPilot AI.</p></html>');
    }
    if(req.method==='GET'&&path==='/assets/brand.png'){
      res.writeHead(200,{...headers,'Content-Type':'image/png'});return res.end(await readFile(resolve(here,'public/brand.png')));
    }
    if (req.method === 'POST' && path === '/api/login') {
      if(!sameOrigin(req)||!req.headers['content-type']?.startsWith('application/json'))return json(res,403,{error:'Requête refusée'});
      const now=Date.now();
      loginAttempts=loginAttempts.filter(t=>now-t<60000);
      if(loginAttempts.length>=10)return json(res,429,{error:'Trop de tentatives. Réessaie dans une minute.'});
      loginAttempts.push(now);
      const body=await readJson(req);
      if(!verifyPassword(admin,body?.password))return json(res,401,{error:'Mot de passe incorrect'});
      loginAttempts=[];
      res.setHeader('Set-Cookie',cookie(req,session(admin)));
      return json(res,200,{ok:true});
    }
    const own=sessions(req);
    if (req.method==='GET'&&(path==='/'||path==='/index.html')) return html(res,own?'index.html':'login.html');
    if(!own)return json(res,401,{error:'Authentification requise'});
    if(!['GET','HEAD'].includes(req.method)&&!sameOrigin(req))return json(res,403,{error:'Origine non autorisée'});
    if(req.method==='POST'&&path==='/api/logout') {
      revoked.set(own.token,own.expires);
      ai.cancelOwner(own.token);
      codex.cancelOwner(own.token);
      agents.cancelOwner(own.token);connectors.cancelOwner(own.token);
      for(const ws of wss.clients)if(ws.sessionToken===own.token)ws.terminate();
      res.setHeader('Set-Cookie',cookie(req));
      return json(res,200,{ok:true});
    }
    if(req.method==='GET'&&['/assets/environments.js','/assets/host-swap.js','/assets/ssh.js','/assets/shared.js','/assets/mounts.js','/assets/ai.js','/assets/codex.js','/assets/agents.js','/assets/connectors.js','/assets/agent-chat.js','/assets/chat-render.js','/assets/marked.js','/assets/desktop.js','/assets/system.js','/assets/desktop.css','/assets/workbench.js','/assets/workbench.css','/assets/resources.js','/assets/transcription.js','/assets/transcription-worklet.js'].includes(path)){
      res.writeHead(200,{...headers,'Content-Type':path.endsWith('.css')?'text/css; charset=utf-8':'application/javascript'});return res.end(await readFile(resolve(here,'public',path.split('/').at(-1))));
    }
    if(req.method==='GET'&&Object.hasOwn(assets,path)){
      const [file,type]=assets[path];
      res.writeHead(200,{...headers,'Content-Type':type});return res.end(await readFile(resolve(deps,'node_modules',file)));
    }
    const query=new URL(req.url,'http://localhost').searchParams;
    if(path.startsWith('/api/transcription')){
      if(path==='/api/transcription'&&req.method==='GET')return json(res,200,await transcription.get());
      if(req.method==='POST'){
        if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
        const body=await readJson(req);
        if(path==='/api/transcription')return json(res,200,await transcription.save(body));
        if(path==='/api/transcription/prepare')return json(res,200,await transcription.prepare(body.model));
        if(path==='/api/transcription/remove-model')return json(res,200,await transcription.remove(body.model));
      }
      return json(res,404,{error:'Action transcription introuvable'});
    }
    if(path.startsWith('/api/connectors')){
      if(req.method==='POST'&&!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
      if(path==='/api/connectors'&&req.method==='GET')return json(res,200,connectors.list().map(c=>({...c,...agents.resourceMetadata('connector',c.id)})));
      if(path==='/api/connectors'&&req.method==='POST')return json(res,201,await connectors.create(await readJson(req)));
      const action=/^\/api\/connectors\/([a-f0-9-]{36})\/(edit|remove|test|connect|disconnect|catalog|repositories)$/.exec(path);
      if(action&&action[2]==='repositories'&&req.method==='GET')return json(res,200,await connectors.repositories(action[1],Number(query.get('page')||1)));
      if(action&&action[2]==='catalog'&&req.method==='GET')return json(res,200,await connectors.catalog(action[1]));
      if(action&&req.method==='POST'&&action[2]!=='catalog'){
        const [,id,operation]=action,body=await readJson(req);
        if(operation==='connect')return json(res,200,connectors.begin(id,own.token,transport(req)+'://'+req.headers.host+'/auth/connectors/google/callback'));
        const result=await connectors[operation](id,body);
        if(operation==='remove')await agents.forgetResource('connector',id);
        return json(res,200,result);
      }
      return json(res,404,{error:'Action connecteur introuvable'});
    }
    if(path.startsWith('/api/agents/')){
      if(req.method==='POST'&&!path.endsWith('/upload')&&!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
      if(path==='/api/agents/resources'&&req.method==='GET')return json(res,200,await agents.resources());
      if(path==='/api/agents/resources/host'&&req.method==='GET')return json(res,200,await agents.hostResources(query.get('id')||'local'));
      const description=/^\/api\/agents\/resources\/([a-z0-9-]{1,100})\/description$/.exec(path);
      if(description&&req.method==='POST')return json(res,200,await agents.describeResource(description[1],await readJson(req)));
      if(path==='/api/agents/accounts'&&req.method==='GET')return json(res,200,await agents.listAccounts());
      if(path==='/api/agents/accounts'&&req.method==='POST')return json(res,201,await agents.createAccount(await readJson(req)));
      if(path==='/api/agents/conversations'&&req.method==='GET')return json(res,200,agents.listConversations(query.get('q')||''));
      if(path==='/api/agents/conversations'&&req.method==='POST')return json(res,201,await agents.createConversation(await readJson(req)));
      if(path==='/api/agents/projects'&&req.method==='GET')return json(res,200,agents.listProjects());
      if(path==='/api/agents/projects'&&req.method==='POST')return json(res,201,await agents.createProject(await readJson(req)));
      if(path==='/api/agents/tasks'&&req.method==='GET')return json(res,200,agents.listTasks());
      if(path==='/api/agents/tasks'&&req.method==='POST')return json(res,201,await agents.createTask(await readJson(req)));
      if(path==='/api/agents/runs'&&req.method==='GET')return json(res,200,agents.listRuns());
      if(path==='/api/agents/runs'&&req.method==='POST')return json(res,202,await agents.launchAgent(await readJson(req),own.token));
      const task=/^\/api\/agents\/tasks\/([a-f0-9-]{36})\/(edit|remove)$/.exec(path);
      if(task&&req.method==='POST')return json(res,200,await (task[2]==='edit'?agents.editTask(task[1],await readJson(req)):agents.removeTask(task[1])));
      const resume=/^\/api\/agents\/runs\/([a-f0-9-]{36})\/resume$/.exec(path);
      if(resume&&req.method==='POST')return json(res,202,await agents.resumeAgent(resume[1],await readJson(req),own.token));
      const project=/^\/api\/agents\/projects\/([a-f0-9-]{36})(?:\/(edit|files|download|upload|file-action))?$/.exec(path);
      if(project){
        const [,id,action]=project;
        if(!action&&req.method==='GET')return json(res,200,agents.getProject(id));
        if(action==='edit'&&req.method==='POST')return json(res,200,await agents.editProject(id,await readJson(req)));
        if(action==='files'&&req.method==='GET')return json(res,200,await agents.projectFiles(id,'list',query.get('path')||''));
        if(action==='upload'&&req.method==='POST')return json(res,201,await agents.projectFiles(id,'put',query.get('path')||'',await readAgentFile(req)));
        if(action==='file-action'&&req.method==='POST'){const b=await readJson(req);if(!['mkdir','rename','remove-entry'].includes(b.action))return json(res,400,{error:'Action fichier invalide'});return json(res,200,await agents.projectFiles(id,b.action,b.path, b.action==='rename'?Buffer.from(String(b.name||'')):undefined));}
        if(action==='download'&&req.method==='GET'){
          const file=query.get('path')||'',result=await agents.projectFiles(id,'read',file),bytes=Buffer.from(result.data,'base64');
          res.writeHead(200,{...headers,'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.split('/').at(-1)).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16)),'Content-Length':bytes.length});return res.end(bytes);
        }
      }
      const login=/^\/api\/agents\/login\/([a-f0-9-]{36})(\/cancel)?$/.exec(path);
      if(login&&req.method==='GET'&&!login[2])return json(res,200,agents.poll(login[1],own.token));
      if(login&&req.method==='POST'&&login[2])return json(res,200,await agents.cancelLogin(login[1],own.token));
      const accountAction=/^\/api\/agents\/accounts\/([a-f0-9]{64})\/(prepare|status|login|logout|remove|quota|models)$/.exec(path);
      if(accountAction){
        const [,id,action]=accountAction;
        if(action==='status'&&req.method==='GET')return json(res,200,await agents.status(id,own.token));
        if(action==='quota'&&req.method==='GET')return json(res,200,await agents.quota(id));
        if(action==='models'&&req.method==='GET')return json(res,200,await agents.models(id));
        if(action==='remove'&&req.method==='POST')return json(res,200,await agents.removeAccount(id));
        if(action!=='status'&&req.method==='POST')return json(res,200,await agents[action](id,own.token));
      }
      const conversation=/^\/api\/agents\/conversations\/([a-f0-9-]{36})(?:\/(send|stop|edit|remove|branch|switch-engine|approval|files|diff|download|upload|attach-shared))?$/.exec(path);
      if(conversation){
        const [,id,action]=conversation;
        if(!action&&req.method==='GET')return json(res,200,agents.getConversation(id));
        if(action==='send'&&req.method==='POST')return json(res,202,await agents.send(id,await readJson(req),own.token));
        if(action==='approval'&&req.method==='POST')return json(res,200,agents.answerApproval(id,await readJson(req)));
        if(action==='stop'&&req.method==='POST')return json(res,200,await agents.stop(id));
        if(action==='edit'&&req.method==='POST')return json(res,200,await agents.editConversation(id,await readJson(req)));
        if(action==='remove'&&req.method==='POST')return json(res,200,await agents.removeConversation(id));
        if(action==='switch-engine'&&req.method==='POST')return json(res,200,await agents.switchEngine(id,await readJson(req)));
        if(action==='branch'&&req.method==='POST')return json(res,201,await agents.branchConversation(id,await readJson(req)));
        if(action==='files'&&req.method==='GET')return json(res,200,await agents.workspace(id,'list',query.get('path')||''));
        if(action==='diff'&&req.method==='GET')return json(res,200,await agents.workspace(id,'diff'));
        if(action==='upload'&&req.method==='POST')return json(res,201,await agents.workspace(id,'upload',query.get('name')||'',await readAgentFile(req)));
        if(action==='attach-shared'&&req.method==='POST')return json(res,201,await agents.workspace(id,'shared',(await readJson(req)).path||''));
        if(action==='download'&&req.method==='GET'){
          const file=query.get('path')||'',result=await agents.workspace(id,'read',file);
          const bytes=Buffer.from(result.data,'base64');
          res.writeHead(200,{...headers,'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.split('/').at(-1)).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16)),'Content-Length':bytes.length});return res.end(bytes);
        }
      }
      return json(res,404,{error:'Action agent introuvable'});
    }
    if(path.startsWith('/api/ai/')){
      if(req.method==='POST'&&!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
      if(path==='/api/ai/accounts'&&req.method==='GET')return json(res,200,{accounts:ai.list(),sshPort:Number(process.env.POWERPILOT_PORT||8085)});
      if(path==='/api/ai/login'&&req.method==='POST')return json(res,200,ai.begin(await readJson(req),own.token));
      const login=/^\/api\/ai\/login\/([a-f0-9-]{36})(\/cancel)?$/.exec(path);
      if(login&&req.method==='GET'&&!login[2])return json(res,200,ai.status(login[1],own.token));
      if(login&&req.method==='POST'&&login[2])return json(res,200,ai.cancel(login[1],own.token));
      const account=/^\/api\/ai\/accounts\/([a-f0-9-]{36})\/(models|rename|logout|remove|test)$/.exec(path);
      if(account){
        const [_,id,action]=account;
        if(action==='models'&&req.method==='GET')return json(res,200,await ai.models(id));
        if(action!=='models'&&req.method==='POST'){
          const body=await readJson(req);
          return json(res,200,await ai[action](id,action==='test'?body.model:body));
        }
      }
      const codexLogin=/^\/api\/ai\/codex\/login\/([a-f0-9-]{36})(\/cancel)?$/.exec(path);
      if(codexLogin&&req.method==='GET'&&!codexLogin[2])return json(res,200,codex.poll(codexLogin[1],own.token));
      if(codexLogin&&req.method==='POST'&&codexLogin[2])return json(res,200,await codex.cancel(codexLogin[1],own.token));
      const codexTarget=/^\/api\/ai\/codex\/([a-f0-9]{64}|ssh-[a-f0-9]{32})\/(status|login|logout|quota)$/.exec(path);
      if(codexTarget){
        const [_,id,action]=codexTarget;
        if(action==='status'&&req.method==='GET')return json(res,200,await codex.status(id,own.token));
        if(action==='login'&&req.method==='POST')return json(res,200,await codex.begin(id,own.token));
        if(['logout','quota'].includes(action)&&req.method==='POST')return json(res,200,await codex[action](id));
      }
      const target=/^\/api\/ai\/claude\/([a-f0-9]{64}|ssh-[a-f0-9]{32})\/(status|test|logout)$/.exec(path);
      if(target&&((target[2]==='status'&&req.method==='GET')||(target[2]!=='status'&&req.method==='POST')))return json(res,200,await claude[target[2]](target[1]));
      return json(res,404,{error:'Action IA introuvable'});
    }
    if(path==='/api/shared'&&req.method==='GET')return json(res,200,{...await shared.list(query.get('folder')||''),...await sharedHostInfo()});
    if(path==='/api/shared/download'&&req.method==='GET'){
      const file=await shared.download(query.get('path'));
      res.writeHead(200,{...headers,'Content-Type':'application/octet-stream','Content-Length':file.size,'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.name).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16))});
      await pipeline(file.stream,res);return;
    }
    if(path==='/api/shared/upload'&&req.method==='POST'){
      if(req.headers['content-type']!=='application/octet-stream')return json(res,415,{error:'Fichier binaire requis'});
      if(Number(req.headers['content-length'])>1024**3)return json(res,413,{error:'Maximum 1 Gio par fichier'});
      return json(res,201,await shared.upload(query.get('folder')||'',query.get('name'),req));
    }
    if(path==='/api/shared/action'&&req.method==='POST'){
      if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
      const body=await readJson(req);
      if(body.action==='mkdir')return json(res,201,await shared.mkdir(body.folder,body.name));
      if(body.action==='rename')return json(res,200,await shared.rename(body.path,body.name));
      if(body.action==='delete')return json(res,200,await shared.delete(body.path));
      if(['copy','move'].includes(body.action))return json(res,200,await shared.transfer(body.path,body.folder,body.action));
      return json(res,400,{error:'Action invalide'});
    }
    if(path==='/api/shared/mounts'&&req.method==='GET')return json(res,200,{...await sharedMounts.status(),...await sharedHostInfo()});
    const mountAction=/^\/api\/shared\/mounts\/(ssh-[a-f0-9]{32})\/(mount|unmount|check)$/.exec(path);
    if(mountAction&&req.method==='POST'){
      if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
      const body=await readJson(req);
      return json(res,200,await sharedMounts[mountAction[2]](mountAction[1],body));
    }
    if(path==='/api/environments/host/swap'){
      if(req.method==='GET')return json(res,200,await hostSwap.status());
      if(req.method==='POST'){
        if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
        return json(res,200,await hostSwap.apply(await readJson(req)));
      }
    }
    if(path==='/api/environments'){
      if(req.method==='GET') return json(res,200,(await environments.list()).map(e=>({...e,...agents.resourceMetadata('environment',e.id)})));
      if(req.method==='POST'){
        if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
        return json(res,201,await environments.create(await readJson(req)));
      }
    }
    const actionPath=/^\/api\/environments\/([a-f0-9]{64})\/(start|stop|delete|rename)$/.exec(path);
    if(req.method==='POST'&&actionPath){
      if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
      if(actionPath[2]==='rename')return json(res,200,await environments.rename(actionPath[1],await readJson(req)));
      const result=await environments.action(actionPath[1],actionPath[2]);
      if(actionPath[2]==='delete')await agents.forgetResource('environment',actionPath[1]);
      return json(res,200,result);
    }
    if(path==='/api/ssh-keys'&&req.method==='GET')return json(res,200,ssh.listKeys());
    if(path==='/api/remote-environments'&&req.method==='GET')return json(res,200,ssh.listRemotes().map(e=>({...e,...agents.resourceMetadata('environment',e.id)})));
    const keyAction=/^\/api\/ssh-keys\/(key-[a-f0-9]{32})\/(delete|export|rename)$/.exec(path);
    const remoteAction=/^\/api\/remote-environments\/(ssh-[a-f0-9]{32})\/delete$/.exec(path);
    const remoteRename=/^\/api\/remote-environments\/(ssh-[a-f0-9]{32}|host)\/rename$/.exec(path);
    if(req.method==='POST'&&(path==='/api/ssh-keys'||keyAction||path==='/api/remote-environments'||path==='/api/remote-environments/probe'||remoteAction||remoteRename)){
      if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'JSON requis'});
      const body=await readJson(req);
      if(path==='/api/ssh-keys')return json(res,201,await ssh.createKey(body));
      if(keyAction?.[2]==='delete')return json(res,200,await ssh.deleteKey(keyAction[1]));
      if(keyAction?.[2]==='rename')return json(res,200,await ssh.renameKey(keyAction[1],body));
      if(keyAction?.[2]==='export'){
        const now=Date.now();keyExportAttempts=keyExportAttempts.filter(t=>now-t<60000);
        if(keyExportAttempts.length>=5)return json(res,429,{error:'Trop de tentatives. Réessaie dans une minute.'});
        keyExportAttempts.push(now);
        if(!verifyPassword(admin,body?.password))return json(res,403,{error:'Mot de passe administrateur incorrect'});
        return json(res,200,ssh.exportKey(keyAction[1]));
      }
      if(path==='/api/remote-environments/probe')return json(res,200,await ssh.probe(body));
      if(path==='/api/remote-environments')return json(res,201,await ssh.createRemote(body));
      if(remoteRename)return json(res,200,await ssh.renameRemote(remoteRename[1],body));
      if(remoteAction){
        if(sharedMounts.has(remoteAction[1]))return json(res,409,{error:'Désactive d’abord le montage dans Environnements → Montages partagés.'});
        const result=await ssh.deleteRemote(remoteAction[1]);
        await agents.forgetResource('environment',remoteAction[1]);
        for(const ws of wss.clients)if(ws.environmentId===remoteAction[1])ws.terminate();
        return json(res,200,result);
      }
    }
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
    return json(res, 404, { error: 'Introuvable' });
  } catch (err) {
    console.error(err.message);
    if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : 'Erreur interne' });
    else res.end();
  }
});
server.on('upgrade',(req,socket,head)=>{
  const own=sessions(req);
  const match=/^\/api\/terminal\/([a-f0-9]{64}|ssh-[a-f0-9]{32}|ai-[a-f0-9]{64})$/.exec(req.url);
  if(!own||!sameOrigin(req,true)||(!match&&req.url!=='/api/transcription/live')){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
  if(wss.clients.size>=10){socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');return;}
  wss.handleUpgrade(req,socket,head,ws=>{
    ws.sessionToken=own.token;
    if(!match){
      const expire=setTimeout(()=>ws.close(1008,'Session expirée'),Math.max(0,own.expires*1000-Date.now()));
      ws.on('close',()=>clearTimeout(expire));transcription.connect(ws);return;
    }
    ws.environmentId=match[1];
    let terminal,closed=false;
    const expire=setTimeout(()=>ws.close(1008,'Session expirée'),Math.max(0,own.expires*1000-Date.now()));
    const cleanup=()=>{closed=true;clearTimeout(expire);if(terminal?.close)terminal.close();else terminal?.stream.destroy();};
    ws.on('close',cleanup);ws.on('error',cleanup);
    const tell=msg=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(msg));};
    ws.on('message',(raw,isBinary)=>{
      if(!terminal||isBinary)return;
      try {
        const msg=JSON.parse(raw.toString());
        if(msg.type==='input'&&typeof msg.data==='string'&&msg.data.length<=65536){
          if(!terminal.stream.write(msg.data)&&terminal.stream.writableLength>1048576)ws.close(1009,'Entrée trop rapide');
        }else if(msg.type==='resize'&&Number.isInteger(msg.cols)&&Number.isInteger(msg.rows)&&msg.cols>0&&msg.cols<=500&&msg.rows>0&&msg.rows<=300){
          terminal.exec.resize({w:msg.cols,h:msg.rows}).catch(()=>{});
        }
      }catch{}
    });
    (async()=>{
      try {
        terminal=match[1].startsWith('ai-')?await agents.terminal(match[1].slice(3)):await (match[1].startsWith('ssh-')?ssh:environments).terminal(match[1]);
        const {stream}=terminal;
        stream.on('error',()=>{tell({type:'error',message:'Connexion au terminal perdue'});ws.close();});
        if(closed){if(terminal.close)terminal.close();else stream.destroy();return;}
        const forward=data=>{
          if(ws.readyState!==WebSocket.OPEN)return;
          if(ws.bufferedAmount>1048576){stream.pause();ws.send(data,()=>{if(!closed)stream.resume();});}
          else ws.send(data);
        };
        stream.on('data',forward);stream.stderr?.on('data',forward);
        stream.on('end',()=>ws.close());
        stream.on('close',()=>ws.close());
        tell({type:'ready',username:terminal.username||'root'});
      }catch(err){console.error(err.message);tell({type:'error',message:err.status?err.message:'Impossible d’ouvrir le terminal'});ws.close();}
    })();
  });
});
server.listen(port, '0.0.0.0', async () => {
  console.log('PowerPilot AI ' + version + ' sur le port ' + port);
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
  codex.close();
  agents.close();
  const transcriptionClosing=transcription.close().catch(()=>{});
  for(const ws of wss.clients)ws.terminate();
  console.log('Arrêt du serveur Web demandé');
  const deadline = setTimeout(() => {
    console.log('Fermeture forcée des connexions HTTP restantes');
    server.closeAllConnections();
    process.exit(0);
  }, 2000);
  deadline.unref();
  server.close(async () => {
    await transcriptionClosing;
    clearTimeout(deadline);
    process.exit(0);
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
