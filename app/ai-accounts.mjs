import {randomBytes,randomUUID,createHash,createCipheriv,createDecipheriv,createPublicKey,verify} from 'node:crypto';
import {readFile,writeFile,rename,unlink,chmod,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';

const AUTH='https://auth.openai.com',RESOURCE='https://api.openai.com/v1';
const TOKEN=AUTH+'/api/accounts/oauth/token',DISCOVERY=AUTH+'/.well-known/openid-configuration';
const SCOPES='openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN='chatgpt.tokens.use.direct',TTL=10*60*1000;
const fail=(status,message)=>Object.assign(new Error(message),{status});
const opaque=()=>randomBytes(32).toString('base64url');
const slug=s=>typeof s==='string'&&/^[\w.:-]{1,128}$/.test(s);
const validClient=s=>typeof s==='string'&&/^oaiapp_[A-Za-z0-9_-]{1,180}$/.test(s);
const safeText=(value,size=160)=>typeof value==='string'?value.replace(/[\x00-\x1f\x7f]/g,'').slice(0,size):'';
const labelOf=value=>{const label=safeText(value,80).trim();if(!label)throw fail(400,'Nom de compte requis');return label;};
function expires(body,clock){
  if(!Number.isFinite(body.expires_in)||body.expires_in<=0)throw fail(502,'Expiration OAuth invalide');
  return clock()+body.expires_in*1000;
}
async function atomic(file,value){
  const tmp=file+'.'+randomUUID();
  try{await writeFile(tmp,value,{mode:0o600,flag:'wx'});await rename(tmp,file);}
  finally{await unlink(tmp).catch(()=>{});}
}
function encrypt(key,value){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  const data=Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()]);
  return JSON.stringify({iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')});
}
function decrypt(key,value){
  const {iv,tag,data}=JSON.parse(value),cipher=createDecipheriv('aes-256-gcm',key,Buffer.from(iv,'base64'));
  cipher.setAuthTag(Buffer.from(tag,'base64'));
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(data,'base64')),cipher.final()]).toString('utf8'));
}
function providerError(status){
  if(status===401)return fail(409,'Authentification OpenAI expirée ou révoquée. Reconnecte le compte.');
  if(status===403)return fail(403,'OpenAI refuse cette autorisation ou ce modèle.');
  if(status===429)return fail(429,'Quota de l’abonnement atteint ou trop de requêtes.');
  return fail(502,'Le service OpenAI a refusé la demande (HTTP '+status+').');
}
async function responseJson(fetcher,url,options={}){
  let response;
  try{response=await fetcher(url,{...options,redirect:'error',signal:AbortSignal.timeout(20000)});}
  catch{throw fail(502,'Service OpenAI inaccessible. Réessaie.');}
  if(!response.ok)throw providerError(response.status);
  try{return await response.json();}catch{throw fail(502,'Réponse OpenAI invalide');}
}
function endpoint(value){
  try{const url=new URL(value);if(url.origin===AUTH&&!url.username&&!url.password&&!url.hash)return url.href;}catch{}
  throw fail(502,'Configuration OpenID inattendue');
}
// Vérifie le JWT avec les primitives cryptographiques Node et les clés
// publiées par l'émetteur attendu. Aucun algorithme fourni par le client n'est accepté.
export async function validateIdToken(token,{clientId,nonce,fetcher=fetch,clock=Date.now}){
  if(typeof token!=='string'||token.length>64000)throw fail(502,'ID token OpenAI invalide');
  const parts=token.split('.');
  if(parts.length!==3||parts.some(p=>!/^[A-Za-z0-9_-]+$/.test(p)))throw fail(502,'ID token OpenAI invalide');
  let header,payload;
  try{header=JSON.parse(Buffer.from(parts[0],'base64url'));payload=JSON.parse(Buffer.from(parts[1],'base64url'));}catch{throw fail(502,'ID token OpenAI invalide');}
  if(header.alg!=='RS256'||typeof header.kid!=='string'||!header.kid||header.crit)throw fail(502,'Signature OpenID non prise en charge');
  const discovery=await responseJson(fetcher,DISCOVERY);
  if(discovery.issuer!==AUTH)throw fail(502,'Émetteur OpenID inattendu');
  const jwks=await responseJson(fetcher,endpoint(discovery.jwks_uri));
  const jwk=jwks.keys?.find(k=>k.kid===header.kid&&k.kty==='RSA'&&(!k.alg||k.alg==='RS256')&&(!k.use||k.use==='sig'));
  let verified=false;
  try{verified=!!jwk&&verify('RSA-SHA256',Buffer.from(parts.slice(0,2).join('.')),createPublicKey({key:jwk,format:'jwk'}),Buffer.from(parts[2],'base64url'));}catch{}
  const aud=Array.isArray(payload.aud)?payload.aud:[payload.aud];
  if(!verified||payload.iss!==AUTH||!aud.includes(clientId)||(aud.length>1&&payload.azp!==clientId)||
    !Number.isFinite(payload.exp)||payload.exp*1000<=clock()||payload.nonce!==nonce||
    typeof payload.sub!=='string'||!payload.sub||payload.sub.length>512||
    (payload.nbf!==undefined&&(!Number.isFinite(payload.nbf)||payload.nbf*1000>clock()+30000)))throw fail(502,'Identité OpenAI non vérifiée');
  return payload;
}
function scopeList(value,fallback=[]){return typeof value==='string'?value.split(/\s+/).filter(Boolean):fallback;}
function tokenFields(body,clock,existing,identity){
  if(typeof body.access_token!=='string'||!body.access_token||body.access_token.length>32000||typeof (body.refresh_token??existing?.refreshToken)!=='string')throw fail(502,'Jetons OpenAI incomplets');
  if(body.token_type&&String(body.token_type).toLowerCase()!=='bearer')throw fail(502,'Type de jeton inattendu');
  return {accessToken:body.access_token,refreshToken:body.refresh_token??existing.refreshToken,
    idToken:identity?body.id_token:existing?.idToken,scopes:scopeList(body.scope,existing?.scopes),expiresAt:expires(body,clock)};
}
function publicRecord(record){
  return {id:record.id,label:record.label,email:record.email||'',connected:!!record.accessToken,
    plan:record.scopes?.includes(PLAN)||false,expiresAt:record.expiresAt||null};
}
function sseError(event){
  const code=event?.response?.error?.code||event?.code;
  if(['subscription_sharing_usage_limit_exceeded','subscription_sharing_usage_unavailable','rate_limit_exceeded'].includes(code))return fail(429,'Quota ChatGPT indisponible ou limite atteinte.');
  return fail(502,'La réponse IA n’a pas abouti.');
}
export async function readResponseStream(body){
  const decoder=new TextDecoder();let buffer='',answer='',completed=false;
  function line(raw){
    if(!raw.startsWith('data:'))return;
    const value=raw.slice(5).trim();if(!value||value==='[DONE]')return;
    let event;try{event=JSON.parse(value);}catch{throw fail(502,'Flux IA invalide');}
    if(event.type==='response.output_text.delta'&&typeof event.delta==='string')answer=(answer+event.delta).slice(0,8000);
    if(['response.failed','response.incomplete','error'].includes(event.type))throw sseError(event);
    if(event.type==='response.completed')completed=true;
  }
  for await(const chunk of body){
    buffer+=decoder.decode(chunk,{stream:true});
    if(buffer.length>2_000_000)throw fail(502,'Événement IA trop volumineux');
    const lines=buffer.split('\n');buffer=lines.pop();
    for(const item of lines)line(item.trimEnd());
  }
  buffer+=decoder.decode();if(buffer)line(buffer.trimEnd());
  if(!completed)throw fail(502,'Flux interrompu avant la fin de la réponse.');
  return answer;
}

export async function createAiAccounts(dataDir,{fetcher=fetch,clock=Date.now,verifyIdentity=validateIdToken}={}){
  const dir=resolve(dataDir,'ai'),keyFile=resolve(dir,'master.key'),file=resolve(dir,'accounts.enc');
  await mkdir(dir,{recursive:true,mode:0o700});await chmod(dir,0o700);
  let key;
  try{key=await readFile(keyFile);}catch(e){
    if(e.code!=='ENOENT')throw e;
    try{await writeFile(keyFile,randomBytes(32),{mode:0o600,flag:'wx'});}catch(err){if(err.code!=='EEXIST')throw err;}
    key=await readFile(keyFile);
  }
  if(key.length!==32)throw Error('Clé du coffre IA invalide');
  await chmod(keyFile,0o600);
  let vault;
  try{vault=decrypt(key,await readFile(file,'utf8'));}catch(e){
    if(e.code!=='ENOENT')throw e;
    vault={hostId:'urn:uuid:'+randomUUID(),records:[]};await atomic(file,encrypt(key,vault));
  }
  if(!Array.isArray(vault.records)||typeof vault.hostId!=='string')throw Error('Coffre IA invalide');
  let queue=Promise.resolve();
  function locked(fn){const task=queue.then(fn);queue=task.catch(()=>{});return task;}
  async function save(next){await atomic(file,encrypt(key,next));vault=next;}
  const find=id=>{const record=vault.records.find(r=>r.id===id);if(!record)throw fail(404,'Compte IA introuvable');return record;};
  const replace=async record=>save({...vault,records:vault.records.some(r=>r.id===record.id)?vault.records.map(r=>r.id===record.id?record:r):[...vault.records,record]});
  const attempts=new Map();
  function prune(){for(const [id,a] of attempts)if(a.deadline<clock()&&a.status!=='exchanging')attempts.delete(id);}
  const tokenRequest=params=>responseJson(fetcher,TOKEN,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(params)});
  async function refresh(record,force=false){
    if(!record.accessToken||!record.refreshToken)throw fail(409,'Connecte d’abord ton compte ChatGPT');
    if(!record.scopes.includes(PLAN))throw fail(403,'L’utilisation de ton abonnement n’a pas été autorisée');
    if(!force&&record.expiresAt>clock()+60000)return record;
    const body=await tokenRequest({grant_type:'refresh_token',client_id:record.clientId,refresh_token:record.refreshToken,resource:RESOURCE});
    const next={...record,...tokenFields(body,clock,record,false)};await replace(next);
    if(!next.scopes.includes(PLAN))throw fail(403,'L’autorisation d’utiliser ton abonnement a été retirée.');
    return next;
  }
  async function inferenceRequest(id,path,options={}){
    let record=await refresh(find(id));
    const call=()=>fetcher(RESOURCE+path,{...options,redirect:'error',signal:AbortSignal.timeout(path==='/responses'?120000:20000),headers:{...options.headers,Authorization:'Bearer '+record.accessToken}});
    let response;
    try{response=await call();}catch{throw fail(502,'Service OpenAI inaccessible');}
    if(response.status===401){
      await response.body?.cancel().catch(()=>{});
      record=await refresh(record,true);
      try{response=await call();}catch{throw fail(502,'Service OpenAI inaccessible');}
    }
    if(!response.ok){await response.body?.cancel().catch(()=>{});throw providerError(response.status);}
    return response;
  }
  return {
    list:()=>vault.records.map(publicRecord),
    begin(body,owner){
      prune();if(attempts.size>=16)throw fail(429,'Trop de connexions en cours');
      const existing=body?.accountId?find(body.accountId):null;
      if(existing&&[...attempts.values()].some(a=>a.accountId===existing.id&&['pending','exchanging'].includes(a.status)))throw fail(409,'Connexion déjà en cours pour ce compte');
      if(!existing&&vault.records.length>=30)throw fail(409,'Maximum de 30 comptes IA');
      const port=body?.port??1455;
      if(!Number.isInteger(port)||port<1024||port>65535)throw fail(400,'Port local invalide');
      const state=opaque(),nonce=opaque(),verifier=opaque(),attemptId=randomUUID();
      const redirectUri='http://127.0.0.1:'+port+'/auth/callback';
      const params={client_id:existing?.clientId||'dynamic_agent_client',ext_agent_host_id:vault.hostId,response_type:'code',redirect_uri:redirectUri,scope:SCOPES,resource:RESOURCE,state,nonce,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')};
      if(!existing)params.agent_name_hint='PowerPilot AI';
      else if(existing.email)params.login_hint=existing.email;
      attempts.set(attemptId,{owner,state,nonce,verifier,redirectUri,accountId:existing?.id,label:existing?.label||labelOf(body?.label),deadline:clock()+TTL,status:'pending'});
      return {attemptId,url:AUTH+'/api/accounts/authorize?'+new URLSearchParams(params),redirectUri};
    },
    status(id,owner){prune();const a=attempts.get(id);if(!a||a.owner!==owner)throw fail(404,'Connexion expirée');return {status:a.status,message:a.message||'',accountId:a.result,firstPlan:!!a.firstPlan};},
    cancel(id,owner){const a=attempts.get(id);if(!a||a.owner!==owner)throw fail(404,'Connexion expirée');if(a.status==='exchanging')throw fail(409,'Validation en cours');attempts.delete(id);return {ok:true};},
    cancelOwner(owner){for(const [id,a] of attempts)if(a.owner===owner){if(a.status==='exchanging')a.cancelled=true;else attempts.delete(id);}},
    async callback(query,host){
      prune();
      const state=query.get('state');
      const attempt=[...attempts.values()].find(a=>a.state===state&&a.status==='pending');
      if(!attempt||new URL(attempt.redirectUri).host!==host)throw fail(400,'Connexion invalide ou expirée. Retourne dans PowerPilot AI.');
      if(query.get('error')){attempt.status='error';attempt.message='Autorisation refusée ou annulée.';return false;}
      attempt.status='exchanging';
      try{
        await locked(async()=>{
          if(attempt.cancelled)throw fail(409,'Connexion annulée');
          const existing=attempt.accountId?find(attempt.accountId):null;
          const clientId=existing?.clientId||query.get('client_id'),code=query.get('code');
          if(!validClient(clientId)||!code||code.length>8192||(query.has('client_id')&&query.get('client_id')!==clientId))throw fail(400,'Retour OAuth incomplet');
          const body=await tokenRequest({grant_type:'authorization_code',client_id:clientId,code,code_verifier:attempt.verifier,redirect_uri:attempt.redirectUri,resource:RESOURCE});
          const identity=await verifyIdentity(body.id_token,{clientId,nonce:attempt.nonce,fetcher,clock});
          if(existing&&identity.sub!==existing.subject)throw fail(409,'Ce n’est pas le compte ChatGPT sélectionné.');
          if(!existing&&vault.records.some(r=>r.clientId===clientId))throw fail(409,'Ce compte est déjà enregistré');
          const record={id:existing?.id||randomUUID(),label:attempt.label,clientId,subject:identity.sub,email:identity.email_verified===true?safeText(identity.email):existing?.email||'',...tokenFields(body,clock,null,true)};
          if(attempt.cancelled)throw fail(409,'Connexion annulée');
          attempt.firstPlan=record.scopes.includes(PLAN)&&!existing?.everPlan;
          record.everPlan=!!existing?.everPlan||record.scopes.includes(PLAN);
          await replace(record);attempt.result=record.id;attempt.status='done';
          attempt.message=record.scopes.includes(PLAN)?'Compte ChatGPT connecté.':'Compte connecté, mais utilisation de l’abonnement non autorisée.';
        });
        return true;
      }catch(e){attempt.status='error';attempt.message=e.status?e.message:'Échec de la connexion ChatGPT';return false;}
      finally{delete attempt.verifier;delete attempt.nonce;}
    },
    rename(id,body){return locked(async()=>{const record={...find(id),label:labelOf(body?.label)};await replace(record);return publicRecord(record);});},
    logout(id){return locked(async()=>{
      if([...attempts.values()].some(a=>a.accountId===id&&['pending','exchanging'].includes(a.status)))throw fail(409,'Annule d’abord la connexion en cours');
      const record=find(id);let revoked=true;
      if(record.refreshToken){
        revoked=false;
        for(let i=0;i<2&&!revoked;i++){
          try{
            const discovery=await responseJson(fetcher,DISCOVERY);
            if(discovery.issuer!==AUTH)throw Error();
            const res=await fetcher(endpoint(discovery.revocation_endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:record.refreshToken,token_type_hint:'refresh_token',client_id:record.clientId})});
            revoked=res.ok;
          }catch{}
        }
      }
      const {accessToken,refreshToken,idToken,expiresAt,scopes,...identity}=record;
      await replace(identity);return {revoked};
    });},
    remove(id){return locked(async()=>{const record=find(id);if(record.accessToken)throw fail(409,'Déconnecte le compte avant de le retirer');if([...attempts.values()].some(a=>a.accountId===id&&['pending','exchanging'].includes(a.status)))throw fail(409,'Connexion en cours');await save({...vault,records:vault.records.filter(r=>r.id!==id)});return {ok:true};});},
    models(id){return locked(async()=>{
      const res=await inferenceRequest(id,'/models');
      let data;try{data=await res.json();}catch{throw fail(502,'Catalogue de modèles invalide');}
      if(!Array.isArray(data.models))throw fail(502,'Catalogue de modèles ChatGPT indisponible');
      return data.models.filter(m=>m.visibility==='list'&&slug(m.slug)).map(m=>({id:m.slug,name:safeText(m.display_name)||m.slug}));
    });},
    test(id,model){return locked(async()=>{
      if(!slug(model))throw fail(400,'Choisis un modèle du compte');
      const res=await inferenceRequest(id,'/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,input:[{role:'user',content:'Réponds uniquement : POWERPILOT_OK'}],store:false,stream:true})});
      if(!res.body)throw fail(502,'Flux de réponse indisponible');
      return {text:await readResponseStream(res.body)};
    });}
  };
}
