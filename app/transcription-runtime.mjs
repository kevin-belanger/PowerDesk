// Whisper runs in a disposable CPU-limited container. Only the model cache persists.
import {mkdir,writeFile,readFile,rm,readdir,stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';

const image='ghcr.io/ggml-org/whisper.cpp:main';
const label='io.powerpilot.transcription';
export const whisperModels=Object.freeze({
  tiny:{memory:768,download:75},base:{memory:1024,download:142},
  small:{memory:2048,download:466},medium:{memory:4096,download:1500},
  large:{memory:6144,download:2900}
});
const filename=model=>'ggml-'+(model==='large'?'large-v3':model)+'.bin';
const fail=message=>Object.assign(Error(message),{status:502});

export function createWhisperRuntime(docker,dataDir,hostDir){
  const folder=resolve(dataDir,'transcription'),models=resolve(folder,'models'),jobs=resolve(folder,'jobs');
  // /data inside the web container maps to <installation>/data on the host.
  const hostFolder=resolve(hostDir,'data','transcription');
  async function cleanup(){
    // Clean up abandoned one-shot jobs after a web-server restart.
    try{
      const rows=await docker.listContainers({all:true,filters:{label:[label+'=true']}});
      await Promise.all(rows.map(c=>docker.getContainer(c.Id).remove({force:true,v:true}).catch(()=>{})));
    }catch{}
    await rm(jobs,{force:true,recursive:true});
    await mkdir(jobs,{recursive:true,mode:0o700});
    await mkdir(models,{recursive:true,mode:0o700});
  }
  async function installed(){
    const entries=await readdir(models).catch(()=>[]);
    return Object.keys(whisperModels).filter(m=>entries.includes(filename(m)));
  }
  async function removeModel(model){
    if(!Object.hasOwn(whisperModels,model))throw Object.assign(Error('Modèle Whisper invalide.'),{status:400});
    await rm(resolve(models,filename(model)),{force:true});
    await rm(resolve(models,filename(model)+'.part'),{force:true});
    return installed();
  }
  async function run({model,threads,language,wav,signal,progress=()=>{}}){
    if(!Object.hasOwn(whisperModels,model)||![1,2,4].includes(threads)||!['auto','fr','en'].includes(language))throw Error('Configuration Whisper invalide.');
    signal?.throwIfAborted();
    await mkdir(models,{recursive:true,mode:0o700});
    const id=randomUUID(),job=resolve(jobs,id);
    await mkdir(job,{recursive:true,mode:0o700});
    let container,aborted=false;
    const abort=()=>{aborted=true;if(container)container.remove({force:true,v:true}).catch(()=>{});};
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
    try{
      try{await docker.getImage(image).inspect();}
      catch(e){
        if(e.statusCode!==404)throw e;
        progress('Téléchargement du moteur Whisper…');
        const stream=await docker.pull(image);
        await new Promise((ok,no)=>{
          const cancel=()=>{stream.destroy();no(signal.reason);};
          if(signal?.aborted){cancel();return;}
          signal?.addEventListener('abort',cancel,{once:true});
          docker.modem.followProgress(stream,(err,events)=>{
            signal?.removeEventListener('abort',cancel);
            if(err||events?.some(e=>e.error))no(fail('Téléchargement du moteur Whisper impossible.'));else ok();
          });
        });
      }
      signal?.throwIfAborted();
      if(wav)await writeFile(resolve(job,'audio.wav'),wav,{mode:0o600});
      const name=filename(model);
      const download='if [ ! -s /models/'+name+' ]; then curl -fL --retry 2 --connect-timeout 15 --max-time 600 -o /models/'+name+'.part https://huggingface.co/ggerganov/whisper.cpp/resolve/main/'+name+'; mv /models/'+name+'.part /models/'+name+'; fi';
      const command='set -eu; '+download+(wav?'; exec whisper-cli -m /models/'+name+' -f /work/audio.wav -l '+language+' -t '+threads+' -nt -otxt -of /work/result':'');
      progress((await stat(resolve(models,name)).catch(()=>null))?'Démarrage de Whisper…':'Téléchargement du modèle Whisper…');
      container=await docker.createContainer({
        name:'powerpilot-whisper-'+id,Image:image,Labels:{[label]:'true'},
        Entrypoint:['bash','-c'],Cmd:[command],User:process.getuid()+':'+process.getgid(),
        Env:['HOME=/tmp'],Tty:false,
        HostConfig:{NanoCpus:threads*1e9,Memory:whisperModels[model].memory*1024*1024,
          Mounts:[{Type:'bind',Source:resolve(hostFolder,'models'),Target:'/models'},
            {Type:'bind',Source:resolve(hostFolder,'jobs',id),Target:'/work'}]}
      });
      if(aborted)throw signal.reason;
      await container.start();
      const result=await container.wait();
      signal?.throwIfAborted();
      if(result.StatusCode!==0)throw fail('Whisper a échoué (code '+result.StatusCode+'). Vérifie les ressources disponibles et le téléchargement du modèle.');
      return wav?(await readFile(resolve(job,'result.txt'),'utf8')).trim():'';
    }catch(e){if(signal?.aborted)throw signal.reason;if(e.status===502)throw e;throw fail('Impossible de lancer Whisper. Vérifie Docker, le réseau et l’espace disque.');}
    finally{
      signal?.removeEventListener('abort',abort);
      if(container)await container.remove({force:true,v:true}).catch(()=>{});
      await rm(job,{recursive:true,force:true});
    }
  }
  return {cleanup,installed,removeModel,run};
}
