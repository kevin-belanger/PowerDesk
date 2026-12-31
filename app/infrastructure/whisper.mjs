// Whisper.cpp as a native, private child process. The same HTTP API is used on Linux and macOS.
import {mkdir,rm,readdir,rename,stat} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';
import {createServer} from 'node:net';
import {pipeline} from 'node:stream/promises';
import {setTimeout as delay} from 'node:timers/promises';
export const whisperModels=Object.freeze({tiny:{memory:768,download:75},base:{memory:1024,download:142},small:{memory:2048,download:466},medium:{memory:4096,download:1500},large:{memory:6144,download:2900}});

const filename=model=>'ggml-'+(model==='large'?'large-v3':model)+'.bin';
const fail=message=>Object.assign(Error(message),{status:502});
export function createNativeWhisperRuntime(dataDir,{fetcher=fetch,binary=process.env.POWERPILOT_WHISPER_BIN||'whisper-server',spawnProcess=spawn,pollMs=250}={}){
  const models=resolve(dataDir,'transcription','models');
  let child=null,endpoint='',key='',pending=null,controller=null,stopping=null;
  let status={state:'stopped',message:'Whisper arrêté.'};
  const update=(state,message)=>{status={state,message};};
  const validate=model=>{if(!Object.hasOwn(whisperModels,model))throw fail('Modèle Whisper invalide.');};
  async function cleanup(){await mkdir(models,{recursive:true,mode:0o700});}
  async function installed(){const rows=await readdir(models).catch(()=>[]);return Object.keys(whisperModels).filter(m=>rows.includes(filename(m)));}
  async function removeModel(model){validate(model);await rm(resolve(models,filename(model)),{force:true});return installed();}
  async function prepare({model,signal,progress=()=>{}}){
    validate(model);await cleanup();
    const dest=resolve(models,filename(model)),tmp=dest+'.part';
    if((await stat(dest).catch(()=>null))?.size)return;
    progress('Téléchargement du modèle Whisper…');
    try{
      const res=await fetcher('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/'+filename(model),{signal});
      if(!res.ok||!res.body)throw fail('Téléchargement du modèle Whisper échoué (HTTP '+res.status+').');
      await pipeline(res.body,createWriteStream(tmp,{mode:0o600}),{signal});await rename(tmp,dest);
    }finally{await rm(tmp,{force:true});}
  }
  async function freePort(){const s=createServer();return new Promise((ok,no)=>{s.once('error',no);s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>ok(port));});});}
  async function healthy(signal){
    try{const r=await fetcher(endpoint+'/',{signal:AbortSignal.any([signal,AbortSignal.timeout(1200)])});await r.body?.cancel();return r.ok;}catch{return false;}
  }
  async function terminate(){
    const proc=child;child=null;endpoint='';key='';
    if(!proc||!proc.pid||proc.exitCode!==null||proc.signalCode)return;
    await new Promise(ok=>{const timer=setTimeout(()=>{proc.kill('SIGKILL');ok();},3000);proc.once('close',()=>{clearTimeout(timer);ok();});proc.kill('SIGTERM');});
  }
  async function launch(local,signal){
    validate(local.model);if(![1,2,4].includes(local.threads))throw fail('Nombre de threads invalide.');
    const desired=local.model+':'+local.threads;
    if(child&&key===desired&&await healthy(signal))return endpoint;
    await terminate();update('starting','Préparation de Whisper natif…');
    // Fail before downloading gigabytes if the binary is absent.
    const check=spawnProcess(binary,['--help'],{stdio:'ignore'});
    await new Promise((ok,no)=>{check.once('error',()=>no(fail('Whisper.cpp absent. Lance sh powerpilot whisper pour l’installer.')));check.once('close',ok);});
    await prepare({...local,signal,progress:m=>update('starting',m)});
    signal.throwIfAborted();const port=await freePort();
    endpoint='http://127.0.0.1:'+port;key=desired;
    const proc=spawnProcess(binary,['-m',resolve(models,filename(local.model)),'-t',String(local.threads),'-l','auto','--host','127.0.0.1','--port',String(port)],{stdio:['ignore','ignore','pipe']});
    child=proc;let stderr='',error=null;
    proc.stderr?.on('data',chunk=>{stderr=(stderr+chunk).slice(-700);});
    proc.once('error',e=>{error=e;});proc.once('exit',()=>{if(child===proc&&status.state==='ready')update('error','Whisper s’est arrêté.');});
    update('starting','Chargement du modèle Whisper…');
    while(!signal.aborted){
      if(error||proc.exitCode!==null||proc.signalCode)throw fail('Whisper natif ne démarre pas. '+(error?.message||stderr));
      if(await healthy(signal)){update('ready','Whisper natif prêt.');return endpoint;}
      await delay(pollMs,undefined,{signal});
    }
    signal.throwIfAborted();
  }
  async function ensure(local){
    if(stopping)await stopping;if(pending)return pending;
    controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15*60*1000)]);
    pending=launch(local,signal).catch(async e=>{await terminate();update('error',e.message);throw e;}).finally(()=>{pending=null;controller=null;});
    return pending;
  }
  async function stop(){
    if(stopping)return stopping;
    stopping=(async()=>{controller?.abort();if(pending)await pending.catch(()=>{});await terminate();update('stopped','Whisper arrêté.');})().finally(()=>{stopping=null;});
    return stopping;
  }
  async function run({model,threads,language,wav,signal,progress=()=>{}}){
    signal.throwIfAborted();
    let abort;const cancel=new Promise((_,no)=>{abort=()=>no(signal.reason);signal.addEventListener('abort',abort,{once:true});});
    let url;try{progress(status.message);url=await Promise.race([ensure({model,threads}),cancel]);}finally{signal.removeEventListener('abort',abort);}
    signal.throwIfAborted();progress('Transcription Whisper…');
    const form=new FormData();form.set('file',new Blob([wav],{type:'audio/wav'}),'dictation.wav');form.set('language',language);form.set('response_format','json');
    try{
      const r=await fetcher(url+'/inference',{method:'POST',body:form,signal,redirect:'error'});
      if(!r.ok)throw fail('Whisper : HTTP '+r.status+'.');
      const data=await r.json();if(typeof data.text!=='string')throw fail('Réponse Whisper invalide.');return data.text.trim();
    }catch(e){if(signal.aborted)await stop().catch(()=>{});throw e;}
  }
  return {cleanup,installed,removeModel,prepare,ensure,stop,run,status:()=>({...status})};
}
