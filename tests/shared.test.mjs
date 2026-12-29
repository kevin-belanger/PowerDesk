import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,symlink,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {createSharedFiles,createSharedMounts} from '../app/shared.mjs';
import {createEnvironments,LABEL} from '../app/environments.mjs';

test('fichiers partagés : navigation, données binaires, renommage, conflits et confinement',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-share-'));
  try{
    const share=await createSharedFiles(dir,'/opt/powerpilot');
    assert.equal(share.hostPath,'/opt/powerpilot/data/shared');
    await share.mkdir('','projets');
    const data=Buffer.from([0,1,2,255]);
    await share.upload('projets','fichier.bin',Readable.from([data]));
    assert.equal((await share.list('projets')).files[0].size,4);
    const file=await share.download('projets/fichier.bin');
    const chunks=[];for await(const chunk of file.stream)chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks),data);
    await assert.rejects(share.upload('projets','fichier.bin',Readable.from(['other'])),/déjà/);
    await share.rename('projets/fichier.bin','renommé.bin');
    assert.deepEqual(await readFile(join(dir,'shared/projets/renommé.bin')),data);
    await assert.rejects(share.list('../'),/Chemin invalide/);
    await assert.rejects(share.mkdir('','../outside'),/Chemin invalide/);
    await assert.rejects(share.delete(''),/Impossible/);
    await writeFile(join(dir,'secret'),'ne pas lire');
    await symlink(join(dir,'secret'),join(share.root,'secret'));
    await assert.rejects(share.download('secret'),/symboliques/);
    await symlink(dir,join(share.root,'outside'));
    await assert.rejects(share.list('outside'),/symboliques/);
    await share.delete('projets');
    assert.deepEqual((await share.list()).files.map(f=>f.type),['other','other']);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('SSHFS : clés distinctes, confirmation de montage, révocation même hors ligne',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-mount-'));
  const id='ssh-'+'a'.repeat(32),calls=[];
  const pub='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA==';
  let offline=false;
  const ssh={listRemotes:()=>[{id,kind:'ssh'}],command:async(i,command,script)=>{
    assert.equal(i,id);assert.ok(script.includes('systemctl'));calls.push(command);
    if(offline)throw Error('hors ligne');
    if(command.includes("'prepare'"))return pub+'\n';
    if(command.includes("'check'"))return 'mounted\n';
    return '';
  }};
  try{
    const mounts=await createSharedMounts(dir,ssh,{scriptsDir:new URL('../app',import.meta.url).pathname});
    assert.equal((await mounts.status()).ready,false);
    await writeFile(join(dir,'shared-control/host.pub'),pub+' server');
    await mounts.mount(id,{host:'pilot.example.net',port:2222});
    assert.equal(calls.length,2);
    assert.match(calls[1],/pilot.example.net/);
    assert.equal((await mounts.status()).records[0].state,'mounted');
    assert.match(await readFile(join(dir,'shared-control/authorized_keys'),'utf8'),new RegExp(id));
    assert.equal((await mounts.check(id)).mounted,true);
    await assert.rejects(mounts.mount(id,{host:'another.example.net'}),/Désactive/);
    assert.equal(mounts.has(id),true);
    offline=true;
    await assert.rejects(mounts.unmount(id),/hors ligne/);
    assert.equal((await readFile(join(dir,'shared-control/authorized_keys'),'utf8')).trim(),'');
    assert.equal((await mounts.status()).records[0].state,'revoked');
    offline=false;await mounts.unmount(id);
    assert.equal(mounts.has(id),false);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('bind mount : chaque nouvel environnement reçoit le même dossier hôte',async()=>{
  const sharedPath='/opt/powerpilot/data/shared';
  let created;
  const docker={getImage:()=>({inspect:async()=>{}}),createContainer:async config=>{created=config;return {id:'new',start:async()=>{}};}};
  const env=createEnvironments(docker,{sharedPath});
  await env.create({name:'test',image:'ubuntu:24.04'});
  assert.deepEqual(created.HostConfig.Mounts,[{Type:'bind',Source:sharedPath,Target:'/shared'}]);
});

test('explorateur : copie et déplacement de fichiers et dossiers sans écrasement', {timeout:10000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-transfer-'));
  try{
    const share=await createSharedFiles(dir);
    await share.mkdir('','source');
    await share.mkdir('source','sous-dossier');
    await share.mkdir('','destination');
    await share.upload('source/sous-dossier','test.bin',Readable.from([Buffer.from([0,50,255])]));
    await share.transfer('source','destination','copy');
    assert.deepEqual(await readFile(join(share.root,'destination/source/sous-dossier/test.bin')),Buffer.from([0,50,255]));
    assert.deepEqual(await readFile(join(share.root,'source/sous-dossier/test.bin')),Buffer.from([0,50,255]));
    await assert.rejects(share.transfer('source','destination','copy'),/déjà/);
    await assert.rejects(share.transfer('source','source/sous-dossier','copy'),/lui-même/);
    await assert.rejects(share.transfer('source','source/sous-dossier','move'),/lui-même/);
    await share.transfer('source/sous-dossier/test.bin','destination','move');
    assert.deepEqual(await readFile(join(share.root,'destination/test.bin')),Buffer.from([0,50,255]));
    assert.equal((await share.list('source/sous-dossier')).files.length,0);
    await symlink(dir,join(share.root,'source/lien'));
    await assert.rejects(share.transfer('source','source/sous-dossier','copy'),/lui-même/);
    await share.mkdir('','autre');
    await assert.rejects(share.transfer('source','autre','copy'),/lien symbolique/);
    assert.deepEqual((await share.list('autre')).files,[]);
    await assert.rejects(share.transfer('source/lien','autre','move'),/spécial/);
    await assert.rejects(share.transfer('source','../','move'),/Chemin invalide/);
  }finally{await rm(dir,{recursive:true,force:true});}
});
