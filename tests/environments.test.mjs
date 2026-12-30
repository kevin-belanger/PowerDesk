import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createEnvironments,LABEL,options} from '../app/environments.mjs';

test('création bornée, label, root interne et actions sur conteneurs PowerPilot AI seulement',async()=>{
  const id='a'.repeat(64), other='b'.repeat(64);
  let config, running=false, removed=false, execConfig;
  const makeContainer=owned=>({
    id,
    inspect:async()=>({Config:{Labels:owned?{[LABEL]:'true'}:{}},State:{Running:running}}),
    start:async()=>{running=true},
    stop:async()=>{running=false},
    remove:async()=>{removed=true},
    exec:async opts=>{execConfig=opts;return {start:async()=>({})}}
  });
  const docker={
    getImage:()=>({inspect:async()=>({})}),
    createContainer:async opt=>{config=opt;return makeContainer(true)},
    getContainer:i=>makeContainer(i===id),
    listContainers:async()=>[{Id:id,Labels:{[LABEL]:'true','io.powerpilot.name':'Test'},Image:'ubuntu:24.04',State:'running',Status:'Up'},{Id:other,Labels:{},Names:['other']}]
  };
  const env=createEnvironments(docker);
  assert.throws(()=>options({name:'x',image:'random'}),/Image/);
  assert.throws(()=>options({name:'x',image:'ubuntu:24.04',memory:-1}),/Limites/);
  assert.equal((await env.create({name:'Test',image:'ubuntu:24.04',memory:512,cpus:0.5,HostConfig:{Privileged:true,Binds:['/:/host']}})).id,id);
  assert.equal(config.User,'0:0');
  assert.equal(config.HostConfig.Memory,512*1048576);
  assert.equal(config.HostConfig.NanoCpus,500000000);
  for(const key of ['Privileged','Binds','Mounts','PortBindings','PidMode'])assert.equal(config.HostConfig[key],undefined);
  assert.equal((await env.list()).length,1);
  await assert.rejects(env.action(other,'stop'),/introuvable/);
  await assert.rejects(env.terminal(other),/introuvable/);
  await assert.rejects(env.action(id,'delete'),/Arrête/);
  await env.terminal(id);assert.equal(execConfig.Tty,true);assert.equal(execConfig.User,'0:0');
  await env.action(id,'stop');assert.equal(running,false);
  await env.action(id,'start');assert.equal(running,true);
  await env.action(id,'stop');await env.action(id,'delete');assert.equal(removed,true);
});

test('renommage Docker persistant sans modification du conteneur ni de son identité',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'powerpilot-names-'));
  const id='c'.repeat(64),other='d'.repeat(64);
  let running=true,removed=false;
  const docker={
    listContainers:async()=>removed?[]:[{Id:id,Labels:{[LABEL]:'true','io.powerpilot.name':'Nom initial'},Names:['/original'],Image:'ubuntu:24.04',State:running?'running':'exited'}],
    getContainer:target=>({
      inspect:async()=>({Config:{Labels:target===id?{[LABEL]:'true'}:{}},State:{Running:running}}),
      stop:async()=>{running=false;},remove:async()=>{removed=true;}
    })
  };
  try{
    let env=createEnvironments(docker,{dataDir:dir});
    assert.deepEqual(await env.rename(id,{name:'  Développement Québec  '}),{id,name:'Développement Québec'});
    assert.equal(running,true);
    assert.equal((await env.list())[0].name,'Développement Québec');
    await assert.rejects(env.rename(id,{name:'  '}),{status:400});
    await assert.rejects(env.rename(other,{name:'Interdit'}),{status:404});
    env=createEnvironments(docker,{dataDir:dir});
    assert.equal((await env.list())[0].id,id);
    assert.equal((await env.list())[0].name,'Développement Québec');
    await env.action(id,'stop');await env.rename(id,{name:'Arrêté'});
    assert.equal((await env.list())[0].name,'Arrêté');
    await env.action(id,'delete');
    assert.deepEqual(JSON.parse(await readFile(join(dir,'environment-names.json'),'utf8')),{});
  }finally{await rm(dir,{recursive:true,force:true});}
});
