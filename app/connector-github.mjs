import {createHash} from 'node:crypto';
import {gitAdapter,gitArguments,gitTools} from './connector-git.mjs';

// Fixed API and Git hosts. No arbitrary authenticated HTTP endpoint.
const api='https://api.github.com',apiVersion='2022-11-28';
const fail=(status,message)=>Object.assign(Error(message),{status});
const str=(description,maxLength=200)=>({type:'string',description,maxLength});
const num=(description,minimum=1,maximum=2147483647)=>({type:'integer',description,minimum,maximum});
const bool=description=>({type:'boolean',description});
const choice=(description,values)=>({type:'string',description,enum:values,maxLength:40});
const repo=str('Dépôt au format propriétaire/nom (ex. octocat/Hello-World).',150);
const number=num('Numéro de l’issue ou de la pull request.');
const page={page:num('Numéro de page (1 par défaut).',1,10000),perPage:num('Résultats par page (20 par défaut, maximum 50).',1,50)};
const state=choice('État à filtrer (open par défaut).',['open','closed','all']);
const writeState=choice('Nouvel état.',['open','closed']);
const title=str('Titre.',250),body=str('Texte Markdown.',16000);
const tool=(name,description,properties={},required=[],readOnly=true,destructive=false)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},readOnly,destructive});
const readRepo=(name,description,props={},required=[])=>tool(name,description,{repository:repo,...props},['repository',...required]);
const writeRepo=(name,description,props={},required=[])=>tool(name,description,{repository:repo,...props},['repository',...required],false,true);

export const githubTools=[
  tool('account','Consulte l’identité du compte GitHub associé au jeton.'),
  tool('list_repositories','Liste les dépôts accessibles au compte, y compris les dépôts privés et d’organisation autorisés.',{...page,visibility:choice('Visibilité des dépôts.',['all','public','private']),organization:str('Organisation (facultatif).',100)}),
  tool('list_organizations','Liste les organisations accessibles au compte.',page),
  readRepo('get_repository','Consulte les métadonnées, la branche par défaut et les droits déclarés d’un dépôt.'),
  tool('create_repository','Crée un nouveau dépôt GitHub personnel ou dans une organisation autorisée. Privé par défaut.',{name:str('Nom du dépôt.',100),organization:str('Organisation (facultatif).',100),description:str('Description.',350),private:bool('Dépôt privé (true par défaut).'),autoInit:bool('Initialiser avec un README (false par défaut).')},['name'],false,true),
  writeRepo('update_repository','Modifie la description, la branche par défaut ou l’état archivé d’un dépôt. Ne modifie ni visibilité ni propriétaire.',{description:str('Description.',350),defaultBranch:str('Branche par défaut.'),archived:bool('Archiver (true) ou désarchiver (false).')}),
  readRepo('list_branches','Liste les branches et leurs commits.',page),
  readRepo('list_issues','Liste les issues (sans les pull requests).',{...page,state}),
  readRepo('get_issue','Lit une issue, son contenu et son état.',{number},['number']),
  writeRepo('create_issue','Crée une issue GitHub.',{title,body},['title']),
  writeRepo('update_issue','Modifie le titre, le corps ou l’état d’une issue.',{number,title,body,state:writeState},['number']),
  readRepo('list_comments','Liste les commentaires d’une issue ou pull request.',{number,...page},['number']),
  writeRepo('comment','Ajoute un commentaire public ou privé selon la visibilité du dépôt.',{number,body},['number','body']),
  readRepo('list_pull_requests','Liste les pull requests.',{...page,state}),
  readRepo('get_pull_request','Lit une pull request, ses branches, le SHA de tête et l’état de fusion.',{number},['number']),
  readRepo('list_pull_request_files','Liste les fichiers modifiés et des extraits du diff.',{number,...page},['number']),
  writeRepo('create_pull_request','Crée une pull request entre deux branches. head peut être owner:branch pour un fork.',{title,body,head:str('Branche source (ou owner:branch).'),base:str('Branche cible.'),draft:bool('Brouillon (false par défaut).')},['title','head','base']),
  writeRepo('update_pull_request','Modifie le titre, le corps, l’état ou la branche de base d’une pull request.',{number,title,body,state:writeState,base:str('Branche cible.')},['number']),
  writeRepo('merge_pull_request','Fusionne la pull request si son commit de tête correspond encore au SHA approuvé. Les protections GitHub restent applicables.',{number,sha:str('SHA complet de la tête obtenu par get_pull_request.',40),method:choice('Stratégie de fusion (merge par défaut).',['merge','squash','rebase'])},['number','sha']),
  readRepo('list_releases','Liste les releases du dépôt.',page),
  readRepo('get_release','Consulte une release par identifiant.',{releaseId:num('ID numérique de la release.',1,Number.MAX_SAFE_INTEGER)},['releaseId']),
  writeRepo('create_release','Crée une release GitHub (et son tag s’il n’existe pas). Un brouillon est possible.',{tag:str('Nom du tag.'),target:str('Branche ou commit cible si le tag n’existe pas.'),name:title,body,draft:bool('Créer un brouillon.'),prerelease:bool('Préversion.')},['tag']),
  writeRepo('update_release','Modifie une release ou publie une release brouillon.',{releaseId:num('ID de la release.',1,Number.MAX_SAFE_INTEGER),name:title,body,draft:bool('false pour publier le brouillon.'),prerelease:bool('Préversion.')},['releaseId']),
  ...gitTools.map(t=>({...t,description:t.description.replace('dépôt distant configuré','dépôt GitHub demandé'),inputSchema:{...t.inputSchema,properties:{repository:repo,...t.inputSchema.properties},required:['repository',...t.inputSchema.required]}}))
];
const gitActions=new Set(gitTools.map(t=>t.name));

export function githubConfig(b,prior={}){
  const token=b.token||prior.token||'';
  if(typeof token!=='string'||!token||token.length>8000||/[\x00-\x20\x7f]/.test(token))throw fail(400,'Jeton d’accès personnel GitHub requis (sans espaces).');
  return {token};
}
function owner(value){
  if(typeof value!=='string'||!/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/i.test(value))throw fail(400,'Nom de compte ou organisation GitHub invalide.');
  return value;
}
function repoName(value){
  if(typeof value!=='string'||!/^[a-z0-9_.-]{1,100}$/i.test(value)||value==='.'||value==='..'||/\.git$/i.test(value))throw fail(400,'Nom de dépôt GitHub invalide.');
  return value;
}
function repository(value){
  if(typeof value!=='string'||value.split('/').length!==2)throw fail(400,'Utilise propriétaire/dépôt.');
  const [o,r]=value.split('/');return owner(o)+'/'+repoName(r);
}
function nonempty(value,label){if(typeof value!=='string'||!value.trim())throw fail(400,label+' requis.');return value;}
function take(args,fields){
  const output={};for(const [source,target=source] of fields.map(x=>Array.isArray(x)?x:[x]))if(args[source]!==undefined)output[target]=args[source];
  return output;
}
function changed(payload){if(!Object.keys(payload).length)throw fail(400,'Aucune modification indiquée.');return payload;}
const clip=(s,max=16000)=>typeof s==='string'?s.slice(0,max):'';
const person=x=>x?.login||null;
const repoView=r=>({repository:r.full_name,description:r.description,private:r.private,archived:r.archived,defaultBranch:r.default_branch,url:r.html_url,permissions:r.permissions,updatedAt:r.updated_at});
const accountView=r=>({login:r.login,name:r.name,url:r.html_url});
const issueView=(r,detail=false)=>({number:r.number,title:r.title,state:r.state,author:person(r.user),url:r.html_url,comments:r.comments,labels:(r.labels||[]).map(x=>typeof x==='string'?x:x.name),updatedAt:r.updated_at,...(detail?{body:clip(r.body),assignees:(r.assignees||[]).map(person),isPullRequest:!!r.pull_request}: {})});
const pullView=(r,detail=false)=>({number:r.number,title:r.title,state:r.state,draft:r.draft,author:person(r.user),url:r.html_url,head:r.head?.label,headSha:r.head?.sha,base:r.base?.label,updatedAt:r.updated_at,...(detail?{body:clip(r.body),merged:r.merged,mergeable:r.mergeable,mergeableState:r.mergeable_state,additions:r.additions,deletions:r.deletions,changedFiles:r.changed_files}:{})});
const releaseView=(r,detail=false)=>({id:r.id,tag:r.tag_name,name:r.name,draft:r.draft,prerelease:r.prerelease,url:r.html_url,target:r.target_commitish,publishedAt:r.published_at,...(detail?{body:clip(r.body),assets:(r.assets||[]).slice(0,50).map(a=>({name:a.name,size:a.size,url:a.browser_download_url}))}:{})});
const commentView=r=>({id:r.id,author:person(r.user),body:clip(r.body,8000),url:r.html_url,createdAt:r.created_at});
function githubClient(record,{fetcher,signal}){
  return async(path,{method='GET',payload,params}={})=>{
    if(signal?.aborted)throw Error('Tour interrompu.');
    const url=new URL(api+path);
    if(params)for(const [key,value] of Object.entries(params))if(value!==undefined)url.searchParams.set(key,String(value));
    let response;
    try{
      response=await fetcher(url.toString(),{method,headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+record.config.token,'X-GitHub-Api-Version':apiVersion,'User-Agent':'PowerPilot-AI',...(payload?{'Content-Type':'application/json'}:{})},...(payload?{body:JSON.stringify(payload)}:{}),redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});
    }catch(e){if(signal?.aborted)throw Error('Tour interrompu.');throw fail(422,'GitHub indisponible (réseau, redirection ou délai dépassé).');}
    if(!response.ok){
      const code=response.status;response.body?.cancel().catch(()=>{});
      const explanation=code===401?'Jeton invalide ou expiré.':code===403||code===429?'Permissions insuffisantes, limite d’API ou autorisation d’organisation requise.':code===404?'Dépôt ou objet introuvable, ou accès non autorisé.':code===409||code===405?'Conflit ou action interdite par GitHub.':code===422?'Paramètres refusés ou règle du dépôt non satisfaite.':'Action refusée par GitHub.';
      throw fail(422,'GitHub HTTP '+code+' : '+explanation);
    }
    const raw=await response.text();
    if(raw.length>8*1024*1024)throw fail(422,'Réponse GitHub volumineuse. Réduis le nombre de résultats par page.');
    let data;try{data=raw?JSON.parse(raw):null;}catch{throw fail(422,'Réponse GitHub illisible.');}
    return {data,hasNext:/rel="next"/.test(response.headers.get('link')||'')};
  };
}
function defaultDirectory(fullName){
  const name=fullName.replace('/','--');
  return name.length<=80&&!/\.git$/i.test(name)?name:name.slice(0,66)+'-'+createHash('sha256').update(name).digest('hex').slice(0,10);
}
function approvalRequest(message){return {message,schema:{type:'object',required:['choice'],properties:{choice:{type:'string',enum:['allow','deny'],enumNames:['Autoriser une fois','Refuser']}}}};}
async function confirmed(record,message,{approve,signal}){
  if(!approve)throw fail(409,'Approbation requise.');
  const reply=await approve(approvalRequest(record.name+' · GitHub\n'+message));
  if(reply.action!=='accept'||reply.content?.choice!=='allow')throw fail(403,'Action refusée.');
  if(signal?.aborted)throw Error('Tour interrompu.');
}
export async function githubAdapter(record,action,args,options){
  const request=githubClient(record,options),get=async(path,params)=>(await request(path,{params})).data;
  const list=async(path,project,params={},filter=()=>true)=>{
    const p=args.page||1,limit=args.perPage||20,{data,hasNext}=await request(path,{params:{page:p,per_page:limit,...params}});
    if(!Array.isArray(data))throw fail(422,'Liste GitHub illisible.');
    return {items:data.filter(filter).map(project),page:p,nextPage:hasNext?p+1:null};
  };
  const write=async(path,method,payload,project,description)=>{
    // The exact destination and body are shown before an external write.
    const fields=Object.entries(payload).map(([k,v])=>k+' : '+String(v)).join('\n');
    await confirmed(record,description+'\n'+path+'\n'+fields,options);
    const {data}=await request(path,{method,payload});return project(data);
  };
  if(action==='test'||action==='account')return accountView(await get('/user'));
  if(action==='list_repositories'){
    return list(args.organization?'/orgs/'+owner(args.organization)+'/repos':'/user/repos',repoView,{...(args.organization?{type:args.visibility||'all'}:{visibility:args.visibility||'all'}),sort:'updated',direction:'desc'});
  }
  if(action==='list_organizations')return list('/user/orgs',r=>({login:r.login,description:r.description}));
  if(action==='create_repository'){
    const name=repoName(args.name),org=args.organization?owner(args.organization):null;
    const payload={name,...take(args,['description']),private:args.private??true,auto_init:args.autoInit??false};
    return write(org?'/orgs/'+org+'/repos':'/user/repos','POST',payload,repoView,'Créer le dépôt '+(org?org+'/':'')+name+(payload.private?' (privé)':' (PUBLIC)'));
  }
  const fullName=repository(args.repository),base='/repos/'+fullName;
  if(gitActions.has(action)){
    // Look up the authenticated user and the canonical repository identity. A token is never passed to a workspace helper.
    const gitArgs={...take(args,['directory','branch','remoteBranch']),directory:args.directory||defaultDirectory(fullName)};
    const stagingRecord={...record,config:{url:'https://github.com/'+fullName+'.git',username:'x-access-token',token:record.config.token}};
    gitArguments(stagingRecord,action,gitArgs);
    if(action!=='remote_refs'&&!/^[a-f0-9-]{36}$/.test(options.workspaceId||''))throw fail(409,'Cette opération Git exige une conversation.');
    const metadata=await get(base),canonical=repository(metadata.full_name);
    if(canonical.toLowerCase()!==fullName.toLowerCase())throw fail(409,'Le dépôt a changé de nom. Utilise '+canonical+'.');
    stagingRecord.config.url='https://github.com/'+canonical+'.git';
    if(!args.directory)gitArgs.directory=defaultDirectory(canonical);
    if(action==='push'){
      const {dir,branch,remoteBranch}=gitArguments(stagingRecord,action,gitArgs);
      await confirmed(record,'Publier '+dir+'/'+branch+' vers '+fullName+' (branche '+remoteBranch+'). Aucun force-push.',options);
    }
    const identity=await get('/user');stagingRecord.config.username=owner(identity.login);
    return gitAdapter(stagingRecord,action,gitArgs,options);
  }
  const issue=base+'/issues',pull=base+'/pulls',release=base+'/releases',n=args.number;
  switch(action){
    case 'get_repository':return repoView(await get(base));
    case 'update_repository':return write(base,'PATCH',changed(take(args,['description',['defaultBranch','default_branch'],'archived'])),repoView,'Modifier le dépôt '+fullName);
    case 'list_branches':return list(base+'/branches',r=>({name:r.name,sha:r.commit?.sha,protected:r.protected}));
    case 'list_issues':return list(issue,r=>issueView(r),{state:args.state||'open'},r=>!r.pull_request);
    case 'get_issue':return issueView(await get(issue+'/'+n),true);
    case 'create_issue':nonempty(args.title,'Titre');return write(issue,'POST',take(args,['title','body']),r=>issueView(r,true),'Créer une issue dans '+fullName);
    case 'update_issue':if(args.title!==undefined)nonempty(args.title,'Titre');return write(issue+'/'+n,'PATCH',changed(take(args,['title','body','state'])),r=>issueView(r,true),'Modifier l’issue #'+n+' de '+fullName);
    case 'list_comments':return list(issue+'/'+n+'/comments',commentView);
    case 'comment':nonempty(args.body,'Commentaire');return write(issue+'/'+n+'/comments','POST',{body:args.body},commentView,'Commenter #'+n+' de '+fullName);
    case 'list_pull_requests':return list(pull,r=>pullView(r),{state:args.state||'open'});
    case 'get_pull_request':return pullView(await get(pull+'/'+n),true);
    case 'list_pull_request_files':return list(pull+'/'+n+'/files',r=>({filename:r.filename,previousFilename:r.previous_filename,status:r.status,additions:r.additions,deletions:r.deletions,patch:clip(r.patch,2000),patchTruncated:(r.patch||'').length>2000}));
    case 'create_pull_request':nonempty(args.title,'Titre');nonempty(args.head,'Branche source');nonempty(args.base,'Branche cible');return write(pull,'POST',{...take(args,['title','body','head','base']),draft:args.draft??false},r=>pullView(r,true),'Créer une pull request dans '+fullName);
    case 'update_pull_request':if(args.title!==undefined)nonempty(args.title,'Titre');return write(pull+'/'+n,'PATCH',changed(take(args,['title','body','state','base'])),r=>pullView(r,true),'Modifier la pull request #'+n+' de '+fullName);
    case 'merge_pull_request':
      if(!/^[a-f0-9]{40}$/i.test(args.sha||''))throw fail(400,'SHA complet du commit de tête requis.');
      return write(pull+'/'+n+'/merge','PUT',{sha:args.sha,merge_method:args.method||'merge'},r=>({merged:!!r.merged,sha:r.sha,message:clip(r.message,500)}),'Fusionner la pull request #'+n+' de '+fullName);
    case 'list_releases':return list(release,r=>releaseView(r));
    case 'get_release':return releaseView(await get(release+'/'+args.releaseId),true);
    case 'create_release':nonempty(args.tag,'Tag');return write(release,'POST',{...take(args,[['tag','tag_name'],['target','target_commitish'],'name','body']),draft:args.draft??false,prerelease:args.prerelease??false},r=>releaseView(r,true),'Créer '+(args.draft?'un brouillon de release':'une release')+' dans '+fullName);
    case 'update_release':return write(release+'/'+args.releaseId,'PATCH',changed(take(args,['name','body','draft','prerelease'])),r=>releaseView(r,true),'Modifier la release '+args.releaseId+' de '+fullName);
    default:throw fail(400,'Opération GitHub inconnue.');
  }
}
