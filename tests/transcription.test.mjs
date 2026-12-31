import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createTranscription,pcmWav,openRealtime,remoteTranscript} from '../app/transcription.mjs';
import {createWhisperRuntime} from '../app/transcription-runtime.mjs';

class Socket extends EventEmitter{
  readyState=1;sent=[];
  send(s){this.sent.push(JSON.parse(s));}
  close(){this.readyState=3;this.emit('close');}
  terminate(){this.close();}
  command(type){this.emit('message',Buffer.from(JSON.stringify({type})),false);}
  audio(buffer){this.emit('message',buffer,true);}
}
const audio=Buffer.alloc(24000*2);
const tick=()=>new Promise(r=>setImmediate(r));
const temp=async fn=>{const dir=await mkdtemp(join(tmpdir(),'pp-dictation-'));try{await fn(dir);}finally{await rm(dir,{recursive:true,force:true});}};

test('Dictée : réglages persistants, secrets masqués, fournisseur actif, WAV et annulation',()=>temp(async dir=>{
  const calls=[],runtime={cleanup:async()=>{},installed:async()=>['base'],removeModel:async model=>calls.push(['remove',model]),run:async opts=>{calls.push(opts);return 'Bonjour PowerPilot.';}};
  let manager=await createTranscription(dir,{runtime});
  assert.equal((await manager.get()).active,'off');
  const off=new Socket();manager.connect(off);assert.equal(off.sent[0].type,'error');
  await assert.rejects(()=>manager.save({active:'openai'}),{status:400});
  await manager.save({active:'local',local:{model:'small',threads:2},openai:{key:'private-key'},remote:{url:'https://example.test/v1/audio/transcriptions',key:'remote-key'}});
  assert.doesNotMatch(JSON.stringify(await manager.get()),/private-key|remote-key/);
  assert.equal((await manager.get()).openai.hasKey,true);
  manager=await createTranscription(dir,{runtime});
  assert.equal((await manager.get()).local.model,'small');
  const ws=new Socket();manager.connect(ws);assert.equal(ws.sent[0].type,'ready');
  const second=new Socket();manager.connect(second);assert.match(second.sent[0].message,/déjà/);
  await assert.rejects(()=>manager.save({active:'off'}),{status:409});
  ws.audio(audio);ws.command('stop');await tick();
  assert.equal(ws.sent.at(-1).text,'Bonjour PowerPilot.');
  assert.equal(calls[0].wav.readUInt32LE(24),16000);
  assert.equal(calls[0].wav.readUInt32LE(40),32000);
  assert.equal(calls[0].threads,2);assert.equal((await manager.get()).busy,false);
  const cancel=new Socket();manager.connect(cancel);cancel.audio(audio);cancel.command('cancel');await tick();
  assert.equal(cancel.sent.at(-1).type,'cancelled');assert.equal(calls.length,1);
  await manager.prepare('base');assert.equal(calls[1].model,'base');assert.equal(calls[1].wav,undefined);
  await manager.remove('base');assert.deepEqual(calls[2],['remove','base']);
  await manager.save({active:'remote',openai:{clearKey:true}});
  assert.equal((await manager.get()).openai.hasKey,false);
  assert.equal((await manager.get()).remote.hasKey,true);
}));
test('API distante : WAV multipart, modèle, langue, absence de redirection et réponse textuelle',async()=>{
  const config={language:'fr',remote:{url:'https://example.test/v1/audio/transcriptions',protocol:'openai',model:'whisper-1',key:'secret'}};
  const result=await remoteTranscript(config,audio,new AbortController().signal,async(url,opts)=>{
    assert.equal(url,config.remote.url);assert.equal(opts.headers.Authorization,'Bearer secret');assert.equal(opts.redirect,'error');
    assert.equal(opts.body.get('model'),'whisper-1');assert.equal(opts.body.get('language'),'fr');
    const wav=Buffer.from(await opts.body.get('file').arrayBuffer());assert.equal(wav.readUInt32LE(24),24000);
    return Response.json({text:' Bonjour. '});
  });
  assert.equal(result,'Bonjour.');
  await assert.rejects(()=>remoteTranscript(config,audio,new AbortController().signal,async()=>new Response('',{status:401})),/HTTP 401/);
  assert.equal(pcmWav(audio,16000).length,32044);
});
test('OpenAI : configuration Realtime officielle, audio, delta et commit manuel',()=>{
  let upstream;
  class Upstream extends Socket{
    constructor(url,opts){super();upstream=this;assert.equal(url,'wss://api.openai.com/v1/realtime?intent=transcription');assert.equal(opts.headers.Authorization,'Bearer key');this.bufferedAmount=0;}
    message(obj){this.emit('message',Buffer.from(JSON.stringify(obj)));}
  }
  const events=[],client=openRealtime({language:'fr',openai:{model:'gpt-live-transcribe',key:'key'}},Upstream,{ready:()=>events.push('ready'),partial:s=>events.push(s),final:s=>events.push(s),error:e=>events.push(e)});
  upstream.emit('open');assert.deepEqual(upstream.sent[0].session.audio.input.transcription,{model:'gpt-live-transcribe',languages:['fr']});
  assert.equal(upstream.sent[0].session.audio.input.turn_detection,null);
  upstream.message({type:'session.updated'});client.append(audio.subarray(0,2400));
  assert.equal(upstream.sent[1].type,'input_audio_buffer.append');
  upstream.message({type:'conversation.item.input_audio_transcription.delta',delta:'Bon'});
  client.finish();assert.equal(upstream.sent.at(-1).type,'input_audio_buffer.commit');
  upstream.message({type:'conversation.item.input_audio_transcription.completed',transcript:'Bonjour'});
  client.close();assert.deepEqual(events,['ready','Bon','Bonjour']);
});
test('Whisper : conteneur éphémère limité, modèle persistant et nettoyage sur erreur',()=>temp(async dir=>{
  let create,removed=0;
  const fake={listContainers:async()=>[],getImage:()=>({inspect:async()=>{}}),createContainer:async opts=>{create=opts;return {start:async()=>{},wait:async()=>({StatusCode:1}),remove:async()=>{removed++;}};}};
  const runtime=createWhisperRuntime(fake,dir,'/host');
  await runtime.cleanup();
  await assert.rejects(()=>runtime.run({model:'base',threads:1,language:'fr',wav:pcmWav(audio,16000),signal:new AbortController().signal}),/Whisper a échoué/);
  assert.equal(create.HostConfig.NanoCpus,1e9);assert.equal(create.HostConfig.Memory,1024**3);assert.equal(create.HostConfig.PortBindings,undefined);
  assert.match(create.Cmd[0],/ggml-base.bin/);assert.match(create.Cmd[0],/whisper-cli/);assert.equal(removed,1);
}));
