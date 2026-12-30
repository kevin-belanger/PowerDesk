import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createConnectors} from '../app/connectors.mjs';
import {githubTools} from '../app/connector-github.mjs';

const token='github-test-secret',workspaceId='a1234567-1234-1234-1234-123456789abc',sha='a'.repeat(40);
const project=(name,priv=true)=>({full_name:name,description:'Repo '+name,private:priv,default_branch:'main',html_url:'https://github.com/'+name,permissions:{push:true}});
const issue=(payload={})=>({number:3,title:'Issue 3',state:'open',user:{login:'pilot'},labels:[],...payload});
const pull=(payload={})=>({number:4,title:'PR',state:'open',head:{label:'pilot:feature',sha},base:{label:'pilot:main'},user:{login:'pilot'},...payload});
const release=(payload={})=>({id:5,tag_name:'v1.0.0',name:'Version 1',draft:true,...payload});
const result=r=>JSON.parse(r.content[0].text);
test('Compte GitHub : compte, dépôts personnels et organisation, pagination, Git réutilisé et jeton isolé',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-github-')),requests=[],phases=[];
  const fetcher=async(raw,options)=>{
    const url=new URL(raw),{pathname:path,searchParams:q}=url,body=options.body?JSON.parse(options.body):null;
    assert.equal(url.origin,'https://api.github.com');assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer '+token);assert.equal(options.headers['X-GitHub-Api-Version'],'2022-11-28');
    assert.doesNotMatch(raw,new RegExp(token));requests.push({path,method:options.method,body,q:Object.fromEntries(q)});
    if(path==='/user')return Response.json({login:'pilot',name:'Pilot',html_url:'https://github.com/pilot',email:'private@test.example'});
    if(path==='/user/repos'&&options.method==='GET'){
      if(q.get('page')==='2')return Response.json([project('team/another')]);
      return Response.json([project('pilot/first')],{headers:{Link:'<https://api.github.com/user/repos?page=2>; rel="next"'}});
    }
    if(path==='/user/orgs')return Response.json([{login:'team',description:'Team'}]);
    if(path==='/orgs/team/repos'&&options.method==='GET')return Response.json([project('team/another')]);
    if(path==='/user/repos'&&options.method==='POST')return Response.json(project('pilot/'+body.name,body.private),{status:201});
    if(path==='/orgs/team/repos'&&options.method==='POST')return Response.json(project('team/'+body.name,body.private),{status:201});
    if(path.startsWith('/repos/')){
      const name=path.slice('/repos/'.length);
      if(name.toLowerCase()==='pilot/first')return Response.json(project('pilot/first'));
      if(name==='team/another')return Response.json(project(name));
      if(name==='pilot/first/branches')return Response.json([{name:'main',commit:{sha},protected:true}]);
    }
    return Response.json({message:'Not found '+token},{status:404});
  };
  const runner={async run(kind,args,{stage,writable}){
    phases.push({kind,args,writable});assert.doesNotMatch(args.join(' '),new RegExp(token));
    if(kind==='git'){assert.equal(await readFile(join(stage,'auth/token'),'utf8'),token);assert.equal(await readFile(join(stage,'auth/username'),'utf8'),'pilot');}
    else {assert.match(stage,/\/exchange$/);assert.equal(args[1],workspaceId);}
    if(args[0]==='remote-refs')return 'ref: refs/heads/main\tHEAD\n'+sha+'\tHEAD\n'+sha+'\trefs/heads/main\n';
    return '';
  }};
  try{
    let service=await createConnectors(dir,{fetcher,runner});
    await assert.rejects(()=>service.create({kind:'github',name:'No token'}),{status:400});
    const c=await service.create({kind:'github',name:'GitHub',token});
    assert.equal(c.hasSecret,true);assert.doesNotMatch(JSON.stringify(c),new RegExp(token));assert.equal((await stat(join(dir,'connectors/state.json'))).mode&0o777,0o600);
    const read=[{id:c.id,mode:'read'}],write=[{id:c.id,mode:'write'}];
    const exec=(name,args={},grants=read,extra={})=>service.call(c.id,name,args,grants,{workspaceId,...extra}).then(result);
    const check=await service.test(c.id);assert.equal(check.result.login,'pilot');assert.equal(check.tools,githubTools.length);assert.ok(!Object.hasOwn(check.result,'email'));
    const catalog=await service.catalog(c.id);assert.equal(catalog.length,27);assert.equal(new Set(catalog.map(t=>t.name)).size,catalog.length);
    assert.ok((await service.tools(c.id,read)).every(t=>t.readOnly));
    const first=await exec('list_repositories');assert.equal(first.items[0].repository,'pilot/first');assert.equal(first.nextPage,2);
    assert.equal((await service.repositories(c.id,2)).items[0].repository,'team/another');
    assert.equal((await exec('list_organizations')).items[0].login,'team');
    assert.equal((await exec('list_repositories',{organization:'team',visibility:'public'})).items[0].repository,'team/another');
    assert.equal(requests.at(-1).q.type,'public');
    assert.equal((await exec('get_repository',{repository:'pilot/first'})).defaultBranch,'main');
    assert.equal((await exec('list_branches',{repository:'pilot/first'})).items[0].sha,sha);
    assert.equal((await exec('remote_refs',{repository:'pilot/first'})).defaultBranch,'main');
    assert.equal((await exec('clone',{repository:'PILOT/First'})).directory,'repositories/pilot--first');
    assert.equal((await exec('clone',{repository:'team/another'})).directory,'repositories/team--another');
    assert.equal((await exec('fetch',{repository:'pilot/first'})).directory,'repositories/pilot--first');
    const approvals=[],approve=async req=>{approvals.push(req.message);return {action:'accept',content:{choice:'allow'}};};
    await assert.rejects(()=>exec('create_repository',{name:'new'},read,{approve}),{status:403});
    await assert.rejects(()=>exec('create_repository',{name:'new'},write),{status:409});
    const before=requests.length;
    await assert.rejects(()=>exec('create_repository',{name:'new'},write,{approve:async()=>({action:'decline'})}),{status:403});
    assert.equal(requests.length,before);
    assert.equal((await exec('create_repository',{name:'new'},write,{approve})).private,true);
    assert.deepEqual(requests.at(-1).body,{name:'new',private:true,auto_init:false});
    assert.equal((await exec('create_repository',{name:'website',organization:'team',private:false,autoInit:true},write,{approve})).repository,'team/website');
    assert.match(approvals.at(-1),/PUBLIC/);
    await assert.rejects(()=>exec('push',{repository:'pilot/first',branch:'main'},read,{approve}),{status:403});
    assert.equal((await exec('push',{repository:'pilot/first',branch:'feature'},write,{approve})).ok,true);
    assert.match(approvals.at(-1),/pilot\/first.*feature/);
    assert.ok(phases.some(p=>p.kind==='git'&&p.args[0]==='remote-push'&&p.args[1]==='https://github.com/pilot/first.git'));
    assert.ok(phases.some(p=>p.kind==='git-workspace'&&p.args[0]==='local-bundle'&&p.writable));
    assert.deepEqual(await readdir(join(dir,'connectors/jobs')),[]);
    for(const name of ['..','pilot/../bad','https://evil.test/a','pilot/repo?x=1','pilot/.'])await assert.rejects(()=>exec('get_repository',{repository:name}),{status:400});
    await assert.rejects(()=>exec('get_repository',{repository:'pilot/missing'}),e=>e.status===422&&!e.message.includes(token));
    await assert.rejects(()=>exec('list_repositories',{visibility:'other'}),{status:400});
    await assert.rejects(()=>exec('clone',{repository:'pilot/first' },read,{workspaceId:null}),{status:409});
    assert.throws(()=>service.validate([{id:'wrong',mode:'read'}]),{status:404});
    await assert.rejects(()=>service.call(c.id,'account',{},[]),{status:403});
    service=await createConnectors(dir,{fetcher,runner});
    await service.edit(c.id,{name:'Updated',readOnly:true});
    assert.equal((await service.test(c.id)).result.login,'pilot');
    assert.ok((await service.catalog(c.id)).every(t=>t.readOnly));
    await assert.rejects(()=>service.call(c.id,'create_repository',{name:'x'},write,{approve}),{status:403});
    await service.remove(c.id);assert.deepEqual(service.list(),[]);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('GitHub : issues, commentaires, pull requests, releases et confirmation des modifications',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-github-write-')),calls=[],approvals=[];
  const fetcher=async(url,options)=>{
    const path=new URL(url).pathname,method=options.method,data=options.body?JSON.parse(options.body):null;
    calls.push({path,method,data});
    if(path==='/repos/pilot/repo'&&method==='PATCH')return Response.json({...project('pilot/repo'),description:data.description});
    if(path.endsWith('/issues')&&method==='GET')return Response.json([issue(),issue({number:4,pull_request:{}})]);
    if(path.endsWith('/issues')&&method==='POST')return Response.json(issue(data),{status:201});
    if(path.endsWith('/issues/3'))return Response.json(issue(data||{body:'detail'}));
    if(path.endsWith('/issues/3/comments'))return Response.json(method==='POST'?{id:12,body:data.body,user:{login:'pilot'}}:[{id:12,body:'Hello',user:{login:'pilot'}}]);
    if(path.endsWith('/pulls'))return Response.json(method==='POST'?pull(data):[pull()]);
    if(path.endsWith('/pulls/4/files'))return Response.json([{filename:'README.md',status:'modified',patch:'x'.repeat(2001)}]);
    if(path.endsWith('/pulls/4/merge'))return Response.json({merged:true,sha,message:'merged'});
    if(path.endsWith('/pulls/4'))return Response.json(pull(data||{body:'details',mergeable:true}));
    if(path.endsWith('/releases'))return Response.json(method==='POST'?release(data):[release()]);
    if(path.endsWith('/releases/5'))return Response.json(release(data||{body:'release'}));
    throw Error('Unexpected '+method+' '+path);
  };
  try{
    const service=await createConnectors(dir,{fetcher,runner:{run:async()=>{throw Error('No Git helper');}}});
    const c=await service.create({kind:'github',name:'GitHub',token});
    const grants=[{id:c.id,mode:'write'}],approve=async req=>{approvals.push(req.message);return {action:'accept',content:{choice:'allow'}};};
    const run=(name,args={})=>service.call(c.id,name,{repository:'pilot/repo',...args},grants,{approve}).then(result);
    assert.equal((await run('list_issues')).items.length,1);
    assert.equal((await run('get_issue',{number:3})).body,'detail');
    assert.equal((await run('create_issue',{title:'Bug',body:'Fix it'})).title,'Bug');
    assert.match(approvals.at(-1),/Fix it/);
    assert.equal((await run('update_issue',{number:3,state:'closed'})).state,'closed');
    assert.equal((await run('list_comments',{number:3})).items[0].body,'Hello');
    assert.equal((await run('comment',{number:3,body:'Reviewed'})).body,'Reviewed');
    assert.equal((await run('list_pull_requests')).items[0].number,4);
    assert.equal((await run('get_pull_request',{number:4})).headSha,sha);
    assert.equal((await run('list_pull_request_files',{number:4})).items[0].patchTruncated,true);
    assert.equal((await run('create_pull_request',{title:'New PR',head:'feature',base:'main',draft:true})).draft,true);
    assert.equal((await run('update_pull_request',{number:4,state:'closed'})).state,'closed');
    await assert.rejects(()=>run('merge_pull_request',{number:4,sha:'wrong'}),{status:400});
    assert.equal((await run('merge_pull_request',{number:4,sha,method:'squash'})).merged,true);
    assert.deepEqual(calls.at(-1).data,{sha,merge_method:'squash'});assert.equal(calls.at(-1).method,'PUT');
    assert.equal((await run('list_releases')).items[0].tag,'v1.0.0');
    assert.equal((await run('get_release',{releaseId:5})).body,'release');
    assert.equal((await run('create_release',{tag:'v2.0.0',target:'main',draft:true})).tag,'v2.0.0');
    assert.equal((await run('update_release',{releaseId:5,draft:false})).draft,false);
    assert.equal((await run('update_repository',{description:'New description'})).description,'New description');
    await assert.rejects(()=>run('update_repository',{}),{status:400});
    assert.equal(approvals.length,9);
    assert.ok(approvals.every(a=>a.includes('pilot/repo')&&!a.includes(token)));
  }finally{await rm(dir,{recursive:true,force:true});}
});
