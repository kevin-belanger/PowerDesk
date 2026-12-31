import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,cp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import net from 'node:net';
import {once} from 'node:events';
import {createAdmin} from '../app/auth.mjs';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn, ms=25000)=>{
  const started=Date.now();
  while(Date.now()-started<ms){try{const value=await fn();if(value)return value}catch{}await sleep(200)}
  throw Error('Délai de validation dépassé');
};
const git=(dir,...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
let cookie='';
const request=(url,opts={})=>fetch(url,{...opts,headers:{...opts.headers,Cookie:cookie}});
const json=async url=>{const r=await request(url);assert.equal(r.status,200);return r.json()};
const post=async(url,body)=>request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
test('mise à jour native Git réelle, dépendances, persistance, déploiement et restauration', {timeout:90000}, async()=>{
  const root=await mkdtemp(join(tmpdir(),'powerpilot-updater-test-'));
  const source=join(root,'publish'), work=join(root,'installed'), remote=join(root,'remote.git'), data=join(work,'data');
  const logs=[];const children=[];
  const launch=(cmd,args,env,cwd)=>{const child=spawn(cmd,args,{env:{...process.env,...env},cwd,stdio:['ignore','pipe','pipe'],detached:true});children.push(child);child.stdout.on('data',b=>logs.push(b.toString()));child.stderr.on('data',b=>logs.push(b.toString()));return child};
  try{
    await mkdir(source);git(root,'init','--bare',remote);git(source,'init','-b','main');
    git(source,'config','user.email','test@example.test');git(source,'config','user.name','Test');
    await cp(resolve('app'),join(source,'app'),{recursive:true,filter:src=>!src.split('/').includes('node_modules')});await cp(resolve('runtime'),join(source,'runtime'),{recursive:true});
    await writeFile(join(source,'app/VERSION'),'0.0.10\n');
    await writeFile(join(source,'runtime/native-setup.sh'),'#!/bin/sh\necho setup >> data/setup.log\n');
    await writeFile(join(source,'.gitignore'),'data/\n');await writeFile(join(source,'compose.yaml'),'# baseline\n');
    git(source,'add','.');git(source,'commit','-m','baseline');git(source,'remote','add','origin',remote);git(source,'push','-u','origin','main');
    git(root,'clone','-b','main',remote,work);await mkdir(data);const password=await createAdmin(data);
    const probe=net.createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
    const base='http://127.0.0.1:'+port;
    launch('sh',['runtime/runner.sh'],{DATA_DIR:data,PORT:String(port),POWERPILOT_APP_DIR:join(work,'app'),POWERPILOT_DEPS_DIR:resolve('app')},work);
    launch('sh',[resolve('runtime/updater.sh')],{POWERPILOT_REPO:work,POWERPILOT_STATE:join(data,'update'),POWERPILOT_TEST_LOCAL_ORIGIN:'1',POWERPILOT_CHECK_INTERVAL:'120',POWERPILOT_HEALTH_TIMEOUT:'7'},work);
    await until(async()=>{const r=await post(base+'/api/login',{password});if(!r.ok)return false;cookie=r.headers.get('set-cookie').split(';')[0];return true});
    await until(async()=>{const d=await json(base+'/api/update');return d.online&&d.state==='current'});
    const note=await request(base+'/api/note',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({text:'À conserver'})});assert.equal(note.status,200);
    await writeFile(join(source,'app/VERSION'),'0.0.11\n');git(source,'add','.');git(source,'commit','-m','application change');git(source,'push');
    assert.equal((await post(base+'/api/update',{action:'check'})).status,202);
    const available=await until(async()=>{const d=await json(base+'/api/update');return d.state==='available'&&d});
    assert.equal(available.availableVersion,'0.0.11');assert.equal((await post(base+'/api/update',{action:'apply',commit:available.latest})).status,202);
    await until(async()=>{const d=await json(base+'/api/update');return d.version==='0.0.11'&&d.state==='current'});
    assert.equal((await json(base+'/api/note')).text,'À conserver');
    const before=git(work,'rev-parse','HEAD');
    await writeFile(join(source,'app/server.mjs'),'not valid javascript !!!\n');await writeFile(join(source,'app/VERSION'),'0.0.12\n');git(source,'add','.');git(source,'commit','-m','broken update');git(source,'push');
    assert.equal((await post(base+'/api/update',{action:'check'})).status,202);
    const broken=await until(async()=>{const d=await json(base+'/api/update');return d.state==='available'&&d});
    assert.equal((await post(base+'/api/update',{action:'apply',commit:broken.latest})).status,202);
    await until(async()=>{const d=await json(base+'/api/update');return d.version==='0.0.11'&&d.state==='error'&&d.message.includes('restaurée')},30000);
    assert.equal(git(work,'rev-parse','HEAD'),before);assert.equal((await json(base+'/api/note')).text,'À conserver');
    // Remplace le commit volontairement défectueux par une nouvelle révision saine, puis change le déploiement.
    await cp(join(work,'app/server.mjs'),join(source,'app/server.mjs'));await writeFile(join(source,'compose.yaml'),'# new runtime\n');git(source,'add','.');git(source,'commit','-m','runtime change');git(source,'push');
    assert.equal((await post(base+'/api/update',{action:'check'})).status,202);
    const deployable=await until(async()=>{const d=await json(base+'/api/update');return d.state==='available'&&d});
    assert.equal((await post(base+'/api/update',{action:'apply',commit:deployable.latest})).status,202);
    await until(async()=>{const d=await json(base+'/api/update');return d.state==='current'&&d.version==='0.0.12'});
    assert.notEqual(git(work,'rev-parse','HEAD'),before);
    assert.ok((await readFile(join(data,'setup.log'),'utf8')).split('setup').length>=4);
  }catch(err){console.error(logs.join(''));throw err}
  finally{
    for(const child of children){if(child.exitCode===null){try{process.kill(-child.pid,'SIGTERM')}catch{}}}
    await sleep(300);
    for(const child of children){try{process.kill(-child.pid,'SIGKILL')}catch{}}
    await rm(root,{recursive:true,force:true});
  }
});
