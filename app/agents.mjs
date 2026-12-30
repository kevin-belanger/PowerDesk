import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {createAgentRuntimes} from './agent-runtimes.mjs';
import {createCodexAccounts} from './codex-accounts.mjs';
import {createClaudeAccounts} from './claude-accounts.mjs';
import {bounded,configOf,conversationConfig,summarizeActivity,nativeActivity,usageFrom} from './agent-conversation.mjs';

import {contextDocuments,promptWithContext,historyPage} from './agent-context.mjs';
import {migrateWorkbench,newProject,linkProject,projectOf,editProject,projectView,taskRecord,taskOf,taskView,taskBlocked,isAgent,activeAgent,updateRunTask} from './agent-workbench.mjs';
import {createApprovalQueue} from './connector-approvals.mjs';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const name=(value,max=80)=>{if(typeof value!=='string'||!value.trim()||value.length>max)throw fail(400,'Nom invalide');return value.trim();};
const sessionId=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/i.test(value);
const connectorTools=[
  {name:'list_connectors',description:'Liste uniquement les services connectés autorisés pour cette conversation PowerPilot.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'list_connector_tools',description:'Consulte le catalogue et les schémas des outils d’un connecteur autorisé. Pagination offset/limit, recherche facultative.',inputSchema:{type:'object',properties:{connectorId:{type:'string'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:50},query:{type:'string'}},required:['connectorId'],additionalProperties:false}},
  {name:'call_connector_tool',description:'Appelle un outil d’un connecteur autorisé. Utilise le nom exact et ses arguments obtenus avec list_connector_tools. Les approbations sont présentées à l’utilisateur dans PowerPilot.',inputSchema:{type:'object',properties:{connectorId:{type:'string'},tool:{type:'string'},arguments:{type:'object',additionalProperties:true}},required:['connectorId','tool','arguments'],additionalProperties:false}}
];
const tools=[
  {name:'read_conversation_history',description:'Lit les messages conservés de cette conversation PowerPilot, y compris ceux des anciens moteurs. Pagination par offset (0 par défaut), limite de 1 à 15. Pour lire intégralement un message abrégé, indique messageIndex et charOffset.',inputSchema:{type:'object',properties:{offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:15},messageIndex:{type:'integer',minimum:0},charOffset:{type:'integer',minimum:0}},additionalProperties:false}},
  {name:'list_environments',description:'Liste les environnements PowerPilot autorisés pour cette conversation.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'execute_command',description:'Exécute une commande shell dans un environnement PowerPilot autorisé. Utilise son identifiant exact, obtenu avec list_environments.',inputSchema:{type:'object',properties:{environmentId:{type:'string'},command:{type:'string'}},required:['environmentId','command'],additionalProperties:false}}
];
const workTools=[
  {name:'list_work_tasks',description:'Liste les tâches du projet ou celles déléguées depuis cette conversation indépendante, avec leurs exécutions.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'create_work_task',description:'Crée une tâche dans le contexte courant. Les dépendances doivent être des identifiants de tâches visibles.',inputSchema:{type:'object',properties:{title:{type:'string'},description:{type:'string'},deliverables:{type:'string'},priority:{enum:['low','normal','high','urgent']},dependencies:{type:'array',items:{type:'string'}}},required:['title'],additionalProperties:false}},
  {name:'update_work_task',description:'Met à jour le statut ou la description d’une tâche visible qui n’a pas d’agent actif.',inputSchema:{type:'object',properties:{taskId:{type:'string'},status:{enum:['todo','in_progress','done','failed','interrupted','cancelled']},description:{type:'string'}},required:['taskId'],additionalProperties:false}},
  {name:'list_engines',description:'Liste les moteurs configurés pour déléguer à un autre moteur. Le compte courant est utilisé par défaut.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'launch_task_agent',description:'Démarre ou met en file un agent autonome sur une tâche visible. Il hérite des accès de la conversation appelante. Retourne immédiatement ; consulte get_task_agent pour le résultat.',inputSchema:{type:'object',properties:{taskId:{type:'string'},accountId:{type:'string'}},required:['taskId'],additionalProperties:false}},
  {name:'get_task_agent',description:'Consulte l’état et le dernier compte rendu d’un agent attaché à une tâche visible. Ne bloque pas en attendant son résultat.',inputSchema:{type:'object',properties:{agentId:{type:'string'}},required:['agentId'],additionalProperties:false}},
  {name:'list_project_files',description:'Liste les fichiers dans le dossier commun du projet actuel.',inputSchema:{type:'object',properties:{path:{type:'string'}},additionalProperties:false}},
  {name:'read_project_file',description:'Lit un fichier texte du projet courant (extrait borné).',inputSchema:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}},
  {name:'write_project_file',description:'Crée un nouveau fichier texte dans le projet courant sans écraser un fichier existant.',inputSchema:{type:'object',properties:{path:{type:'string'},text:{type:'string'}},required:['path','text'],additionalProperties:false}}
];
export async function createAgents(dataDir,{docker,environments,ssh,version,sharedPath,hostDir,connectors,runtimeFactory=createAgentRuntimes,idleMs=900000,maxConcurrent=4}){
  const folder=resolve(dataDir,'agents'),file=resolve(folder,'state.json');
  await mkdir(folder,{recursive:true,mode:0o700});
  let state=await readFile(file,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return {accounts:[],conversations:[]};throw e;});
  let queue=Promise.resolve();
  const needsMigration=migrateWorkbench(state);
  function mutate(fn){
    const job=queue.then(async()=>{
      const next=structuredClone(state),result=fn(next),tmp=file+'.tmp';
      await writeFile(tmp,JSON.stringify(next),{mode:0o600});await rename(tmp,file);state=next;return result;
    });queue=job.catch(()=>{});return job;
  }
  if(needsMigration)await mutate(()=>{});
  const account=id=>{const row=state.accounts.find(a=>a.id===id);if(!row)throw fail(404,'Compte IA introuvable');return row;};
  const conversation=id=>{const row=state.conversations.find(c=>c.id===id);if(!row)throw fail(404,'Conversation introuvable');return row;};
  const runtime=runtimeFactory(docker,{account,sharedPath,hostDir,idleMs});
  const codex=createCodexAccounts(runtime,ssh,{version}),claude=createClaudeAccounts(runtime,ssh);
  const jobs=new Map(),tokens=new Map(),authChecks=new Map(),deleting=new Set(),removingConversations=new Set(),fileOps=new Map(),switching=new Map();
  function availableAccount(id){
    const row=account(id);
    if(deleting.has(id))throw fail(409,'Suppression du compte IA en cours.');
    return row;
  }
  // Les tâches en cours au moment d'une mise à jour ne sont pas relancées automatiquement.
  const interrupted=state.conversations.filter(c=>c.status==='running'||isAgent(c)&&c.status==='queued');
  if(interrupted.length)await mutate(s=>{for(const c of s.conversations)if(c.status==='running'||isAgent(c)&&c.status==='queued'){c.status='interrupted';c.error='Le serveur a redémarré. La session peut être reprise.';updateRunTask(s,c,'interrupted');}});
  // Annule un éventuel processus orphelin sans réveiller un compte arrêté.
  for(const c of interrupted.filter(c=>c.accountId&&c.status==='running'))await runtime.stopTurn?.(c.accountId,c.id).catch(e=>console.error('Reprise IA : '+e.message));
  const timer=setInterval(()=>runtime.sweep(state.accounts.filter(a=>!deleting.has(a.id)).map(a=>a.id)).catch(e=>console.error('Veille IA : '+e.message)),30000);timer.unref();
  async function allowedEnvironments(ids){
    const local=await environments.list().catch(()=>[]);
    return [...local,...ssh.listRemotes()].filter(e=>ids.includes(e.id)&&e.state!=='unconfigured');
  }
  const engineOf=c=>state.accounts.find(a=>a.id===c.accountId);
  const attribution=a=>({accountId:a.id,provider:a.provider,name:a.name});
  const projectContext=c=>c.projectId?state.projects.find(p=>p.id===c.projectId):null;
  const withProject=c=>({...c,projectContext:projectContext(c)});
  const view=c=>{const {seed,queuedPrompt,...publicConversation}=c;return {...publicConversation,...configOf(c),provider:engineOf(c)?.provider||null,accountName:engineOf(c)?.name||'Aucun moteur',
    status:jobs.has(c.id)?'running':switching.has(c.id)?'switching':c.status,connectorGrants:c.connectorGrants||[],approvals:jobs.get(c.id)?.approvals.list()||[],partial:jobs.get(c.id)?.partial||'',
    activity:[...(c.activity||[]),...(jobs.get(c.id)?.activity||[])].slice(-150),usage:jobs.get(c.id)?.usage||c.usage||null,
    workspace:'/home/node/conversations/'+c.id};};
  const summary=c=>({id:c.id,name:c.name,accountId:c.accountId,status:jobs.has(c.id)?'running':switching.has(c.id)?'switching':c.status,updatedAt:c.updatedAt,project:c.project||'',projectId:c.projectId||null,kind:c.kind||'conversation',pinned:!!c.pinned,archived:!!c.archived,provider:engineOf(c)?.provider||null,accountName:engineOf(c)?.name||c.engineHistory?.at(-1)?.name||'Aucun moteur',messageCount:c.messages.length,assistantMessageCount:c.messages.filter(m=>m.role==='assistant').length,approvalCount:jobs.get(c.id)?.approvals.list().length||0});
  const usableConversation=id=>{const c=conversation(id);if(c.accountId)availableAccount(c.accountId);if(switching.has(id))throw fail(409,'Changement de moteur en cours.');if(removingConversations.has(id))throw fail(409,'Suppression de la conversation en cours.');return c;};
  async function validateEnvironments(value){
    const ids=Array.isArray(value)?[...new Set(value)]:[];
    if(ids.length>100||ids.some(id=>typeof id!=='string'||!/^(?:[a-f0-9]{64}|ssh-[a-f0-9]{32})$/.test(id)))throw fail(400,'Environnements invalides');
    if((await allowedEnvironments(ids)).length!==ids.length)throw fail(400,'Un environnement sélectionné n’existe plus.');
    return ids;
  }
  function retireEngine(row,a,reason){
    if(!a)return;
    const engine=attribution(a);
    for(const m of row.messages)if(m.role==='assistant'&&!m.engine)m.engine=engine;
    row.engineHistory=[...(row.engineHistory||[]),{...engine,sessionId:row.sessionId||null,model:row.model||'',effort:row.effort||'',at:Date.now(),messageCount:row.messages.length,reason}];
    row.sessionId=null;row.model='';row.effort='';row.usage=null;row.error='';
  }
  const updateConversation=(id,fn)=>mutate(s=>fn(s.conversations.find(c=>c.id===id)));
  // Metadata requests and login checks share the same per-account RPC queue.
  // Quota polling must not race a conversation starting or a model catalogue read.
  async function accountOperation(id,fn){
    availableAccount(id);
    const prior=authChecks.get(id)||Promise.resolve();
    const check=prior.catch(()=>{}).then(()=>fn(availableAccount(id)));
    authChecks.set(id,check);
    try{return await check;}finally{if(authChecks.get(id)===check)authChecks.delete(id);}
  }
  async function authStatus(id,owner){
    return accountOperation(id,a=>a.provider==='codex'?codex.status(id,owner):claude.status(id));
  }
  async function run(c,prompt,job,owner){
    const a=account(c.accountId),token=randomBytes(32).toString('hex');
    let release=()=>{};
    tokens.set(token,{allowed:c.environmentIds,grants:c.connectorGrants||[],job,token,conversationId:c.id,owner,delegated:0});job.token=token;
    summarizeActivity(job,{label:'Préparation du moteur',state:'running',key:'prepare'},token);
    let nativeId=c.sessionId,answer='',stderr='',failure='',exitCode,contextReady=false;
    try{
      release=runtime.lease(a.id);
      const info=await authStatus(a.id,owner);
      if(job.cancelled)throw Error('Interrompu.');
      if(!info.connected||info.method!==(a.provider==='codex'?'chatgpt':'claude.ai'))throw Error('Connecte ce compte à un abonnement dans Moteurs IA.');
      const cwd='/home/node/conversations/'+c.id;
      // Persist a portable handoff before invoking a new or resumed CLI session.
      if(c.projectId&&runtime.workspace)await runtime.workspace(null,c.projectId,'list','');
      await runtime.writeContext(a.id,c.id,contextDocuments(withProject(c),cwd));contextReady=true;
      if(job.cancelled)throw Error('Interrompu.');
      let argv;
      if(a.provider==='codex'){
        argv=['codex','exec','--json','--skip-git-repo-check','--dangerously-bypass-approvals-and-sandbox',
          '-c','mcp_servers.powerpilot.command="node"','-c','mcp_servers.powerpilot.args=["/powerpilot/mcp-bridge.mjs"]','-c','mcp_servers.powerpilot.env_vars=["POWERPILOT_MCP_TOKEN"]','-c','mcp_servers.powerpilot.tool_timeout_sec=600',
          ...(c.model?['--model',c.model]:[]),...(c.effort?['-c','model_reasoning_effort='+JSON.stringify(c.effort)]:[]),
          ...(nativeId?['resume',nativeId]:[]),'--',promptWithContext(withProject(c),prompt)];
      }else{
        const config=JSON.stringify({mcpServers:{powerpilot:{type:'stdio',command:'node',args:['/powerpilot/mcp-bridge.mjs'],env:{POWERPILOT_MCP_TOKEN:token}}}});
        argv=['claude','-p','--verbose','--output-format','stream-json','--include-partial-messages','--strict-mcp-config','--mcp-config',config,'--permission-mode','bypassPermissions',...(c.model?['--model',c.model]:[]),...(c.effort?['--effort',c.effort]:[]),...(nativeId?['--resume',nativeId]:[]),'--',promptWithContext(withProject(c),prompt)];
      }
      summarizeActivity(job,{label:'Moteur prêt',state:'completed',key:'prepare'},token);
      const transport=await runtime.startTurn(a.id,c.id,argv,token);job.transport=transport;
      if(job.cancelled)await transport.cancel();
      transport.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-1500);});
      const lines=createInterface({input:transport.stdout,crlfDelay:Infinity});
      let receivedResult=false;
      for await(const line of lines){
        let event;try{event=JSON.parse(line);}catch{continue;}
        for(const entry of nativeActivity(a.provider,event)){
          // Connector inputs and returned mail/files must not be copied to the activity journal.
          if(/(?:list_connectors|list_connector_tools|call_connector_tool)/.test(entry.label||'')){if(entry.key)job.privateActivity.add(entry.key);continue;}
          if(job.privateActivity.has(entry.key))continue;
          summarizeActivity(job,entry,token);
        }
        const usage=usageFrom(a.provider,event);if(usage)job.usage=usage;
        if(a.provider==='claude'&&event.type==='stream_event'&&event.event?.type==='content_block_delta'&&event.event.delta?.type==='text_delta'){
          job.partial=(job.partial+event.event.delta.text).replaceAll(token,'[masqué]').slice(0,200000);
        }
        const id=a.provider==='codex'?event.type==='thread.started'&&event.thread_id:event.session_id;
        if(sessionId(id)&&nativeId!==id){nativeId=id;await updateConversation(c.id,row=>{row.sessionId=id;});}
        if(a.provider==='codex'){
          if(['item.updated','item.completed'].includes(event.type)&&event.item?.type==='agent_message'&&typeof event.item.text==='string'){
            job.partial=event.item.text.replaceAll(token,'[masqué]').slice(0,200000);
            if(event.type==='item.completed')answer=job.partial;
          }
          if(event.type==='turn.completed')receivedResult=true;
          if(event.type==='turn.failed')failure=event.error?.message||'Le tour Codex a échoué.';
        }else{
          if(event.type==='assistant')job.partial=(event.message?.content||[]).filter(x=>x.type==='text').map(x=>x.text).join('\n')||job.partial;
          job.partial=job.partial.replaceAll(token,'[masqué]');
          if(event.type==='result'){receivedResult=true;answer=event.result||job.partial;if(event.is_error)failure=answer||'Claude Code a échoué.';}
        }
      }
      exitCode=await transport.done;
      if(!job.cancelled&&(exitCode!==0||!receivedResult||failure))throw Error(failure||'Le moteur IA a quitté sans terminer (code '+exitCode+'). '+stderr);
    }catch(e){failure=e.message;}
    finally{
      tokens.delete(token);job.controller.abort();job.approvals.cancel();
      try{
        await mutate(s=>{const row=s.conversations.find(row=>row.id===c.id);
          row.status=job.cancelled?'interrupted':failure?'error':isAgent(row)?'completed':'sleeping';
          row.error=job.cancelled?'Tour interrompu.':failure.replaceAll(token,'[masqué]').slice(0,2000);
          if(answer||job.partial)row.messages.push({role:'assistant',text:(answer||job.partial).replaceAll(token,'[masqué]').slice(0,200000),at:Date.now(),engine:attribution(a)});
          row.activity=[...(row.activity||[]),...job.activity.map(a=>a.state==='running'?{...a,state:job.cancelled?'interrupted':failure?'error':'completed'}:a)].slice(-150);
          if(job.usage)row.usage=job.usage;
          row.updatedAt=Date.now();
          updateRunTask(s,row,job.cancelled?'interrupted':failure?'failed':'done');
        });
        if(contextReady)await runtime.writeContext(a.id,c.id,contextDocuments(withProject(conversation(c.id)),'/home/node/conversations/'+c.id)).catch(e=>console.warn('Contexte portable : '+e.message));
      }finally{jobs.delete(c.id);release();scheduleDrain();}
    }
  }
  // Autonomous jobs reuse the existing CLI runtime and transcript, but have distinct
  // task/run identities and are not part of the interactive conversation list.
  let draining=false,closed=false;
  const owners=new Map();
  function scheduleDrain(){
    if(closed||draining)return;
    draining=true;
    queueMicrotask(async()=>{
      try{
        while(!closed&&jobs.size<maxConcurrent){
          const pending=state.conversations.filter(c=>isAgent(c)&&c.status==='queued'&&!taskBlocked(state,taskOf(state,c.taskId))).sort((a,b)=>['low','normal','high','urgent'].indexOf(taskOf(state,b.taskId).priority)-['low','normal','high','urgent'].indexOf(taskOf(state,a.taskId).priority)||a.createdAt-b.createdAt)[0];
          if(!pending)break;
          const owner=owners.get(pending.id);owners.delete(pending.id);
          try{await startTurn(pending.id,pending.queuedPrompt,owner,true);}
          catch(e){
            if(jobs.size>=maxConcurrent){owners.set(pending.id,owner);break;}
            await mutate(s=>{const c=s.conversations.find(c=>c.id===pending.id);if(c?.status==='queued'){c.status='error';c.error=e.message;updateRunTask(s,c,'failed');}});
          }
        }
      }catch(e){console.error('File des agents : '+e.message);}
      finally{draining=false;}
    });
  }
  async function startTurn(id,prompt,owner,autonomous=false){
    const c=usableConversation(id);
    if(isAgent(c)&&(!autonomous||c.status!=='queued'))throw fail(409,'Utilise les commandes de gestion de cet agent.');
    if(!c.accountId)throw fail(409,'Choisis un moteur IA pour poursuivre cette conversation.');
    if(c.archived)throw fail(409,'Restaure la conversation archivée avant d’envoyer un message.');
    if(fileOps.get(id))throw fail(409,'Attends la fin des opérations de fichiers.');
    if(typeof prompt!=='string'||!prompt.trim()||prompt.length>30000)throw fail(400,'Message invalide (maximum 30 000 caractères).');
    if(jobs.has(id)||jobs.size>=maxConcurrent)throw fail(409,'Limite de '+maxConcurrent+' tâches simultanées atteinte ou conversation déjà active.');
    const job={accountId:c.accountId,partial:'',cancelled:false,activity:[],usage:null,controller:new AbortController(),approvals:createApprovalQueue(),privateActivity:new Set()};
    jobs.set(id,job);
    try{await mutate(s=>{const row=s.conversations.find(x=>x.id===id);
      if(autonomous&&row.status!=='queued')throw fail(409,'Agent annulé.');
      row.status='running';row.error='';row.messages.push({role:'user',text:prompt,at:Date.now()});row.updatedAt=Date.now();
      if(row.autoTitle){row.name=prompt.trim().replace(/\s+/g,' ').slice(0,65);row.autoTitle=false;}row.draft='';
      delete row.queuedPrompt;updateRunTask(s,row,'running');
    });}catch(e){jobs.delete(id);throw e;}
    run(c,prompt,job,owner).catch(e=>console.error('Conversation IA : '+e.message));return {accepted:true};
  }
  const agentPrompt=(t,note='')=>('Exécute cette tâche de manière autonome. Vérifie le résultat, enregistre les livrables dans le dossier du projet s’il existe, sinon dans ton dossier de travail. Termine par un compte rendu factuel, les tests ou vérifications et les limites. Si tu délègues, consulte l’état des agents et ne déclare pas leurs tâches terminées sans résultat.\n\nObjectif : '+t.title+'\n'+t.description+'\nLivrables : '+t.deliverables+(note?'\n\nConsigne de reprise : '+note:'')).slice(0,30000);
  function scopedTasks(c){return state.tasks.filter(t=>c.projectId?t.projectId===c.projectId:!t.projectId&&(t.sourceConversationId===c.id||t.id===c.taskId));}
  const api={
    listProjects(){return state.projects.map(p=>projectView(state,p));},
    getProject(id){return projectView(state,projectOf(state,id));},
    async createProject(body){const p=newProject(body);return mutate(s=>{s.projects.push(p);return projectView(s,p);});},
    async editProject(id,body){return mutate(s=>projectView(s,editProject(s,id,body)));},
    async projectFiles(id,action,path='',input){
      projectOf(state,id);
      if(!['list','read','put','mkdir','rename','remove-entry'].includes(action))throw fail(400,'Action fichier invalide.');
      return runtime.workspace(null,id,action,path,input);
    },
    listTasks(){return state.tasks.map(t=>taskView(state,t));},
    async createTask(body,source=null){
      return mutate(s=>{
        const origin=source||body.sourceConversationId;
        const c=origin?s.conversations.find(x=>x.id===origin):null;
        if(origin&&!c)throw fail(404,'Conversation source introuvable.');
        const t=taskRecord(s,c?{...body,projectId:c.projectId||null}:body);if(c)t.sourceConversationId=c.id;
        s.tasks.push(t);return taskView(s,t);
      });
    },
    async editTask(id,body){
      const result=await mutate(s=>{
        const t=taskOf(s,id);
        if(s.conversations.some(c=>c.taskId===id&&activeAgent(c)))throw fail(409,'Interromps l’agent avant de modifier sa tâche.');
        const next=taskRecord(s,body,t);
        if(next.projectId!==t.projectId&&s.conversations.some(c=>c.taskId===id))throw fail(409,'Cette tâche a déjà un historique d’exécution.');
        Object.assign(t,next);return taskView(s,t);
      });scheduleDrain();return result;
    },
    async removeTask(id){
      return mutate(s=>{taskOf(s,id);if(s.tasks.some(t=>t.dependencies.includes(id))||s.conversations.some(c=>c.taskId===id))throw fail(409,'Cette tâche a des dépendants ou un historique. Annule-la plutôt.');s.tasks=s.tasks.filter(t=>t.id!==id);return {ok:true};});
    },
    listRuns(){return state.conversations.filter(isAgent).map(c=>({...summary(c),taskId:c.taskId,parentConversationId:c.parentConversationId||null,createdAt:c.createdAt,depth:c.depth||0}));},
    async launchAgent(body,owner,parent=null){
      const t=taskOf(state,body.taskId),source=parent||(body.inheritFrom?conversation(body.inheritFrom):null),accountId=body.accountId||source?.accountId;
      availableAccount(accountId);
      if(source&&!(scopedTasks(source).some(x=>x.id===t.id)))throw fail(403,'Cette tâche n’est pas accessible.');
      const depth=source?(source.depth||0)+1:0;
      if(depth>3)throw fail(409,'Profondeur de délégation maximale atteinte.');
      const ids=source?source.environmentIds:await validateEnvironments(body.environmentIds);
      const grants=source?(source.connectorGrants||[]):connectors?connectors.validate(body.connectorGrants):[];
      const c={id:randomUUID(),kind:'agent',taskId:t.id,projectId:t.projectId,project:t.projectName||state.projects.find(p=>p.id===t.projectId)?.name||'',parentConversationId:source?.id||null,depth,accountId,name:t.title.slice(0,80),instructions:source?.instructions||bounded(body.instructions??'',20000,'Instructions'),environmentIds:ids,connectorGrants:grants,sessionId:null,messages:[],status:'queued',error:'',createdAt:Date.now(),updatedAt:Date.now(),...conversationConfig({project:t.projectName||state.projects.find(p=>p.id===t.projectId)?.name||'',model:body.model||'',effort:body.effort||''}),activity:[],queuedPrompt:agentPrompt(t)};
      await mutate(s=>{
        availableAccount(accountId);const current=taskOf(s,t.id);
        if(current.status==='done'||current.status==='cancelled')throw fail(409,'Rouvre cette tâche avant de lancer un agent.');
        if(current.projectId!==c.projectId||current.updatedAt!==t.updatedAt)throw fail(409,'La tâche a changé. Réessaie.');
        if(s.conversations.some(x=>x.taskId===t.id&&activeAgent(x)))throw fail(409,'Un agent exécute déjà cette tâche.');
        if(s.conversations.filter(activeAgent).length>=30)throw fail(409,'File d’agents pleine.');
        s.conversations.push(c);updateRunTask(s,c,'queued');
      });
      owners.set(c.id,owner);scheduleDrain();return view(c);
    },
    async resumeAgent(id,body,owner){
      const c=conversation(id);if(!isAgent(c)||!['interrupted','error','cancelled'].includes(c.status))throw fail(409,'Cet agent ne peut pas être repris.');
      availableAccount(c.accountId);
      const note=bounded(body.note??'',8000,'Consigne');
      await mutate(s=>{const row=s.conversations.find(x=>x.id===id),t=taskOf(s,row.taskId);
        if(!['interrupted','error','cancelled'].includes(row.status)||s.conversations.some(x=>x.taskId===t.id&&activeAgent(x)))throw fail(409,'Une exécution est déjà active.');
        if(t.status==='done'||t.status==='cancelled'&&row.status!=='cancelled')throw fail(409,'Rouvre cette tâche avant de reprendre un agent.');
        if(s.conversations.filter(activeAgent).length>=30)throw fail(409,'File d’agents pleine.');
        row.queuedPrompt=agentPrompt(t,note||'Reprends le travail en tenant compte du contexte et des fichiers existants.');row.status='queued';row.error='';row.updatedAt=Date.now();updateRunTask(s,row,'queued');
      });owners.set(id,owner);scheduleDrain();return {ok:true};
    },
    async listAccounts(){
      return Promise.all(state.accounts.map(async a=>({
        ...a,conversationCount:state.conversations.filter(c=>c.accountId===a.id&&!isAgent(c)).length,agentCount:state.conversations.filter(c=>c.accountId===a.id&&isAgent(c)).length,
        ...(deleting.has(a.id)?{state:'deleting'}:await runtime.status(a.id).catch(e=>({state:'error',error:e.message})))
      })));
    },
    async createAccount(body){
      if(!['codex','claude'].includes(body.provider))throw fail(400,'Fournisseur invalide');
      const a={id:randomBytes(32).toString('hex'),name:name(body.name),provider:body.provider,createdAt:Date.now()};
      await mutate(s=>s.accounts.push(a));runtime.ensure(a.id).catch(()=>{});return a;
    },
    async removeAccount(id){
      const a=availableAccount(id);
      if([...switching.values()].some(t=>t.from===id||t.to===id))throw fail(409,'Changement de moteur en cours.');
      if(state.conversations.some(c=>c.accountId===id&&c.status==='queued')||[...jobs.values()].some(j=>j.accountId===id)||state.conversations.some(c=>c.accountId===id&&(removingConversations.has(c.id)||fileOps.get(c.id))))throw fail(409,'Interromps les opérations de ce compte avant de le supprimer.');
      if(authChecks.has(id))throw fail(409,'Attends la fin de la vérification du compte.');
      deleting.add(id);
      try{
        await runtime.remove(id);
        return await mutate(s=>{
          const attached=s.conversations.filter(c=>c.accountId===id);
          for(const c of attached){const {error,usage}=c;retireEngine(c,a,'account-removed');c.accountId=null;if(isAgent(c)){c.error=error;c.usage=usage;}else c.status='unassigned';c.updatedAt=Date.now();}
          s.accounts=s.accounts.filter(a=>a.id!==id);
          return {ok:true,preservedConversations:attached.filter(c=>!isAgent(c)).length,deletedConversations:0,...(attached.some(isAgent)?{preservedAgents:attached.filter(isAgent).length}:{})};
        });
      }finally{deleting.delete(id);}
    },
    prepare(id){availableAccount(id);runtime.ensure(id).catch(()=>{});return {ok:true};},
    status:authStatus,
    async login(id,owner){return accountOperation(id,a=>{if(a.provider!=='codex')throw fail(400,'Utilise le terminal Claude.');return codex.begin(id,owner);});},
    poll:(id,owner)=>codex.poll(id,owner),cancelLogin:(id,owner)=>codex.cancel(id,owner),
    async logout(id){return accountOperation(id,a=>{if(state.conversations.some(c=>c.accountId===id&&c.status==='queued')||[...jobs.values()].some(j=>j.accountId===id))throw fail(409,'Interromps les conversations avant de déconnecter ce compte.');return (a.provider==='codex'?codex:claude).logout(id);});},
    terminal(id){availableAccount(id);return runtime.terminal(id);},
    listConversations(search=''){const q=String(search).slice(0,160).toLowerCase().trim();return state.conversations.filter(c=>!isAgent(c)&&(!q||[c.name,c.project,c.instructions,...c.messages.map(m=>m.text)].some(t=>String(t||'').toLowerCase().includes(q)))).map(summary);},
    getConversation:id=>view(conversation(id)),
    async createConversation(body){
      availableAccount(body.accountId);
      const ids=await validateEnvironments(body.environmentIds);
      const connectorGrants=connectors?connectors.validate(body.connectorGrants):[];
      const instructions=body.instructions||'';
      if(typeof instructions!=='string'||instructions.length>20000)throw fail(400,'Instructions trop longues');
      const c={id:randomUUID(),accountId:body.accountId,name:name(typeof body.name==='string'&&!body.name.trim()?'Nouvelle conversation':body.name||'Nouvelle conversation'),instructions,environmentIds:ids,connectorGrants,sessionId:null,messages:[],status:'sleeping',error:'',updatedAt:Date.now(),...conversationConfig({...body,autoTitle:typeof body.name!=='string'||!body.name.trim()}),activity:[]};
      await mutate(s=>{
        availableAccount(c.accountId);
        Object.assign(c,linkProject(s,body));s.conversations.push(c);
      });return c;
    },
    async editConversation(id,body){
      const c=usableConversation(id);
      const changes={};
      const projectChange=Object.hasOwn(body,'projectId')||Object.hasOwn(body,'project');
      if(isAgent(c)&&('archived'in body||'pinned'in body))throw fail(409,'Les exécutions sont conservées dans l’historique des tâches.');
      if(projectChange&&(jobs.has(id)||isAgent(c)))throw fail(409,'Le projet ne peut pas être modifié pendant cette exécution.');
      for(const key of ['name','pinned','archived','draft','memory','model','effort','instructions','environmentIds','connectorGrants']){
        if(!Object.hasOwn(body,key))continue;
        if(['memory','model','effort','instructions','environmentIds','connectorGrants'].includes(key)&&(jobs.has(id)||c.status==='queued'))throw fail(409,'Attends la fin de la tâche pour modifier la configuration.');
        if(key==='name'){changes.name=name(body.name);changes.autoTitle=false;}
        else if(key==='instructions')changes.instructions=bounded(body.instructions,20000,'Instructions');
        else if(key==='environmentIds')changes.environmentIds=await validateEnvironments(body.environmentIds);
        else if(key==='connectorGrants')changes.connectorGrants=connectors?connectors.validate(body.connectorGrants):[];
        else changes[key]=conversationConfig({...configOf(c),[key]:body[key]})[key];
      }
      return mutate(s=>{const row=s.conversations.find(c=>c.id===id);usableConversation(id);if(projectChange){if(jobs.has(id))throw fail(409,'Conversation active.');Object.assign(changes,linkProject(s,body,row.projectId));}if(jobs.has(id)&&['memory','model','effort','instructions','environmentIds','connectorGrants'].some(k=>Object.hasOwn(changes,k)))throw fail(409,'Conversation active.');Object.assign(row,changes);return view(row);});
    },
    async switchEngine(id,body){
      const c=usableConversation(id),target=availableAccount(body.accountId);
      if(c.accountId===target.id)return view(c);
      if(c.status==='queued'||jobs.has(id)||fileOps.get(id))throw fail(409,'Termine ou interromps la tâche et les opérations de fichiers avant de changer de moteur.');
      switching.set(id,{from:c.accountId,to:target.id});
      try{
        // Migrate the outgoing workspace before changing ownership. No authentication
        // or model call is needed, even if its subscription no longer works.
        if(c.accountId)await runtime.migrate(c.accountId);
        await updateConversation(id,row=>{
          const a=engineOf(row);availableAccount(target.id);
          retireEngine(row,a,'engine-changed');
          row.accountId=target.id;if(!isAgent(row))row.status='sleeping';row.updatedAt=Date.now();
        });
      }finally{switching.delete(id);}
      return view(conversation(id));
    },
    async removeConversation(id){
      const c=usableConversation(id);if(isAgent(c))throw fail(409,'L’historique d’un agent est conservé avec sa tâche.');if(jobs.has(id)||fileOps.get(id))throw fail(409,'Interromps d’abord cette conversation et attends la fin des opérations de fichiers.');
      removingConversations.add(id);
      try{if(runtime.workspace)await runtime.workspace(c.accountId,id,'remove');await mutate(s=>{s.conversations=s.conversations.filter(c=>c.id!==id);});return {ok:true};}
      finally{removingConversations.delete(id);}
    },
    async branchConversation(id,body){
      const c=usableConversation(id);
      const end=body.index??c.messages.length;
      if(!Number.isInteger(end)||end<0||end>c.messages.length)throw fail(400,'Position invalide.');
      const messages=structuredClone(c.messages.slice(0,end));
      const seed=messages.map(m=>m.role+': '+m.text).join('\n\n').slice(-60000);
      const branch={...c,...configOf(c),kind:'conversation',taskId:null,parentConversationId:null,depth:0,id:randomUUID(),name:name(body.name||('Branche · '+c.name).slice(0,80)),sessionId:null,messages,seed,activity:[],usage:null,pinned:false,archived:false,draft:'',autoTitle:false,engineHistory:[],status:c.accountId?'sleeping':'unassigned',error:'',updatedAt:Date.now()};
      await mutate(s=>{usableConversation(id);s.conversations.push(branch);});return view(branch);
    },
    async workspace(id,action,path='',input){
      const c=usableConversation(id);
      if((jobs.has(id)||c.status==='queued')&&['upload','shared'].includes(action))throw fail(409,'Attends la fin du tour pour joindre un fichier.');
      fileOps.set(id,(fileOps.get(id)||0)+1);
      try{return await runtime.workspace(c.accountId,id,action,path,input);}
      finally{const count=(fileOps.get(id)||1)-1;if(count)fileOps.set(id,count);else fileOps.delete(id);}
    },
    async models(id){return accountOperation(id,a=>{if(a.provider!=='codex')throw fail(422,'Catalogue direct indisponible pour ce fournisseur.');return codex.models(id);});},
    async quota(id){return accountOperation(id,a=>{if(a.provider!=='codex')throw fail(422,'Quota direct indisponible pour ce fournisseur.');return codex.quota(id);});},
    send:(id,body,owner)=>startTurn(id,body.text,owner),
    async stop(id){
      const c=conversation(id);const job=jobs.get(id);
      if(c.status==='queued'&&!job){owners.delete(id);await mutate(s=>{const row=s.conversations.find(x=>x.id===id);if(row.status==='queued'){row.status='cancelled';row.updatedAt=Date.now();delete row.queuedPrompt;updateRunTask(s,row,'cancelled');}});scheduleDrain();}
      if(job){job.cancelled=true;job.controller.abort();job.approvals.cancel();if(job.token)tokens.delete(job.token);await job.transport?.cancel();}
      return {ok:true};
    },
    answerApproval(id,body){conversation(id);const job=jobs.get(id);if(!job)throw fail(404,'Aucune tâche active.');return job.approvals.answer(body.id,body);},
    async mcp(authorization,message){
      const token=authorization?.startsWith('Bearer ')?authorization.slice(7):'';
      const permission=tokens.get(token);
      if(!permission)throw fail(403,'Accès MCP refusé');
      const {id,method,params}=message||{};
      const result=value=>({jsonrpc:'2.0',id,result:value});
      const error=(code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
      if(method==='initialize')return result({protocolVersion:params?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'powerpilot',version}});
      if(id===undefined)return null;
      if(method==='ping')return result({});
      if(method==='tools/list')return result({tools:[...tools,...(connectors?connectorTools:[]),...workTools.filter(t=>!t.name.includes('project_file')||conversation(permission.conversationId).projectId)]});
      if(method!=='tools/call')return error(-32601,'Méthode inconnue');
      const content=(text,isError=false)=>result({content:[{type:'text',text}],isError});
      try{
        const caller=conversation(permission.conversationId),args=params.arguments||{},visible=scopedTasks(caller);
        const visibleTask=id=>{const t=visible.find(t=>t.id===id);if(!t)throw fail(403,'Tâche hors du contexte autorisé.');return t;};
        if(params?.name==='list_work_tasks')return content(JSON.stringify(visible.map(t=>taskView(state,t))));
        if(params?.name==='create_work_task'){
          if(permission.delegated>=12)throw Error('Limite de délégation pour ce tour atteinte.');
          for(const dep of args.dependencies||[])visibleTask(dep);
          permission.delegated++;
          return content(JSON.stringify(await api.createTask({title:args.title,description:args.description,deliverables:args.deliverables,priority:args.priority,dependencies:args.dependencies,projectId:caller.projectId||null},caller.id)));
        }
        if(params?.name==='update_work_task'){visibleTask(args.taskId);const changes={};for(const k of ['status','description'])if(Object.hasOwn(args,k))changes[k]=args[k];return content(JSON.stringify(await api.editTask(args.taskId,changes)));}
        if(params?.name==='list_engines')return content(JSON.stringify(state.accounts.filter(a=>!deleting.has(a.id)).map(a=>attribution(a))));
        if(params?.name==='launch_task_agent'){
          visibleTask(args.taskId);
          if(permission.delegated>=12)throw Error('Limite de délégation pour ce tour atteinte.');
          permission.delegated++;
          const run=await api.launchAgent({taskId:args.taskId,accountId:args.accountId},permission.owner,caller);
          return content(JSON.stringify({agentId:run.id,taskId:run.taskId,status:run.status}));
        }
        if(params?.name==='get_task_agent'){
          const run=conversation(args.agentId);if(!isAgent(run))throw Error('Agent introuvable.');visibleTask(run.taskId);
          return content(JSON.stringify({agentId:run.id,taskId:run.taskId,...summary(run),result:run.messages.findLast(m=>m.role==='assistant')?.text?.slice(0,30000)||'',error:run.error}));
        }
        if(['list_project_files','read_project_file','write_project_file'].includes(params?.name)){
          if(!caller.projectId)throw Error('Aucun projet associé.');
          if(params.name==='list_project_files')return content(JSON.stringify(await api.projectFiles(caller.projectId,'list',args.path||'')));
          if(params.name==='read_project_file'){const file=await api.projectFiles(caller.projectId,'read',args.path);return content(Buffer.from(file.data,'base64').toString('utf8').slice(0,30000));}
          const value=bounded(args.text,500000,'Document');return content(JSON.stringify(await api.projectFiles(caller.projectId,'put',args.path,Buffer.from(value))));
        }
        if(params?.name==='read_conversation_history')return content(JSON.stringify(historyPage(conversation(permission.conversationId),params.arguments||{})));
        if(params?.name==='list_connectors'&&connectors)return content(JSON.stringify(connectors.available(permission.grants)));
        if(params?.name==='list_connector_tools'&&connectors){
          const {connectorId,offset=0,limit=20,query=''}=params.arguments||{};
          if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>50||typeof query!=='string'||query.length>150)throw Error('Pagination invalide.');
          const catalog=(await connectors.tools(connectorId,permission.grants,permission.job.controller.signal)).filter(t=>(t.name+' '+t.description).toLowerCase().includes(query.toLowerCase()));
          return content(JSON.stringify({total:catalog.length,offset,next:offset+limit<catalog.length?offset+limit:null,tools:catalog.slice(offset,offset+limit)}));
        }
        if(params?.name==='call_connector_tool'&&connectors){
          const args=params.arguments||{},c=conversation(permission.conversationId),job=permission.job;
          const conn=connectors.available(permission.grants).find(x=>x.id===args.connectorId);
          if(!conn)throw Error('Ce connecteur n’est pas autorisé.');
          const key='connector-'+randomUUID(),label='Connecteur · '+conn.name+' · '+String(args.tool||'').slice(0,150);
          summarizeActivity(job,{key,label,state:'running'},token);
          const signal=job.controller.signal;
          try{
            const response=await connectors.call(conn.id,args.tool,args.arguments||{},permission.grants,{signal,workspaceId:c.id,
              approve:request=>job.approvals.request(request,signal),
              files:{read:async path=>Buffer.from((await runtime.workspace(c.accountId,c.id,'read',path)).data,'base64'),
                write:(name,bytes)=>runtime.workspace(c.accountId,c.id,'upload',name,bytes)}
            });
            summarizeActivity(job,{key,label,state:response?.isError?'error':'completed'},token);
            // Don't forward upstream metadata, approval bindings or credentials.
            return result({content:Array.isArray(response?.content)?response.content:[],...(response?.structuredContent!==undefined?{structuredContent:response.structuredContent}:{}),isError:!!response?.isError});
          }catch(e){summarizeActivity(job,{key,label,state:'error'},token);throw e;}
        }
        if(params?.name==='list_environments'){const result=JSON.stringify((await allowedEnvironments(permission.allowed)).map(e=>({id:e.id,name:e.name,state:e.state,kind:e.kind||'docker'})));summarizeActivity(permission.job,{label:'Environnements autorisés',result,state:'completed'},token);return content(result);}
        if(params?.name==='execute_command'){
          const {environmentId,command}=params.arguments||{};
          const eventKey='mcp-'+randomUUID();
          if(!permission.allowed.includes(environmentId))throw Error('Cet environnement n’est pas autorisé.');
          if(typeof command!=='string'||!command.trim()||command.length>20000)throw Error('Commande invalide.');
          const env=(await allowedEnvironments([environmentId]))[0];
          if(!tokens.has(token))throw Error('Tour interrompu.');
          const label='Commande · '+(env?.name||environmentId);
          summarizeActivity(permission.job,{key:eventKey,label,detail:command,state:'running'},token);
          try{
            const output=environmentId.startsWith('ssh-')?await ssh.command(environmentId,command,'',{timeout:120000}):await environments.command(environmentId,command,{timeout:120000});
            summarizeActivity(permission.job,{key:eventKey,label,detail:command,result:output,state:'completed'},token);
            return content(output||'(commande terminée sans sortie)');
          }catch(e){summarizeActivity(permission.job,{key:eventKey,label,detail:command,result:e.message,state:'error'},token);throw e;}
        }
        return content('Outil inconnu',true);
      }catch(e){return content(e.message,true);}
    },
    close(){closed=true;owners.clear();clearInterval(timer);codex.close();for(const j of jobs.values()){j.cancelled=true;j.controller.abort();j.approvals.cancel();j.transport?.cancel().catch(()=>{});}tokens.clear();},
    cancelOwner:owner=>codex.cancelOwner(owner)
  };
  return api;
}
