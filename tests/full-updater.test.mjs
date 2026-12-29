import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,cp,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';

const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,timeout=30000){
  const end=Date.now()+timeout;
  while(Date.now()<end){try{const result=await fn();if(result)return result;}catch{}await pause(100);}
  throw Error('Délai de validation dépassé');
}
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();

test('mise à jour complète dans un job distinct : dépendances, Compose, redémarrage et restauration', {timeout:90000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'powerpilot-full-update-'));
  const publish=join(root,'publish'),installed=join(root,'installed'),remote=join(root,'remote.git'),bin=join(root,'bin');
  const state=join(installed,'data','update'),job=join(root,'job'),log=join(root,'docker.log');
  const procs=[];let logs='';
  const launch=()=>{
    const child=spawn('sh',[resolve('runtime/updater.sh')],{cwd:installed,detached:true,env:{...process.env,
      PATH:bin+':'+process.env.PATH,POWERPILOT_REPO:installed,POWERPILOT_STATE:state,POWERPILOT_FULL_UPDATE:'1',
      POWERPILOT_TEST_LOCAL_ORIGIN:'1',POWERPILOT_HEALTH_TIMEOUT:'5',POWERPILOT_CHECK_INTERVAL:'120',
      MOCK_JOB:job,MOCK_LOG:log,MOCK_ROOT:root,
    },stdio:['ignore','pipe','pipe']});
    procs.push(child);child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);return child;
  };
  const get=async()=>{
    const [status,current,latest,version,message]=(await readFile(join(state,'status'),'utf8')).trimEnd().split('\n');
    return {status,current,latest,version,message};
  };
  const request=async(action,sha='')=>writeFile(join(state,'request'),action+' '+sha+'\n');
  try{
    await mkdir(publish);await mkdir(bin);git(root,'init','--bare',remote);git(publish,'init','-b','main');
    git(publish,'config','user.email','test@example.test');git(publish,'config','user.name','Test');
    await mkdir(join(publish,'app'));await mkdir(join(publish,'runtime'));
    await cp(resolve('runtime/updater.sh'),join(publish,'runtime/updater.sh'));
    await writeFile(join(publish,'app/VERSION'),'0.0.1\n');
    await writeFile(join(publish,'app/package-lock.json'),'{"version":1}\n');
    await writeFile(join(publish,'compose.yaml'),'# initial\n');
    await writeFile(join(publish,'.gitignore'),'data/\n');
    git(publish,'add','.');git(publish,'commit','-m','initial');git(publish,'remote','add','origin',remote);git(publish,'push','-u','origin','main');
    git(root,'clone','-b','main',remote,installed);await mkdir(state,{recursive:true});
    await writeFile(join(installed,'data','keep.txt'),'À conserver');
    // Le moteur Docker n'est pas nécessaire à ce test. Le CLI simulé exécute
    // réellement le worker dans un processus indépendant ; il journalise les
    // étapes Compose et reproduit la preuve de démarrage du serveur.
    const stub=join(bin,'docker');
    await writeFile(stub,`#!/usr/bin/env node
const fs=require('fs'),cp=require('child_process'),path=require('path');
const args=process.argv.slice(2),env=process.env,repo=env.POWERPILOT_REPO,state=env.POWERPILOT_STATE;
if(args[0]==='inspect'){if(fs.existsSync(env.MOCK_JOB)){console.log('true');process.exit(0)}process.exit(1)}
if(args[0]!=='compose')process.exit(1);
const command=args.slice(args.indexOf('-f')+2);
fs.appendFileSync(env.MOCK_LOG,command.join(' ')+'\\n');
if(command[0]==='run'&&command.includes('-d')){
 if(fs.existsSync(env.MOCK_JOB))process.exit(1);
 fs.writeFileSync(env.MOCK_JOB,'running');
 const copy=path.join(env.MOCK_ROOT,'worker.sh');
 fs.copyFileSync(path.join(repo,'runtime/updater.sh'),copy);
 const child=cp.spawn('sh',['-c','sh "$1" --apply "$2"; code=$?; rm -f "$MOCK_JOB"; exit "$code"','worker',copy,command.at(-1)],{detached:true,env,stdio:'ignore'});
 fs.writeFileSync(env.MOCK_JOB+'.pid',String(child.pid));child.unref();process.exit(0);
}
if(command[0]==='config')process.exit(0);
if(command[0]==='stop'){fs.rmSync(path.join(state,'active'),{force:true});process.exit(0)}
if(command[0]==='run'){
 // Simule une installation suffisamment longue pour recréer l'updater.
 setTimeout(()=>process.exit(0),1500);return;
}
if(command[0]==='up'){
 const config=fs.readFileSync(path.join(repo,'compose.yaml'),'utf8');
 if(config.includes('# BROKEN'))process.exit(1);
 fs.copyFileSync(path.join(state,'reload'),path.join(state,'active'));process.exit(0);
}
process.exit(1);
`,{mode:0o755});
    await chmod(stub,0o755);
    let daemon=launch();
    await until(async()=>{const s=await get();return s.status==='current'&&s.version==='0.0.1'});
    // Même version avec dépendances, compose et script updater modifiés.
    await writeFile(join(publish,'app/VERSION'),'0.0.2\n');
    await writeFile(join(publish,'app/package-lock.json'),'{"version":2}\n');
    await writeFile(join(publish,'compose.yaml'),'# nouveau déploiement\n');
    await writeFile(join(publish,'runtime/updater.sh'),(await readFile(resolve('runtime/updater.sh'),'utf8'))+'\n# nouvelle révision du script\n');
    git(publish,'add','.');git(publish,'commit','-m','full update');git(publish,'push');
    await request('check');const available=await until(async()=>{const s=await get();return s.status==='available'&&s});
    assert.equal(available.version,'0.0.2');await request('apply',available.latest);
    await until(async()=>{const s=await get();return s.status==='applying'&&(await readFile(log,'utf8')).includes('powerpilot sh /runtime/setup.sh')});
    // Simule le remplacement de l'updater alors que le job applique le code.
    const ended=once(daemon,'exit');process.kill(-daemon.pid,'SIGTERM');await ended;
    daemon=launch();
    await until(async()=>{const s=await get();return s.status==='current'&&s.version==='0.0.2'});
    await until(async()=>!(await readFile(job,'utf8').then(()=>true,()=>false)));
    assert.equal(git(installed,'rev-parse','HEAD'),available.latest);
    assert.equal((await readFile(join(state,'active'),'utf8')).trim(),available.latest);
    assert.equal(await readFile(join(installed,'data','keep.txt'),'utf8'),'À conserver');
    const successLog=await readFile(log,'utf8');
    assert.match(successLog,/run -d --rm --no-deps -T --name powerpilot-ai-update-job updater --apply/);
    assert.match(successLog,/config --quiet\nstop powerpilot\nrun --rm --no-deps -T powerpilot sh \/runtime\/setup.sh\nup -d --no-build --force-recreate --wait --wait-timeout 5/);
    // Un échec de recréation Compose doit réinstaller la version précédente.
    await writeFile(join(publish,'app/VERSION'),'0.0.3\n');await writeFile(join(publish,'compose.yaml'),'# BROKEN\n');
    git(publish,'add','.');git(publish,'commit','-m','broken deploy');git(publish,'push');
    await request('check');const broken=await until(async()=>{const s=await get();return s.status==='available'&&s.version==='0.0.3'&&s});
    await request('apply',broken.latest);
    await until(async()=>{const s=await get();return s.status==='error'&&s.message.includes('restaurée')});
    assert.equal(git(installed,'rev-parse','HEAD'),available.latest);
    assert.equal((await readFile(join(state,'active'),'utf8')).trim(),available.latest);
    assert.equal(await readFile(join(installed,'data','keep.txt'),'utf8'),'À conserver');
    const after=await readFile(log,'utf8');
    assert.equal(after.match(/run --rm --no-deps -T powerpilot sh \/runtime\/setup.sh/g).length,3);
  }catch(err){console.error(logs);throw err}
  finally{
    for(const child of procs)if(child.exitCode===null){try{process.kill(-child.pid,'SIGTERM');}catch{}}
    try{const pid=Number(await readFile(job+'.pid','utf8'));process.kill(-pid,'SIGTERM');}catch{}
    await pause(150);await rm(root,{recursive:true,force:true});
  }
});
