import {mkdir,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {createMcpClient} from './connector-mcp.mjs';
import {createConnectorRunner} from './connector-runner.mjs';
import {localAdapter,storageTools,mailTools,validateArguments} from './connector-adapters.mjs';
import {gitConfig,gitTools,gitArguments,gitAdapter} from './connector-git.mjs';
import {githubConfig,githubTools,githubAdapter} from './connector-github.mjs';
import {serviceKinds,isService,serviceTools,serviceConfig,serviceAdapter,persistMcpImages} from './service-adapters.mjs';
import {createServiceRuntime} from './service-runtime.mjs';

const fail=(status,message)=>Object.assign(Error(message),{status});
const text=(v,max,label,required=false)=>{if(typeof v!=='string'||v.length>max||/[\x00\r\n]/.test(v)||required&&!v.trim())throw fail(400,label+' invalide.');return v.trim();};
const secret=(v,max,label,required=false)=>{if(typeof v!=='string'||v.length>max||/[\x00\r\n]/.test(v)||required&&!v)throw fail(400,label+' invalide.');return v;};
const scope='https://www.googleapis.com/auth/';
export const googleServices={
  gmail:{label:'Gmail',host:'gmailmcp.googleapis.com',scopes:['gmail.readonly','gmail.compose','gmail.modify']},
  drive:{label:'Google Drive',host:'drivemcp.googleapis.com',scopes:['drive.readonly','drive.file']},
  calendar:{label:'Google Agenda',host:'calendarmcp.googleapis.com',scopes:['calendar.readonly','calendar.events']},
  docs:{label:'Google Docs',host:'docsmcp.googleapis.com',scopes:['drive.readonly','drive.file','documents.readonly','documents']},
  sheets:{label:'Google Sheets',host:'sheetsmcp.googleapis.com',scopes:['drive.readonly','drive.file','spreadsheets.readonly','spreadsheets']},
  slides:{label:'Google Slides',host:'slidesmcp.googleapis.com',scopes:['drive.readonly','drive.file','presentations.readonly','presentations']},
  tasks:{label:'Google Tasks',host:'tasksmcp.googleapis.com',scopes:['tasks.readonly','tasks']},
  chat:{label:'Google Chat',host:'chatmcp.googleapis.com',scopes:['chat.spaces.readonly','chat.messages.readonly','chat.messages.create','chat.memberships.readonly']}
};
const driveModes=new Set(['read','limited','full']);
const driveAccess=c=>c.readOnly?'read':c.config.driveAccess??'limited';
function googleScopes(c){
  let scopes=[...new Set(c.config.services.flatMap(s=>googleServices[s].scopes))].filter(s=>!c.readOnly||s.endsWith('.readonly'));
  // Drive scopes are shared by Drive, Docs, Sheets and Slides on the same OAuth token.
  if(c.config.services.includes('drive')){
    const access=driveAccess(c);
    if(access!=='limited')scopes=scopes.filter(s=>s!=='drive.file');
    if(access==='full')scopes.push('drive');
  }
  return scopes.map(s=>scope+s);
}
function checkDriveGrant(c,token){
  if(!c.config.services.includes('drive')||typeof token.scope!=='string')return;
  const granted=new Set(token.scope.split(/\s+/)),access=driveAccess(c);
  const full=granted.has(scope+'drive'),file=granted.has(scope+'drive.file'),read=granted.has(scope+'drive.readonly');
  // Google can grant only part of the consent request. Do not present that as the selected mode.
  if(access==='full'?!full:access==='limited'?full||!file||!read:full||file||!read)
    throw fail(422,'Les permissions Drive accordées ne correspondent pas au niveau choisi. Réautorise le compte Google.');
}
const rcloneTypes=new Set(['onedrive','dropbox','webdav','sftp','s3','azureblob','b2','box','pcloud','swift','ftp','protondrive','koofr']);
function rcloneConfig(raw){
  if(typeof raw!=='string'||raw.length>60000||raw.includes('\0'))throw fail(400,'Configuration Rclone invalide.');
  const lines=raw.trim().split(/\r?\n/),heads=lines.filter(l=>/^\s*\[.*\]\s*$/.test(l));
  if(heads.length!==1||!/^\s*\[.*\]\s*$/.test(lines[0]))throw fail(400,'Importe exactement une section Rclone (un remote).');
  const type=lines.find(l=>/^\s*type\s*=/.test(l))?.split('=').slice(1).join('=').trim();
  if(!rcloneTypes.has(type))throw fail(400,'Type Rclone non pris en charge. Pour Google Drive, utilise Google Workspace.');
  // Restrict config to the chosen remote. No nested remotes or credential commands.
  if(lines.slice(1).some(l=>/^\s*(?:.*command|.*_file|.*_path|rclone_config_pass)\s*=\s*\S/i.test(l)||/^\s*env_auth\s*=\s*(?:true|1)/i.test(l)))throw fail(400,'Les références à des commandes ou fichiers locaux ne sont pas prises en charge.');
  return {type,content:['[remote]',...lines.slice(1)].join('\n')+'\n'};
}
function endpoint(raw){let u;try{u=new URL(text(raw,2000,'Adresse MCP',true));}catch{throw fail(400,'URL MCP invalide.');}if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.hash||u.search)throw fail(400,'Utilise une URL HTTP(S) sans identifiants, paramètres ni fragment.');return u.toString();}
function mailHost(v){v=text(v,253,'Serveur',true);if(!/^[a-zA-Z0-9.:-]+$/.test(v))throw fail(400,'Nom de serveur invalide.');return v;}
function port(v){const n=Number(v);if(!Number.isInteger(n)||n<1||n>65535)throw fail(400,'Port invalide.');return n;}
function mode(v){if(!['tls','starttls'].includes(v))throw fail(400,'TLS ou STARTTLS requis.');return v;}
function configFor(kind,b,prior={}){
  if(serviceKinds.has(kind))return serviceConfig(kind,b,prior);
  if(kind==='github')return githubConfig(b,prior);
  if(kind==='git')return gitConfig(b,prior);
  if(kind==='mcp')return {url:endpoint(b.url??prior.url),bearer:secret(b.clearBearer===true?'':b.bearer||prior.bearer||'',8000,'Jeton MCP')};
  if(kind==='google'){
    const services=b.services??prior.services;
    if(!Array.isArray(services)||!services.length||services.some(s=>!Object.hasOwn(googleServices,s)))throw fail(400,'Sélectionne des services Google valides.');
    const driveAccess=b.driveAccess===undefined?prior.driveAccess??'limited':b.driveAccess;
    if(!driveModes.has(driveAccess))throw fail(400,'Niveau d’accès Google Drive invalide.');
    return {clientId:text(b.clientId??prior.clientId,300,'Client ID',true),clientSecret:secret(b.clientSecret||prior.clientSecret||'',1000,'Client secret',true),services:[...new Set(services)],driveAccess};
  }
  if(kind==='mail'){
    const username=text(b.username??prior.username,300,'Identifiant',true),fromAddress=text(b.fromAddress??prior.fromAddress??username,300,'Adresse expéditeur',true);
    if(!/^[^\s@<>]+@[^\s@<>]+$/.test(fromAddress))throw fail(400,'Adresse expéditeur invalide.');
    return {username,fromAddress,password:secret(b.password||prior.password||'',1000,'Mot de passe',true),imapHost:mailHost(b.imapHost??prior.imapHost),imapPort:port(b.imapPort??prior.imapPort),imapMode:mode(b.imapMode??prior.imapMode),smtpHost:mailHost(b.smtpHost??prior.smtpHost),smtpPort:port(b.smtpPort??prior.smtpPort),smtpMode:mode(b.smtpMode??prior.smtpMode)};
  }
  if(kind==='rclone')return b.rcloneConfig?rcloneConfig(b.rcloneConfig):prior.type?{type:prior.type}:null;
  throw fail(400,'Type de connecteur invalide.');
}
function serviceSettings(kind,body,prior={}){
  const serviceCategory=kind==='mcp'?(body.serviceCategory??prior.serviceCategory??''):'';
  if(!['','web','image','other'].includes(serviceCategory))throw fail(400,'Catégorie de service invalide.');
  const service=isService({kind,serviceCategory});
  return {serviceCategory,global:service&&(body.global??prior.global??false)===true,preferred:serviceKinds.has(kind)&&(body.preferred??prior.preferred??false)===true};
}
function serviceGroup(c){return ['searxng','brave'].includes(c.kind)?'search':c.kind;}
function setPreferred(rows,c){if(c.preferred)for(const other of rows)if(other.id!==c.id&&serviceGroup(other)===serviceGroup(c))other.preferred=false;}
function publicRecord(c){
  const {bearer,password,clientSecret,content,token,...config}=c.config;
  if(c.kind==='google')config.driveAccess??='limited';
  return {id:c.id,name:c.name,kind:c.kind,config,readOnly:!!c.readOnly,connected:c.kind==='google'?!!c.token?.refresh_token:true,hasSecret:!!(bearer||password||clientSecret||token||c.kind==='rclone'),createdAt:c.createdAt,...(isService(c)?{service:true,serviceCategory:c.serviceCategory||'',global:!!c.global,preferred:!!c.preferred}:{})};
}
const readGoogle=tool=>tool.readOnly||/^(?:list_|search_|get_|read_|export_|download_|batch_get_)/.test(tool.remoteName);
export async function createConnectors(dataDir,{docker,hostDir,version='0.15.0',fetcher=fetch,runner=createConnectorRunner(docker,{hostDir,dataDir}),serviceRuntime=createServiceRuntime(docker,hostDir,{fetcher}),readPage}={}){
  const folder=resolve(dataDir,'connectors'),file=resolve(folder,'state.json');
  await mkdir(folder,{recursive:true,mode:0o700});
  // Interrupted helpers cannot resume; clear staged credentials/files after restart.
  await runner.cleanup?.().catch(()=>{});await rm(resolve(folder,'jobs'),{recursive:true,force:true});
  let records=await readFile(file,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  let queue=Promise.resolve();
  function mutate(fn){
    const p=queue.then(async()=>{const next=structuredClone(records),result=fn(next);await writeFile(file+'.tmp',JSON.stringify(next),{mode:0o600});await rename(file+'.tmp',file);records=next;return result;});queue=p.catch(()=>{});return p;
  }
  const pending=new Map(),refreshing=new Map(),busy=new Map(),cache=new Map();
  const get=id=>{const c=records.find(r=>r.id===id);if(!c)throw fail(404,'Connecteur introuvable.');return c;};
  function lock(id,fn){
    const previous=busy.get(id)||Promise.resolve();
    const task=previous.catch(()=>{}).then(fn);
    busy.set(id,task);return task.finally(()=>{if(busy.get(id)===task)busy.delete(id);});
  }
  const invalidate=id=>{cache.delete(id);for(const [key,p] of pending)if(p.id===id)pending.delete(key);};
  async function saveRclone(id,config){
    const dir=resolve(folder,id);await mkdir(dir,{recursive:true,mode:0o700});
    if(config.content){await writeFile(resolve(dir,'rclone.conf.tmp'),config.content,{mode:0o600});await rename(resolve(dir,'rclone.conf.tmp'),resolve(dir,'rclone.conf'));}
    return {type:config.type};
  }
  async function tokenRequest(body){
    const r=await fetcher('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body),redirect:'error',signal:AbortSignal.timeout(30000)});
    const token=await r.json().catch(()=>({}));if(!r.ok||typeof token.access_token!=='string')throw fail(422,'Google a refusé l’autorisation. Vérifie le client OAuth, les services et reconnecte le compte.');
    return {...token,expiresAt:Date.now()+Number(token.expires_in||3600)*1000};
  }
  async function tokenFor(id){
    const c=get(id);if(!c.token?.refresh_token)throw fail(409,'Connecte le compte Google dans Connecteurs.');
    if(c.token.expiresAt>Date.now()+600000)return c.token.access_token;
    if(!refreshing.has(id)){
      const task=(async()=>{
        const update=await tokenRequest({client_id:c.config.clientId,client_secret:c.config.clientSecret,refresh_token:c.token.refresh_token,grant_type:'refresh_token'});
        checkDriveGrant(c,update);
        await mutate(rows=>{const r=rows.find(a=>a.id===id);if(!r||r.token?.refresh_token!==c.token.refresh_token)throw fail(409,'Connexion Google modifiée.');r.token={...c.token,...update};});
        return update.access_token;
      })().finally(()=>refreshing.delete(id));refreshing.set(id,task);
    }
    return refreshing.get(id);
  }
  async function mcpClient(c,service,signal){
    const google=c.kind==='google';
    return createMcpClient({url:google?'https://'+googleServices[service].host+'/mcp/v1':c.config.url,bearer:google?await tokenFor(c.id):c.config.bearer,google,fetcher,version,signal,responseLimit:c.serviceCategory==='image'?12*1024*1024:undefined,toolTimeoutMs:c.serviceCategory==='image'?300000:undefined});
  }
  async function listTools(c,{signal,force=false}={}){
    if(serviceKinds.has(c.kind))return serviceTools(c);
    if(c.kind==='rclone')return storageTools;
    if(c.kind==='mail')return mailTools;
    if(c.kind==='git')return gitTools;
    if(c.kind==='github')return githubTools;
    const cached=cache.get(c.id);if(!force&&cached&&cached.at>Date.now()-120000)return cached.tools;
    const services=c.kind==='google'?c.config.services:[null],tools=[],warnings=[];
    for(const service of services){
      const client=await mcpClient(c,service,signal);
      try{
        for(const t of await client.list()){
          const item={...t,name:service?service+'__'+t.name:t.name,remoteName:t.name,service};
          if(service)item.readOnly=readGoogle(item);
          tools.push(item);
        }
      }catch(e){if(!service||services.length===1)throw e;warnings.push(googleServices[service].label+' : '+e.message);}
      finally{await client.close();}
    }
    if(!tools.length&&warnings.length)throw fail(422,warnings.join(' ; '));
    cache.set(c.id,{at:Date.now(),tools,warnings});return tools;
  }
  function permitted(c,t,access){return !(c.readOnly||access==='read'||c.kind==='google'&&t.service==='drive'&&driveAccess(c)==='read')||t.readOnly===true;}
  function accessFor(id,grants){
    const grant=(grants||[]).find(g=>g.id===id);if(!grant)throw fail(403,'Ce connecteur n’est pas autorisé dans cette conversation.');
    return grant.mode;
  }
  function serviceProviders(name,grants){
    return records.filter(c=>serviceKinds.has(c.kind)&&(grants||[]).some(g=>g.id===c.id&&serviceTools(c).some(t=>t.name===name&&permitted(c,t,g.mode)))).sort((a,b)=>Number(!!b.preferred)-Number(!!a.preferred));
  }
  return {
    list:()=>records.map(publicRecord),
    defaults:()=>records.filter(c=>isService(c)&&c.global).map(c=>({id:c.id,mode:c.readOnly?'read':'write'})),
    serviceTools(grants){
      const names=new Set(records.flatMap(c=>serviceTools(c).map(t=>t.name)));
      return [...names].flatMap(name=>{const providers=serviceProviders(name,grants);if(!providers.length)return [];const t=serviceTools(providers[0]).find(t=>t.name===name);return [{...t,description:t.description+' Fournisseur préféré : '+providers[0].name+'. Alternatives : '+providers.map(c=>c.name+' ('+c.id+')').join(', ')+'. Le moteur natif reste disponible.',inputSchema:{...t.inputSchema,properties:{...t.inputSchema.properties,providerId:{type:'string',description:'ID du fournisseur autorisé (facultatif).'}}}}];});
    },
    serviceProvider(name,grants,id){const rows=serviceProviders(name,grants);const chosen=id===undefined?rows[0]:rows.find(c=>c.id===id);if(!chosen)throw fail(403,'Aucun fournisseur autorisé pour cet outil.');return chosen.id;},
    available:grants=>records.filter(c=>(grants||[]).some(g=>g.id===c.id)).map(c=>({id:c.id,name:c.name,kind:c.kind,access:c.readOnly?'read':accessFor(c.id,grants),connected:publicRecord(c).connected,...(isService(c)?{service:true,serviceCategory:c.serviceCategory||'',global:!!c.global,preferred:!!c.preferred}:{})})),
    validate(grants){
      if(grants===undefined)return [];
      if(!Array.isArray(grants)||grants.length>100||grants.some(g=>!g||typeof g.id!=='string'||!['read','write'].includes(g.mode)))throw fail(400,'Connecteurs autorisés invalides.');
      const unique=new Map();for(const g of grants){get(g.id);unique.set(g.id,{id:g.id,mode:g.mode});}
      return [...unique.values()];
    },
    async create(body){
      const kind=body.kind,id=randomUUID(),name=text(body.name,80,'Nom',true);
      let config=configFor(kind,body);
      if(!config)throw fail(400,'Configuration Rclone requise.');
      if(kind==='rclone')config=await saveRclone(id,config);
      const c={id,kind,name,config,readOnly:body.readOnly===true,createdAt:Date.now(),...serviceSettings(kind,body)};
      try{await mutate(rows=>{rows.push(c);setPreferred(rows,c);});}catch(e){if(kind==='rclone')await rm(resolve(folder,id),{recursive:true,force:true});throw e;}
      return publicRecord(c);
    },
    async edit(id,body){
      if(busy.has(id))throw fail(409,'Une opération utilise ce connecteur. Réessaie après sa fin.');
      return lock(id,async()=>{
        const c=get(id),name=text(body.name??c.name,80,'Nom',true);let config=configFor(c.kind,body,c.config);
        if(c.kind==='rclone')config=await saveRclone(id,config);
        const reset=c.kind==='google'&&(JSON.stringify(config)!==JSON.stringify(configFor('google',{},c.config))||(typeof body.readOnly==='boolean'&&body.readOnly!==c.readOnly));
        const settings=serviceSettings(c.kind,body,c);
        if(c.kind==='searxng'&&c.config.local&&!config.local)await serviceRuntime.remove(id);
        invalidate(id);
        return mutate(rows=>{const r=rows.find(r=>r.id===id);Object.assign(r,{name,config,readOnly:typeof body.readOnly==='boolean'?body.readOnly:r.readOnly},settings);setPreferred(rows,r);if(reset)delete r.token;return publicRecord(r);});
      });
    },
    async remove(id){
      if(busy.has(id))throw fail(409,'Une opération utilise ce connecteur. Interromps la tâche puis réessaie.');
      invalidate(id);
      return lock(id,async()=>{const c=get(id);if(c.kind==='searxng'&&c.config.local)await serviceRuntime.remove(id);invalidate(id);await mutate(rows=>{rows.splice(rows.findIndex(r=>r.id===id),1);});await rm(resolve(folder,id),{recursive:true,force:true});return {ok:true};});
    },
    async disconnect(id){
      if(busy.has(id))throw fail(409,'Une opération utilise ce connecteur. Réessaie après sa fin.');
      return lock(id,async()=>{const c=get(id);if(c.kind!=='google')throw fail(400,'Ce connecteur utilise une configuration locale.');invalidate(id);
        // Local disconnect is sufficient; user may also revoke in Google Account.
        await mutate(rows=>{delete rows.find(r=>r.id===id).token;});return {ok:true};});
    },
    begin(id,owner,redirectUri){
      const c=get(id);if(c.kind!=='google')throw fail(400,'Connecteur Google requis.');
      const uri=new URL(redirectUri);if(uri.protocol!=='https:'&&!(uri.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(uri.hostname)))throw fail(400,'HTTPS ou localhost requis pour OAuth.');
      for(const [key,p] of pending)if(p.expires<Date.now()||p.id===id)pending.delete(key);
      const state=randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');
      pending.set(state,{id,owner,redirectUri,verifier,expires:Date.now()+600000});
      const scopes=googleScopes(c);
      const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search=new URLSearchParams({client_id:c.config.clientId,redirect_uri:redirectUri,response_type:'code',scope:scopes.join(' '),access_type:'offline',prompt:'consent',state,code_challenge:challenge,code_challenge_method:'S256'}).toString();
      return {url:url.toString()};
    },
    async callback(params,redirectUri){
      const state=params.get('state'),p=pending.get(state);if(!p||p.expires<Date.now()||p.redirectUri!==redirectUri)return false;
      pending.delete(state);if(params.has('error')||!params.get('code'))return false;
      try{
        return await lock(p.id,async()=>{
          const c=get(p.id);
          const token=await tokenRequest({client_id:c.config.clientId,client_secret:c.config.clientSecret,code:params.get('code'),code_verifier:p.verifier,redirect_uri:p.redirectUri,grant_type:'authorization_code'});
          if(!token.refresh_token)throw fail(422,'Jeton renouvelable non fourni par Google.');
          checkDriveGrant(c,token);
          await mutate(rows=>{rows.find(r=>r.id===p.id).token=token;});cache.delete(p.id);return true;
        });
      }catch{return false;}
    },
    cancelOwner(owner){for(const [key,p] of pending)if(p.owner===owner)pending.delete(key);},
    async test(id){if(busy.has(id))throw fail(409,'Connecteur déjà utilisé.');return lock(id,async()=>{const c=get(id);if(['google','mcp'].includes(c.kind)){const tools=await listTools(c,{force:true});return {ok:true,tools:tools.filter(t=>permitted(c,t,'write')).length,warnings:cache.get(id)?.warnings||[]};}
      if(serviceKinds.has(c.kind)){const result=await serviceAdapter(c,'test',{}, {fetcher,runtime:serviceRuntime,readPage});return {ok:true,tools:serviceTools(c).filter(t=>permitted(c,t,'write')).length,result,warnings:result.warnings||[]};}
      if(c.kind==='github'){const result=await githubAdapter(c,'test',{}, {fetcher});return {ok:true,tools:githubTools.filter(t=>permitted(c,t,'write')).length,result};}
      if(c.kind==='git'){const result=await gitAdapter(c,'test',{}, {runner,folder});return {ok:true,tools:gitTools.filter(t=>permitted(c,t,'write')).length,result};}
      const result=await localAdapter(c,'test',{}, {runner,folder});return {ok:true,tools:(c.kind==='mail'?mailTools:storageTools).length,result:c.kind==='mail'?result:undefined};});},
    async repositories(id,page=1){if(busy.has(id))throw fail(409,'Connecteur déjà utilisé.');return lock(id,async()=>{const c=get(id);if(c.kind!=='github')throw fail(400,'Compte GitHub requis.');if(!Number.isInteger(page)||page<1||page>10000)throw fail(400,'Page invalide.');return githubAdapter(c,'list_repositories',{page,perPage:20},{fetcher});});},
    async catalog(id){if(busy.has(id))throw fail(409,'Connecteur déjà utilisé.');return lock(id,async()=>{const c=get(id);return (await listTools(c)).filter(t=>permitted(c,t,'write')).map(({remoteName,service,...t})=>t);});},
    async tools(id,grants,signal){
      const access=accessFor(id,grants);return lock(id,async()=>{const c=get(id);return (await listTools(c,{signal})).filter(t=>permitted(c,t,access)).map(({remoteName,service,...t})=>t);});
    },
    async call(id,name,args,grants,{signal,approve,files,workspaceId}={}){
      const access=accessFor(id,grants);
      if(typeof name!=='string'||name.length>200||!args||typeof args!=='object'||Array.isArray(args)||JSON.stringify(args).length>80000)throw fail(400,'Appel de connecteur invalide.');
      return lock(id,async()=>{
        if(signal?.aborted)throw Error('Tour interrompu.');
        const c=get(id),t=(await listTools(c,{signal})).find(t=>t.name===name);
        if(!t||!permitted(c,t,access))throw fail(403,'Cet outil n’est pas autorisé en lecture seule ou n’existe pas.');
        if(serviceKinds.has(c.kind)){
          validateArguments(t.inputSchema,args);
          const outcome=await serviceAdapter(c,name,args,{fetcher,runtime:serviceRuntime,readPage,files,signal});
          return {content:[{type:'text',text:JSON.stringify(outcome)}],isError:false};
        }
        if(c.kind==='github'){
          validateArguments(t.inputSchema,args);
          return {content:[{type:'text',text:JSON.stringify(await githubAdapter(c,name,args,{fetcher,runner,folder,signal,approve,workspaceId}))}],isError:false};
        }
        if(c.kind==='git'){
          validateArguments(t.inputSchema,args);
          const {dir,branch,remoteBranch}=gitArguments(c,name,args);
          if(name!=='remote_refs'&&!/^[a-f0-9-]{36}$/.test(workspaceId||''))throw fail(409,'Cette opération Git exige une conversation.');
          if(name==='push'){
            if(!approve)throw fail(409,'Approbation requise.');
            const reply=await approve({message:c.name+' : Publier les commits de '+dir+'/'+branch+' vers '+c.config.url+' (branche '+remoteBranch+'). Aucun force-push.',schema:{type:'object',required:['choice'],properties:{choice:{type:'string',enum:['allow','deny'],enumNames:['Autoriser une fois','Refuser']}}}});
            if(reply.action!=='accept'||reply.content?.choice!=='allow')throw fail(403,'Action refusée.');
          }
          if(signal?.aborted)throw Error('Tour interrompu.');
          return {content:[{type:'text',text:JSON.stringify(await gitAdapter(c,name,args,{runner,folder,workspaceId,signal}))}],isError:false};
        }
        if(c.kind==='rclone'||c.kind==='mail'){
          validateArguments(t.inputSchema,args);
          if(t.destructive){
            if(!approve)throw fail(409,'Approbation requise.');
            const reply=await approve({message:c.name+' : '+t.description+'\n'+(c.kind==='mail'?'Destinataire : '+args.to+'\nSujet : '+args.subject+'\n\n'+args.body:'Fichier : '+args.path),schema:{type:'object',required:['choice'],properties:{choice:{type:'string',enum:['allow','deny'],enumNames:['Autoriser une fois','Refuser']}}}});
            if(reply.action!=='accept'||reply.content?.choice!=='allow')throw fail(403,'Action refusée.');
          }
          if(signal?.aborted)throw Error('Tour interrompu.');
          return {content:[{type:'text',text:JSON.stringify(await localAdapter(c,name,args,{runner,folder,files,signal}))}],isError:false};
        }
        const client=await mcpClient(c,t.service,signal);
        try{const response=await client.call(t.remoteName,args,approve);return c.serviceCategory==='image'?await persistMcpImages(response,{files,signal}):response;}
        finally{await client.close();}
      });
    }
  };
}
