// A single CPU-limited Whisper server on the private Compose network.
// Models persist; audio is sent as an in-memory WAV over HTTP.
import {mkdir,rm,readdir,stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const image='ghcr.io/ggml-org/whisper.cpp:main';
const label='io.powerpilot.transcription';
const serverName='powerpilot-whisper-server';
export const whisperModels=Object.freeze({
  tiny:{memory:768,download:75},base:{memory:1024,download:142},
  small:{memory:2048,download:466},medium:{memory:4096,download:1500},
  large:{memory:6144,download:2900}
});
const filename=model=>'ggml-'+(model==='large'?'large-v3':model)+'.bin';
const fail=message=>Object.assign(Error(message),{status:502});
const validModel=model=>Object.hasOwn(whisperModels,model);
const downloadCommand=model=>{
  const n=filename(model);
  return 'set -eu; if [ ! -s /models/'+n+' ]; then curl -fL --retry 2 --connect-timeout 15 --max-time 600 -o /models/'+n+'.part https://huggingface.co/ggerganov/whisper.cpp/resolve/main/'+n+'; mv /models/'+n+'.part /models/'+n+'; fi';
};

export function createWhisperRuntime(docker,dataDir,hostDir,{fetcher=fetch,network='powerpilot-ai_default',pollMs=1000}={}){
  const folder=resolve(dataDir,'transcription'),models=resolve(folder,'models');
  const hostModels=resolve(hostDir,'data','transcription','models');
  const url='http://'+serverName+':8080';
  let server=null,serverKey='',pending=null,stopping=null,controller=null;
  let status={state:'stopped',message:'Whisper arrêté.'};
  const update=(state,message)=>{status={state,message};};
  async function cleanup(){
    // Remove abandoned old one-shot jobs and any server left by a forced exit.
    try{
      const rows=await docker.listContainers({all:true,filters:{label:[label+'=true']}});
      await Promise.all(rows.map(c=>docker.getContainer(c.Id).remove({force:true,v:true}).catch(()=>{})));
    }catch{}
    await rm(resolve(folder,'jobs'),{force:true,recursive:true});
    await mkdir(models,{recursive:true,mode:0o700});
  }
  async function installed(){
    const entries=await readdir(models).catch(()=>[]);
    return Object.keys(whisperModels).filter(m=>entries.includes(filename(m)));
  }
  async function removeModel(model){
    if(!validModel(model))throw Object.assign(Error('Modèle Whisper invalide.'),{status:400});
    await rm(resolve(models,filename(model)),{force:true});
    await rm(resolve(models,filename(model)+'.part'),{force:true});
    return installed();
  }
  async function pull(signal,progress){
    try{await docker.getImage(image).inspect();}
    catch(e){
      if(e.statusCode!==404)throw e;
      progress('Téléchargement du moteur Whisper…');
      const stream=await docker.pull(image);
      await new Promise((ok,no)=>{
        const cancel=()=>{stream.destroy();no(signal.reason);};
        if(signal.aborted){cancel();return;}
        signal.addEventListener('abort',cancel,{once:true});
        docker.modem.followProgress(stream,(err,events)=>{
          signal.removeEventListener('abort',cancel);
          if(err||events?.some(e=>e.error))no(fail('Téléchargement du moteur Whisper impossible.'));else ok();
        });
      });
    }
    signal.throwIfAborted();
  }
  function options(name,model,threads,command,networkMode){
    return {name,Image:image,Labels:{[label]:'true'},Entrypoint:['bash','-c'],Cmd:[command],
      User:process.getuid()+':'+process.getgid(),Env:['HOME=/tmp'],Tty:false,
      HostConfig:{NetworkMode:networkMode,NanoCpus:threads*1e9,Memory:whisperModels[model].memory*1024*1024,
        Mounts:[{Type:'bind',Source:hostModels,Target:'/models'}]}};
  }
  async function prepare({model,threads,signal,progress=()=>{}}){
    if(!validModel(model)||![1,2,4].includes(threads))throw fail('Configuration Whisper invalide.');
    if((await installed()).includes(model))return;
    await mkdir(models,{recursive:true,mode:0o700});
    let download;
    const abort=()=>download?.remove({force:true,v:true}).catch(()=>{});
    signal.addEventListener('abort',abort,{once:true});
    try{
      await pull(signal,progress);
      progress('Téléchargement du modèle Whisper…');
      download=await docker.createContainer(options('powerpilot-whisper-download-'+randomUUID(),model,threads,downloadCommand(model),'bridge'));
      signal.throwIfAborted();await download.start();
      const result=await download.wait();signal.throwIfAborted();
      if(result.StatusCode!==0)throw fail('Téléchargement du modèle Whisper échoué.');
    }finally{signal.removeEventListener('abort',abort);if(download)await download.remove({force:true,v:true}).catch(()=>{});}
  }
  async function healthy(signal){
    try{
      const response=await fetcher(url+'/',{signal:AbortSignal.any([signal,AbortSignal.timeout(1500)])});
      await response.body?.cancel();return response.ok;
    }catch{return false;}
  }
  async function removeServer(){
    if(!server)return;
    const old=server;
    try{await old.remove({force:true,v:true});}catch(e){if(e.statusCode!==404)throw e;}
    if(server===old){server=null;serverKey='';}
  }
  async function launch(local,signal){
    const {model,threads}=local,key=model+':'+threads;
    if(server&&serverKey===key&&await healthy(signal))return url;
    signal.throwIfAborted();
    await removeServer();
    update('starting','Démarrage de Whisper…');
    await mkdir(models,{recursive:true,mode:0o700});
    await pull(signal,message=>update('starting',message));
    update('starting',(await stat(resolve(models,filename(model))).catch(()=>null))?'Chargement du modèle Whisper…':'Téléchargement du modèle Whisper…');
    const command=downloadCommand(model)+'; exec whisper-server -m /models/'+filename(model)+' -t '+threads+' -l auto -ng --host 0.0.0.0 --port 8080';
    server=await docker.createContainer(options(serverName,model,threads,command,network));
    serverKey=key;signal.throwIfAborted();await server.start();
    while(!signal.aborted){
      if(await healthy(signal)){update('ready','Whisper prêt.');return url;}
      const info=await server.inspect();
      if(!info.State.Running)throw fail('Whisper s’est arrêté. Vérifie le téléchargement et les ressources du serveur.');
      await delay(pollMs,undefined,{signal});
    }
    signal.throwIfAborted();
  }
  async function ensure(local){
    if(!validModel(local.model)||![1,2,4].includes(local.threads))throw fail('Configuration Whisper invalide.');
    if(stopping)await stopping;
    if(pending)return pending;
    controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15*60*1000)]);
    pending=(async()=>{
      try{return await launch(local,signal);}
      catch(e){
        await removeServer().catch(()=>{});
        const message=e.status?e.message:signal.aborted?'Démarrage de Whisper interrompu.':'Impossible de lancer Whisper. Vérifie Docker, le réseau et l’espace disque.';
        update('error',message);throw fail(message);
      }finally{pending=null;controller=null;}
    })();
    return pending;
  }
  async function stop(){
    if(stopping)return stopping;
    stopping=(async()=>{
      controller?.abort();
      if(pending)await pending.catch(()=>{});
      await removeServer();
      update('stopped','Whisper arrêté.');
    })().finally(()=>{stopping=null;});
    return stopping;
  }
  async function run({model,threads,language,wav,signal,progress=()=>{}}){
    signal.throwIfAborted();
    const starting=ensure({model,threads});
    if(status.state!=='ready')progress(status.message);
    // Let capture/stop proceed without waiting for the warm-up, but await it at inference.
    let cancel;
    const cancelled=new Promise((_,reject)=>{
      cancel=()=>reject(signal.reason);
      if(signal.aborted)cancel();else signal.addEventListener('abort',cancel,{once:true});
    });
    let endpoint;
    try{endpoint=await Promise.race([starting,cancelled]);}finally{signal.removeEventListener('abort',cancel);}
    signal.throwIfAborted();
    progress('Transcription Whisper…');
    const form=new FormData();
    form.set('file',new Blob([wav],{type:'audio/wav'}),'dictation.wav');
    form.set('language',language);form.set('response_format','json');
    try{
      const response=await fetcher(endpoint+'/inference',{method:'POST',body:form,signal,redirect:'error'});
      if(!response.ok){await response.body?.cancel();throw fail('Whisper : HTTP '+response.status+'.');}
      const data=await response.json();
      if(typeof data?.text!=='string')throw fail('Réponse Whisper invalide.');
      return data.text.trim();
    }catch(e){
      // A cancelled HTTP client may leave native inference running: stop only in this case.
      if(signal.aborted){await stop().catch(()=>{});throw signal.reason;}
      throw e.status?e:fail('Transcription Whisper indisponible.');
    }
  }
  return {cleanup,installed,removeModel,prepare,ensure,stop,run,status:()=>({...status})};
}
