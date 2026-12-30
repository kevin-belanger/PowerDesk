import {randomUUID} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const prefix='export PATH="$HOME/.local/bin:$HOME/.codex/bin:$PATH"; ';
const probe=prefix+'if command -v codex >/dev/null 2>&1; then printf installed; else printf missing; fi';
const serverCommand=prefix+'exec codex app-server --listen stdio://';
const duration=10*60*1000;
const text=(value,size=200)=>typeof value==='string'?value.slice(0,size):'';
const uuid=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/i.test(value);
const isTarget=id=>/^(?:[a-f0-9]{64}|ssh-[a-f0-9]{32})$/.test(id||'');

// Client JSONL du serveur officiel. Aucun jeton OAuth n'est lu ni transféré.
export function codexRpc(transport,{version='0.7.1',timeout=20000,onNotification=()=>{},onClose=()=>{}}={}){
  let nextId=0,closed=false,buffer='';
  const decoder=new StringDecoder('utf8'),pending=new Map();
  function close(){
    if(closed)return;
    closed=true;
    for(const item of pending.values()){clearTimeout(item.timer);item.reject(fail(502,'Connexion à Codex interrompue.'));}
    pending.clear();
    try{transport.close();}catch{}onClose();
  }
  function send(message){
    if(closed)throw fail(502,'Connexion à Codex fermée.');
    transport.stdin.write(JSON.stringify(message)+'\n');
  }
  function request(method,params={}){
    if(closed)return Promise.reject(fail(502,'Connexion à Codex fermée.'));
    const id=++nextId;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(fail(504,'Codex ne répond pas.'));},timeout);
      pending.set(id,{resolve,reject,timer});
      try{send({id,method,params});}catch{clearTimeout(timer);pending.delete(id);reject(fail(502,'Connexion à Codex interrompue.'));}
    });
  }
  function receive(line){
    if(!line.trim())return;
    let msg;try{msg=JSON.parse(line);}catch{close();return;}
    if(!msg||typeof msg!=='object'){close();return;}
    if(msg.method){
      if(msg.id!==undefined){
        // Aucun appel d'outil, demande de permissions ou rafraîchissement externe accepté.
        try{send({id:msg.id,error:{code:-32601,message:'Unsupported request'}});}catch{}
      }else onNotification(msg);
      return;
    }
    const item=pending.get(msg.id);if(!item)return;
    pending.delete(msg.id);clearTimeout(item.timer);
    if(msg.error)item.reject(fail(422,'Codex refuse cette opération. Vérifie sa version et les paramètres de connexion de ton compte.'));
    else item.resolve(msg.result);
  }
  transport.stdin.on('error',close);
  transport.stdout.on('error',close);
  transport.stdout.on('end',close);
  transport.stdout.on('close',close);
  transport.stdout.on('data',chunk=>{
    if(closed)return;
    buffer+=decoder.write(chunk);
    if(buffer.length>2_000_000){close();return;}
    const lines=buffer.split('\n');buffer=lines.pop();
    for(const line of lines){if(closed)break;receive(line);}
  });
  return {request,close,async initialize(){
    await request('initialize',{clientInfo:{name:'powerpilot_ai',title:'PowerPilot AI',version}});
    send({method:'initialized',params:{}});
  }};
}
function publicAccount(result){
  const account=result?.account;
  return {installed:true,connected:!!account,method:text(account?.type),email:text(account?.email),subscription:text(account?.planType)};
}
function publicQuota(window){
  if(!window||!Number.isFinite(window.usedPercent))return null;
  return {usedPercent:Math.max(0,Math.min(100,window.usedPercent)),windowDurationMins:Number.isFinite(window.windowDurationMins)?window.windowDurationMins:null,resetsAt:Number.isFinite(window.resetsAt)?window.resetsAt:null};
}
export function createCodexAccounts(environments,ssh,{version='0.7.1',loginTimeout=duration,rpcTimeout=20000}={}){
  const attempts=new Map(),active=new Map(),busy=new Set(),clients=new Set();
  let shuttingDown=false;
  const manager=id=>{
    if(!isTarget(id))throw fail(404,'Environnement introuvable');
    return id.startsWith('ssh-')?ssh:environments;
  };
  async function installed(id){
    const target=manager(id);
    const output=id.startsWith('ssh-')?await target.command(id,probe,'',{timeout:20000}):await target.command(id,probe,{timeout:20000});
    if(!['installed','missing'].includes(output.trim()))throw fail(502,'Impossible de vérifier Codex.');
    return output.trim()==='installed';
  }
  async function open(id,callbacks={}){
    const transport=await manager(id).stdio(id,serverCommand);
    if(shuttingDown){transport.close();throw fail(503,'PowerPilot AI redémarre.');}
    let rpc;
    rpc=codexRpc(transport,{version,timeout:rpcTimeout,onNotification:callbacks.notification,onClose:()=>{
      clients.delete(rpc);callbacks.close?.();
    }});
    clients.add(rpc);
    try{await rpc.initialize();return rpc;}
    catch(e){rpc.close();throw e;}
  }
  function prune(){
    for(const [id,a] of attempts)if(a.finishedAt&&a.finishedAt+duration<Date.now())attempts.delete(id);
  }
  function view(a){
    return {attemptId:a.id,target:a.target,status:a.status,message:a.message||'',
      ...(a.status==='pending'?{verificationUrl:a.url,userCode:a.code}:{})};
  }
  function get(id,owner){
    prune();const a=attempts.get(id);
    if(!a||a.owner!==owner)throw fail(404,'Connexion Codex expirée.');
    return a;
  }
  function finish(a,status,message){
    if(a.finishedAt)return;
    a.status=status;a.message=message;a.finishedAt=Date.now();
    clearTimeout(a.timer);delete a.url;delete a.code;
    if(active.get(a.target)===a)active.delete(a.target);
    a.rpc?.close();
  }
  async function withRpc(id,fn){
    manager(id);
    if(active.has(id)||busy.has(id))throw fail(409,'Une opération Codex est déjà en cours dans cet environnement.');
    busy.add(id);let rpc;
    try{rpc=await open(id);return await fn(rpc);}
    finally{rpc?.close();busy.delete(id);}
  }
  async function cancel(a){
    if(a.finishedAt)return view(a);
    a.cancelling=true;
    if(a.rpc&&a.loginId){
      try{await a.rpc.request('account/login/cancel',{loginId:a.loginId});}catch{}
    }
    finish(a,'cancelled','Connexion annulée.');return view(a);
  }
  return {
    async status(id,owner){
      manager(id);prune();
      const a=active.get(id);
      if(a){
        if(a.owner!==owner)throw fail(409,'Une connexion Codex est déjà en cours.');
        return {installed:true,connected:false,attempt:view(a)};
      }
      if(!await installed(id))return {installed:false,connected:false};
      return withRpc(id,async rpc=>publicAccount(await rpc.request('account/read',{refreshToken:false})));
    },
    async begin(id,owner){
      manager(id);prune();
      if(active.has(id)||busy.has(id))throw fail(409,'Une opération Codex est déjà en cours.');
      if(active.size>=8)throw fail(429,'Trop de connexions Codex simultanées.');
      const a={id:randomUUID(),owner,target:id,status:'starting'};
      attempts.set(a.id,a);active.set(id,a);
      a.timer=setTimeout(()=>finish(a,'error','Code expiré. Recommence la connexion.'),loginTimeout);a.timer.unref();
      let early=null;
      function complete(msg){
        const params=msg.params;
        if(msg.method!=='account/login/completed'||!params?.loginId||a.finishedAt)return;
        if(!a.loginId){early=params;return;}
        if(params.loginId===a.loginId){
          if(params.success===true)finish(a,'done','Compte ChatGPT connecté à Codex.');
          else if(a.cancelling)finish(a,'cancelled','Connexion annulée.');
          else finish(a,'error','Connexion Codex non terminée. Vérifie que la connexion par code est activée dans ChatGPT.');
        }
      }
      try{
        a.rpc=await open(id,{notification:complete,close:()=>finish(a,'error','Connexion à Codex interrompue.')});
        if(a.finishedAt){a.rpc.close();return view(a);}
        const current=publicAccount(await a.rpc.request('account/read',{refreshToken:false}));
        if(a.finishedAt)return view(a);
        if(current.connected)throw fail(409,'Déconnecte d’abord le compte Codex existant.');
        const result=await a.rpc.request('account/login/start',{type:'chatgptDeviceCode'});
        if(a.finishedAt)return view(a);
        let url;try{url=new URL(result?.verificationUrl);}catch{}
        if(result?.type!=='chatgptDeviceCode'||!uuid(result.loginId)||typeof result.userCode!=='string'||!/^[A-Z0-9-]{4,32}$/i.test(result.userCode)||url?.origin!=='https://auth.openai.com'||url.pathname!=='/codex/device'||url.username||url.password||url.search||url.hash)throw fail(502,'Réponse de connexion Codex inattendue.');
        a.loginId=result.loginId;a.url=url.href;a.code=result.userCode;a.status='pending';
        if(early)complete({method:'account/login/completed',params:early});
        return view(a);
      }catch(e){
        finish(a,'error','Impossible de démarrer la connexion Codex.');
        throw e.status?e:fail(502,'Impossible de démarrer Codex. Vérifie son installation.');
      }
    },
    poll(id,owner){return view(get(id,owner));},
    cancel(id,owner){return cancel(get(id,owner));},
    cancelOwner(owner){for(const a of active.values())if(a.owner===owner)finish(a,'cancelled','Connexion annulée.');},
    close(){shuttingDown=true;for(const a of active.values())finish(a,'cancelled','PowerPilot AI redémarre.');for(const rpc of clients)rpc.close();},
    async logout(id){return withRpc(id,async rpc=>{await rpc.request('account/logout');return {ok:true};});},
    async models(id){return withRpc(id,async rpc=>{
      const result=await rpc.request('model/list',{limit:100});
      const models=Array.isArray(result?.data)?result.data:[];
      const efforts=new Set(['none','minimal','low','medium','high','xhigh','max']);
      return models.filter(m=>m&&!m.hidden&&typeof m.model==='string').map(m=>({
        id:m.model,name:typeof m.displayName==='string'?m.displayName:m.model,
        ...(m.isDefault===true?{isDefault:true}:{}),
        ...(efforts.has(m.defaultReasoningEffort)?{defaultEffort:m.defaultReasoningEffort}:{}),
        ...(Array.isArray(m.supportedReasoningEfforts)?{efforts:[...new Set(m.supportedReasoningEfforts.map(e=>e?.reasoningEffort).filter(e=>efforts.has(e)))]}:{})
      }));
    });},
    async quota(id){return withRpc(id,async rpc=>{
      const account=publicAccount(await rpc.request('account/read',{refreshToken:false}));
      if(account.method!=='chatgpt')throw fail(409,'Connecte ton compte ChatGPT à Codex.');
      const result=await rpc.request('account/rateLimits/read');
      const limits=result?.rateLimitsByLimitId?.codex||result?.rateLimits;
      if(!limits)throw fail(502,'Quota Codex indisponible.');
      return {ok:true,primary:publicQuota(limits.primary),secondary:publicQuota(limits.secondary)};
    });}
  };
}
