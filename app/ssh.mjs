import {randomBytes,createHash,createCipheriv,createDecipheriv} from 'node:crypto';
import {readFile,writeFile,rename,unlink,chmod} from 'node:fs/promises';
import {resolve} from 'node:path';
import {isIP} from 'node:net';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const identifier=prefix=>prefix+randomBytes(16).toString('hex');
const fingerprint=key=>'SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,'');
const validFingerprint=value=>typeof value==='string'&&/^SHA256:[A-Za-z0-9+/]{43}$/.test(value);
const keyType=key=>key.length>=4&&key.readUInt32BE(0)<=128?key.subarray(4,4+key.readUInt32BE(0)).toString('ascii'):'SSH';
const nameOf=value=>{
  if(typeof value!=='string'||!value.trim()||value.trim().length>48||/[\x00-\x1f\x7f]/.test(value))throw fail(400,'Nom invalide (1 à 48 caractères)');
  return value.trim();
};
export function sshAddress(body){
  let host=typeof body?.host==='string'?body.host.trim():'';
  if(host.startsWith('[')&&host.endsWith(']'))host=host.slice(1,-1);
  const isHostname=host.length<=253&&host.split('.').every(part=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
  if(!isIP(host)&&!isHostname)throw fail(400,'Adresse IP ou nom DNS invalide (sans URL)');
  const port=body?.port??22;
  if(!Number.isInteger(port)||port<1||port>65535)throw fail(400,'Port SSH invalide');
  return {host,port};
}
function usernameOf(value){
  if(typeof value!=='string'||!value.trim()||value.length>128||/[\s\x00-\x1f\x7f]/.test(value))throw fail(400,'Nom d’utilisateur SSH invalide');
  return value;
}
function encrypted(key,id,value){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(id));
  const data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  return {iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')};
}
function decrypted(key,id,value){
  const cipher=createDecipheriv('aes-256-gcm',key,Buffer.from(value.iv,'base64'));
  cipher.setAAD(Buffer.from(id));cipher.setAuthTag(Buffer.from(value.tag,'base64'));
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(value.data,'base64')),cipher.final()]).toString('utf8'));
}
async function atomic(path,value){
  const temp=path+'.'+randomBytes(8).toString('hex')+'.tmp';
  try{await writeFile(temp,JSON.stringify(value),{mode:0o600,flag:'wx'});await rename(temp,path);}
  finally{await unlink(temp).catch(()=>{});}
}
function publicKeyInfo(utils,privateKey,passphrase){
  const parsed=utils.parseKey(privateKey,passphrase||undefined);
  if(parsed instanceof Error||Array.isArray(parsed)||!parsed?.isPrivateKey())throw fail(400,'Clé privée invalide, format non pris en charge ou phrase secrète incorrecte');
  const blob=parsed.getPublicSSH();
  if(!Buffer.isBuffer(blob))throw fail(400,'Impossible de lire la clé publique');
  return {publicKey:parsed.type+' '+blob.toString('base64'),fingerprint:fingerprint(blob),algorithm:parsed.type};
}
function publicInfo(record){const {secret,...metadata}=record;return metadata;}
function sshError(err,unexpectedKey){
  if(unexpectedKey)return fail(409,'Empreinte SSH différente : connexion bloquée. Vérifie la clé du serveur avant de recréer la connexion.');
  if(err?.level==='client-authentication')return fail(422,'Authentification SSH refusée. Vérifie l’utilisateur, le mot de passe ou la clé autorisée sur le serveur.');
  if(err?.code==='ECONNREFUSED')return fail(502,'Connexion SSH refusée : vérifie le port et le service SSH.');
  if(err?.code==='ENOTFOUND'||err?.code==='EAI_AGAIN')return fail(502,'Nom d’hôte SSH introuvable.');
  if(err?.level==='client-timeout'||err?.code==='ETIMEDOUT')return fail(504,'Délai de connexion SSH dépassé.');
  return fail(502,'Connexion SSH impossible. Vérifie le réseau et la configuration du serveur.');
}

export async function createSshManager(dataDir,{Client,utils},{hostAddress='host.docker.internal'}={}){
  hostAddress=sshAddress({host:hostAddress}).host;
  const targetOf=body=>{
    const target=body?.target??'remote';
    if(!['host','remote'].includes(target))throw fail(400,'Type de connexion SSH invalide');
    return target;
  };
  const addressOf=body=>sshAddress(targetOf(body)==='host'?{host:hostAddress,port:body?.port}:body);
  const describe=record=>({...publicInfo(record),kind:record.target==='host'?'host':'ssh',state:'remote'});
  const vaultPath=resolve(dataDir,'ssh-vault.json'),keyPath=resolve(dataDir,'ssh-master.key');
  let vault;
  try{vault=JSON.parse(await readFile(vaultPath,'utf8'));}
  catch(err){if(err.code!=='ENOENT')throw err;vault={keys:[],remotes:[]};}
  if(!Array.isArray(vault.keys)||!Array.isArray(vault.remotes))throw Error('Coffre SSH invalide');
  let master;
  try{master=await readFile(keyPath);}
  catch(err){
    if(err.code!=='ENOENT'||vault.keys.length||vault.remotes.length)throw Error('Clé de chiffrement du coffre SSH manquante ou inaccessible');
    const fresh=randomBytes(32);
    try{await writeFile(keyPath,fresh,{mode:0o600,flag:'wx'});}
    catch(e){if(e.code!=='EEXIST')throw e;}
    master=await readFile(keyPath);
  }
  if(master.length!==32)throw Error('Clé de chiffrement du coffre SSH invalide');
  await chmod(keyPath,0o600);
  let queue=Promise.resolve();
  function mutate(fn){
    const operation=queue.then(async()=>{
      const next=structuredClone(vault);
      const result=fn(next);
      await atomic(vaultPath,next);vault=next;return result;
    });
    queue=operation.catch(()=>{});return operation;
  }
  function findKey(id){const key=vault.keys.find(k=>k.id===id);if(!key)throw fail(404,'Clé SSH introuvable');return key;}
  function findRemote(id){const remote=vault.remotes.find(r=>r.id===id);if(!remote)throw fail(404,'Connexion SSH introuvable');return remote;}
  let connecting=0;
  async function withConnectionSlot(fn){
    if(connecting>=8)throw fail(429,'Trop de connexions SSH en cours. Réessaie dans quelques instants.');
    connecting++;try{return await fn();}finally{connecting--;}
  }
  function connect(record,credentials){
    return withConnectionSlot(()=>new Promise((resolve,reject)=>{
      const client=new Client();let unexpected=false,settled=false;
      const done=err=>{
        if(settled)return;settled=true;client.destroy();reject(sshError(err,unexpected));
      };
      client.on('error',done);
      client.on('close',()=>{if(!settled)done();});
      client.once('ready',()=>{if(settled)return;settled=true;resolve(client);});
      try{client.connect({
        host:record.host,port:record.port,username:record.username,...credentials,
        readyTimeout:12000,keepaliveInterval:30000,keepaliveCountMax:3,
        hostVerifier:raw=>{unexpected=fingerprint(raw)!==record.fingerprint;return !unexpected;}
      });}catch(err){done(err);}
    }));
  }
  function credentialsFor(record){
    if(record.auth==='key'){
      const k=findKey(record.keyId),secret=decrypted(master,k.id,k.secret);
      return {privateKey:secret.privateKey,passphrase:secret.passphrase||undefined};
    }
    return {password:decrypted(master,record.id,record.secret).password};
  }
  return {
    listKeys:()=>vault.keys.map(publicInfo),
    async createKey(body){
      const name=nameOf(body?.name);
      if(!['generate','import'].includes(body?.mode))throw fail(400,'Mode de création de clé invalide');
      let privateKey,passphrase='';
      if(body.mode==='generate')privateKey=utils.generateKeyPairSync('ed25519',{comment:'powerpilot-ai'}).private;
      else{
        if(typeof body.privateKey!=='string'||!body.privateKey.trim()||body.privateKey.length>64000)throw fail(400,'Clé privée requise (maximum 64 Ko)');
        if(body.passphrase!==undefined&&(typeof body.passphrase!=='string'||body.passphrase.length>1024))throw fail(400,'Phrase secrète invalide');
        privateKey=body.privateKey.trim()+'\n';passphrase=body.passphrase||'';
      }
      const info=publicKeyInfo(utils,privateKey,passphrase);
      const id=identifier('key-');
      const record={id,name,...info,passphraseProtected:!!passphrase,secret:encrypted(master,id,{privateKey,passphrase})};
      return mutate(next=>{
        if(next.keys.length>=100)throw fail(409,'Maximum de 100 clés SSH');
        if(next.keys.some(k=>k.fingerprint===record.fingerprint))throw fail(409,'Cette clé SSH est déjà dans le trousseau');
        next.keys.push(record);return publicInfo(record);
      });
    },
    exportKey(id){const key=findKey(id);return {name:key.name,privateKey:decrypted(master,id,key.secret).privateKey};},
    async renameKey(id,body){
      const name=nameOf(body?.name);
      return mutate(next=>{const key=next.keys.find(k=>k.id===id);if(!key)throw fail(404,'Clé SSH introuvable');key.name=name;return publicInfo(key);});
    },
    async deleteKey(id){
      return mutate(next=>{
        if(next.remotes.some(r=>r.keyId===id))throw fail(409,'Cette clé est utilisée par une connexion SSH. Supprime d’abord cette connexion.');
        if(!next.keys.some(k=>k.id===id))throw fail(404,'Clé SSH introuvable');
        next.keys=next.keys.filter(k=>k.id!==id);return {ok:true};
      });
    },
    listRemotes(){
      const host=vault.remotes.find(r=>r.target==='host');
      return [
        host?describe(host):{id:'host',name:vault.hostName||'Machine hôte',kind:'host',state:'unconfigured',host:hostAddress,port:22},
        ...vault.remotes.filter(r=>r.target!=='host').map(describe)
      ];
    },
    async probe(body){
      const address=addressOf(body);
      // Échange de clé uniquement : aucun secret utilisateur avant validation de l’empreinte.
      return withConnectionSlot(()=>new Promise((resolve,reject)=>{
        const client=new Client();let observed,settled=false;
        const done=err=>{
          if(settled)return;settled=true;client.destroy();
          if(observed)resolve(observed);else reject(sshError(err,false));
        };
        client.on('error',done);client.on('close',()=>done());
        try{client.connect({...address,username:'powerpilot-probe',readyTimeout:12000,
          hostVerifier:raw=>{observed={fingerprint:fingerprint(raw),algorithm:keyType(raw)};return false;}
        });}catch(err){done(err);}
      }));
    },
    async createRemote(body){
      const target=targetOf(body),name=target==='host'?(vault.hostName||'Machine hôte'):nameOf(body?.name),address=addressOf(body),username=usernameOf(body?.username);
      if(target==='host'&&vault.remotes.some(r=>r.target==='host'))throw fail(409,'La machine hôte est déjà configurée. Réinitialise sa connexion pour la modifier.');
      if(!validFingerprint(body.fingerprint)||body.confirmFingerprint!==true)throw fail(400,'Confirme l’empreinte vérifiée du serveur SSH');
      if(!['key','password'].includes(body.auth))throw fail(400,'Méthode d’authentification invalide');
      const id=identifier('ssh-'),record={id,name,target,...address,username,auth:body.auth,fingerprint:body.fingerprint};
      if(body.auth==='key'){record.keyId=findKey(body.keyId).id;}
      else{
        if(typeof body.password!=='string'||!body.password||body.password.length>1024)throw fail(400,'Mot de passe SSH requis');
        record.secret=encrypted(master,id,{password:body.password});
      }
      const client=await connect(record,credentialsFor(record));client.end();client.destroy();
      return mutate(next=>{
        if(target==='host'&&next.remotes.some(r=>r.target==='host'))throw fail(409,'La machine hôte est déjà configurée');
        if(next.remotes.length>=100)throw fail(409,'Maximum de 100 connexions SSH');
        if(record.keyId&&!next.keys.some(k=>k.id===record.keyId))throw fail(409,'La clé SSH a été supprimée');
        if(target==='host')record.name=next.hostName||'Machine hôte';
        next.remotes.push(record);return describe(record);
      });
    },
    async renameRemote(id,body){
      const name=nameOf(body?.name);
      return mutate(next=>{
        const remote=next.remotes.find(r=>id==='host'?r.target==='host':r.id===id);
        if(!remote&&id!=='host')throw fail(404,'Connexion SSH introuvable');
        if(!remote||remote.target==='host')next.hostName=name;
        if(remote){remote.name=name;return describe(remote);}
        return {id:'host',name,kind:'host',state:'unconfigured',host:hostAddress,port:22};
      });
    },
    async deleteRemote(id){
      return mutate(next=>{
        if(!next.remotes.some(r=>r.id===id))throw fail(404,'Connexion SSH introuvable');
        next.remotes=next.remotes.filter(r=>r.id!==id);return {ok:true};
      });
    },
    async command(id,command,input,{timeout=300000}={}){
      const record=findRemote(id),client=await connect(record,credentialsFor(record));
      return new Promise((resolve,reject)=>{
        let output='',errors='',finished=false;
        const done=(err,result)=>{if(finished)return;finished=true;clearTimeout(timer);client.destroy();err?reject(err):resolve(result);};
        const timer=setTimeout(()=>done(fail(504,'Délai de commande SSH dépassé')),timeout);
        client.once('close',()=>done(fail(502,'Connexion SSH interrompue')));
        client.exec(command,(err,stream)=>{
          if(err)return done(fail(502,'Impossible d’exécuter la commande SSH'));
          stream.on('data',data=>{output=(output+data).slice(-16000);});
          stream.stderr.on('data',data=>{errors=(errors+data).slice(-4000);});
          stream.on('error',()=>done(fail(502,'Commande SSH interrompue')));
          stream.on('close',code=>code===0?done(null,output):done(fail(422,errors.trim()||'Échec de la commande SSH (vérifie les permissions)')));
          stream.end(input);
        });
      });
    },
    async stdio(id,command){
      const record=findRemote(id),client=await connect(record,credentialsFor(record));
      return new Promise((resolve,reject)=>{
        let finished=false;
        const failOpen=()=>{if(finished)return;finished=true;clearTimeout(timer);client.destroy();reject(fail(502,'Impossible d’ouvrir la commande SSH'));};
        const timer=setTimeout(failOpen,12000);
        client.once('close',failOpen);
        client.exec(command,(err,stream)=>{
          if(err){failOpen();return;}
          if(finished){stream.destroy();return;}
          finished=true;clearTimeout(timer);client.removeListener('close',failOpen);
          stream.stderr.resume();
          stream.on('error',()=>client.destroy());
          stream.once('close',()=>client.destroy());
          client.once('close',()=>stream.destroy());
          resolve({stdin:stream,stdout:stream,close(){
            stream.end();
            const timer=setTimeout(()=>client.destroy(),1000);timer.unref();
          }});
        });
      });
    },
    async terminal(id){
      const record=findRemote(id),client=await connect(record,credentialsFor(record));
      return new Promise((resolve,reject)=>{
        let finished=false;
        const timer=setTimeout(()=>done(),12000);
        const done=()=>{if(!finished){finished=true;clearTimeout(timer);client.destroy();reject(fail(502,'Impossible d’ouvrir un shell SSH'));}};
        client.once('close',done);
        client.shell({term:'xterm-256color',rows:24,cols:80},(err,stream)=>{
          if(err){done();return;}
          if(finished){stream.destroy();return;}
          finished=true;clearTimeout(timer);client.removeListener('close',done);
          stream.once('close',()=>client.destroy());
          client.once('close',()=>stream.destroy());
          resolve({stream,username:record.username,close:()=>{stream.destroy();client.destroy();},
            exec:{resize:async({w,h})=>stream.setWindow(h,w,0,0)}});
        });
      });
    }
  };
}
