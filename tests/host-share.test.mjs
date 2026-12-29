import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readlink,readFile,writeFile,unlink,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {linkScript,createHostLink} from '../app/host-share.mjs';

test('création du lien hôte /shared : idempotent, chemin avec espaces et conflits préservés',async()=>{
  const root=await mkdtemp(join(tmpdir(),'pp-host-'));
  const target=join(root,'dossier PowerPilot','data/shared'),alias=join(root,'shared');
  const run=()=>spawnSync(process.execPath,['--input-type=module','-e',linkScript],{env:{...process.env,HOST_ROOT:root,SHARE_TARGET:target},encoding:'utf8'});
  try{
    await mkdir(target,{recursive:true});
    assert.equal(run().status,0);
    assert.equal(await readlink(alias),target);
    await writeFile(join(alias,'test.txt'),'contenu partagé');
    assert.equal(await readFile(join(target,'test.txt'),'utf8'),'contenu partagé');
    assert.equal(run().status,0);
    await unlink(alias);
    await mkdir(alias);
    await writeFile(join(alias,'keep.txt'),'conserver');
    assert.equal(run().status,2);
    assert.equal(await readFile(join(alias,'keep.txt'),'utf8'),'conserver');
    await rm(alias,{recursive:true});
    await symlink('/un-autre-dossier-inexistant',alias);
    assert.equal(run().status,2);
    assert.equal(await readlink(alias),'/un-autre-dossier-inexistant');
    await unlink(alias);
    await writeFile(alias,'fichier');
    assert.equal(run().status,2);
    assert.equal(await readFile(alias,'utf8'),'fichier');
  }finally{await rm(root,{recursive:true,force:true});}
});

test('conteneur éphémère : crée le lien et nettoie le conteneur même si le montage échoue',async()=>{
  let config,removed=0,exit=0,fail=false;
  const docker={createContainer:async options=>{
    config=options;
    return {start:async()=>{if(fail)throw Error('docker failure');},wait:async()=>({StatusCode:exit}),remove:async()=>removed++};
  }};
  assert.equal(await createHostLink(docker,'/home/ubuntu/PowerPilotAI/data/shared'),'ready');
  assert.equal(config.HostConfig.NetworkMode,'none');
  assert.equal(config.HostConfig.ReadonlyRootfs,true);
  assert.deepEqual(config.HostConfig.CapDrop,['ALL']);
  assert.deepEqual(config.HostConfig.Mounts,[{Type:'bind',Source:'/',Target:'/host'}]);
  assert.equal(removed,1);
  exit=2;assert.equal(await createHostLink(docker,'/opt/powerpilot/data/shared'),'conflict');
  exit=1;assert.equal(await createHostLink(docker,'/opt/powerpilot/data/shared'),'unavailable');
  fail=true;await assert.rejects(createHostLink(docker,'/opt/powerpilot/data/shared'),/docker failure/);
  assert.equal(removed,4);
});
