import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { createAdmin } from '../app/auth.mjs';
import { createRequire } from 'node:module';
const require=createRequire(new URL('../app/package.json',import.meta.url));
const {WebSocket}=require('ws');

test('interface, API système et persistance après redémarrage', async () => {
  const data = await mkdtemp(join(tmpdir(), 'powerpilot-'));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  let child, cookie='';
  const password=await createAdmin(data);
  const request=(url,opts={})=>fetch(url,{...opts,headers:{...opts.headers,Cookie:cookie}});
  async function launch() {
    child = spawn(process.execPath, ['app/server.mjs'], { env: { ...process.env, PORT:String(port), DATA_DIR:data }, stdio: ['ignore','pipe','pipe'] });
    await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(new Error('Démarrage expiré')),5000);
      child.stdout.once('data',()=>{clearTimeout(timeout);resolve()});
      child.once('exit',code=>{clearTimeout(timeout);reject(new Error('Sortie '+code))});
      child.once('error',err=>{clearTimeout(timeout);reject(err)});
    });
  }
  async function stop() { if(child && child.exitCode===null){const ended=once(child,'exit');child.kill();await ended;} }
  try {
    await launch();
    const loginPage=await (await fetch(base)).text();
    assert.match(loginPage, /Mot de passe administrateur/);
    assert.match(loginPage, /PowerPilot AI/);
    const icon=await fetch(base+'/assets/brand.png');
    assert.equal(icon.status,200);
    assert.equal(icon.headers.get('content-type'),'image/png');
    assert.equal(Buffer.from(await icon.arrayBuffer()).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal((await fetch(base+'/api/system')).status,401);
    assert.equal((await fetch(base+'/api/environments')).status,401);
    assert.equal((await fetch(base+'/assets/xterm.js')).status,401);
    const login=await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})});
    assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
    assert.match(login.headers.get('set-cookie'),/^powerpilot_session=/);
    assert.match(login.headers.get('set-cookie'),/HttpOnly; SameSite=Strict/);
    const desktop=await (await request(base)).text();
    assert.match(desktop,/Environnements Linux/);
    assert.match(desktop,/PowerPilot AI/);
    assert.match(desktop,/id="updateActivity"/);
    assert.doesNotMatch(desktop,/PowerDesk/);
    assert.equal((await request(base+'/assets/xterm.js')).status,200);
    assert.equal((await request(base+'/api/environments',{method:'POST',headers:{'content-type':'application/json',Origin:'https://evil.invalid'},body:JSON.stringify({name:'test',image:'ubuntu:24.04'})})).status,403);
    assert.equal((await request(base+'/api/environments',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'test',image:'untrusted:latest'})})).status,400);
    const ws=new WebSocket(base.replace('http','ws')+'/api/terminal/'+'a'.repeat(64),{origin:base});
    await new Promise((resolve,reject)=>{ws.on('unexpected-response',(_,res)=>{assert.equal(res.statusCode,403);res.resume();ws.terminate();resolve();});ws.on('error',reject);});
    assert.equal((await (await request(base+'/api/health')).json()).status,'ok');
    const sys = await (await request(base+'/api/system')).json();
    assert.equal(sys.version,(await readFile('app/VERSION','utf8')).trim());
    const offline=await (await request(base+'/api/update')).json();
    assert.equal(offline.state,'offline');assert.equal(offline.updatedAt,null);
    assert.equal((await request(base+'/api/update',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'check'})})).status,503);
    const stamp=Math.floor(Date.now()/1000);
    await writeFile(join(data,'update','status'),['current','a'.repeat(40),'a'.repeat(40),sys.version,'À jour',stamp].join('\n')+'\n');
    const update=await (await request(base+'/api/update')).json();
    assert.equal(update.online,true);assert.equal(update.updatedAt,stamp*1000);
    assert.equal((await (await request(base+'/api/note')).json()).text,'');
    const put=await request(base+'/api/note',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Données persistantes'})});
    assert.equal(put.status,200);
    const invalid=await request(base+'/api/note',{method:'PUT',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(invalid.status,400);
    assert.equal((await request(base+'/unknown')).status,404);
    await stop();await launch();
    assert.equal((await (await request(base+'/api/note')).json()).text,'Données persistantes');
    assert.equal((await request(base+'/api/logout',{method:'POST'})).status,200);
    assert.equal((await request(base+'/api/system')).status,401);
  } finally { await stop();await rm(data,{recursive:true,force:true}); }
});
