import {mkdir,readdir,lstat,rename,rmdir,open,unlink,link,readFile,writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {resolve,join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {sshAddress} from './ssh.mjs';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const MAX_UPLOAD=1024**3;
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
const validId=id=>/^ssh-[a-f0-9]{32}$/.test(id);
const validPublicKey=value=>/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/.test(value);
function segments(value=''){
  if(typeof value!=='string'||value.length>4096||isAbsolute(value)||value.includes('\\')||/[\x00-\x1f\x7f]/.test(value))throw fail(400,'Chemin invalide');
  const parts=value===''?[]:value.split('/');
  if(parts.some(p=>!p||p==='.'||p==='..'||Buffer.byteLength(p)>255))throw fail(400,'Chemin invalide');
  return parts;
}
function oneName(value){const p=segments(value);if(p.length!==1)throw fail(400,'Nom de fichier invalide');return p[0];}
async function statSafe(path){
  try{return await lstat(path);}
  catch(e){if(e.code==='ENOENT')throw fail(404,'Fichier introuvable');if(e.code==='EACCES')throw fail(403,'Accès refusé');throw e;}
}
async function atomic(path,value,mode=0o600){
  const temp=path+'.'+randomUUID();
  try{await writeFile(temp,value,{mode,flag:'wx'});await rename(temp,path);}
  finally{await unlink(temp).catch(()=>{});}
}
export async function createSharedFiles(dataDir,hostDir){
  const root=resolve(dataDir,'shared');
  await mkdir(root,{recursive:true});
  // Ancrage des opérations dans des descripteurs de répertoires Linux.
  // Un lien symbolique remplacé pendant une requête ne peut pas rediriger
  // l'explorateur vers le coffre SSH ou d'autres fichiers du serveur.
  const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
  const fdPath=h=>'/proc/self/fd/'+h.fd;
  async function directory(path){
    try{return await open(path,flags);}
    catch(e){
      if(['ELOOP','ENOTDIR'].includes(e.code))throw fail(403,'Les liens symboliques ne sont pas suivis dans Fichiers partagés');
      if(e.code==='ENOENT')throw fail(404,'Dossier introuvable');
      throw e;
    }
  }
  async function inFolder(folder,fn){
    let handle=await directory(root);
    try{
      for(const part of segments(folder)){
        const next=await directory(join(fdPath(handle),part));
        await handle.close();handle=next;
      }
      return await fn(fdPath(handle));
    }finally{await handle.close();}
  }
  async function onEntry(value,fn){
    const parts=segments(value);
    if(!parts.length)throw fail(400,'Impossible de modifier la racine du partage');
    const name=parts.pop();
    return inFolder(parts.join('/'),path=>fn(join(path,name),path,name));
  }
  async function absent(path){try{await lstat(path);}catch(e){if(e.code==='ENOENT')return;throw e;}throw fail(409,'Un fichier ou dossier porte déjà ce nom');}
  async function removeEntry(path){
    const s=await statSafe(path);
    if(!s.isDirectory()){await unlink(path);return;}
    const handle=await directory(path);
    try{for(const name of await readdir(fdPath(handle)))await removeEntry(join(fdPath(handle),name));}
    finally{await handle.close();}
    await rmdir(path);
  }
  async function copyEntry(source,dest){
    const s=await statSafe(source);
    if(s.isDirectory()){
      const handle=await directory(source);
      try{
        await mkdir(dest);
        const output=await directory(dest);
        try{
          for(const name of await readdir(fdPath(handle)))await copyEntry(join(fdPath(handle),name),join(fdPath(output),name));
        }finally{await output.close();}
      }finally{await handle.close();}
    }else if(s.isFile()){
      const input=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        if(!(await input.stat()).isFile())throw fail(400,'Fichier spécial non pris en charge');
        const output=await open(dest,'wx',0o664|(s.mode&0o111));
        try{await pipeline(input.createReadStream(),output.createWriteStream());}
        finally{await output.close();}
      }finally{await input.close();}
    }else throw fail(400,'Impossible de copier un lien symbolique ou un fichier spécial');
  }
  return {
    root,hostPath:hostDir?resolve(hostDir,'data/shared'):root,
    async list(folder=''){
      return inFolder(folder,async path=>{
        const entries=await readdir(path);
        const rows=(await Promise.all(entries.map(async name=>{
          const s=await lstat(join(path,name)).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
          if(!s)return null;
          return {name,type:s.isDirectory()?'directory':s.isFile()?'file':'other',size:s.size,modified:s.mtime.toISOString()};
        }))).filter(Boolean);
        rows.sort((a,b)=>(a.type==='directory'?0:1)-(b.type==='directory'?0:1)||a.name.localeCompare(b.name,'fr'));
        return {folder,files:rows};
      });
    },
    async mkdir(folder,name){
      return inFolder(folder,async path=>{const dest=join(path,oneName(name));await absent(dest);await mkdir(dest);return {ok:true};});
    },
    async rename(path,name){
      return onEntry(path,async(source,parent)=>{
        const dest=join(parent,oneName(name));await statSafe(source);
        if(source!==dest){await absent(dest);await rename(source,dest);}
        return {ok:true};
      });
    },
    async delete(path){return onEntry(path,async source=>{await removeEntry(source);return {ok:true};});},
    async transfer(path,folder,action){
      if(!['copy','move'].includes(action))throw fail(400,'Action invalide');
      if(typeof path!=='string'||typeof folder!=='string')throw fail(400,'Chemin invalide');
      const parts=segments(path),target=segments(folder);
      if(!parts.length)throw fail(400,'Impossible de déplacer la racine');
      if(target.join('/')===parts.join('/')||target.join('/').startsWith(parts.join('/')+'/'))throw fail(400,'Impossible de copier ou déplacer un dossier dans lui-même');
      return onEntry(path,(source,parent,name)=>inFolder(folder,async destDir=>{
        const dest=join(destDir,name);
        const s=await statSafe(source);
        if(parts.slice(0,-1).join('/')===folder&&action==='move')return {ok:true};
        if(!s.isDirectory()&&!s.isFile())throw fail(400,'Fichier spécial non pris en charge');
        await absent(dest);
        if(action==='move')await rename(source,dest);
        else{
          // Prépare la copie hors du nom final et ne publie que la copie complète.
          const tmp=join(destDir,'.powerpilot-copy-'+randomUUID());
          try{
            await copyEntry(source,tmp);
            await absent(dest);
            if(s.isFile())await link(tmp,dest);
            else await rename(tmp,dest);
          }finally{await removeEntry(tmp).catch(()=>{});}
        }
        return {ok:true};
      }));
    },
    async upload(folder,name,stream){
      return inFolder(folder,async path=>{
        const dest=join(path,oneName(name));await absent(dest);
        const tmp=join(path,'.powerpilot-upload-'+randomUUID());let handle;
        try{
          handle=await open(tmp,'wx',0o664);
          let size=0;
          await pipeline(stream,new Transform({transform(chunk,encoding,cb){size+=chunk.length;cb(size>MAX_UPLOAD?fail(413,'Maximum 1 Gio par fichier'):null,chunk);}}),handle.createWriteStream());
          handle=null;
          try{await link(tmp,dest);}catch(e){if(e.code==='EEXIST')throw fail(409,'Ce fichier existe déjà');throw e;}
          return {ok:true,size};
        }finally{await handle?.close().catch(()=>{});await unlink(tmp).catch(()=>{});}
      });
    },
    async download(path){
      return onEntry(path,async (source,parent,name)=>{
        const entry=await statSafe(source);
        if(entry.isSymbolicLink())throw fail(403,'Les liens symboliques ne sont pas suivis dans Fichiers partagés');
        if(!entry.isFile())throw fail(400,'Fichier invalide');
        const handle=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        const s=await handle.stat();
        if(!s.isFile()){await handle.close();throw fail(400,'Fichier invalide');}
        return {stream:handle.createReadStream(),size:s.size,name};
      });
    }
  };
}

export async function createSharedMounts(dataDir,ssh,{port=2222,scriptsDir}={}){
  const control=resolve(dataDir,'shared-control'),recordsPath=join(control,'mounts.json');
  await mkdir(control,{recursive:true,mode:0o700});
  let records={};
  try{records=JSON.parse(await readFile(recordsPath,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  let busy=false;
  async function persist(){
    const keys=Object.values(records).filter(r=>r.publicKey).map(r=>r.publicKey+' '+r.id).join('\n');
    await atomic(recordsPath,JSON.stringify(records));
    await atomic(join(control,'authorized_keys'),keys+'\n');
  }
  await persist();
  async function hostKey(){
    const raw=(await readFile(join(control,'host.pub'),'utf8').catch(()=>'' )).trim().split(/\s+/).slice(0,2).join(' ');
    if(!validPublicKey(raw))throw fail(503,'Le service SFTP partagé n’est pas encore disponible. Réessaie.');
    return raw;
  }
  function remote(id){
    if(!validId(id)||!ssh.listRemotes().some(r=>r.id===id&&r.kind==='ssh'))throw fail(404,'Environnement distant introuvable');
  }
  async function exclusive(fn){
    if(busy)throw fail(409,'Une opération de partage distant est déjà en cours');
    busy=true;try{return await fn();}finally{busy=false;}
  }
  async function run(id,action,args=[]){
    const script=await readFile(join(scriptsDir,'remote-share.sh'),'utf8');
    const words=[action,id,...args].map(quote).join(' ');
    return ssh.command(id,'if [ "$(id -u)" = 0 ]; then exec sh -s -- '+words+'; else exec sudo -n sh -s -- '+words+'; fi',script,{timeout:300000});
  }
  return {
    async status(){
      let ready=true;try{await hostKey();}catch{ready=false;}
      return {ready,port,records:Object.values(records).map(({publicKey,...r})=>r)};
    },
    has(id){return busy||!!records[id];},
    async mount(id,body){return exclusive(async()=>{
      remote(id);
      const {host,port:remotePort}=sshAddress({host:body?.host,port:body?.port??port});
      const key=await hostKey(),old=records[id];
      if(old&&(old.host!==host||old.port!==remotePort))throw fail(409,'Désactive le montage avant de modifier son adresse');
      const identity=await run(id,'prepare');
      const publicKey=identity.trim().split('\n').at(-1).trim();
      if(!validPublicKey(publicKey))throw fail(502,'Clé publique distante invalide');
      records[id]={id,host,port:remotePort,publicKey,state:'pending'};
      await persist();
      try{await run(id,'mount',[host,String(remotePort),key]);records[id].state='mounted';await persist();}
      catch(e){records[id].state='error';await persist();throw e;}
      return {ok:true};
    });},
    async check(id){return exclusive(async()=>{
      remote(id);if(!records[id])throw fail(404,'Aucun montage configuré');
      const result=await run(id,'check');return {mounted:result.trim()==='mounted'};
    });},
    async unmount(id){return exclusive(async()=>{
      remote(id);
      if(!records[id])return {ok:true};
      // La clé est révoquée même si la machine distante est hors ligne.
      records[id].publicKey='';records[id].state='revoked';await persist();
      await run(id,'unmount');
      delete records[id];await persist();return {ok:true};
    });}
  };
}
