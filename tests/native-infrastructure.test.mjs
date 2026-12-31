import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createAgentRuntimes} from '../app/agent-runtimes.mjs';
import {createEnvironments} from '../app/environments.mjs';
import {openDocker} from '../app/infrastructure/host.mjs';
import {createNativeWhisperRuntime} from '../app/infrastructure/whisper.mjs';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import net from 'node:net';
import {createAdmin} from '../app/auth.mjs';
const temp=async fn=>{const dir=await mkdtemp(join(tmpdir(),'pp-native-'));try{await fn(dir);}finally{await rm(dir,{recursive:true,force:true});}};
test('Socle natif sans Docker : environnements facultatifs et dossier de projet persistant',()=>temp(async dir=>{
  assert.equal(await openDocker(class {},{env:{POWERPILOT_DOCKER:'off'}}),null);
  const envs=createEnvironments(null,{dataDir:dir});assert.deepEqual(await envs.list(),[]);
  await assert.rejects(()=>envs.create({name:'Test',image:'ubuntu:24.04'}),{status:503});
  const runtime=createAgentRuntimes(null,{dataDir:dir,hostDir:dir,nativeMode:true,account:()=>({provider:'codex'})});
  const id='11111111-1111-1111-1111-111111111111';
  assert.deepEqual(await runtime.workspace(null,id,'list'),[]);
  await runtime.workspace(null,id,'put','doc.md',Buffer.from('Projet indépendant'));
  assert.equal(await readFile(join(dir,'conversations',id,'doc.md'),'utf8'),'Projet indépendant');
  assert.equal(Buffer.from((await runtime.workspace(null,id,'read','doc.md')).data,'base64').toString(),'Projet indépendant');
  await runtime.workspace(null,id,'remove');assert.deepEqual(await runtime.workspace(null,id,'list'),[]);
}));
test('Whisper.js natif : téléchargement, processus HTTP réutilisé, transcription et arrêt',()=>temp(async dir=>{
  const bin=join(dir,'whisper-server');
  await writeFile(bin,`#!/usr/bin/env node
if(process.argv.includes('--help'))process.exit(0);
const http=require('http'),port=+process.argv[process.argv.indexOf('--port')+1];
http.createServer((req,res)=>{req.resume();req.on('end',()=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({text:'Dictée native'}));});}).listen(port,'127.0.0.1');
`,{mode:0o755});
  let downloads=0;
  const runtime=createNativeWhisperRuntime(dir,{binary:bin,pollMs:25,fetcher:(url,opts)=>{
    if(url.startsWith('https://huggingface.co')){downloads++;return Promise.resolve(new Response('fake weights'));}return fetch(url,opts);
  }});
  const local={model:'tiny',threads:2},signal=new AbortController().signal;
  try{
    const url=await runtime.ensure(local);assert.equal(await runtime.ensure(local),url);
    assert.deepEqual(await runtime.installed(),['tiny']);assert.equal(downloads,1);
    assert.equal(await runtime.run({...local,signal,language:'fr',wav:Buffer.from('wav')}),'Dictée native');
    assert.equal(runtime.status().state,'ready');
  }finally{await runtime.stop();}
  assert.equal(runtime.status().state,'stopped');
}));
test('Serveur natif HTTP réel sans Docker : connexion, ressources hôte et API sans conteneur',()=>temp(async dir=>{
  const password=await createAdmin(dir),probe=net.createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(ok=>probe.close(ok));
  const child=spawn(process.execPath,['app/server.mjs'],{env:{...process.env,POWERPILOT_MODE:'native',POWERPILOT_DOCKER:'off',PORT:String(port),DATA_DIR:dir},stdio:['ignore','pipe','pipe']});
  let logs='';child.stderr.on('data',b=>logs+=b);
  try{
    await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw Error(logs);})]);
    const base='http://127.0.0.1:'+port;
    const login=await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})});assert.equal(login.status,200);
    const headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
    const h=await fetch(base+'/api/agents/resources/host',{headers}).then(r=>r.json());
    assert.equal(h.platform,process.platform);assert.equal(h.canCreateDocker,false);assert.ok(h.memoryTotalMiB>0);
    assert.deepEqual(await fetch(base+'/api/environments',{headers}).then(r=>r.json()),[]);
    assert.equal((await fetch(base+'/api/environments/host/swap',{headers})).status,404);
  }finally{if(child.exitCode===null){child.kill();await once(child,'exit');}}
}));
test('Déploiement : fichiers service Linux/macOS générés sans Docker ou reverse proxy',()=>temp(async dir=>{
  await mkdir(join(dir,'data'));
  execFileSync(process.execPath,['runtime/service-config.mjs','systemd',dir,'pilot','pilot']);
  execFileSync(process.execPath,['runtime/service-config.mjs','launchd',dir,'pilot','staff']);
  assert.match(await readFile(join(dir,'data/powerpilot.service'),'utf8'),/User=pilot[\s\S]*native-run.sh/);
  assert.match(await readFile(join(dir,'data/powerpilot.plist'),'utf8'),/<key>UserName<\/key><string>pilot<\/string>/);
}));
