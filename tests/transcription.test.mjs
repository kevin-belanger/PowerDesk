import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createTranscription,pcmWav,openRealtime,remoteTranscript} from '../app/transcription.mjs';
import {createWhisperRuntime} from '../app/transcription-runtime.mjs';
import {createPcmSegmenter} from '../app/transcription-segments.mjs';

class Socket extends EventEmitter{
  readyState=1;sent=[];
  send(s){this.sent.push(JSON.parse(s));}
  close(){this.readyState=3;this.emit('close');}
  terminate(){this.close();}
  command(type){this.emit('message',Buffer.from(JSON.stringify({type})),false);}
  audio(buffer){this.emit('message',buffer,true);}
}
function pcm(seconds,amplitude=1200){
  const data=Buffer.alloc(Math.round(seconds*24000)*2);
  for(let i=0;i<data.length;i+=2)data.writeInt16LE(i%8<4?amplitude:-amplitude,i);
  return data;
}
const audio=pcm(1);
const tick=()=>new Promise(r=>setImmediate(r));
const temp=async fn=>{const dir=await mkdtemp(join(tmpdir(),'pp-dictation-'));try{await fn(dir);}finally{await rm(dir,{recursive:true,force:true});}};

test('Dictée : réglages persistants, secrets masqués, fournisseur actif, WAV et annulation',()=>temp(async dir=>{
  const calls=[],warmups=[],runtime={cleanup:async()=>{},installed:async()=>['base'],removeModel:async model=>calls.push(['remove',model]),run:async opts=>{calls.push(opts);return 'Bonjour PowerPilot.';},prepare:async opts=>calls.push(opts),ensure:async local=>warmups.push(local),stop:async()=>{},status:()=>({state:'ready'})};
  let manager=await createTranscription(dir,{runtime});
  assert.equal((await manager.get()).active,'off');
  const off=new Socket();manager.connect(off);assert.equal(off.sent[0].type,'error');
  await assert.rejects(()=>manager.save({active:'openai'}),{status:400});
  await manager.save({active:'local',local:{model:'small',threads:2},openai:{key:'private-key'},remote:{url:'https://example.test/v1/audio/transcriptions',key:'remote-key'}});
  assert.doesNotMatch(JSON.stringify(await manager.get()),/private-key|remote-key/);
  assert.equal((await manager.get()).openai.hasKey,true);
  manager=await createTranscription(dir,{runtime});
  assert.equal((await manager.get()).local.model,'small');assert.equal((await manager.get()).local.mode,'always');assert.equal(warmups.length,2);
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
test('Whisper : serveur unique réutilisé, réseau privé, limites CPU/RAM et arrêt explicite',()=>temp(async dir=>{
  let create,created=0,removed=0,running=false;
  const fake={listContainers:async()=>[],getImage:()=>({inspect:async()=>{}}),createContainer:async opts=>{
    create=opts;created++;return {start:async()=>{running=true;},inspect:async()=>({State:{Running:running}}),remove:async()=>{removed++;running=false;}};
  }};
  const runtime=createWhisperRuntime(fake,dir,'/host',{fetcher:async(url,opts)=>{
    if(url.endsWith('/'))return new Response('',{status:running?200:503});
    assert.equal(url,'http://powerpilot-whisper-server:8080/inference');assert.equal(opts.body.get('language'),'fr');
    assert.equal(Buffer.from(await opts.body.get('file').arrayBuffer()).readUInt32LE(24),16000);
    return Response.json({text:'Texte Whisper.'});
  }});
  await runtime.cleanup();
  const local={model:'base',threads:1};
  await Promise.all([runtime.ensure(local),runtime.ensure(local)]);
  assert.equal(runtime.status().state,'ready');assert.equal(created,1);
  const opts={...local,language:'fr',wav:pcmWav(audio,16000),signal:new AbortController().signal};
  assert.equal(await runtime.run(opts),'Texte Whisper.');assert.equal(await runtime.run(opts),'Texte Whisper.');
  assert.equal(created,1);assert.equal(removed,0);
  assert.equal(create.HostConfig.NanoCpus,1e9);assert.equal(create.HostConfig.Memory,1024**3);
  assert.equal(create.HostConfig.NetworkMode,'powerpilot-ai_default');assert.equal(create.HostConfig.PortBindings,undefined);
  assert.match(create.Cmd[0],/ggml-base.bin/);assert.match(create.Cmd[0],/whisper-server/);
  await runtime.stop();assert.equal(runtime.status().state,'stopped');assert.equal(removed,1);
  await runtime.ensure(local);assert.equal(created,2);await runtime.stop();
}));
test('Mode toujours actif par défaut, changement de modèle et arrêt uniquement après inactivité',()=>temp(async dir=>{
  const calls=[];let state='stopped';
  const runtime={cleanup:async()=>{},installed:async()=>[],status:()=>({state}),ensure:async local=>{state='ready';calls.push('warm:'+local.model);},stop:async()=>{state='stopped';calls.push('stop');},prepare:async()=>{},removeModel:async()=>{},run:async()=>'ok'};
  const manager=await createTranscription(dir,{runtime,idleMs:40});
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  await manager.save({active:'local'});
  assert.equal((await manager.get()).local.mode,'always');assert.equal(state,'ready');
  await wait(70);assert.equal(state,'ready');assert.deepEqual(calls,['warm:base']);
  await manager.save({local:{mode:'idle'}});assert.equal(state,'ready');
  const ws=new Socket();manager.connect(ws);await wait(70);assert.equal(state,'ready'); // microphone open: never unload
  ws.audio(audio);ws.command('stop');await tick();assert.equal(ws.sent.at(-1).text,'ok');
  await wait(70);assert.equal(state,'stopped');
  const ws2=new Socket();manager.connect(ws2);assert.equal(ws2.sent[0].type,'ready');assert.equal(state,'ready');ws2.command('cancel');
  await manager.save({local:{model:'small',mode:'always'}});
  assert.equal(calls.at(-2),'stop');assert.equal(calls.at(-1),'warm:small');
  await assert.rejects(()=>manager.remove('small'),{status:409});
  await manager.save({active:'off'});assert.equal(state,'stopped');
  await manager.close();
}));
test('Whisper : échec de chargement et nettoyage de la référence au serveur',()=>temp(async dir=>{
  let removed=0;
  const fake={listContainers:async()=>[],getImage:()=>({inspect:async()=>{}}),createContainer:async()=>({start:async()=>{},inspect:async()=>({State:{Running:false}}),remove:async()=>{removed++;}})};
  const runtime=createWhisperRuntime(fake,dir,'/host',{fetcher:async()=>new Response('',{status:503})});
  await runtime.cleanup();await assert.rejects(()=>runtime.ensure({model:'base',threads:1}),/s’est arrêté/);assert.equal(runtime.status().state,'error');assert.equal(removed,1);
  await runtime.stop();assert.equal(runtime.status().state,'stopped');
}));

test('VAD léger : pauses, fin de dictée, silence et durée maximale sans recouvrement',()=>{
  const parts=[],s=createPcmSegmenter(p=>parts.push(p));
  s.append(pcm(2,0));assert.equal(parts.length,0);
  // 2.4 s of speech, then a pause, using irregular WebSocket frame sizes.
  const a=Buffer.concat([pcm(2.4,1400),pcm(1,0)]);
  for(let i=0;i<a.length;i+=3456)s.append(a.subarray(i,i+3456));
  assert.equal(parts.length,1);
  assert.ok(parts[0].length<=3.1*48000);assert.ok(parts[0].includes(Buffer.from([0x78,0x05])));
  s.append(pcm(.65,1600));s.finish();assert.equal(parts.length,2);
  s.finish();assert.equal(parts.length,2);
  const long=[],l=createPcmSegmenter(p=>long.push(p));l.append(pcm(25));l.finish();
  assert.deepEqual(long.map(b=>b.length),[12*48000,12*48000,48000]);
  assert.equal(Buffer.concat(long).length,25*48000);
  const silent=[],q=createPcmSegmenter(p=>silent.push(p));q.append(pcm(5,0));q.finish();assert.equal(silent.length,0);
});
test('Whisper progressif : texte avant arrêt, dernier segment et aucune transcription du silence',()=>temp(async dir=>{
  let count=0;const runtime={cleanup:async()=>{},installed:async()=>[],status:()=>({state:'ready'}),ensure:async()=>{},stop:async()=>{},run:async()=>['Bonjour.','Encore une phrase.'][count++]};
  const manager=await createTranscription(dir,{runtime});
  await manager.save({active:'local'});
  const ws=new Socket();manager.connect(ws);assert.equal(ws.sent[0].mode,'segments');
  ws.audio(pcm(2.5));ws.audio(pcm(1,0));await tick();
  assert.equal(ws.sent.at(-1).type,'partial');assert.equal(ws.sent.at(-1).text,'Bonjour.');
  assert.equal((await manager.get()).busy,true);
  ws.audio(pcm(.8));ws.command('stop');await tick();
  assert.equal(ws.sent.at(-1).type,'final');assert.equal(ws.sent.at(-1).text,'Bonjour. Encore une phrase.');assert.equal(count,2);
  const blank=new Socket();manager.connect(blank);blank.audio(pcm(4,0));blank.command('stop');await tick();
  assert.equal(blank.sent.at(-1).type,'final');assert.equal(blank.sent.at(-1).text,'');assert.equal(count,2);
  await manager.close();
}));
test('Whisper lent : segments en attente regroupés, aucun appel parallèle, annulation et conservation du texte reconnu',()=>temp(async dir=>{
  let release,active=0,maxActive=0,calls=0,fail=false;
  const runtime={cleanup:async()=>{},installed:async()=>[],status:()=>({state:'ready'}),ensure:async()=>{},stop:async()=>{},run:async({wav,signal})=>{
    active++;maxActive=Math.max(maxActive,active);const id=++calls;
    try{
      if(id===1)await new Promise(r=>{release=r;}); // user keeps speaking during inference
      if(fail)throw Object.assign(Error('Serveur momentanément indisponible.'),{status:502});
      if(id===2)assert.ok(wav.readUInt32LE(40)>5*32000);
      return 'Segment '+id+'.';
    }finally{active--;}
  }};
  const manager=await createTranscription(dir,{runtime});await manager.save({active:'local'});
  const ws=new Socket();manager.connect(ws);
  const phrase=Buffer.concat([pcm(2.5),pcm(1,0)]);
  ws.audio(phrase);await tick();assert.equal(calls,1);
  ws.audio(phrase);ws.audio(phrase);ws.audio(pcm(1));ws.command('stop');assert.equal(calls,1);
  release();await tick();await tick();assert.equal(calls,2);assert.equal(maxActive,1);
  assert.equal(ws.sent.at(-1).text,'Segment 1. Segment 2.');
  const second=new Socket();manager.connect(second);second.audio(phrase);await tick();
  assert.equal(second.sent.at(-1).text,'Segment 3.');
  fail=true;second.audio(pcm(1));second.command('stop');await tick();
  assert.equal(second.sent.at(-1).type,'error');assert.equal(second.sent.at(-1).text,'Segment 3.');assert.equal(second.sent.at(-1).incomplete,true);
  fail=false;const cancel=new Socket();manager.connect(cancel);cancel.audio(pcm(.5));cancel.command('cancel');await tick();
  assert.equal(cancel.sent.at(-1).type,'cancelled');assert.equal(calls,4);
  await manager.close();
}));
test('Whisper distant : même segmentation progressive via /inference, sans modifier le mode HTTP générique',()=>temp(async dir=>{
  let calls=0;const runtime={cleanup:async()=>{},installed:async()=>[],status:()=>({state:'stopped'}),stop:async()=>{}};
  const manager=await createTranscription(dir,{runtime,fetcher:async(url,opts)=>{
    assert.equal(url,'http://example.test:8080/inference');assert.equal(opts.body.get('language'),'fr');
    return Response.json({text:'Phrase '+(++calls)});
  }});
  await manager.save({active:'remote',remote:{protocol:'whisper',url:'http://example.test:8080/inference'}});
  const w=new Socket();manager.connect(w);assert.equal(w.sent[0].mode,'segments');w.audio(Buffer.concat([pcm(2.5),pcm(1,0)]));await tick();assert.equal(w.sent.at(-1).text,'Phrase 1');
  w.audio(pcm(.8));w.command('stop');await tick();assert.equal(w.sent.at(-1).text,'Phrase 1 Phrase 2');
  await manager.close();
}));
