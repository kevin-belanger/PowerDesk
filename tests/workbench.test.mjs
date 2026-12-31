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
import {contextDocuments,promptWithContext} from '../app/agent-context.mjs';
import {workspaceGuide} from '../app/agent-resources.mjs';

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
    assert.match(docs[0].value['AGENTS.md'],/Règles communes/);assert.ok(docs[0].value['AGENTS.md'].includes(workspaceGuide));assert.equal(docs[0].value['AGENTS.md'],docs[0].value['CLAUDE.md']);assert.match(docs[0].value['AGENTS.md'],new RegExp(project.id));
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

test('Ressources contextualisées : héritage, exclusions, découverte, création et approbations pendant le tour',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-resources-')),runs=[],docs=[],files=[],stops=[],commands=[],created=[];let releaseCommand;
  const newId='d'.repeat(64),remoteId='ssh-'+'e'.repeat(32),connectorId='01234567-0000-4000-8000-000000000011';
  const envs=[{id:allowed,name:'Projet développement',state:'running',memory:1024,cpus:1},{id:forbidden,name:'Autre usage',state:'running',memory:2048,cpus:2}];
  const conn=[{id:connectorId,name:'Git privé',kind:'git',readOnly:false,connected:true,config:{token:'secret-token'}}];
  const connectors={list:()=>conn,validate:grants=>grants||[],available:grants=>conn.filter(c=>grants.some(g=>g.id===c.id)).map(c=>({id:c.id,name:c.name,access:grants.find(g=>g.id===c.id).mode})),tools:async()=>[]};
  const info={MemTotal:8*1024**3,NCPU:4};
  const options={runtimeFactory:mockRuntime(runs,docs,files,stops),docker:{info:async()=>info},maxConcurrent:4,connectors,
    environments:{list:async()=>envs,command:async(id,cmd)=>{commands.push([id,cmd]);if(cmd==='attendre')await new Promise(resolve=>releaseCommand=resolve);return 'OK';},create:async config=>{created.push(config);const item={id:newId,kind:'docker',state:'running',...config};envs.push(item);return item;}},
    ssh:{listRemotes:()=>[{id:remoteId,name:'Autre VPS',kind:'ssh',state:'remote',username:'secret-user',password:'secret-password'}],command:async()=>{throw Error('Cette connexion ne doit pas être interrogée sans accès.');}},version:'test'};
  let service;
  try{
    service=await createAgents(dir,options);
    const a=await service.createAccount({provider:'claude',name:'Claude'});
    const project=await service.createProject({name:'Développement',environmentIds:[allowed],connectorGrants:[{id:connectorId,mode:'write'}]});
    const chat=await service.createConversation({accountId:a.id,name:'Principal',projectId:project.id});
    const other=await service.createConversation({accountId:a.id,name:'Autre conversation',environmentIds:[forbidden]});
    const peer=await service.createConversation({accountId:a.id,name:'Pair',projectId:project.id});
    await service.describeResource(forbidden,{description:'Production indépendante'});
    await service.editConversation(chat.id,{excludedConnectorIds:[connectorId]});
    assert.deepEqual(service.getConversation(chat.id).effectiveResources,{environmentIds:[allowed],connectorGrants:[]});
    assert.deepEqual(service.getConversation(peer.id).effectiveResources.connectorGrants,[{id:connectorId,mode:'write'}]);
    await service.editConversation(peer.id,{excludedEnvironmentIds:[allowed],connectorGrants:[{id:connectorId,mode:'read'}]});
    assert.deepEqual(service.getConversation(peer.id).effectiveResources,{environmentIds:[],connectorGrants:[{id:connectorId,mode:'read'}]});
    await service.send(chat.id,{text:'Travail'},'owner');await waitFor(()=>runs.length===1);
    const run=runs[0],initialized=await service.mcp('Bearer '+run.token,{id:1,method:'initialize',params:{}});assert.ok(initialized.result.instructions.includes(workspaceGuide));
    const call=async(name,args={})=>(await service.mcp('Bearer '+run.token,{id:1,method:'tools/call',params:{name,arguments:args}})).result;
    const value=async(name,args)=>{const result=await call(name,args);assert.equal(result.isError,false,result.content[0].text);return JSON.parse(result.content[0].text);};
    const approval=async(action,fields={})=>{const pending=await waitFor(()=>service.getConversation(chat.id).approvals[0]);service.answerApproval(chat.id,{id:pending.id,action,content:fields});return pending;};
    const context=await value('get_work_context');assert.equal(context.project.id,project.id);assert.equal(context.conversation.id,chat.id);assert.equal(context.workspaceGuide,workspaceGuide);assert.equal(context.sharedWorkspace,null);assert.deepEqual(context.environmentIds,[allowed]);assert.deepEqual(context.connectors,[]);
    const catalog=await value('list_available_environments');assert.equal(catalog.environments.find(e=>e.id===allowed).authorized,true);const busy=catalog.environments.find(e=>e.id===forbidden);assert.equal(busy.authorized,false);assert.equal(busy.description,'Production indépendante');assert.equal(busy.conversations[0].id,other.id);assert.equal(busy.memory,2048);assert.equal(catalog.environments.find(e=>e.id===allowed).conversations[0].status,'running');
    assert.ok(!JSON.stringify(catalog).includes('secret-user'));assert.ok(!JSON.stringify(catalog).includes('secret-password'));
    assert.ok(!JSON.stringify(await value('list_available_connectors')).includes('secret-token'));
    assert.equal((await call('get_host_resources',{hostId:remoteId})).isError,true);
    const host=await value('get_host_resources');assert.equal(host.dockerMemoryMiB,8192);assert.equal(host.dockerCpus,4);assert.equal(host.configuredMemoryMiB,3072);assert.equal(host.runningEnvironments,2);
    assert.equal((await call('execute_command',{environmentId:allowed,command:'pwd'})).isError,false);
    const command=call('execute_command',{environmentId:allowed,command:'attendre'});await waitFor(()=>releaseCommand);
    assert.equal((await service.resources()).environments.find(e=>e.id===allowed).conversations.find(c=>c.id===chat.id).inUse,true);
    releaseCommand();assert.equal((await command).isError,false);
    assert.equal((await service.resources()).environments.find(e=>e.id===allowed).conversations.find(c=>c.id===chat.id).inUse,false);
    assert.equal((await call('execute_command',{environmentId:forbidden,command:'pwd'})).isError,true);
    // Revocation from a project takes effect in an existing turn.
    await service.editProject(project.id,{environmentIds:[]});
    assert.equal((await call('execute_command',{environmentId:allowed,command:'pwd'})).isError,true);
    const denied=value('request_environment_access',{environmentId:forbidden,purpose:'Tester',scope:'conversation'});
    const review=await approval('decline');assert.match(review.message,/Production indépendante/);assert.match(review.message,/Autre conversation/);
    assert.equal((await denied).approved,false);
    assert.equal((await call('execute_command',{environmentId:forbidden,command:'pwd'})).isError,true);
    const approved=value('request_environment_access',{environmentId:allowed,purpose:'Développer',scope:'project'});
    await approval('accept',{scope:'project'});assert.equal((await approved).approved,true);
    assert.equal((await call('execute_command',{environmentId:allowed,command:'pwd'})).isError,false);
    assert.deepEqual(service.getProject(project.id).environmentIds,[allowed]);
    assert.deepEqual(service.getConversation(peer.id).effectiveResources.environmentIds,[]);
    const rejected=await call('request_environment_creation',{name:'Trop gros',image:'ubuntu:24.04',memory:16384,cpus:4,purpose:'Test'});
    assert.equal(rejected.isError,true);assert.match(rejected.content[0].text,/capacité/);assert.equal(created.length,0);
    assert.equal((await call('request_environment_creation',{name:'Distant',image:'ubuntu:24.04',memory:512,cpus:1,purpose:'Test',hostId:remoteId})).isError,true);
    const create=value('request_environment_creation',{name:'Sandbox',image:'ubuntu:24.04',memory:1024,cpus:1,purpose:'Tests isolés',scope:'conversation'});
    const confirm=await approval('accept',{scope:'conversation',memory:512,cpus:0.5});assert.match(confirm.message,/Serveur PowerPilot/);assert.equal(confirm.schema.properties.memory.default,1024);
    assert.equal((await create).id,newId);assert.deepEqual(created,[{name:'Sandbox',image:'ubuntu:24.04',memory:512,cpus:0.5}]);
    assert.equal((await call('execute_command',{environmentId:newId,command:'pwd'})).isError,false);
    assert.deepEqual(service.getConversation(peer.id).effectiveResources.environmentIds,[]);
    assert.equal((await service.resources()).environments.find(e=>e.id===newId).description,'Tests isolés');
    const connector=value('request_connector_access',{connectorId,mode:'write',purpose:'Lire le dépôt'});
    await approval('accept',{scope:'conversation',mode:'read'});assert.equal((await connector).access,'read');
    assert.deepEqual(await value('list_connectors'),[{id:connectorId,name:'Git privé',access:'read'}]);
    // A delegated agent receives only the effective permissions, not a broader project grant.
    const t=await value('create_work_task',{title:'Tâche'});
    const sub=await value('launch_task_agent',{taskId:t.id});await waitFor(()=>runs.length===2);
    assert.deepEqual(service.getConversation(sub.agentId).effectiveResources.connectorGrants,[{id:connectorId,mode:'read'}]);
    assert.deepEqual(service.getConversation(sub.agentId).effectiveResources.environmentIds,[allowed,newId]);
    runs[1].success();await waitFor(()=>service.getConversation(sub.agentId).status==='completed');
    run.success();await waitFor(()=>service.getConversation(chat.id).status==='sleeping');
    await service.removeConversation(other.id);assert.equal((await service.resources()).environments.find(e=>e.id===forbidden).conversations.length,0);assert.equal(envs.length,3);
    await service.forgetResource('environment',newId);assert.ok(!service.getConversation(chat.id).environmentIds.includes(newId));
    service.close();service=await createAgents(dir,options);
    assert.deepEqual(service.getProject(project.id).environmentIds,[allowed]);assert.equal(service.getConversation(peer.id).excludedEnvironmentIds[0],allowed);assert.equal((await service.resources()).environments.find(e=>e.id===forbidden).description,'Production indépendante');
  }finally{service?.close();await rm(dir,{recursive:true,force:true});}
});

test('Guide de travail souple : conversation indépendante, projet et session native',()=>{
  const c={id:'conversation-id',name:'Exemple',messages:[],instructions:'Consigne personnalisée'};
  const docs=contextDocuments(c,'/home/node/conversations/conversation-id');
  assert.equal(docs['AGENTS.md'],docs['CLAUDE.md']);
  assert.ok(docs['AGENTS.md'].includes(workspaceGuide));
  for(const phrase of ['Choisis librement','changement de moteur','shell natif','pas montés automatiquement','espace d’échange global','Consigne personnalisée'])assert.ok(docs['AGENTS.md'].includes(phrase),phrase);
  assert.ok(!docs['AGENTS.md'].includes('Dossier commun :'));
  const project=contextDocuments({...c,projectContext:{id:'project-id',name:'Projet',instructions:'Instructions communes'}},'/home/node/conversations/conversation-id');
  assert.ok(project['AGENTS.md'].includes('/conversations/project-id'));assert.ok(project['AGENTS.md'].includes('Instructions communes'));
  assert.match(promptWithContext({...c,sessionId:'session'},'Bonjour'),/Choisis le lieu de travail adapté/);
});
