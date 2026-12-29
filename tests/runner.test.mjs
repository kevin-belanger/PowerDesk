import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(fn, max=15000) {
  const start=Date.now();
  while(Date.now()-start<max) {
    try { const value=await fn(); if(value) return value; } catch {}
    await sleep(100);
  }
  throw Error('Délai dépassé');
}
test('le lanceur redémarre même si le serveur ignore SIGTERM',{timeout:20000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'powerpilot-runner-'));
  const data=join(root,'data'),app=join(root,'app'),state=join(data,'update');
  await mkdir(state,{recursive:true});await mkdir(app);
  await writeFile(join(app,'server.mjs'), `
    import {writeFileSync} from 'node:fs';
    process.on('SIGTERM',()=>{});
    writeFileSync(process.env.DATA_DIR+'/update/active',process.env.POWERPILOT_REVISION+':'+process.pid);
    setInterval(()=>{},1000);
  `);
  let logs='';
  const child=spawn('sh',[resolve('runtime/runner.sh')],{env:{...process.env,DATA_DIR:data,POWERPILOT_APP_DIR:app},stdio:['ignore','pipe','pipe'],detached:true});
  child.stdout.on('data',x=>logs+=x);
  child.stderr.on('data',x=>logs+=x);
  try {
    const before=await waitFor(async()=>{const s=await readFile(join(state,'active'),'utf8');return s.startsWith('initial:')&&s});
    await writeFile(join(state,'reload'),'next\n');
    const after=await waitFor(async()=>{const s=await readFile(join(state,'active'),'utf8');return s.startsWith('next:')&&s});
    assert.notEqual(before.split(':')[1],after.split(':')[1]);
    assert.match(logs,/Délai d'arrêt dépassé/);
  } finally {
    try {process.kill(-child.pid,'SIGKILL')}catch{}
    await sleep(100);
    await rm(root,{recursive:true,force:true});
  }
});
