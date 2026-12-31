import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

test('Capture microphone : trames PCM16 mono 24kHz et vidage de la dernière trame',async()=>{
  let Processor;class Base{constructor(){this.port={sent:[],postMessage(data){this.sent.push(data);}};}}
  const ctx=vm.createContext({AudioWorkletProcessor:Base,sampleRate:48000,registerProcessor:(name,p)=>{assert.equal(name,'powerpilot-capture');Processor=p;}});
  vm.runInContext(await readFile('app/public/transcription-worklet.js','utf8'),ctx);
  const p=new Processor();
  const samples=new Float32Array(5000).fill(.5);p.process([[samples]]);
  assert.equal(p.port.sent.length,1);assert.equal(p.port.sent[0].byteLength,4800);
  assert.equal(new Int16Array(p.port.sent[0])[0],16384);
  p.port.onmessage({data:'flush'});
  assert.equal(p.port.sent[1].byteLength,200);assert.equal(p.port.sent[2],'flushed');
});
test('Dictée interface : brouillon préservé, arrêt, annulation et fermeture du microphone',async()=>{
  const nodes=new Map(),element=()=>({value:'',hidden:false,disabled:false,textContent:'',maxLength:30000,width:104,height:28,heights:[],getContext(){return {clearRect:()=>{this.heights=[];},fillRect:(x,y,w,h)=>this.heights.push(h)};},listeners:{},addEventListener(n,fn){this.listeners[n]=fn;},classList:{toggle(){}},setAttribute(){},dispatchEvent(e){this.listeners[e.type]?.(e);},focus(){}});
  const $=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
  let socket,node,stopped=0,closed=0,changes=0;
  class AudioContext{
    constructor(){this.destination={};this.audioWorklet={addModule:async()=>{}};}
    async resume(){} async close(){closed++;}
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
  }
  class AudioWorkletNode{
    constructor(){node=this;this.port={postMessage:()=>this.port.onmessage({data:'flushed'})};}
    connect(){} disconnect(){}
  }
  class WebSocket{
    constructor(){socket=this;this.readyState=1;this.bufferedAmount=0;this.sent=[];}
    send(data){this.sent.push(data);}
    close(){this.readyState=3;}
    message(data){this.onmessage({data:JSON.stringify(data)});}
  }
  const context=vm.createContext({$,window:{AudioContext,AudioWorkletNode,addEventListener(){}},AudioContext,AudioWorkletNode,WebSocket,
    navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop:()=>stopped++}],getAudioTracks:()=>[{addEventListener(){}}]})}},
    location:{protocol:'https:',host:'test.local'},fetch:async()=>({ok:true,json:async()=>({active:'remote'})}),
    updateChatComposer(){},setTimeout,clearTimeout,Event,console,openApp(){},confirm:()=>true});
  vm.runInContext(await readFile('app/public/transcription.js','utf8'),context);
  const roles=new Map(),chat={record:{archived:false},r:role=>{if(!roles.has(role))roles.set(role,element());return roles.get(role);}};
  chat.r('prompt').value='Déjà écrit.';chat.r('prompt').addEventListener('input',()=>changes++);
  context.bindChatDictation(chat);chat.r('dictation').listeners.click();await new Promise(r=>setImmediate(r));
  socket.message({type:'ready',mode:'segments',maxSeconds:180});assert.equal(chat.dictationPhase,'recording');
  socket.message({type:'status',message:'Transcription Whisper…'});assert.equal(chat.dictationPhase,'recording');
  const meter=chat.r('dictationMeter');assert.equal(meter.hidden,false);
  node.port.onmessage({data:new ArrayBuffer(4800)});assert.equal(socket.sent[0].byteLength,4800);
  assert.ok(meter.heights.every(h=>h===2));
  const spoken=new Int16Array(2400).fill(6000);node.port.onmessage({data:spoken.buffer});
  assert.ok(meter.heights.at(-1)>10);assert.ok(meter.heights[0]===2);
  socket.message({type:'status',message:'Transcription…'});assert.ok(meter.heights.at(-1)>10);
  socket.message({type:'partial',text:'aperçu'});assert.equal(chat.r('dictationPreview').textContent,'aperçu');
  chat.r('dictation').listeners.click();assert.equal(JSON.parse(socket.sent.at(-1)).type,'stop');assert.equal(meter.hidden,true);
  socket.message({type:'final',text:'Dictée.',seconds:1,elapsedMs:1000});
  assert.equal(chat.r('prompt').value,'Déjà écrit. Dictée.');assert.equal(changes,1);assert.equal(stopped,1);assert.equal(closed,1);
  chat.r('dictation').listeners.click();await new Promise(r=>setImmediate(r));
  socket.message({type:'ready',maxSeconds:180});chat.r('dictationCancel').listeners.click();
  assert.equal(JSON.parse(socket.sent.at(-1)).type,'cancel');assert.equal(chat.r('prompt').value,'Déjà écrit. Dictée.');assert.equal(stopped,2);assert.equal(meter.hidden,true);
});
