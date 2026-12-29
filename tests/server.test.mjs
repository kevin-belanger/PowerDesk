import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { once } from 'node:events';

test('interface, API système et persistance après redémarrage', async () => {
  const data = await mkdtemp(join(tmpdir(), 'powerdesk-'));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  let child;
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
    assert.match(await (await fetch(base)).text(), /PowerDesk/);
    assert.equal((await (await fetch(base+'/api/health')).json()).status,'ok');
    const sys = await (await fetch(base+'/api/system')).json();
    assert.equal(sys.version,(await readFile('app/VERSION','utf8')).trim());
    assert.equal((await (await fetch(base+'/api/update')).json()).state,'offline');
    assert.equal((await fetch(base+'/api/update',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'check'})})).status,503);
    assert.equal((await (await fetch(base+'/api/note')).json()).text,'');
    const put=await fetch(base+'/api/note',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Données persistantes'})});
    assert.equal(put.status,200);
    const invalid=await fetch(base+'/api/note',{method:'PUT',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(invalid.status,400);
    assert.equal((await fetch(base+'/unknown')).status,404);
    await stop();await launch();
    assert.equal((await (await fetch(base+'/api/note')).json()).text,'Données persistantes');
  } finally { await stop();await rm(data,{recursive:true,force:true}); }
});
