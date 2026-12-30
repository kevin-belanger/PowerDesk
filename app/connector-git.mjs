import {mkdir,mkdtemp,writeFile,rm,chmod} from 'node:fs/promises';
import {resolve} from 'node:path';
const fail=(status,message)=>Object.assign(Error(message),{status});
const str=(description,maxLength=200)=>({type:'string',description,maxLength});
const directory=str('Nom du dossier sous repositories/ dans la conversation (facultatif).',80);
const branch=str('Nom de branche Git, sans refs/heads/.');
const tool=(name,description,properties={},required=[],readOnly=true,destructive=false)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},readOnly,destructive});
export const gitTools=[
  tool('remote_refs','Liste la branche par défaut, les branches et les tags du dépôt distant configuré.'),
  tool('clone','Clone le dépôt distant dans repositories/<dossier> de la conversation. Le dépôt local ne contient aucun identifiant. Utilise ensuite le terminal Git natif.',{directory,branch}),
  tool('fetch','Récupère les branches distantes dans refs/remotes/origin/ du dépôt local, sans fusionner ni écraser les fichiers de travail.',{directory}),
  tool('push','Publie les commits d’une branche locale vers une branche distante. Aucun force-push ni suppression. Approbation humaine requise.',{directory,branch,remoteBranch:branch},['branch'],false,true)
];
export function gitConfig(body,prior={}){
  let url;
  try{url=new URL(body.url??prior.url);}catch{throw fail(400,'URL Git invalide.');}
  if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search||url.pathname==='/'||url.href.length>2000)throw fail(400,'Utilise l’URL HTTPS du dépôt, sans identifiants ni paramètres.');
  if(prior.token&&prior.url&&new URL(prior.url).origin!==url.origin&&!body.token&&body.clearToken!==true)throw fail(400,'Le serveur Git a changé. Saisis un nouveau jeton ou retire le jeton existant.');
  const username=body.username??prior.username??'',token=body.clearToken===true?'':body.token||prior.token||'';
  if(typeof username!=='string'||username.length>200||/[\x00-\x20\x7f:]/.test(username))throw fail(400,'Identifiant Git invalide.');
  if(typeof token!=='string'||token.length>8000||/[\x00-\x1f\x7f]/.test(token)||token&&!username)throw fail(400,'Un jeton Git nécessite un identifiant valide.');
  return {url:url.href,username,token};
}
function folderName(url,input){
  if(input===undefined||input==='')input=(new URL(url).pathname.split('/').filter(Boolean).at(-1)||'repository').replace(/\.git$/i,'').replace(/[^a-zA-Z0-9._-]/g,'-').replace(/^[.-]+/,'').slice(0,80)||'repository';
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(input)||input==='..'||/\.git$/i.test(input))throw fail(400,'Nom de dossier Git invalide.');
  return input;
}
function branchName(value,required=false){
  if(value===undefined&&!required)return '';
  if(typeof value!=='string'||!value||value.length>200||value.startsWith('-')||value.startsWith('refs/')||/[\x00-\x20\x7f~^:?*\[\\]/.test(value)||value.includes('..')||value.includes('@{')||value==='@'||value.endsWith('.')||value.split('/').some(s=>!s||s.startsWith('.')||s.endsWith('.lock')))throw fail(400,'Nom de branche Git invalide.');
  return value;
}
export function gitArguments(record,action,args){
  const dir=folderName(record.config.url,args.directory);
  const branch=branchName(args.branch,action==='push'),remoteBranch=action==='push'?branchName(args.remoteBranch??branch,true):'';
  return {dir,branch,remoteBranch};
}
export async function gitAdapter(record,action,args,{runner,folder,workspaceId,signal}){
  if(!['test','remote_refs','clone','fetch','push'].includes(action))throw fail(400,'Opération Git inconnue.');
  const remoteOnly=['test','remote_refs'].includes(action);
  if(!remoteOnly&&!/^[a-f0-9-]{36}$/.test(workspaceId||''))throw fail(409,'Cette opération Git exige une conversation.');
  const {dir,branch,remoteBranch}=gitArguments(record,action,args),{url,username,token}=record.config;
  const base=resolve(folder,'jobs');await mkdir(base,{recursive:true,mode:0o700});
  const stage=await mkdtemp(resolve(base,'git-')),exchange=resolve(stage,'exchange'),auth=resolve(stage,'auth');
  try{
    // The remote helper alone can see auth. The workspace helper only gets exchange.
    await mkdir(exchange,{mode:0o700});await mkdir(auth,{mode:0o700});
    await writeFile(resolve(auth,'username'),username,{mode:0o600});await writeFile(resolve(auth,'token'),token,{mode:0o600});
    // Both service UID and AI UID 1000 may access the exchange bind mount; its parent stays private.
    await chmod(exchange,0o777);
    const remote=(cmd,...params)=>runner.run('git',[cmd,url,...params],{stage,signal});
    const local=(cmd,...params)=>runner.run('git-workspace',[cmd,workspaceId,dir,url,...params],{stage:exchange,signal,writable:cmd==='local-bundle'});
    if(remoteOnly){
      const raw=await remote('remote-refs'),refs=[];let defaultBranch=null,head=null;
      for(const line of raw.split(/\r?\n/)){
        const [value,ref]=line.split('\t');
        if(ref==='HEAD'&&value?.startsWith('ref: refs/heads/'))defaultBranch=value.slice(16);
        else if(ref==='HEAD'&&/^[a-f0-9]{40,64}$/.test(value))head=value;
        else if(/^refs\/(heads|tags)\//.test(ref||'')&&/^[a-f0-9]{40,64}$/.test(value))refs.push({ref,commit:value});
      }
      return {defaultBranch,head,refs:refs.slice(0,500),truncated:refs.length>500};
    }
    if(action==='clone'||action==='fetch'){
      await remote('remote-clone');
      try{await local(action==='clone'?'local-clone':'local-fetch',branch);}
      catch(e){if(signal?.aborted)throw e;throw fail(422,action==='clone'?'Clonage local impossible dans repositories/'+dir+'. Choisis un dossier inexistant et vérifie la branche.':'Fetch local impossible dans repositories/'+dir+'. Vérifie que le dépôt a été cloné et que les références locales sont compatibles.');}
      return {ok:true,directory:'repositories/'+dir,remote:url,...(branch?{branch}:{}),...(action==='fetch'?{note:'Refs origin mises à jour. Fusionne ou rebase localement si nécessaire.'}:{})};
    }
    try{await local('local-bundle',branch);}
    catch(e){if(signal?.aborted)throw e;throw fail(422,'Impossible de préparer la branche locale '+branch+' dans repositories/'+dir+'. Vérifie le dépôt, son URL origin et l’existence du commit.');}
    try{await remote('remote-push',branch,remoteBranch);}
    catch(e){if(signal?.aborted)throw e;throw fail(422,'Push Git refusé ou en échec. Vérifie l’accès en écriture, les protections de branche et l’absence de divergence. Récupère et intègre les changements distants avant de réessayer.');}
    return {ok:true,directory:'repositories/'+dir,branch,remoteBranch,remote:url};
  }finally{await rm(stage,{recursive:true,force:true});}
}
