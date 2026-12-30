import {readFile} from 'node:fs/promises';
const script=await readFile(new URL('./host-swap.sh',import.meta.url),'utf8');
const managedPaths=new Set(['/var/lib/powerpilot-ai-swap/swap-a','/var/lib/powerpilot-ai-swap/swap-b']);
const fail=(status,message)=>Object.assign(Error(message),{status});
const integer=value=>typeof value==='string'&&/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))?Number(value):null;
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
export function parseHostSwap(raw){
  let memory=null,disk=null,canManage=false;
  const entries=[],persistent=[],fstab=[];
  for(const line of String(raw).split(/\r?\n/)){
    const [type,...fields]=line.split('\t');
    if(type==='memory'){
      const [memoryTotalKiB,memoryAvailableKiB,swapTotalKiB,swapFreeKiB]=fields.map(integer);
      if(fields.length!==4||[memoryTotalKiB,memoryAvailableKiB,swapTotalKiB,swapFreeKiB].some(n=>n===null))throw fail(502,'Informations mémoire de l’hôte illisibles.');
      memory={memoryTotalKiB,memoryAvailableKiB,swapTotalKiB,swapFreeKiB};
    }else if(type==='disk')disk={diskAvailableKiB:integer(fields[0]),filesystem:fields[1]||'unknown'};
    else if(type==='manage')canManage=fields[0]==='1';
    else if(type==='swap'){
      const [path,kind,size,used,priority]=fields;
      if(integer(size)===null||integer(used)===null||!/^[-+]?\d+$/.test(priority||''))continue;
      entries.push({path,kind,sizeKiB:Number(size),usedKiB:Number(used),priority:Number(priority),managed:managedPaths.has(path)});
    }else if(type==='persistent'&&managedPaths.has(fields[0]))persistent.push(fields[0]);
    else if(type==='fstab'&&fields[0])fstab.push({source:fields[0],path:fields[1]||null,options:fields[2]||'',kind:fields[3]||'unknown',sizeKiB:integer(fields[4])});
  }
  if(!memory||!disk)throw fail(502,'Réponse de la machine hôte illisible.');
  const seen=new Set(),sources=[];
  for(const row of fstab){
    const entry=entries.find(e=>e.path===row.source||e.path===row.path);
    if(entry)seen.add(entry.path);
    sources.push({...row,...entry,path:entry?.path||row.path||row.source,configured:true,active:!!entry,boot:!row.options.split(',').includes('noauto'),managed:managedPaths.has(row.path)||managedPaths.has(row.source)});
  }
  for(const e of entries)if(!seen.has(e.path))sources.push({...e,source:e.path,configured:false,active:true,boot:null});
  const managed=entries.filter(e=>e.managed);
  return {...memory,...disk,canManage,entries,persistent,sources,managedSizeMiB:Math.round(managed.reduce((n,e)=>n+e.sizeKiB,0)/1024),managedUsedKiB:managed.reduce((n,e)=>n+e.usedKiB,0)};
}
function sizeOf(size,allowZero=true){
  if(!Number.isInteger(size)||size<(allowZero?0:512)||size>65536||size%512!==0)throw fail(400,'Taille invalide : de '+(allowZero?'0':'0,5')+' à 64 Gio, par pas de 512 Mio.');
  return size;
}
export function createHostSwap(ssh){
  let busy=false;
  const host=()=>ssh.listRemotes().find(r=>r.kind==='host'&&r.state!=='unconfigured');
  async function status(){
    const h=host();if(!h)return {configured:false,busy};
    // Without sudo, the user can still see the kernel's memory and active swap.
    const command='if [ "$(id -u)" = 0 ]; then exec sh -s -- status; elif sudo -n true >/dev/null 2>&1; then exec sudo -n sh -s -- status; else exec sh -s -- status; fi';
    const raw=await ssh.command(h.id,command,script,{timeout:15000});
    return {configured:true,busy,...parseHostSwap(raw)};
  }
  async function change(body){
    const action=body?.action??'apply';
    let args;
    if(action==='apply')args=[action,sizeOf(body?.sizeMiB)];
    else if(['active','boot','resize','remove'].includes(action)){
      const source=body.source;
      if(typeof source!=='string'||!source||source.length>1024||/[\x00-\x20\x7f\\]/.test(source))throw fail(400,'Source swap invalide ou chemin complexe non pris en charge.');
      if(action==='active'||action==='boot'){if(typeof body.enabled!=='boolean')throw fail(400,'État invalide.');args=[action,source,body.enabled?1:0];}
      else if(action==='resize')args=[action,source,sizeOf(body.sizeMiB,false)];
      else args=[action,source];
    }else throw fail(400,'Action swap inconnue.');
    if(busy)throw fail(409,'Une modification de la swap est déjà en cours.');
    const h=host();if(!h)throw fail(409,'Configure d’abord la connexion SSH de la machine hôte.');
    busy=true;
    try{
      const command='if [ "$(id -u)" = 0 ]; then exec sh -s -- '+args.map(quote).join(' ')+'; else exec sudo -n sh -s -- '+args.map(quote).join(' ')+'; fi';
      await ssh.command(h.id,command,script,{timeout:900000});
    }finally{busy=false;}
    return status();
  }
  return {status,apply:change};
}
