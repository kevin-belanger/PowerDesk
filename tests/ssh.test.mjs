import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {createAdmin} from '../app/auth.mjs';
import {createSshManager,sshAddress} from '../app/ssh.mjs';

const require=createRequire(new URL('../app/package.json',import.meta.url));
const ssh2=require('ssh2'),{Server,utils}=ssh2,{WebSocket}=require('ws');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const hash=key=>'SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,'');
const testPassword='test-password-not-a-real-credential';

async function sshServer(hostKey){
  const clients=new Set(),windows=[],authAttempts=[];
  let authorized;
  const server=new Server({hostKeys:[hostKey.private]},client=>{
    clients.add(client);client.on('error',()=>{});client.on('close',()=>clients.delete(client));
    client.on('authentication',ctx=>{
      authAttempts.push(ctx.method);
      if(ctx.username!=='testuser')return ctx.reject(['publickey','password']);
      if(ctx.method==='password'&&ctx.password===testPassword)return ctx.accept();
      if(ctx.method==='publickey'&&authorized&&ctx.key.data.equals(authorized.getPublicSSH())&&
        (!ctx.signature||authorized.verify(ctx.blob,ctx.signature,ctx.hashAlgo)===true))return ctx.accept();
      ctx.reject(['publickey','password']);
    });
    client.on('ready',()=>client.on('session',accept=>{
      const session=accept();
      session.on('pty',accept=>accept());
      session.on('window-change',(accept,reject,info)=>{windows.push(info);accept?.();});
      session.on('exec',(accept,reject,info)=>{
        const stream=accept();let input='';
        if(info.command==='stdio-test'){stream.on('data',data=>stream.write(data));stream.on('end',()=>{stream.exit(0);stream.end();});return;}
        stream.on('data',data=>input+=data);
        stream.on('end',()=>{
          if(info.command.includes('sh -s -- status')&&input.includes('/proc/swaps')){stream.write('memory\t8388608\t4194304\t1048572\t1048572\ndisk\t20000000\text2/ext3\nmanage\t1\nswap\t/swapfile\tfile\t1048572\t0\t-2\nfstab\t/swapfile\t/swapfile\tsw\tfile\t1048576\n');stream.exit(0);}
          else if(info.command.includes("sh -s -- 'active'")&&input.includes('/proc/swaps')){stream.write('ok\n');stream.exit(0);}
          else if(info.command==='failure'){stream.stderr.write('échec simulé');stream.exit(1);}
          else {stream.write(input);stream.exit(0);}
          stream.end();
        });
      });
      session.on('shell',accept=>{const stream=accept();stream.on('error',()=>{});stream.write('ssh-ready> ');stream.on('data',data=>stream.write(data));});
    }));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  return {port:server.address().port,server,windows,authAttempts,authorize:key=>{authorized=utils.parseKey(key);},
    close:async()=>{for(const client of clients)client.end();await new Promise(r=>server.close(r));}};
}
test('coffre central SSH, génération/import/export, empreinte et shells réels', {timeout:30000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'powerpilot-vault-'));
  const hostKey=utils.generateKeyPairSync('ed25519'),host=await sshServer(hostKey);
  const address={host:'127.0.0.1',port:host.port};
  let manager;
  try{
    assert.throws(()=>sshAddress({host:'https://evil.invalid',port:22}),/Adresse/);
    assert.throws(()=>sshAddress({host:'test',port:99999}),/Port/);
    manager=await createSshManager(dir,ssh2);
    const key=await manager.createKey({name:'Principale',mode:'generate'});
    assert.equal(key.algorithm,'ssh-ed25519');assert.ok(key.publicKey.startsWith('ssh-ed25519 '));assert.equal(key.secret,undefined);
    assert.equal((await manager.renameKey(key.id,{name:'Renommée'})).name,'Renommée');
    const exported=manager.exportKey(key.id).privateKey;
    assert.match(exported,/BEGIN OPENSSH PRIVATE KEY/);
    const importedPair=utils.generateKeyPairSync('ed25519',{passphrase:'phrase-test',cipher:'aes256-ctr',rounds:4});
    const imported=await manager.createKey({name:'Importée',mode:'import',privateKey:importedPair.private,passphrase:'phrase-test'});
    assert.equal(imported.passphraseProtected,true);
    await assert.rejects(manager.createKey({name:'Doublon',mode:'import',privateKey:exported}),/déjà/);
    await assert.rejects(manager.createKey({name:'Mauvaise',mode:'import',privateKey:importedPair.private,passphrase:'incorrect'}),/phrase secrète/);
    host.authorize(key.publicKey);
    const fp=await manager.probe(address);
    assert.equal(fp.fingerprint,hash(utils.parseKey(hostKey.private).getPublicSSH()));
    assert.equal(host.authAttempts.length,0,'le probe ne doit pas authentifier');
    const base={...address,name:'VPS test',username:'testuser',fingerprint:fp.fingerprint,confirmFingerprint:true};
    const authBefore=host.authAttempts.length;
    await assert.rejects(manager.createRemote({...base,fingerprint:hash(Buffer.from('not-the-host')),auth:'password',password:testPassword}),/Empreinte/);
    assert.equal(host.authAttempts.length,authBefore,'aucun secret transmis à une machine non approuvée');
    await assert.rejects(manager.createRemote({...base,confirmFingerprint:false,auth:'password',password:testPassword}),/Confirme/);
    await assert.rejects(manager.createRemote({...base,auth:'password',password:'incorrect'}),/Authentification SSH refusée/);
    const remote=await manager.createRemote({...base,auth:'key',keyId:key.id});
    const remotePassword=await manager.createRemote({...base,name:'Password',auth:'password',password:testPassword});
    assert.equal(remote.secret,undefined);assert.equal(remotePassword.secret,undefined);assert.equal(manager.listRemotes().length,3);
    await assert.rejects(manager.deleteKey(key.id),/utilisée/);
    const renamed=await manager.renameRemote(remote.id,{name:'Serveur de développement'});
    assert.equal(renamed.id,remote.id);assert.equal(renamed.name,'Serveur de développement');
    assert.equal(renamed.keyId,remote.keyId);assert.equal(renamed.fingerprint,remote.fingerprint);
    await assert.rejects(manager.renameRemote(remote.id,{name:' '}),{status:400});
    const onDisk=await readFile(join(dir,'ssh-vault.json'),'utf8');
    assert.doesNotMatch(onDisk,/PRIVATE KEY|test-password-not-a-real-credential|phrase-test/);
    assert.equal((await stat(join(dir,'ssh-master.key'))).mode&0o777,0o600);
    assert.equal((await stat(join(dir,'ssh-vault.json'))).mode&0o777,0o600);
    manager=await createSshManager(dir,ssh2);
    assert.equal(manager.listKeys().length,2);assert.equal(manager.listRemotes().length,3);
    assert.equal(manager.exportKey(key.id).privateKey,exported);
    assert.equal(manager.listRemotes().find(r=>r.id===remote.id).name,'Serveur de développement');
    assert.equal(await manager.command(remote.id,'test','script distant'), 'script distant');
    await assert.rejects(manager.command(remote.id,'failure','script'),/échec simulé/);
    const channel=await manager.stdio(remote.id,'stdio-test');
    const echoed=once(channel.stdout,'data');channel.stdin.write('jsonl\n');
    assert.equal((await echoed)[0].toString(),'jsonl\n');channel.close();
    const a=await manager.terminal(remote.id),b=await manager.terminal(remotePassword.id);
    const echo=async(terminal,text)=>{
      const result=new Promise(resolve=>terminal.stream.on('data',function handle(data){if(data.toString().includes(text)){terminal.stream.off('data',handle);resolve();}}));
      terminal.stream.write(text);await result;
    };
    await Promise.all([echo(a,'session-A'),echo(b,'session-B')]);
    await b.exec.resize({w:90,h:28});
    for(let i=0;i<20&&!host.windows.length;i++)await sleep(25);
    assert.equal(host.windows.at(-1).cols,90);assert.equal(host.windows.at(-1).rows,28);
    a.close();await echo(b,'encore-active');b.close();
    await manager.deleteRemote(remote.id);await manager.deleteRemote(remotePassword.id);
    await manager.deleteKey(key.id);await manager.deleteKey(imported.id);
    assert.equal(manager.listKeys().length,0);assert.equal(manager.listRemotes().length,1);
    assert.equal(manager.listRemotes()[0].state,'unconfigured');
  }finally{await host.close();await rm(dir,{recursive:true,force:true});}
});
test('API authentifiée, export privé protégé et machine hôte par SSH WebSocket', {timeout:30000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'powerpilot-ssh-api-'));
  const host=await sshServer(utils.generateKeyPairSync('ed25519'));
  const adminPassword=await createAdmin(dir);
  const probe=net.createServer().listen(0,'127.0.0.1');await once(probe,'listening');
  const port=probe.address().port;await new Promise(r=>probe.close(r));
  const base='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['app/server.mjs'],{env:{...process.env,PORT:String(port),DATA_DIR:dir,POWERPILOT_HOST_SSH_HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe']});
  let cookie='';
  const api=(url,body,headers={})=>fetch(base+url,{headers:{Cookie:cookie,'content-type':'application/json',...headers},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
  const ok=async(url,body)=>{const r=await api(url,body);const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data;};
  let ws;
  try{
    await once(child.stdout,'data');
    assert.equal((await api('/api/ssh-keys')).status,401);
    assert.equal((await api('/api/environments/host/swap')).status,401);
    const login=await api('/api/login',{password:adminPassword});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await api('/api/ssh-keys',{name:'interdit',mode:'generate'},{Origin:'https://other.invalid'})).status,403);
    const key=await ok('/api/ssh-keys',{name:'Test',mode:'generate'});
    host.authorize(key.publicKey);
    assert.equal((await ok('/api/ssh-keys/'+key.id+'/rename',{name:'Test renommé'})).name,'Test renommé');
    const listed=await ok('/api/ssh-keys');assert.equal(listed[0].secret,undefined);
    assert.equal((await api('/api/ssh-keys/'+key.id+'/export',{password:'incorrect'})).status,403);
    assert.match((await ok('/api/ssh-keys/'+key.id+'/export',{password:adminPassword})).privateKey,/BEGIN OPENSSH PRIVATE KEY/);
    const initial=await ok('/api/remote-environments');
    assert.deepEqual(await ok('/api/environments/host/swap'),{configured:false,busy:false});
    assert.deepEqual(initial,[{id:'host',name:'Machine hôte',kind:'host',state:'unconfigured',host:'127.0.0.1',port:22,description:'',projects:[],conversations:[]}]);
    assert.equal((await ok('/api/remote-environments/host/rename',{name:'VPS principal'})).name,'VPS principal');
    // Une requête host ne peut pas substituer un hôte arbitraire fourni par le navigateur.
    const address={target:'host',host:'not-the-host.invalid',port:host.port};
    const fp=await ok('/api/remote-environments/probe',address);
    const profile={...address,name:'Nom ignoré',username:'testuser',auth:'key',keyId:key.id,fingerprint:fp.fingerprint,confirmFingerprint:true};
    const remote=await ok('/api/remote-environments',profile);
    assert.equal(remote.name,'VPS principal');assert.equal(remote.kind,'host');assert.equal(remote.host,'127.0.0.1');
    assert.equal((await ok('/api/remote-environments'))[0].id,remote.id);
    const swap=await ok('/api/environments/host/swap');assert.equal(swap.configured,true);assert.equal(swap.sources[0].source,'/swapfile');assert.equal(swap.canManage,true);
    assert.equal((await api('/api/environments/host/swap',{action:'apply',sizeMiB:511})).status,400);
    assert.equal((await api('/api/environments/host/swap',{action:'active',source:'/swapfile',enabled:false},{Origin:'https://other.invalid'})).status,403);
    assert.equal((await ok('/api/environments/host/swap',{action:'active',source:'/swapfile',enabled:false})).configured,true);

    const duplicate=await api('/api/remote-environments',profile);assert.equal(duplicate.status,409);
    // La machine hôte persiste comme les autres profils, sans exposer ses identifiants.
    const reopened=await createSshManager(dir,ssh2,{hostAddress:'127.0.0.1'});
    assert.equal(reopened.listRemotes()[0].id,remote.id);
    assert.equal(reopened.listRemotes()[0].secret,undefined);
    ws=new WebSocket(base.replace('http','ws')+'/api/terminal/'+remote.id,{origin:base,headers:{Cookie:cookie}});
    await new Promise((resolve,reject)=>{
      ws.on('error',reject);ws.on('close',()=>reject(Error('Session fermée prématurément')));
      ws.on('message',(data,binary)=>{
        if(binary){if(data.toString().includes('ping-ssh'))resolve();}
        else{const msg=JSON.parse(data);if(msg.type==='error')reject(Error(msg.message));if(msg.type==='ready'){assert.equal(msg.username,'testuser');ws.send(JSON.stringify({type:'input',data:'ping-ssh'}));}}
      });
    });
    const renamed=await ok('/api/remote-environments/'+remote.id+'/rename',{name:'Serveur principal'});
    assert.equal(renamed.id,remote.id);assert.equal(renamed.name,'Serveur principal');
    assert.equal(ws.readyState,WebSocket.OPEN);
    const echoed=new Promise(resolve=>ws.on('message',(data,binary)=>{if(binary&&data.toString().includes('apres-renommage'))resolve();}));
    ws.send(JSON.stringify({type:'input',data:'apres-renommage'}));await echoed;
    const closed=once(ws,'close');
    await ok('/api/remote-environments/'+remote.id+'/delete',{});await closed;
    await ok('/api/ssh-keys/'+key.id+'/delete',{});
    assert.deepEqual(await ok('/api/remote-environments'),[{...initial[0],name:'Serveur principal'}]);
  }finally{
    ws?.terminate();
    if(child.exitCode===null){const ended=once(child,'exit');child.kill();await ended;}
    await host.close();await rm(dir,{recursive:true,force:true});
  }
});
