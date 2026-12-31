import {mkdir,rename,unlink,readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolve,join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {sshAddress} from './ssh.mjs';

const fail=(status,message)=>Object.assign(new Error(message),{status});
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
async function atomic(path,value,mode=0o600){
  const temp=path+'.'+randomUUID();
  try{await writeFile(temp,value,{mode,flag:'wx'});await rename(temp,path);}
  finally{await unlink(temp).catch(()=>{});}
}
// Python exposes POSIX dir_fd on Linux and macOS, avoiding a Linux-only /proc path
// or a race-prone absolute-path fallback. The worker never executes user commands.
const worker=fileURLToPath(new URL('./infrastructure/shared-files.py',import.meta.url));
export async function createSharedFiles(dataDir,hostDir){
  const root=resolve(dataDir,'shared');await mkdir(root,{recursive:true});
  const entry=value=>{const parts=segments(value);if(!parts.length)throw fail(400,'Impossible de modifier la racine du partage');return parts;};
  const parse=line=>{const result=JSON.parse(line);if(result.error)throw fail(result.status,result.error);return result;};
  function launch(action,args){
    const child=spawn('python3',[worker,root,action,JSON.stringify(args)],{stdio:['pipe','pipe','pipe']});
    child.stderr.resume();child.stdin.on('error',()=>{});
    const done=new Promise((ok,no)=>{child.once('error',()=>no(fail(503,'Python 3 est nécessaire pour les fichiers partagés.')));child.once('close',code=>code===0?ok():no(fail(502,'Opération de fichier interrompue.')));});done.catch(()=>{});
    return {child,done};
  }
  async function request(action,args,stream){
    const {child,done}=launch(action,args);
    const upload=stream?pipeline(stream,child.stdin):Promise.resolve(child.stdin.end());
    upload.catch(()=>child.kill());
    const chunks=[];for await(const chunk of child.stdout)chunks.push(chunk);
    await done;
    const result=parse(Buffer.concat(chunks).toString('utf8'));await upload;return result;
  }
  return {
    root,hostPath:hostDir?resolve(hostDir,'data/shared'):root,
    async list(folder=''){const result=await request('list',{folder:segments(folder)});result.files.sort((a,b)=>(a.type==='directory'?0:1)-(b.type==='directory'?0:1)||a.name.localeCompare(b.name,'fr'));return {folder,files:result.files};},
    async mkdir(folder,name){return request('mkdir',{folder:segments(folder),name:oneName(name)});},
    async rename(path,name){return request('rename',{path:entry(path),name:oneName(name)});},
    async delete(path){return request('delete',{path:entry(path)});},
    async transfer(path,folder,action){
      if(!['copy','move'].includes(action))throw fail(400,'Action invalide');
      const parts=entry(path),target=segments(folder);
      if(target.join('/')===parts.join('/')||target.join('/').startsWith(parts.join('/')+'/'))throw fail(400,'Impossible de copier ou déplacer un dossier dans lui-même');
      return request(action,{path:parts,folder:target});
    },
    async upload(folder,name,stream){return request('upload',{folder:segments(folder),name:oneName(name),expected:stream.headers?.['content-length']??null},stream);},
    async download(path){
      const {child,done}=launch('download',{path:entry(path)});child.stdin.end();
      let header=Buffer.alloc(0);
      for await(const chunk of child.stdout.iterator({destroyOnReturn:false})){
        header=Buffer.concat([header,chunk]);const end=header.indexOf(10);if(end<0)continue;
        const result=parse(header.subarray(0,end).toString('utf8'));
        const rest=header.subarray(end+1);if(rest.length)child.stdout.unshift(rest);
        child.stdout.once('close',()=>{if(child.exitCode===null)child.kill();});
        done.catch(e=>child.stdout.destroy(e));return {...result,stream:child.stdout};
      }
      await done;throw fail(502,'Réponse de fichier invalide.');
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
