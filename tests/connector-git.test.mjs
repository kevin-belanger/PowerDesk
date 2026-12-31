import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,stat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,spawnSync,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:https';
import {once} from 'node:events';
import {createConnectors} from '../app/connectors.mjs';
import {createConnectorRunner} from '../app/connector-runner.mjs';

const exec=promisify(execFile);
const git=(cwd,...args)=>exec('git',args,{cwd,env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
const available=['git','openssl'].every(c=>spawnSync(c,['--version']).status===0||c==='openssl'&&spawnSync(c,['version']).status===0);
const workspaceId='a1234567-1234-1234-1234-123456789abc',secret='test-private-git-token',login='pilot-test';
const worker=resolve(new URL('../app/connector-git.sh',import.meta.url).pathname);
const readResult=r=>JSON.parse(r.content[0].text);

test('Git HTTPS réel : authentification, clone, fetch, push confirmé et non destructif', {skip:!available,timeout:60000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pilot-git-'));let server;
  try{
    const repos=join(dir,'remote'),seed=join(dir,'seed'),workspace=join(dir,'workspaces'),root=join(workspace,workspaceId);
    await mkdir(repos);await mkdir(seed);await mkdir(root,{recursive:true});
    await git(seed,'init','-b','main');await git(seed,'config','user.name','Initial');await git(seed,'config','user.email','init@example.test');
    await writeFile(join(seed,'README.md'),'initial\n');await git(seed,'add','.');await git(seed,'commit','-m','initial');
    await git(repos,'clone','--bare',seed,'test.git');
    const bare=join(repos,'test.git');await git(bare,'config','http.receivepack','true');
    const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
    await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout',key,'-out',cert]);
    const requests=[];
    server=createServer({key:await readFile(key),cert:await readFile(cert)},(req,res)=>{
      if(req.headers.authorization!=='Basic '+Buffer.from(login+':'+secret).toString('base64')){res.writeHead(401,{'WWW-Authenticate':'Basic realm="Git"'});res.end();return;}
      const u=new URL(req.url,'https://localhost');requests.push(u.pathname+u.search);
      const child=spawn('git',['http-backend'],{env:{...process.env,GIT_PROJECT_ROOT:repos,GIT_HTTP_EXPORT_ALL:'1',PATH_INFO:u.pathname,QUERY_STRING:u.search.slice(1),REQUEST_METHOD:req.method,CONTENT_TYPE:req.headers['content-type']||'',CONTENT_LENGTH:req.headers['content-length']||'',REMOTE_USER:login}});
      req.pipe(child.stdin);let header=Buffer.alloc(0),started=false;
      child.stdout.on('data',chunk=>{if(started){res.write(chunk);return;}header=Buffer.concat([header,chunk]);const i=header.indexOf('\r\n\r\n');if(i<0)return;let status=200;const headers={};for(const line of header.subarray(0,i).toString().split('\r\n')){const j=line.indexOf(':');const k=line.slice(0,j),v=line.slice(j+1).trim();if(k.toLowerCase()==='status')status=parseInt(v,10);else headers[k]=v;}res.writeHead(status,headers);started=true;res.write(header.subarray(i+4));});
      child.on('close',()=>{if(!started)res.writeHead(500);res.end();});
      child.on('error',()=>{if(!started)res.writeHead(500);res.end();});
      child.stderr.resume();
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const url='https://localhost:'+server.address().port+'/test.git';
    // Launch the same production script without Docker; network and mounts are tested separately.
    const phases=[];
    const runner={async run(kind,args,{stage,writable}){
      phases.push({kind,args,writable});const local=kind==='git-workspace';
      if(local)assert.equal(stage.split('/').at(-1),'exchange');
      else assert.equal(await readFile(join(stage,'auth/token'),'utf8'),secret);
      assert.doesNotMatch(args.join(' '),new RegExp(secret));
      const env={...process.env,GIT_SSL_CAINFO:cert,PP_GIT_STAGE:local?'/nonexistent':stage,PP_GIT_EXCHANGE:local?stage:'/nonexistent',PP_GIT_WORKSPACE:workspace};
      try{return (await exec(worker,args,{env,maxBuffer:2*1024*1024})).stdout;}
      catch(e){throw Error(e.stderr||e.message);}
    }};
    let service=await createConnectors(dir,{runner});
    const c=await service.create({kind:'git',name:'Dépôt test',url,username:login,token:secret});
    assert.equal(c.hasSecret,true);assert.doesNotMatch(JSON.stringify(service.list()),new RegExp(secret));
    assert.equal((await stat(join(dir,'connectors/state.json'))).mode&0o777,0o600);
    const check=await service.test(c.id);assert.equal(check.result.defaultBranch,'main');assert.equal(check.tools,4);
    const read=[{id:c.id,mode:'read'}],write=[{id:c.id,mode:'write'}],options={workspaceId};
    const run=(name,args={},grants=read,extra={})=>service.call(c.id,name,args,grants,{...options,...extra}).then(readResult);
    assert.equal((await run('remote_refs')).refs[0].ref,'refs/heads/main');
    await assert.rejects(()=>service.call(c.id,'remote_refs',{},[]),{status:403});
    await assert.rejects(()=>run('clone',{directory:'../escape'}),{status:400});
    const clone=await run('clone');
    assert.equal(clone.directory,'repositories/test');const checkout=join(root,clone.directory);
    assert.equal((await git(checkout,'remote','get-url','origin')).stdout.trim(),url);
    assert.doesNotMatch(await readFile(join(checkout,'.git/config'),'utf8'),new RegExp(secret));
    assert.equal(await readFile(join(checkout,'README.md'),'utf8'),'initial\n');
    await assert.rejects(()=>run('clone'));
    await git(checkout,'config','user.name','Agent');await git(checkout,'config','user.email','agent@example.test');
    await git(checkout,'checkout','-b','feature');await writeFile(join(checkout,'feature.txt'),'feature');await git(checkout,'add','.');await git(checkout,'commit','-m','feature');
    await assert.rejects(()=>run('push',{branch:'feature'},read),{status:403});
    await assert.rejects(()=>run('push',{branch:'feature'},write),{status:409});
    await assert.rejects(()=>run('push',{branch:'feature'},write,{approve:async()=>({action:'decline'})}),{status:403});
    const approve=async request=>{assert.match(request.message,/feature/);return {action:'accept',content:{choice:'allow'}};};
    assert.equal((await run('push',{branch:'feature'},write,{approve})).ok,true);
    assert.equal((await git(bare,'show','feature:feature.txt')).stdout,'feature');
    await git(checkout,'remote','set-url','origin','https://example.com/other.git');
    await assert.rejects(()=>run('push',{branch:'feature'},write,{approve}),{status:422});
    await git(checkout,'remote','set-url','origin',url);

    await git(seed,'checkout','main');await writeFile(join(seed,'README.md'),'remote\n');await git(seed,'commit','-am','remote');await git(seed,'push',bare,'main');
    assert.equal((await run('fetch')).ok,true);
    assert.equal((await git(checkout,'show','origin/main:README.md')).stdout,'remote\n');
    assert.equal(await readFile(join(checkout,'README.md'),'utf8'),'initial\n');
    await assert.rejects(()=>run('push',{branch:'feature',remoteBranch:'main'},write,{approve}),{status:422});
    assert.equal((await git(bare,'show','main:README.md')).stdout,'remote\n');
    await symlink(checkout,join(root,'repositories','alias'));
    await assert.rejects(()=>run('fetch',{directory:'alias'}));
    assert.ok(requests.some(r=>r.includes('git-receive-pack')));
    assert.ok(phases.some(p=>p.kind==='git-workspace'&&p.args[0]==='local-bundle'&&p.writable));
    assert.deepEqual(await readdir(join(dir,'connectors/jobs')),[]);
    service=await createConnectors(dir,{runner});await service.edit(c.id,{readOnly:true});
    assert.equal((await service.catalog(c.id)).length,3);assert.equal((await service.test(c.id)).tools,3);
    await service.remove(c.id);assert.deepEqual(service.list(),[]);
    assert.equal(await readFile(join(checkout,'feature.txt'),'utf8'),'feature');
  }finally{if(server)await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('Git : helpers Docker séparés, secret isolé et réseau désactivé pour le dossier de travail',async()=>{
  const containers=[],docker={getImage:()=>({inspect:async()=>({})}),createContainer:async body=>{containers.push(body);return {start:async()=>{},wait:async()=>({StatusCode:0}),logs:async()=>Buffer.alloc(0),remove:async()=>{}};}};
  const runner=createConnectorRunner(docker,{hostDir:'/srv/pilot',dataDir:'/data'});
  await runner.run('git',['remote-refs','https://example.com/project.git'],{stage:'/data/connectors/jobs/git-a'});
  await runner.run('git-workspace',['local-clone',workspaceId,'repo','https://example.com/project.git',''],{stage:'/data/connectors/jobs/git-a/exchange'});
  await runner.run('git-workspace',['local-bundle',workspaceId,'repo','https://example.com/project.git','main'],{stage:'/data/connectors/jobs/git-a/exchange',writable:true});
  assert.equal(containers[0].HostConfig.NetworkMode,'bridge');
  assert.ok(!containers[0].HostConfig.Mounts.some(m=>m.Type==='volume'));
  assert.equal(containers[1].User,process.getuid()+':'+process.getgid());
  assert.equal(containers[1].HostConfig.NetworkMode,'none');
  assert.deepEqual(containers[1].HostConfig.Mounts.map(m=>[m.Source,m.Target,m.ReadOnly]),[
    ['/srv/pilot/data/connectors/jobs/git-a/exchange','/exchange',true],
    ['/srv/pilot/app/connector-git.sh','/git-worker.sh',true],
    ['/srv/pilot/data/conversations','/conversations',undefined]
  ]);
  assert.equal(containers[2].HostConfig.Mounts[0].ReadOnly,false);
});

test('Git : validation URL, branche, autorisations et effacement du jeton',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pilot-git-validation-'));
  try{
    const service=await createConnectors(dir,{runner:{run:async()=>{throw Error('No remote');}}});
    for(const url of ['file:///etc/passwd','http://example.com/repo.git','https://user:secret@example.com/repo.git','https://example.com/repo.git?token=secret'])await assert.rejects(()=>service.create({kind:'git',name:'Bad',url}),{status:400});
    await assert.rejects(()=>service.create({kind:'git',name:'Bad',url:'https://example.com/repo.git',token:secret}),{status:400});
    const c=await service.create({kind:'git',name:'Good',url:'https://example.com/repo.git',username:login,token:secret});
    for(const branch of ['-x','../escape','refs/heads/main','foo@{bar','main:other'])await assert.rejects(()=>service.call(c.id,'push',{branch},[{id:c.id,mode:'write'}],{workspaceId}),{status:400});
    await assert.rejects(()=>service.edit(c.id,{url:'https://other.example/repo.git'}),{status:400});
    const update=await service.edit(c.id,{clearToken:true});assert.equal(update.hasSecret,false);
  }finally{await rm(dir,{recursive:true,force:true});}
});
