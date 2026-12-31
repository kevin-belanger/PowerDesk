import {requireDocker} from './infrastructure/host.mjs';
import {mkdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {PassThrough} from 'node:stream';
import {resolve} from 'node:path';
import {workspaceScript} from './agent-workspace.mjs';

const label='io.powerpilot.ai-account';
const image='node:24-bookworm-slim';
const home='/home/node';
const workspaceRoot='/conversations';
const prefix='export PATH="$HOME/.local/bin:$HOME/.codex/bin:$PATH"; ';
const fail=(status,message)=>Object.assign(new Error(message),{status});
export const quote=s=>"'"+String(s).replaceAll("'","'\\''")+"'";
export function createAgentRuntimes(docker,{account,sharedPath,hostDir,idleMs=900000,now=Date.now,dataDir=resolve(hostDir,'data'),mcpPort=Number(process.env.PORT||8085)}){
  const preparing=new Map(),leases=new Map(),last=new Map(),errors=new Map(),stopping=new Map(),ready=new Set(),removing=new Set();
  let pulling;
  const name=id=>'powerpilot-ai-account-'+id;
  async function owned(id){
    account(id);
    if(!docker)return null;
    const container=docker.getContainer(name(id));
    try{
      const info=await container.inspect();
      if(info.Config.Labels?.[label]!==id)throw fail(409,'Conteneur de compte incompatible.');
      return {container,info};
    }catch(e){if(e.statusCode===404)return null;throw e;}
  }
  async function pull(){
    requireDocker(docker);
    if(!pulling)pulling=(async()=>{
      try{await docker.getImage(image).inspect();return;}catch(e){if(e.statusCode!==404)throw e;}
      const stream=await docker.pull(image);
      await new Promise((ok,no)=>docker.modem.followProgress(stream,(err,events)=>{const error=events?.find(e=>e.error)?.error;err||error?no(err||Error(error)):ok();}));
    })().finally(()=>{pulling=null;});
    return pulling;
  }
  function available(id){
    account(id);
    if(removing.has(id))throw fail(409,'Suppression du compte IA en cours.');
  }
  function touch(id){last.set(id,now());}
  function lease(id){
    available(id);touch(id);leases.set(id,(leases.get(id)||0)+1);
    let released=false;return ()=>{if(released)return;released=true;leases.set(id,Math.max(0,(leases.get(id)||1)-1));touch(id);};
  }
  async function execStream(container,cmd,{user='node',cwd=home,env=[],stdin=false,tty=false}={}){
    const exec=await container.exec({User:user,WorkingDir:cwd,Env:env,Cmd:cmd,AttachStdout:true,AttachStderr:true,AttachStdin:stdin,Tty:tty});
    const stream=await exec.start({hijack:true,stdin,Tty:tty});
    if(tty)return {exec,stream};
    const stdout=new PassThrough(),stderr=new PassThrough();
    let ended=false;
    const finish=()=>{if(ended)return;ended=true;stdout.end();stderr.end();};
    const done=new Promise((ok,no)=>{
      stream.once('error',e=>{finish();no(e);});
      const close=()=>{finish();exec.inspect().then(info=>ok(info.ExitCode),no);};
      stream.once('end',close);stream.once('close',close);
    });
    done.catch(()=>{});
    docker.modem.demuxStream(stream,stdout,stderr);
    return {stdin:stream,stdout,stderr,done,close(){stream.end();const t=setTimeout(()=>stream.destroy(),1000);t.unref();}};
  }
  async function commandOn(container,script,{timeout=30000,user='node',input,outputLimit=64000}={}){
    const run=await execStream(container,['/bin/sh','-c',prefix+'exec timeout -k 5s '+Math.ceil(timeout/1000)+'s sh -c '+quote(script)],{user,stdin:input!==undefined});
    let output='',error='';
    run.stdout.setEncoding('utf8');run.stderr.setEncoding('utf8');
    run.stdout.on('data',c=>{output=(output+c).slice(-outputLimit);});
    run.stderr.on('data',c=>{error=(error+c).slice(-500);});
    if(input!==undefined)run.stdin.end(input);
    const code=await run.done;
    if(code!==0)throw fail(422, 'Commande du compte IA en échec (code '+code+').'+(user==='root'&&error?' '+error:''));
    return output;
  }
  const hostWorkspace=resolve(dataDir,'conversations');
  const commonMount=target=>({Type:'bind',Source:hostWorkspace,Target:target});
  async function helper(fn,{shared=false}={}){
    await pull();
    const c=await docker.createContainer({
      Image:image,User:process.getuid()+':'+process.getgid(),WorkingDir:home,Cmd:['sh','-c','while :; do sleep 3600; done'],
      Labels:{'io.powerpilot.workspace-helper':'true'},
      HostConfig:{Init:true,NetworkMode:'none',RestartPolicy:{Name:'no'},Mounts:[
        commonMount(workspaceRoot),
        ...(shared&&sharedPath?[{Type:'bind',Source:sharedPath,Target:'/shared',ReadOnly:true}]:[])
      ]}
    });
    try{
      await c.start();
      return await fn(c);
    }finally{await c.remove({force:true}).catch(e=>console.warn('Nettoyage du volume des conversations : '+e.message));}
  }
  async function ensureLayout(id){account(id);await mkdir(hostWorkspace,{recursive:true,mode:0o700});}
  async function migrate(id){
    const release=lease(id);try{await ensureLayout(id);}finally{release();}
  }
  async function provision(id){
    const record=account(id);
    requireDocker(docker);
    await ensureLayout(id);
    if(stopping.has(id))await stopping.get(id);
    let entry=await owned(id);
    if(!entry){
      ready.delete(id);
      await pull();
      const container=await docker.createContainer({
        name:name(id),Image:image,Labels:{[label]:id},User:'root',WorkingDir:home,
        Env:['HOME='+home,'TERM=xterm-256color','POWERPILOT_MCP_URL=http://'+(process.env.POWERPILOT_MCP_HOST||'host.docker.internal')+':'+mcpPort+'/internal/agent-mcp'],Cmd:['sh','-c','while :; do sleep 3600; done'],
        HostConfig:{Init:true,NetworkMode:'bridge',...(process.platform==='linux'?{ExtraHosts:['host.docker.internal:host-gateway']}:{}),RestartPolicy:{Name:'no'},Mounts:[
          {Type:'volume',Source:name(id)+'-home',Target:home},
          commonMount(workspaceRoot),commonMount(home+'/conversations'),
          {Type:'bind',Source:resolve(hostDir,'app/agent-mcp-bridge.mjs'),Target:'/powerpilot/mcp-bridge.mjs',ReadOnly:true},
          ...(sharedPath?[{Type:'bind',Source:sharedPath,Target:'/shared'}]:[])
        ]}
      });
      entry={container,info:{State:{Running:false}}};
    }
    if(!entry.info.State.Running)await entry.container.start();
    const c=entry.container;
    if(ready.has(id))return c;
    {
      const uid=process.getuid(),gid=process.getgid();
      if(uid!==0)await commandOn(c,'if [ "$(id -u node)" != '+uid+' ] || [ "$(id -g node)" != '+gid+' ]; then getent group '+gid+' >/dev/null || groupadd -g '+gid+' powerpilot-host; usermod -u '+uid+' -g '+gid+' node; chown '+uid+':'+gid+' '+home+'; fi',{user:'root',timeout:60000});
    }
    await commandOn(c,'if ! command -v curl >/dev/null || ! command -v git >/dev/null || ! command -v setsid >/dev/null; then apt-get update && apt-get install -y --no-install-recommends curl ca-certificates git tar gzip util-linux && rm -rf /var/lib/apt/lists/*; fi; mkdir -p '+home+'/conversations; chown $(id -u node):$(id -g node) '+home+' '+home+'/conversations '+workspaceRoot,{user:'root',timeout:600000});
    // Installateurs officiels, exécutés sous le compte Linux non privilégié.
    const install=record.provider==='codex'?'curl -fsSL https://chatgpt.com/codex/install.sh | sh':'curl -fsSL https://claude.ai/install.sh | bash';
    await commandOn(c,'if ! command -v '+record.provider+' >/dev/null; then '+install+'; fi; command -v '+record.provider,{timeout:600000});
    ready.add(id);return c;
  }
  async function ensure(id){
    available(id);touch(id);
    if(!preparing.has(id)){
      errors.delete(id);
      const job=provision(id).catch(e=>{errors.set(id,e.message);throw e;}).finally(()=>{preparing.delete(id);touch(id);});
      preparing.set(id,job);
    }
    return preparing.get(id);
  }
  async function status(id){
    account(id);
    if(!docker)return {state:'error',error:'Docker indisponible. Les comptes CLI nécessitent un conteneur isolé.'};
    if(preparing.has(id))return {state:'preparing'};
    if(errors.has(id))return {state:'error',error:errors.get(id)};
    const entry=await owned(id);
    return {state:entry?.info.State.Running?'running':entry?'sleeping':'new'};
  }
  async function command(id,script,options){
    const release=lease(id);
    try{return await commandOn(await ensure(id),script,options);}finally{release();}
  }
  async function stdio(id,script){
    const release=lease(id);
    try{
      const run=await execStream(await ensure(id),['sh','-c',prefix+script],{stdin:true});
      run.stderr.resume();run.done.finally(release).catch(()=>{});
      return {...run,close(){run.close();release();}};
    }catch(e){release();throw e;}
  }
  async function terminal(id){
    const release=lease(id);
    try{
      const run=await execStream(await ensure(id),['sh','-c',prefix+'exec bash --noprofile --norc -i'],{stdin:true,tty:true});
      run.stream.once('close',release);run.stream.once('end',release);
      return {...run,username:'node',close(){run.stream.destroy();release();}};
    }catch(e){release();throw e;}
  }
  async function stopProcess(c,conversation,wait=false){
    const cwd=home+'/conversations/'+conversation,pidFile=cwd+'/.powerpilot-turn.pid';
    // Le PID est celui de la session setsid : vérifier son répertoire évite de
    // signaler un autre processus si le PID a été réutilisé après un redémarrage.
    const script=(wait?'for i in 1 2 3; do [ -f '+quote(pidFile)+' ] && break; sleep 1; done; ':'')+
      'if [ -f '+quote(pidFile)+' ]; then pid=$(cat '+quote(pidFile)+'); case "$pid" in \'\'|*[!0-9]*) exit 1;; esac; '+
      'if [ "$(readlink /proc/"$pid"/cwd 2>/dev/null)" = '+quote(cwd)+' ]; then bash -c '+quote('kill -TERM -- "-$1"')+' bash "$pid" 2>/dev/null || true; fi; fi';
    await commandOn(c,script,{timeout:10000});
  }
  async function stopTurn(id,conversation){
    const entry=await owned(id);
    if(entry?.info.State.Running)await stopProcess(entry.container,conversation);
  }
  async function startTurn(id,conversation,argv,token){
    const release=lease(id),cwd=home+'/conversations/'+conversation;
    const pidFile=cwd+'/.powerpilot-turn.pid';
    try{
      const c=await ensure(id);
      const run=await execStream(c,['sh','-c',prefix+'exec setsid --wait sh -c '+quote('echo $$ > '+quote(pidFile)+'; exec timeout -k 10s 1800s "$@"')+' powerpilot "$@"','powerpilot',...argv],{cwd,env:['POWERPILOT_MCP_TOKEN='+token,'MCP_TOOL_TIMEOUT=600000','CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=600000']});
      run.done.finally(release).catch(()=>{});
      return {...run,cancel:()=>stopProcess(c,conversation,true)};
    }catch(e){release();throw e;}
  }
  async function workspace(id,conversation,action,relative='',input){
    if(!/^[a-f0-9-]{36}$/.test(conversation))throw fail(400,'Conversation invalide');
    if(docker){
      await mkdir(hostWorkspace,{recursive:true,mode:0o700});
      const root=workspaceRoot+'/'+conversation;
      const script='node -e '+quote(workspaceScript)+' -- '+[root,action,relative].map(quote).join(' ');
      const opts={input,outputLimit:12*1024*1024,timeout:60000,user:process.getuid()+':'+process.getgid()};
      if(action==='diff'&&!id)return {text:'Attribue un moteur à cette conversation pour consulter le diff Git.'};
      const raw=action==='diff'?await command(id,script,{...opts,user:'node'}):await helper(c=>commandOn(c,script,opts),{shared:action==='shared'});
      const result=JSON.parse(raw);if(result.error)throw fail(422,result.error);return result.data;
    }
    {
      await mkdir(hostWorkspace,{recursive:true,mode:0o700});
      const root=resolve(hostWorkspace,conversation);
      if(action==='diff')return {text:'Le diff Git est disponible depuis un compte CLI isolé.'};
      const args=['-e',workspaceScript,'--',root,action,relative];
      const child=spawn(process.execPath,args,{env:{...process.env,POWERPILOT_SHARED_PATH:sharedPath||''},stdio:['pipe','pipe','pipe']});
      const raw=await new Promise((ok,no)=>{let out='';child.on('error',no);child.stdout.on('data',b=>{out+=b;if(out.length>12*1024*1024){child.kill();no(fail(413,'Résultat trop volumineux'));}});child.stderr.resume();child.stdin.on('error',()=>{});child.stdin.end(input);child.on('close',code=>code===0?ok(out):no(fail(502,'Dossier de travail indisponible.')));});
      const result=JSON.parse(raw);if(result.error)throw fail(422,result.error);return result.data;
    }
  }
  async function writeContext(id,conversation,documents){
    const root=home+'/conversations/'+conversation;
    const script='node -e '+quote(workspaceScript)+' -- '+[root,'context',''].map(quote).join(' ');
    const raw=await command(id,script,{input:Buffer.from(JSON.stringify(documents)),outputLimit:64000,timeout:60000});
    let result;try{result=JSON.parse(raw);}catch{throw fail(502,'Écriture du contexte impossible.');}
    if(result.error)throw fail(422,result.error);
  }
  async function remove(id){
    account(id);
    if(removing.has(id))throw fail(409,'Suppression du compte IA en cours.');
    if(preparing.has(id))throw fail(409,'Attends la fin de la préparation ou de la migration du compte.');
    if(leases.get(id)>0)throw fail(409,'Ferme les terminaux et termine ou annule les opérations de ce compte avant de le supprimer.');
    removing.add(id);
    try{
      await ensureLayout(id);
      if(stopping.has(id))await stopping.get(id);
      const entry=await owned(id);
      if(entry)await entry.container.remove({force:true}).catch(e=>{if(e.statusCode!==404)throw e;});
      // Le volume nommé doit être supprimé explicitement, jamais le bind mount /shared.
      if(docker)await docker.getVolume(name(id)+'-home').remove().catch(e=>{
        if(e.statusCode===409)throw fail(409,'Le volume du compte est encore utilisé. Réessaie après avoir libéré le volume.');
        if(e.statusCode!==404)throw e;
      });
      ready.delete(id);errors.delete(id);last.delete(id);leases.delete(id);
    }finally{removing.delete(id);}
  }
  async function sweep(ids){
    if(!docker)return;
    for(const id of ids){
      if(removing.has(id)||preparing.has(id)||leases.get(id)>0)continue;
      // Après un redémarrage du contrôleur, accorde un délai complet.
      if(!last.has(id)){touch(id);continue;}
      if(now()-last.get(id)<idleMs)continue;
      const entry=await owned(id);
      if(entry?.info.State.Running&&!removing.has(id)&&!preparing.has(id)&&!leases.get(id)&&now()-last.get(id)>=idleMs){
        const stop=entry.container.stop({t:10});stopping.set(id,stop);
        try{await stop;}finally{stopping.delete(id);}
      }
    }
  }
  return {ensure,status,command,stdio,terminal,startTurn,stopTurn,sweep,lease,touch,remove,workspace,migrate,writeContext};
}
