import {requireDocker} from './infrastructure/host.mjs';
// Dedicated ephemeral helpers: no Docker socket, no account home or shared volume.
import {resolve} from 'node:path';
const missing=e=>e.statusCode===404;
export function createConnectorRunner(docker,{hostDir,dataDir}){
  const pulls=new Map();
  async function image(name){
    requireDocker(docker);
    if(!pulls.has(name)){
      const p=(async()=>{try{await docker.getImage(name).inspect();return;}catch(e){if(!missing(e))throw e;}
        const stream=await docker.pull(name);
        await new Promise((yes,no)=>docker.modem.followProgress(stream,(e,events)=>e||events?.find(x=>x.error)?no(e||Error('Téléchargement de l’image en échec.')):yes()));
      })().finally(()=>pulls.delete(name));pulls.set(name,p);
    }
    return pulls.get(name);
  }
  const host=file=>resolve(hostDir,'data',resolve(file).slice(resolve(dataDir).length+1));
  async function run(kind,command,{config,stage,signal,writable=false}={}){
    const git=kind==='git'||kind==='git-workspace',workspace=kind==='git-workspace';
    const name=kind==='rclone'?'rclone/rclone:latest':git?'alpine/git:latest':'python:3.13-alpine';
    await image(name);
    if(signal?.aborted)throw Error('Opération interrompue.');
    const mounts=[{Type:'bind',Source:host(stage),Target:workspace?'/exchange':'/transfer',...(workspace?{ReadOnly:!writable}:{})},...(git?[{Type:'bind',Source:resolve(hostDir,'app/connector-git.sh'),Target:'/git-worker.sh',ReadOnly:true}]:[]),...(workspace?[{Type:'bind',Source:host(resolve(dataDir,'conversations')),Target:'/conversations'}]:[]),...(config?[{Type:'bind',Source:host(config),Target:'/config'}]:[]),...(kind==='mail'?[{Type:'bind',Source:resolve(hostDir,'app/connector-mail.py'),Target:'/worker.py',ReadOnly:true}]:[])];
    const c=await docker.createContainer({Image:name,User:String(process.getuid?.()??1000)+':'+String(process.getgid?.()??1000),WorkingDir:workspace?'/exchange':'/transfer',
      Env:['HOME=/tmp','XDG_CACHE_HOME=/tmp'],...(git?{Entrypoint:['/git-worker.sh']}:{}),Cmd:kind==='rclone'?['--config','/config/rclone.conf','--contimeout','10s','--timeout','30s','--retries','1',...command]:git?command:['python','/worker.py'],
      Labels:{'io.powerpilot.connector-helper':'true'},HostConfig:{Init:true,NetworkMode:workspace?'none':'bridge',ReadonlyRootfs:true,Tmpfs:{'/tmp':'rw,noexec,nosuid,size=32m'},Mounts:mounts,LogConfig:{Type:'json-file',Config:{'max-size':'5m','max-file':'1'}}}});
    let timer,abort;try{
      await c.start();
      const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Délai du connecteur dépassé.')),90000);if(signal){abort=()=>reject(Error('Opération interrompue.'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();}});
      const status=await Promise.race([c.wait(),deadline]);
      const logs=await c.logs({stdout:true,stderr:false,follow:false});
      // Non-TTY Docker logs are framed (8-byte header).
      let size=0,offset=0;const parts=[],raw=Buffer.from(logs);
      while(offset+8<=raw.length){const n=raw.readUInt32BE(offset+4);if(n>raw.length-offset-8)throw Error('Réponse du connecteur illisible.');parts.push(raw.subarray(offset+8,offset+8+n));offset+=8+n;size+=n;if(size>2*1024*1024)throw Error('Résultat trop volumineux. Affine la recherche.');}
      if(status.StatusCode!==0)throw Error('Connecteur en échec (code '+status.StatusCode+'). Vérifie la configuration et les permissions.');
      return Buffer.concat(parts).toString('utf8');
    }finally{clearTimeout(timer);if(abort)signal.removeEventListener('abort',abort);await c.remove({force:true}).catch(()=>{});}
  }
  async function cleanup(){
    if(!docker)return;
    const containers=await docker.listContainers({all:true,filters:JSON.stringify({label:['io.powerpilot.connector-helper=true']})});
    for(const c of containers.filter(c=>c.Labels?.['io.powerpilot.connector-helper']==='true'))await docker.getContainer(c.Id).remove({force:true}).catch(()=>{});
  }
  return {run,cleanup};
}
