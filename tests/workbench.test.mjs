import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,readFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {spawnSync} from 'node:child_process';
import {createAgents} from '../app/agents.mjs';
import {workspaceScript} from '../app/agent-workspace.mjs';

const waitFor=async fn=>{for(let i=0;i<300;i++){const value=fn();if(value)return value;await delay(10);}throw Error('Timed out');};
const nativeId='01234567-89ab-4def-8123-456789abcdef',allowed='a'.repeat(64),forbidden='b'.repeat(64);
function mockRuntime(runs,docs,files,stops){
  return (_docker,{account})=>({
    ensure:async id=>account(id),status:async()=>({state:'sleeping'}),lease:()=>()=>{},sweep:async()=>{},migrate:async()=>{},remove:async()=>{},
    stopTurn:async(id,cid)=>stops.push([id,cid]),
    workspace:async(...args)=>{files.push(args);return args[2]==='read'?{data:Buffer.from('document').toString('base64')}:[];},
    writeContext:async(id,cid,value)=>docs.push({id,cid,value}),
    command:async(_id,script)=>script.includes('claude auth status')?JSON.stringify({loggedIn:true,authMethod:'claude.ai'}):script.includes('printf installed')?'installed':'',
    stdio:async()=>{
      const stdin=new PassThrough(),stdout=new PassThrough();
      stdin.on('data',raw=>{const req=JSON.parse(raw);if(req.id!==undefined)stdout.write(JSON.stringify({id:req.id,result:req.method==='account/read'?{account:{type:'chatgpt',email:'test@example.com'}}:{}})+'\n');});
      return {stdin,stdout,close(){stdin.end();stdout.end();}};
    },
    startTurn:async(id,cid,argv,token)=>{
      const stdout=new PassThrough(),stderr=new PassThrough();
      let finish;const done=new Promise(r=>finish=r);
      const run={id,cid,argv,token,stdout,stderr,done,
        finish(code=0){stdout.end();stderr.end();finish(code);},
        success(text='Résultat'){if(argv[0]==='codex'){stdout.write(JSON.stringify({type:'thread.started',thread_id:nativeId})+'\n'+JSON.stringify({type:'item.completed',item:{type:'agent_message',text}})+'\n'+JSON.stringify({type:'turn.completed'})+'\n');}else stdout.write(JSON.stringify({type:'result',session_id:nativeId,result:text})+'\n');this.finish();},
        async cancel(){this.finish(143);}
      };runs.push(run);return run;
    }
  });
}
test('Espace IA : migration du projet texte, instructions partagées, rattachement et conservation de l’historique',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-workbench-')),runs=[],docs=[],files=[],stops=[];let service;
  const accountId='c'.repeat(64),cid='01234567-0000-4000-8000-000000000001';
  const options={runtimeFactory:mockRuntime(runs,docs,files,stops),environments:{list:async()=>[]},ssh:{listRemotes:()=>[]},version:'test'};
  try{
    await mkdir(join(dir,'agents'));
    await writeFile(join(dir,'agents/state.json'),JSON.stringify({accounts:[{id:accountId,name:'Claude',provider:'claude'}],conversations:[{id:cid,name:'Historique',project:'Ginette',accountId,environmentIds:[],messages:[{role:'user',text:'Ancien message'}],status:'sleeping',sessionId:nativeId}]}));
    service=await createAgents(dir,options);
    const [project]=service.listProjects();assert.equal(project.name,'Ginette');assert.equal(project.conversationCount,1);
    assert.equal(service.getConversation(cid).projectId,project.id);assert.equal(service.getConversation(cid).sessionId,nativeId);
    await service.editProject(project.id,{name:'Ginette AI',instructions:'Règles communes'});
    assert.equal(service.getConversation(cid).project,'Ginette AI');
    const independent=await service.createConversation({accountId});assert.equal(independent.projectId,null);assert.equal(independent.autoTitle,true);
    await service.editConversation(independent.id,{projectId:project.id});assert.equal(service.getConversation(independent.id).projectId,project.id);
    await service.send(independent.id,{text:'Premier message'},'owner');await waitFor(()=>runs[0]);
    assert.match(docs[0].value['AGENTS.md'],/Règles communes/);assert.match(docs[0].value['AGENTS.md'],new RegExp(project.id));
    assert.ok(files.some(a=>a[0]===null&&a[1]===project.id&&a[2]==='list'));
    await assert.rejects(()=>service.editConversation(independent.id,{projectId:null}),{status:409});
    runs[0].success();await waitFor(()=>service.getConversation(independent.id).status==='sleeping');
    assert.equal(service.getConversation(independent.id).name,'Premier message');
    await service.editConversation(independent.id,{projectId:null});await service.editProject(project.id,{archived:true});
    assert.equal(service.getProject(project.id).archived,true);assert.equal(service.getConversation(cid).messages[0].text,'Ancien message');
    service.close();service=await createAgents(dir,options);
    assert.equal(service.listProjects().length,1);assert.equal(service.getConversation(independent.id).projectId,null);
  }finally{service?.close();await rm(dir,{recursive:true,force:true});}
});

test('Orchestration MCP : tâches indépendantes, héritage limité, agents parallèles, dépendances, reprise et résultats',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-orchestrate-')),runs=[],docs=[],files=[],stops=[];let service;
  const connectorId='01234567-0000-4000-8000-000000000002',grants=[{id:connectorId,mode:'read'}];
  const options={runtimeFactory:mockRuntime(runs,docs,files,stops),maxConcurrent:3,
    environments:{list:async()=>[{id:allowed,state:'running',name:'Autorisé'},{id:forbidden,state:'running',name:'Non autorisé'}],command:async()=> 'OK'},
    ssh:{listRemotes:()=>[]},connectors:{validate:g=>g||[],available:g=>g,tools:async()=>[]},version:'test'};
  try{
    service=await createAgents(dir,options);
    const codex=await service.createAccount({provider:'codex',name:'Codex'}),claude=await service.createAccount({provider:'claude',name:'Claude'});
    const parent=await service.createConversation({accountId:claude.id,environmentIds:[allowed],connectorGrants:grants});
    const other=await service.createTask({title:'Privée'});
    await service.send(parent.id,{text:'Orchestre les travaux'},'owner');await waitFor(()=>runs.length===1);
    const call=async(run,name,args={})=>{const res=await service.mcp('Bearer '+run.token,{id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});return res.result;};
    const value=async(...args)=>{const res=await call(...args);assert.equal(res.isError,false,res.content[0].text);return JSON.parse(res.content[0].text);};
    const r0=runs[0];
    assert.deepEqual(await value(r0,'list_work_tasks'),[]);
    assert.equal((await call(r0,'launch_task_agent',{taskId:other.id})).isError,true);
    assert.equal((await call(r0,'list_project_files')).isError,true);
    const t1=await value(r0,'create_work_task',{title:'API',description:'Développer API'}),t2=await value(r0,'create_work_task',{title:'UI'}),t3=await value(r0,'create_work_task',{title:'Tests',dependencies:[t1.id,t2.id]});
    await assert.rejects(()=>service.editTask(t1.id,{dependencies:[t3.id]}),{status:400});
    const a1=await value(r0,'launch_task_agent',{taskId:t1.id,accountId:codex.id}),a2=await value(r0,'launch_task_agent',{taskId:t2.id}),a3=await value(r0,'launch_task_agent',{taskId:t3.id});
    await waitFor(()=>runs.length===3);assert.equal(service.listRuns().length,3);assert.equal(service.listConversations().length,1);
    assert.equal(service.getConversation(a3.agentId).status,'queued');
    assert.equal((await call(r0,'launch_task_agent',{taskId:t1.id})).isError,true);
    const child=runs.find(x=>x.cid===a1.agentId);assert.equal(child.id,codex.id);assert.notEqual(child.token,r0.token);
    assert.deepEqual(service.getConversation(child.cid).environmentIds,[allowed]);assert.deepEqual(service.getConversation(child.cid).connectorGrants,grants);
    assert.equal((await call(child,'execute_command',{environmentId:forbidden,command:'pwd'})).isError,true);
    assert.equal((await call(r0,'get_task_agent',{agentId:parent.id})).isError,true);
    child.success('API créée');
    await waitFor(()=>service.getConversation(a1.agentId).status==='completed');
    assert.equal(service.listTasks().find(t=>t.id===t1.id).status,'done');assert.equal((await value(r0,'get_task_agent',{agentId:a1.agentId})).result,'API créée');
    assert.equal(service.getConversation(a3.agentId).status,'queued');
    const second=runs.find(x=>x.cid===a2.agentId);
    await service.stop(second.cid);await waitFor(()=>service.getConversation(second.cid).status==='interrupted');
    assert.equal(service.listTasks().find(t=>t.id===t2.id).status,'interrupted');
    await service.resumeAgent(a2.agentId,{note:'Continue'},'owner');await waitFor(()=>runs.length===4);
    assert.equal(runs[3].cid,a2.agentId);runs[3].success('UI créée');await waitFor(()=>runs.length===5);
    assert.equal(runs[4].cid,a3.agentId);runs[4].success('Tests réussis');
    await waitFor(()=>service.getConversation(a3.agentId).status==='completed');
    assert.equal(service.listTasks().find(t=>t.id===t3.id).result,'Tests réussis');
    r0.success('Orchestration terminée');await waitFor(()=>service.getConversation(parent.id).status==='sleeping');
    await assert.rejects(()=>service.removeTask(t1.id),{status:409});
    await assert.rejects(()=>service.removeConversation(a1.agentId),{status:409});
    service.close();service=await createAgents(dir,options);
    assert.equal(service.listRuns().length,3);assert.equal(service.listTasks().find(t=>t.id===t3.id).status,'done');
  }finally{service?.close();await rm(dir,{recursive:true,force:true});}
});

test('Documents de projet : création de dossiers, fichier sans écrasement, renommage, suppression et confinement',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'pp-project-docs-')),root=join(temp,'project'),other=join(temp,'other');
  const exec=(action,path='',input)=>{const r=spawnSync(process.execPath,['-e',workspaceScript,'--',root,action,path],{input,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  try{
    await mkdir(other);await writeFile(join(other,'secret'),'secret');
    assert.ok(exec('mkdir','docs').data);assert.ok(exec('put','docs/notes.md','Bonjour').data);
    assert.ok(exec('put','docs/notes.md','Écraser').error);assert.equal(Buffer.from(exec('read','docs/notes.md').data.data,'base64').toString(),'Bonjour');
    assert.ok(exec('rename','docs/notes.md','plan.md').data);assert.ok(exec('remove-entry','docs').error);
    await symlink(other,join(root,'outside'));
    assert.ok(exec('put','outside/secret','Mauvais').error);assert.ok(exec('rename','docs/plan.md','../secret').error);
    assert.equal(await readFile(join(other,'secret'),'utf8'),'secret');
    assert.ok(exec('remove-entry','docs/plan.md').data);assert.ok(exec('remove-entry','docs').data);
  }finally{await rm(temp,{recursive:true,force:true});}
});
