import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {createAgentRuntimes,quote} from './agent-runtimes.mjs';
import {createCodexAccounts} from './codex-accounts.mjs';
import {createClaudeAccounts} from './claude-accounts.mjs';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const name=(value,max=80)=>{if(typeof value!=='string'||!value.trim()||value.length>max)throw fail(400,'Nom invalide');return value.trim();};
const sessionId=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/i.test(value);
const tools=[
  {name:'list_environments',description:'Liste les environnements PowerPilot autorisés pour cette conversation.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'execute_command',description:'Exécute une commande shell dans un environnement PowerPilot autorisé. Utilise son identifiant exact, obtenu avec list_environments.',inputSchema:{type:'object',properties:{environmentId:{type:'string'},command:{type:'string'}},required:['environmentId','command'],additionalProperties:false}}
];
export async function createAgents(dataDir,{docker,environments,ssh,version,sharedPath,hostDir,runtimeFactory=createAgentRuntimes,idleMs=900000,maxConcurrent=2}){
  const folder=resolve(dataDir,'agents'),file=resolve(folder,'state.json');
  await mkdir(folder,{recursive:true,mode:0o700});
  let state=await readFile(file,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return {accounts:[],conversations:[]};throw e;});
  let queue=Promise.resolve();
  function mutate(fn){
    const job=queue.then(async()=>{
      const next=structuredClone(state),result=fn(next),tmp=file+'.tmp';
      await writeFile(tmp,JSON.stringify(next),{mode:0o600});await rename(tmp,file);state=next;return result;
    });queue=job.catch(()=>{});return job;
  }
  const account=id=>{const row=state.accounts.find(a=>a.id===id);if(!row)throw fail(404,'Compte IA introuvable');return row;};
  const conversation=id=>{const row=state.conversations.find(c=>c.id===id);if(!row)throw fail(404,'Conversation introuvable');return row;};
  const runtime=runtimeFactory(docker,{account,sharedPath,hostDir,idleMs});
  const codex=createCodexAccounts(runtime,ssh,{version}),claude=createClaudeAccounts(runtime,ssh);
  const jobs=new Map(),tokens=new Map(),authChecks=new Map(),deleting=new Set();
  function availableAccount(id){
    const row=account(id);
    if(deleting.has(id))throw fail(409,'Suppression du compte IA en cours.');
    return row;
  }
  // Les tâches en cours au moment d'une mise à jour ne sont pas relancées automatiquement.
  const interrupted=state.conversations.filter(c=>c.status==='running');
  if(interrupted.length)await mutate(s=>{for(const c of s.conversations)if(c.status==='running'){c.status='interrupted';c.error='Le serveur a redémarré. La session peut être reprise.';}});
  // Annule un éventuel processus orphelin sans réveiller un compte arrêté.
  for(const c of interrupted)await runtime.stopTurn?.(c.accountId,c.id).catch(e=>console.error('Reprise IA : '+e.message));
  const timer=setInterval(()=>runtime.sweep(state.accounts.filter(a=>!deleting.has(a.id)).map(a=>a.id)).catch(e=>console.error('Veille IA : '+e.message)),30000);timer.unref();
  async function allowedEnvironments(ids){
    const local=await environments.list().catch(()=>[]);
    return [...local,...ssh.listRemotes()].filter(e=>ids.includes(e.id)&&e.state!=='unconfigured');
  }
  const view=c=>({...c,status:jobs.has(c.id)?'running':c.status,partial:jobs.get(c.id)?.partial||''});
  const updateConversation=(id,fn)=>mutate(s=>fn(s.conversations.find(c=>c.id===id)));
  async function authStatus(id,owner){
    const provider=availableAccount(id).provider;
    const prior=authChecks.get(id)||Promise.resolve();
    const check=prior.catch(()=>{}).then(()=>provider==='codex'?codex.status(id,owner):claude.status(id));
    authChecks.set(id,check);
    try{return await check;}finally{if(authChecks.get(id)===check)authChecks.delete(id);}
  }
  async function run(c,prompt,job,owner){
    const a=account(c.accountId),token=randomBytes(32).toString('hex');
    const release=runtime.lease(a.id);
    tokens.set(token,{allowed:c.environmentIds});job.token=token;
    let nativeId=c.sessionId,answer='',stderr='',failure='',exitCode;
    try{
      const info=await authStatus(a.id,owner);
      if(job.cancelled)throw Error('Interrompu.');
      if(!info.connected||info.method!==(a.provider==='codex'?'chatgpt':'claude.ai'))throw Error('Connecte ce compte à un abonnement dans Comptes IA.');
      const cwd='/home/node/conversations/'+c.id;
      const instructions='Tu es un agent PowerPilot AI. Ton dossier de travail est '+cwd+'. Le dossier /shared est partagé. Pour agir sur les environnements externes, utilise le serveur MCP powerpilot : list_environments puis execute_command. Seuls les environnements autorisés sont disponibles.\n\n'+c.instructions+'\n';
      await runtime.command(a.id,'mkdir -p '+quote(cwd)+' && rm -f '+quote(cwd+'/.powerpilot-turn.pid')+' && printf %s '+quote(instructions)+' > '+quote(cwd+'/AGENTS.md')+' && printf %s '+quote(instructions)+' > '+quote(cwd+'/CLAUDE.md'));
      if(job.cancelled)throw Error('Interrompu.');
      let argv;
      if(a.provider==='codex'){
        argv=['codex','exec','--json','--skip-git-repo-check','--dangerously-bypass-approvals-and-sandbox',
          '-c','mcp_servers.powerpilot.command="node"','-c','mcp_servers.powerpilot.args=["/powerpilot/mcp-bridge.mjs"]','-c','mcp_servers.powerpilot.env_vars=["POWERPILOT_MCP_TOKEN"]',
          ...(nativeId?['resume',nativeId]:[]),'--',prompt];
      }else{
        const config=JSON.stringify({mcpServers:{powerpilot:{type:'stdio',command:'node',args:['/powerpilot/mcp-bridge.mjs'],env:{POWERPILOT_MCP_TOKEN:token}}}});
        argv=['claude','-p','--verbose','--output-format','stream-json','--strict-mcp-config','--mcp-config',config,'--permission-mode','bypassPermissions',...(nativeId?['--resume',nativeId]:[]),'--',prompt];
      }
      const transport=await runtime.startTurn(a.id,c.id,argv,token);job.transport=transport;
      if(job.cancelled)await transport.cancel();
      transport.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-1500);});
      const lines=createInterface({input:transport.stdout,crlfDelay:Infinity});
      let receivedResult=false;
      for await(const line of lines){
        let event;try{event=JSON.parse(line);}catch{continue;}
        const id=a.provider==='codex'?event.type==='thread.started'&&event.thread_id:event.session_id;
        if(sessionId(id)&&nativeId!==id){nativeId=id;await updateConversation(c.id,row=>{row.sessionId=id;});}
        if(a.provider==='codex'){
          if(event.type==='item.completed'&&event.item?.type==='agent_message'){
            answer=event.item.text||'';job.partial=answer.replaceAll(token,'[masqué]');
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
      tokens.delete(token);
      try{
        await updateConversation(c.id,row=>{
          row.status=job.cancelled?'interrupted':failure?'error':'sleeping';
          row.error=job.cancelled?'Tour interrompu.':failure.replaceAll(token,'[masqué]').slice(0,2000);
          if(answer||job.partial)row.messages.push({role:'assistant',text:(answer||job.partial).replaceAll(token,'[masqué]').slice(0,200000),at:Date.now()});
          row.updatedAt=Date.now();
        });
      }finally{jobs.delete(c.id);release();}
    }
  }
  return {
    async listAccounts(){
      return Promise.all(state.accounts.map(async a=>({
        ...a,conversationCount:state.conversations.filter(c=>c.accountId===a.id).length,
        ...(deleting.has(a.id)?{state:'deleting'}:await runtime.status(a.id).catch(e=>({state:'error',error:e.message})))
      })));
    },
    async createAccount(body){
      if(!['codex','claude'].includes(body.provider))throw fail(400,'Fournisseur invalide');
      const a={id:randomBytes(32).toString('hex'),name:name(body.name),provider:body.provider,createdAt:Date.now()};
      await mutate(s=>s.accounts.push(a));runtime.ensure(a.id).catch(()=>{});return a;
    },
    async removeAccount(id){
      availableAccount(id);
      if([...jobs.values()].some(j=>j.accountId===id))throw fail(409,'Interromps les conversations de ce compte avant de le supprimer.');
      if(authChecks.has(id))throw fail(409,'Attends la fin de la vérification du compte.');
      deleting.add(id);
      try{
        await runtime.remove(id);
        return await mutate(s=>{
          const deletedConversations=s.conversations.filter(c=>c.accountId===id).length;
          s.conversations=s.conversations.filter(c=>c.accountId!==id);
          s.accounts=s.accounts.filter(a=>a.id!==id);
          return {ok:true,deletedConversations};
        });
      }finally{deleting.delete(id);}
    },
    prepare(id){availableAccount(id);runtime.ensure(id).catch(()=>{});return {ok:true};},
    status:authStatus,
    async login(id,owner){if(availableAccount(id).provider!=='codex')throw fail(400,'Utilise le terminal Claude.');return codex.begin(id,owner);},
    poll:(id,owner)=>codex.poll(id,owner),cancelLogin:(id,owner)=>codex.cancel(id,owner),
    async logout(id){if([...jobs.values()].some(j=>j.accountId===id))throw fail(409,'Interromps les conversations avant de déconnecter ce compte.');return (availableAccount(id).provider==='codex'?codex:claude).logout(id);},
    terminal(id){availableAccount(id);return runtime.terminal(id);},
    listConversations(){return state.conversations.map(c=>({id:c.id,name:c.name,accountId:c.accountId,status:view(c).status,updatedAt:c.updatedAt}));},
    getConversation:id=>view(conversation(id)),
    async createConversation(body){
      availableAccount(body.accountId);
      const ids=Array.isArray(body.environmentIds)?[...new Set(body.environmentIds)]:[];
      if(ids.length>100||ids.some(id=>typeof id!=='string'||!/^(?:[a-f0-9]{64}|ssh-[a-f0-9]{32})$/.test(id)))throw fail(400,'Environnements invalides');
      if((await allowedEnvironments(ids)).length!==ids.length)throw fail(400,'Un environnement sélectionné n’existe plus.');
      const instructions=body.instructions||'';
      if(typeof instructions!=='string'||instructions.length>20000)throw fail(400,'Instructions trop longues');
      const c={id:randomUUID(),accountId:body.accountId,name:name(body.name),instructions,environmentIds:ids,sessionId:null,messages:[],status:'sleeping',error:'',updatedAt:Date.now()};
      await mutate(s=>{
        availableAccount(c.accountId);
        s.conversations.push(c);
      });return c;
    },
    async send(id,body,owner){
      const c=conversation(id),prompt=body.text;availableAccount(c.accountId);
      if(typeof prompt!=='string'||!prompt.trim()||prompt.length>30000)throw fail(400,'Message invalide (maximum 30 000 caractères).');
      if(jobs.has(id)||jobs.size>=maxConcurrent)throw fail(409,'Limite de '+maxConcurrent+' tâches simultanées atteinte ou conversation déjà active.');
      const job={accountId:c.accountId,partial:'',cancelled:false};
      jobs.set(id,job);
      try{await updateConversation(id,row=>{row.status='running';row.error='';row.messages.push({role:'user',text:prompt,at:Date.now()});row.updatedAt=Date.now();});}
      catch(e){jobs.delete(id);throw e;}
      run(c,prompt,job,owner).catch(e=>console.error('Conversation IA : '+e.message));return {accepted:true};
    },
    async stop(id){
      conversation(id);const job=jobs.get(id);
      if(job){job.cancelled=true;if(job.token)tokens.delete(job.token);await job.transport?.cancel();}
      return {ok:true};
    },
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
      if(method==='tools/list')return result({tools});
      if(method!=='tools/call')return error(-32601,'Méthode inconnue');
      const content=(text,isError=false)=>result({content:[{type:'text',text}],isError});
      try{
        if(params?.name==='list_environments')return content(JSON.stringify((await allowedEnvironments(permission.allowed)).map(e=>({id:e.id,name:e.name,state:e.state,kind:e.kind||'docker'}))));
        if(params?.name==='execute_command'){
          const {environmentId,command}=params.arguments||{};
          if(!permission.allowed.includes(environmentId))throw Error('Cet environnement n’est pas autorisé.');
          if(typeof command!=='string'||!command.trim()||command.length>20000)throw Error('Commande invalide.');
          const output=environmentId.startsWith('ssh-')?await ssh.command(environmentId,command,'',{timeout:120000}):await environments.command(environmentId,command,{timeout:120000});
          return content(output||'(commande terminée sans sortie)');
        }
        return content('Outil inconnu',true);
      }catch(e){return content(e.message,true);}
    },
    close(){clearInterval(timer);codex.close();for(const j of jobs.values()){j.cancelled=true;j.transport?.cancel().catch(()=>{});}tokens.clear();},
    cancelOwner:owner=>codex.cancelOwner(owner)
  };
}
