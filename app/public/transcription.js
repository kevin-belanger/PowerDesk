// Shared capture controller for conversation composers and the settings test.
let activeDictation=null,transcriptionSettings=null,transcriptionLoading=false;
const transcriptionMicIcon='<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-3 0h6"/></svg>';
const transcriptionStopIcon='<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
// Use the actual PCM samples already captured by the worklet; no extra audio
// processing node, network request or simulated animation.
function dictationLevel(buffer){
  const samples=new Int16Array(buffer);let sum=0;
  for(const sample of samples)sum+=sample*sample;
  const rms=Math.sqrt(sum/Math.max(1,samples.length))/32768;
  return Math.max(0,Math.min(1,(20*Math.log10(Math.max(rms,0.00001))+55)/45));
}
function createDictationMeter(canvas){
  const ctx=canvas.getContext?.('2d'),levels=Array(13).fill(0);let listening=false;
  function draw(){
    if(!ctx)return;
    const w=canvas.width,h=canvas.height,step=w/levels.length;
    ctx.clearRect(0,0,w,h);
    ctx.fillStyle='#72d5c3';
    levels.forEach((level,i)=>{
      const height=2+level*(h-6);
      ctx.fillRect(i*step+2,(h-height)/2,Math.max(2,step-3),height);
    });
  }
  return {
    show(active){
      canvas.hidden=!active;
      if(active!==listening){listening=active;levels.fill(0);draw();}
    },
    push(level){if(listening){levels.shift();levels.push(level);draw();}}
  };
}
async function transcriptionApi(path='',body){
  const r=await fetch('/api/transcription'+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await r.json();if(!r.ok)throw Error(data.error||'Transcription indisponible.');return data;
}
function releaseMicrophone(session){
  clearTimeout(session.recordTimer);clearTimeout(session.flushTimer);
  session.stream?.getTracks().forEach(t=>t.stop());session.stream=null;
  try{session.node?.disconnect();session.source?.disconnect();}catch{}
  session.context?.close().catch(()=>{});session.context=null;
}
function endDictation(session,status='',result=null){
  if(activeDictation!==session)return;
  activeDictation=null;releaseMicrophone(session);
  if(session.ws&&session.ws.readyState<2)session.ws.close();
  session.onState('idle',status);if(result)session.onResult(result);
}
function cancelDictation(owner){
  const s=activeDictation;if(!s||s.owner!==owner)return;
  if(s.ws?.readyState===1)s.ws.send(JSON.stringify({type:'cancel'}));
  endDictation(s,'Dictée annulée.');
}
function stopDictation(owner){
  const s=activeDictation;if(!s||s.owner!==owner||s.phase!=='recording')return;
  s.phase='processing';clearTimeout(s.recordTimer);s.onState('processing','Transcription…');
  const finish=()=>{
    if(activeDictation!==s||s.flushed)return;s.flushed=true;releaseMicrophone(s);
    if(s.ws.readyState===1)s.ws.send(JSON.stringify({type:'stop'}));else endDictation(s,'Connexion interrompue.');
  };
  s.finish=finish;s.node.port.postMessage('flush');s.flushTimer=setTimeout(finish,700);
}
async function startDictation(owner,{onState,onResult,onPartial,onLevel}){
  if(activeDictation){onState('idle','Une dictée est déjà en cours.');return;}
  if(!navigator.mediaDevices?.getUserMedia||!window.AudioContext||!window.AudioWorkletNode){onState('idle','Microphone indisponible. Utilise HTTPS ou localhost avec un navigateur récent.');return;}
  const s={owner,onState,onResult,onPartial,phase:'starting',flushed:false};activeDictation=s;
  onState('starting','Autorisation du microphone…');
  try{
    // Create/resume in the user gesture, including on mobile browsers.
    try{s.context=new AudioContext({sampleRate:24000});}catch{s.context=new AudioContext();}
    await s.context.resume();
    const config=await transcriptionApi();
    if(activeDictation!==s)return;
    if(config.active==='off'){endDictation(s,'Active un transcripteur dans Paramètres.');openApp('transcription');return;}
    const stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});
    if(activeDictation!==s){stream.getTracks().forEach(t=>t.stop());return;}
    s.stream=stream;
    await s.context.audioWorklet.addModule('/assets/transcription-worklet.js');
    if(activeDictation!==s)return;
    s.node=new AudioWorkletNode(s.context,'powerpilot-capture',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
    s.source=s.context.createMediaStreamSource(stream);
    onState('starting','Connexion au transcripteur…');
    const ws=s.ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/api/transcription/live');
    s.node.port.onmessage=({data})=>{
      if(activeDictation!==s)return;
      if(data==='flushed'){s.finish?.();return;}
      if(s.flushed||ws.readyState!==1)return;
      if(s.phase==='recording'&&onLevel)onLevel(dictationLevel(data));
      if(ws.bufferedAmount>512000){endDictation(s,'Connexion audio trop lente.');return;}
      ws.send(data);
    };
    ws.onmessage=e=>{
      if(activeDictation!==s)return;
      let msg;try{msg=JSON.parse(e.data);}catch{return;}
      if(msg.type==='ready'){
        s.phase='recording';s.mode=msg.mode;s.source.connect(s.node);s.node.connect(s.context.destination);
        s.onState('recording','Écoute en cours…');s.recordTimer=setTimeout(()=>stopDictation(owner),Math.max(1000,(msg.maxSeconds-1)*1000));
      }else if(msg.type==='partial'){s.onPartial?.(msg.text);if(s.phase==='recording'&&s.mode==='segments')s.onState('recording','Écoute en cours…');}
      else if(msg.type==='processing'){s.onState('processing','Transcription…');}
      else if(msg.type==='status'){s.onState(s.phase==='recording'?'recording':'processing',msg.message);}
      else if(msg.type==='final'){endDictation(s,msg.text?'':'Aucune parole reconnue.',msg);}
      else if(msg.type==='error'){endDictation(s,msg.message,msg.incomplete&&msg.text?msg:null);}
      else if(msg.type==='cancelled'){endDictation(s,'Dictée annulée.');}
    };
    ws.onerror=()=>endDictation(s,'Connexion au transcripteur impossible.');
    ws.onclose=()=>endDictation(s,'Connexion au transcripteur fermée.');
    stream.getAudioTracks().forEach(t=>t.addEventListener('ended',()=>endDictation(s,'Microphone déconnecté.')));
  }catch(e){if(activeDictation===s)endDictation(s,e.name==='NotAllowedError'?'Accès au microphone refusé.':e.message||'Microphone indisponible.');}
}
window.addEventListener('pagehide',()=>{if(activeDictation)cancelDictation(activeDictation.owner);});

function updateTranscriptionForm(){
  const provider=$('transcriptionProvider').value,model=$('transcriptionLocalModel').value,c=transcriptionSettings;
  for(const [kind,id] of [['local','transcriptionLocal'],['openai','transcriptionOpenai'],['remote','transcriptionRemote']])$(id).hidden=provider!==kind;
  const installed=!!c?.installed.includes(model),meta=c?.models[model];
  $('transcriptionModelInfo').textContent=meta?(installed?'Modèle téléchargé':'Téléchargement : environ '+meta.download+' Mio')+' · Limite mémoire du conteneur : '+meta.memory+' Mio.':'';
  $('transcriptionPrepare').disabled=installed||!c||c.busy||transcriptionLoading;
  const activeModel=c?.active==='local'&&c.local.model===model;
  $('transcriptionRemove').disabled=!installed||!c||c.busy||transcriptionLoading||activeModel;
  $('transcriptionRemove').title=activeModel?'Désactive Whisper ou enregistre un autre modèle avant de le supprimer.':'Supprimer le modèle téléchargé';
  const localStatus=c?.localStatus;
  $('transcriptionLocalStatus').textContent=c?.active==='local'?(localStatus?.message||''):'Whisper non sélectionné.';
  $('transcriptionLocalStatus').dataset.state=localStatus?.state||'stopped';
  $('transcriptionRemoteModelLabel').hidden=$('transcriptionProtocol').value==='whisper';
  $('transcriptionUrl').placeholder=$('transcriptionProtocol').value==='whisper'?'http://serveur:8080/inference':'https://serveur.example/v1/audio/transcriptions';
  $('transcriptionSave').disabled=!c||transcriptionLoading;
  const testPhase=activeDictation?.owner==='settings-test'?activeDictation.phase:'idle';
  $('transcriptionTest').disabled=['starting','processing'].includes(testPhase)||(!c||c.active==='off'||transcriptionLoading)&&testPhase==='idle';
}
function renderTranscriptionSettings(c){
  transcriptionSettings=c;$('transcriptionProvider').value=c.active;$('transcriptionLanguage').value=c.language;
  $('transcriptionLocalModel').value=c.local.model;$('transcriptionThreads').value=c.local.threads;$('transcriptionMode').value=c.local.mode||'always';
  $('transcriptionOpenaiModel').value=c.openai.model;$('transcriptionOpenaiKey').value='';$('transcriptionOpenaiKey').placeholder=c.openai.hasKey?'Clé enregistrée':'Clé API OpenAI';
  $('transcriptionOpenaiClear').checked=false;$('transcriptionProtocol').value=c.remote.protocol;$('transcriptionUrl').value=c.remote.url;
  $('transcriptionRemoteModel').value=c.remote.model;$('transcriptionRemoteKey').value='';$('transcriptionRemoteKey').placeholder=c.remote.hasKey?'Jeton enregistré':'Facultatif';$('transcriptionRemoteClear').checked=false;
  updateTranscriptionForm();
}
async function loadTranscriptionSettings(){
  if(transcriptionLoading)return;
  try{renderTranscriptionSettings(await transcriptionApi());}catch(e){$('transcriptionStatus').textContent=e.message;}
}
// Refresh runtime state without overwriting unsaved fields.
window.setInterval?.(async()=>{
  if($('settings').hidden||$('transcription').hidden||transcriptionLoading||!transcriptionSettings)return;
  try{
    const state=await transcriptionApi();
    if(transcriptionLoading)return;
    Object.assign(transcriptionSettings,{localStatus:state.localStatus,installed:state.installed,busy:state.busy});
    updateTranscriptionForm();
  }catch{}
},3000);
for(const id of ['transcriptionProvider','transcriptionLocalModel','transcriptionProtocol'])$(id).addEventListener('change',updateTranscriptionForm);
$('transcriptionForm').addEventListener('submit',async e=>{
  e.preventDefault();if(transcriptionLoading)return;
  const body={active:$('transcriptionProvider').value,language:$('transcriptionLanguage').value,
    local:{model:$('transcriptionLocalModel').value,threads:Number($('transcriptionThreads').value),mode:$('transcriptionMode').value},
    openai:{model:$('transcriptionOpenaiModel').value,key:$('transcriptionOpenaiKey').value,clearKey:$('transcriptionOpenaiClear').checked},
    remote:{protocol:$('transcriptionProtocol').value,url:$('transcriptionUrl').value,model:$('transcriptionRemoteModel').value,key:$('transcriptionRemoteKey').value,clearKey:$('transcriptionRemoteClear').checked}};
  transcriptionLoading=true;updateTranscriptionForm();$('transcriptionStatus').textContent='Enregistrement…';
  try{renderTranscriptionSettings(await transcriptionApi('',body));$('transcriptionStatus').textContent='Réglages enregistrés.';}
  catch(e){$('transcriptionStatus').textContent=e.message;}
  finally{transcriptionLoading=false;updateTranscriptionForm();}
});
async function manageTranscriptionModel(action){
  if(transcriptionLoading)return;const model=$('transcriptionLocalModel').value;
  if(action==='remove-model'&&!confirm('Supprimer le modèle '+model+' du serveur ?'))return;
  transcriptionLoading=true;updateTranscriptionForm();$('transcriptionStatus').textContent=action==='prepare'?'Téléchargement… cette opération peut prendre plusieurs minutes.':'Suppression…';
  try{transcriptionSettings=await transcriptionApi('/'+action,{model});$('transcriptionStatus').textContent=action==='prepare'?'Modèle prêt.':'Modèle supprimé.';}
  catch(e){$('transcriptionStatus').textContent=e.message;}
  finally{transcriptionLoading=false;updateTranscriptionForm();}
}
$('transcriptionPrepare').addEventListener('click',()=>manageTranscriptionModel('prepare'));
$('transcriptionRemove').addEventListener('click',()=>manageTranscriptionModel('remove-model'));
const settingsDictationMeter=createDictationMeter($('transcriptionTestMeter'));
$('transcriptionTest').addEventListener('click',()=>{
  if(activeDictation?.owner==='settings-test'){stopDictation('settings-test');return;}
  $('transcriptionTestResult').value='';
  startDictation('settings-test',{
    onLevel:level=>settingsDictationMeter.push(level),
    onState:(state,message)=>{settingsDictationMeter.show(state==='recording');$('transcriptionTest').textContent=state==='recording'?'Terminer':state==='idle'?'Tester le microphone':'Patiente…';$('transcriptionTest').disabled=state==='starting'||state==='processing';$('transcriptionTestCancel').hidden=state==='idle';$('transcriptionTestStatus').textContent=message;},
    onPartial:text=>{const out=$('transcriptionTestResult');out.value=text;out.scrollTop=out.scrollHeight;},
    onResult:result=>{$('transcriptionTestResult').value=result.text;$('transcriptionTestStatus').textContent=result.incomplete?'Transcription interrompue — texte reconnu conservé.':'Audio : '+result.seconds+' s · Attente après arrêt : '+((result.tailMs??result.elapsedMs)/1000).toFixed(1)+' s';loadTranscriptionSettings();}
  });
});
$('transcriptionTestCancel').addEventListener('click',()=>cancelDictation('settings-test'));

function bindChatDictation(chat){
  const r=chat.r,button=r('dictation'),meter=createDictationMeter(r('dictationMeter'));button.innerHTML=transcriptionMicIcon;
  function state(phase,message){
    chat.dictationPhase=phase;button.innerHTML=phase==='recording'?transcriptionStopIcon:transcriptionMicIcon;
    button.title=phase==='recording'?'Terminer la dictée':'Dicter un message';button.setAttribute('aria-label',button.title);
    button.classList.toggle('dictation-recording',phase==='recording');button.setAttribute('aria-pressed',String(phase==='recording'));
    meter.show(phase==='recording');r('dictationStrip').hidden=phase!=='recording'&&!message;
    r('dictationCancel').hidden=phase==='idle';r('dictationStatus').textContent=message;r('dictationStatus').hidden=!message;
    if(phase==='idle'){r('dictationPreview').hidden=true;r('dictationPreview').textContent='';}
    updateChatComposer(chat);
  }
  button.addEventListener('click',()=>{
    if(activeDictation?.owner===chat){stopDictation(chat);return;}
    startDictation(chat,{onState:state,onLevel:level=>meter.push(level),onPartial:text=>{const preview=r('dictationPreview');preview.textContent=text;preview.hidden=!text;preview.scrollTop=preview.scrollHeight;},onResult:result=>{
      if(chat.record.archived||!result.text)return;
      const input=r('prompt'),separator=input.value&&!/\s$/.test(input.value)?' ':'';
      input.value=(input.value+separator+result.text).slice(0,input.maxLength);input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();
    }});
  });
  r('dictationCancel').addEventListener('click',()=>cancelDictation(chat));
}
