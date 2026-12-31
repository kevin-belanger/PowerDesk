import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createWhisperRuntime,whisperModels} from './transcription-runtime.mjs';

const RATE=24000,MAX_SECONDS=180,MAX_BYTES=RATE*2*MAX_SECONDS;
const fail=(status,message)=>Object.assign(Error(message),{status});
const defaults=()=>({active:'off',language:'fr',local:{model:'base',threads:1,mode:'always'},openai:{model:'gpt-live-transcribe',key:''},remote:{protocol:'openai',url:'',model:'whisper-1',key:''}});
const providers=['off','local','openai','remote'];
const openaiModels=['gpt-live-transcribe','gpt-transcribe','gpt-4o-mini-transcribe','gpt-4o-transcribe'];
function option(v,values,label){if(!values.includes(v))throw fail(400,label+' invalide.');return v;}
function secret(value,prior,clear){if(clear)return '';if(value===undefined||value==='')return prior;if(typeof value!=='string'||value.length>8192||/[\r\n\0]/.test(value))throw fail(400,'Clé API invalide.');return value.trim();}
function endpoint(raw){
  if(!raw)return '';
  let url;try{url=new URL(raw);}catch{throw fail(400,'Adresse de transcription invalide.');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash||url.search)throw fail(400,'URL HTTP(S) sans identifiants ni paramètres requise.');
  return url.href;
}
function configure(old,body){
  const active=option(body.active??old.active,providers,'Transcripteur'),language=option(body.language??old.language,['auto','fr','en'],'Langue');
  const local={model:option(body.local?.model??old.local.model,Object.keys(whisperModels),'Modèle Whisper'),threads:option(Number(body.local?.threads??old.local.threads),[1,2,4],'Nombre de processeurs'),mode:option(body.local?.mode??old.local.mode??'always',['always','idle'],'Mode de fonctionnement')};
  const openai={model:option(body.openai?.model??old.openai.model,openaiModels,'Modèle OpenAI'),key:secret(body.openai?.key,old.openai.key,body.openai?.clearKey)};
  const remote={protocol:option(body.remote?.protocol??old.remote.protocol,['openai','whisper'],'Protocole'),url:endpoint(body.remote?.url??old.remote.url),model:body.remote?.model??old.remote.model,key:secret(body.remote?.key,old.remote.key,body.remote?.clearKey)};
  if(typeof remote.model!=='string'||remote.model.length>200||/[\r\n\0]/.test(remote.model))throw fail(400,'Modèle distant invalide.');
  if(active==='openai'&&!openai.key)throw fail(400,'Ajoute une clé API OpenAI.');
  if(active==='remote'&&(!remote.url||remote.protocol==='openai'&&!remote.model.trim()))throw fail(400,'Renseigne l’adresse complète et le modèle du serveur distant.');
  return {active,language,local,openai,remote};
}
export function pcmWav(pcm,rate=RATE){
  // Whisper receives 16 kHz WAV. The capture is normalized to 24 kHz.
  let bytes=pcm;
  if(rate===16000){
    const count=Math.floor(pcm.length/2*2/3);bytes=Buffer.alloc(count*2);
    for(let i=0;i<count;i++){
      const pos=i*1.5,k=Math.floor(pos),a=pcm.readInt16LE(k*2),b=pcm.readInt16LE(Math.min(k+1,pcm.length/2-1)*2);
      bytes.writeInt16LE(Math.round(a+(b-a)*(pos-k)),i*2);
    }
  }
  const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(bytes.length+36,4);h.write('WAVEfmt ',8);
  h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(rate,24);
  h.writeUInt32LE(rate*2,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(bytes.length,40);
  return Buffer.concat([h,bytes]);
}
export async function remoteTranscript(config,pcm,signal,fetcher=fetch){
  const {remote,language}=config,form=new FormData();
  form.set('file',new Blob([pcmWav(pcm,remote.protocol==='whisper'?16000:RATE)],{type:'audio/wav'}),'dictation.wav');
  if(remote.protocol==='openai')form.set('model',remote.model);
  if(language!=='auto'||remote.protocol==='whisper')form.set('language',language);
  form.set('response_format','json');
  let r;
  try{r=await fetcher(remote.url,{method:'POST',headers:remote.key?{Authorization:'Bearer '+remote.key}:{},body:form,signal,redirect:'error'});}
  catch(e){if(signal.aborted)throw signal.reason;throw fail(502,'Serveur de transcription distant inaccessible.');}
  if(!r.ok){await r.body?.cancel();throw fail(502,'Serveur de transcription : HTTP '+r.status+'.');}
  const result=await r.json().catch(()=>null);
  if(typeof result?.text!=='string')throw fail(502,'Réponse de transcription invalide : champ text absent.');
  return result.text.trim();
}
// One Realtime session per dictation. No VAD: manual commit when the user stops.
export function openRealtime(config,WebSocket,{ready,partial,final,error}){
  const {model,key}=config.openai;
  const ws=new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription',{headers:{Authorization:'Bearer '+key},handshakeTimeout:15000,maxPayload:1024*1024});
  let closed=false,committed=false,configured=false;
  const send=message=>{if(ws.readyState!==1)throw fail(502,'Connexion OpenAI perdue.');ws.send(JSON.stringify(message));};
  const report=message=>{if(!closed){closed=true;ws.terminate();error(message);}};
  ws.on('open',()=>{
    const transcription={model};
    if(config.language!=='auto')transcription[model==='gpt-live-transcribe'?'languages':'language']=model==='gpt-live-transcribe'?[config.language]:config.language;
    send({type:'session.update',session:{type:'transcription',audio:{input:{format:{type:'audio/pcm',rate:RATE},transcription,turn_detection:null}}}});
  });
  ws.on('message',raw=>{
    if(closed)return;
    let msg;try{msg=JSON.parse(raw.toString());}catch{return;}
    if(msg.type==='session.updated'&&!configured){configured=true;ready();}
    else if(msg.type==='conversation.item.input_audio_transcription.delta'&&typeof msg.delta==='string')partial(msg.delta);
    else if(msg.type==='conversation.item.input_audio_transcription.completed'&&committed){if(typeof msg.transcript!=='string')report('Réponse OpenAI invalide.');else final(msg.transcript);}
    else if(msg.type==='error'||msg.type==='conversation.item.input_audio_transcription.failed'){
      const code=msg.error?.code;
      report('Transcription OpenAI refusée'+(typeof code==='string'&&/^[\w-]{1,90}$/.test(code)?' : '+code:'.')+' Vérifie le modèle, la clé API et le quota.');
    }
  });
  ws.on('unexpected-response',(_,response)=>{response.resume();report('Connexion OpenAI : HTTP '+response.statusCode+'.');});
  ws.on('error',()=>report('Connexion OpenAI indisponible.'));
  ws.on('close',()=>report('Connexion OpenAI interrompue.'));
  return {
    append:pcm=>{if(ws.bufferedAmount>1024*1024)throw fail(502,'Connexion OpenAI trop lente.');send({type:'input_audio_buffer.append',audio:pcm.toString('base64')});},
    finish:()=>{committed=true;send({type:'input_audio_buffer.commit'});},
    close:()=>{closed=true;ws.terminate();}
  };
}

export async function createTranscription(dataDir,{docker,hostDir,WebSocket,fetcher=fetch,idleMs=15*60*1000,runtime=createWhisperRuntime(docker,dataDir,hostDir)}={}){
  const dir=resolve(dataDir,'transcription'),file=resolve(dir,'settings.json');
  await mkdir(dir,{recursive:true,mode:0o700});
  await runtime.cleanup();
  let config=configure(defaults(),await readFile(file,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return {};throw e;}));
  let busy=false,controller=null,idleTimer=null,closed=false;
  const clearIdle=()=>{clearTimeout(idleTimer);idleTimer=null;};
  const warm=()=>runtime.ensure(config.local).catch(()=>{}); // background; never delay Web startup or microphone capture
  const scheduleIdle=()=>{
    clearIdle();
    if(closed||busy||config.active!=='local'||config.local.mode!=='idle'||runtime.status().state==='stopped')return;
    idleTimer=setTimeout(()=>runtime.stop().catch(()=>{}),idleMs);idleTimer.unref?.();
  };
  const begin=()=>{if(busy)throw fail(409,'Une transcription ou une préparation est déjà en cours.');clearIdle();busy=true;controller=new AbortController();return controller;};
  const release=job=>{if(controller===job){controller=null;busy=false;if(!closed&&config.active==='local'&&config.local.mode==='always'&&job.signal.aborted&&runtime.status().state==='stopped')warm();scheduleIdle();}};
  const get=async()=>({active:config.active,language:config.language,local:config.local,localStatus:runtime.status(),openai:{model:config.openai.model,hasKey:!!config.openai.key},remote:{protocol:config.remote.protocol,url:config.remote.url,model:config.remote.model,hasKey:!!config.remote.key},models:whisperModels,installed:await runtime.installed(),busy,maxSeconds:MAX_SECONDS});
  async function save(body){
    const next=configure(config,body),job=begin(),tmp=file+'.'+randomUUID();
    try{
      if(config.active==='local'&&(next.active!=='local'||next.local.model!==config.local.model||next.local.threads!==config.local.threads))await runtime.stop();
      await writeFile(tmp,JSON.stringify(next),{mode:0o600});await rename(tmp,file);config=next;
      if(config.active==='local'&&config.local.mode==='always')warm();
    }finally{release(job);}
    return get();
  }
  async function prepare(model){
    if(!Object.hasOwn(whisperModels,model))throw fail(400,'Modèle Whisper invalide.');
    const job=begin(),timer=setTimeout(()=>job.abort(Error('Préparation trop longue.')),15*60*1000);
    try{
      if(config.active==='local'&&model===config.local.model)await runtime.ensure(config.local);
      else await runtime.prepare({model,threads:config.local.threads,signal:job.signal});
    }finally{clearTimeout(timer);release(job);}
    return get();
  }
  async function remove(model){
    if(config.active==='local'&&config.local.model===model)throw fail(409,'Sélectionne un autre modèle ou désactive Whisper avant de supprimer ce modèle.');
    const job=begin();try{await runtime.removeModel(model);}finally{release(job);}return get();
  }
  if(config.active==='local'&&config.local.mode==='always')warm();
  function connect(ws){
    const tell=msg=>{if(ws.readyState===1)ws.send(JSON.stringify(msg));};
    if(config.active==='off'){tell({type:'error',message:'Active un transcripteur dans Paramètres → Transcription.'});ws.close();return;}
    let job;try{job=begin();}catch(e){tell({type:'error',message:e.message});ws.close();return;}
    const chosen=structuredClone(config),chunks=[];
    let size=0,state='starting',realtime,started=Date.now(),closed=false,working=false,timer,interim='';
    const cleanup=()=>{
      if(closed)return;closed=true;clearTimeout(timer);chunks.length=0;job.abort();realtime?.close();
      if(!working)release(job);
    };
    const close=(type,message,extra={})=>{
      tell({type,...(type==='error'?{message}:{}),...extra});
      cleanup();ws.close();
    };
    const arm=(ms,message)=>{clearTimeout(timer);timer=setTimeout(()=>close('error',message),ms);};
    function ready(){if(closed)return;state='recording';started=Date.now();arm((MAX_SECONDS+10)*1000,'Durée maximale de la dictée atteinte.');tell({type:'ready',mode:chosen.active==='openai'?'stream':'batch',maxSeconds:MAX_SECONDS});}
    function finish(text){if(closed)return;close('final','',{text:String(text).slice(0,30000),seconds:Number((size/(RATE*2)).toFixed(1)),elapsedMs:Date.now()-started});}
    ws.on('close',cleanup);ws.on('error',cleanup);
    ws.on('message',async(raw,binary)=>{
      if(closed)return;
      if(binary){
        if(state!=='recording')return;
        if(raw.length%2||size+raw.length>MAX_BYTES){close('error','Durée maximale de la dictée atteinte.');return;}
        size+=raw.length;
        try{if(realtime)realtime.append(raw);else chunks.push(Buffer.from(raw));}catch(e){close('error',e.message);}return;
      }
      let msg;try{msg=JSON.parse(raw.toString());}catch{return;}
      if(msg.type==='cancel'){close('cancelled');return;}
      if(msg.type!=='stop'||state!=='recording')return;
      if(size<RATE*2/10){close('error','Dictée trop courte.');return;}
      state='processing';tell({type:'processing'});arm(15*60*1000,'La transcription a pris trop de temps.');
      if(realtime){try{realtime.finish();arm(90000,'OpenAI n’a pas terminé la transcription.');}catch(e){close('error',e.message);}return;}
      working=true;
      try{
        const pcm=Buffer.concat(chunks);chunks.length=0;
        const text=chosen.active==='local'?await runtime.run({...chosen.local,language:chosen.language,wav:pcmWav(pcm,16000),signal:job.signal,progress:message=>tell({type:'status',message})}):await remoteTranscript(chosen,pcm,job.signal,fetcher);
        finish(text);
      }catch(e){if(!closed)close('error',e.status?e.message:'La transcription a échoué.');}
      finally{working=false;release(job);}
    });
    arm(30000,'Le transcripteur ne répond pas.');
    if(chosen.active==='openai'){
      try{realtime=openRealtime(chosen,WebSocket,{ready,partial:delta=>{interim=(interim+delta).slice(0,30000);tell({type:'partial',text:interim});},final:finish,error:m=>close('error',m)});}
      catch{close('error','Impossible de connecter OpenAI.');}
    }else{
      if(chosen.active==='local')warm();
      ready();
    }
  }
  return {get,save,prepare,remove,connect,close:()=>{closed=true;clearIdle();controller?.abort();return runtime.stop();}};
}
