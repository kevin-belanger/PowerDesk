let envBusy=false, term, fit, socket, observer, terminalId=null;
const envList=$('envList'), envStatus=$('envStatus');
async function envApi(path,body){
  const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(r.status===401){location.reload();throw Error('Session expirée')}
  const data=await r.json();if(!r.ok)throw Error(data.error||'Erreur Docker');return data;
}
function el(tag, cls, text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n}
function commandButton(text,fn,primary=false){const b=el('button','button'+(primary?'':' secondary'),text);b.type='button';b.addEventListener('click',fn);return b}
async function loadEnvironments(){
  if(envBusy)return;
  envStatus.textContent='Chargement…';
  try{
    const list=await envApi('/api/environments');
    envList.replaceChildren();
    if(!list.length)envList.append(el('p','empty-env','Aucun environnement. Crée le premier ci-dessous.'));
    for(const item of list){
      const row=el('div','env-row'), left=el('div','env-info'), controls=el('div','env-actions');
      const title=el('strong','',item.name), info=el('small','',item.image+' · '+(item.state==='running'?'En marche':item.state==='exited'?'Arrêté':item.state)), light=el('i','dot'+(item.state==='running'?' online':''));
      left.append(light,title,info);
      if(item.state==='running'){
        controls.append(commandButton('Terminal',()=>openTerminal(item),true),commandButton('Arrêter',()=>changeEnvironment(item,'stop')));
      }else{
        controls.append(commandButton('Démarrer',()=>changeEnvironment(item,'start'),true),commandButton('Supprimer',()=>changeEnvironment(item,'delete')));
      }
      row.append(left,controls);envList.append(row);
    }
    envStatus.textContent=list.length+' environnement'+(list.length!==1?'s':'');
  }catch(e){envStatus.textContent='Docker : '+e.message;}
}
function lockEnvironments(value){
  envBusy=value;
  $('envCreate').querySelectorAll('input,select,button').forEach(b=>b.disabled=value);
  envList.querySelectorAll('button').forEach(b=>b.disabled=value);
  $('envRefresh').disabled=value;
}
async function changeEnvironment(item,action){
  if(envBusy)return;
  if(action==='delete'&&!confirm('Supprimer définitivement « '+item.name+' » et tous ses fichiers ?'))return;
  lockEnvironments(true);envStatus.textContent='Opération en cours…';
  try{
    await envApi('/api/environments/'+item.id+'/'+action,{});
    if(terminalId===item.id&&action!=='start')closeTerminal();
    lockEnvironments(false);await loadEnvironments();
  }catch(e){envStatus.textContent=e.message;}finally{lockEnvironments(false);}
}
$('envRefresh').addEventListener('click',loadEnvironments);
$('envCreate').addEventListener('submit',async e=>{
  e.preventDefault();if(envBusy)return;
  const body={name:$('envName').value,image:$('envImage').value,memory:Number($('envMemory').value),cpus:Number($('envCpus').value)};
  lockEnvironments(true);envStatus.textContent='Création… Le premier téléchargement peut prendre quelques minutes.';
  try{await envApi('/api/environments',body);$('envName').value='';lockEnvironments(false);await loadEnvironments();}
  catch(e){envStatus.textContent=e.message;}finally{lockEnvironments(false);}
});
function closeTerminal(){
  terminalId=null;
  observer?.disconnect();observer=null;
  const prev=socket;socket=null;prev?.close();
  term?.dispose();term=null;fit=null;
  $('terminalSurface').replaceChildren();
  $('terminalStatus').textContent='Aucun terminal connecté';
}
function resizeTerminal(){
  if(!term||$('terminal').hidden)return;
  try{fit.fit();if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'resize',rows:term.rows,cols:term.cols}));}catch{}
}
function openTerminal(item){
  if(terminalId===item.id&&socket?.readyState===WebSocket.OPEN){openApp('terminal');resizeTerminal();term.focus();return;}
  if(socket?.readyState===WebSocket.OPEN&&!confirm('Fermer le terminal actuel pour en ouvrir un autre ?'))return;
  closeTerminal();
  terminalId=item.id;$('terminalName').textContent=item.name;openApp('terminal');
  $('terminalStatus').textContent='Connexion à '+item.name+'…';
  term=new Terminal({cursorBlink:true,fontSize:14,fontFamily:'ui-monospace, SFMono-Regular, Consolas, monospace',theme:{background:'#0d1723',foreground:'#e6edf5'},scrollback:3000});
  fit=new FitAddon.FitAddon();term.loadAddon(fit);term.open($('terminalSurface'));resizeTerminal();
  const ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/api/terminal/'+item.id);
  socket=ws;ws.binaryType='arraybuffer';
  observer=new ResizeObserver(resizeTerminal);observer.observe($('terminalSurface'));
  term.onData(data=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'input',data}));});
  ws.addEventListener('message',e=>{
    if(socket!==ws||!term)return;
    if(typeof e.data!=='string'){term.write(new Uint8Array(e.data));return;}
    const msg=JSON.parse(e.data);
    if(msg.type==='ready'){$('terminalStatus').textContent='Connecté · root';resizeTerminal();term.focus();}
    if(msg.type==='error'){$('terminalStatus').textContent=msg.message;term.writeln('\r\n'+msg.message);}
  });
  ws.addEventListener('error',()=>{if(socket===ws)$('terminalStatus').textContent='Connexion impossible';});
  ws.addEventListener('close',()=>{if(socket===ws){$('terminalStatus').textContent='Déconnecté · Rouvre le terminal depuis Environnements';term?.writeln('\r\n[Terminal déconnecté]');}});
}
$('logout').addEventListener('click',async()=>{if(noteDirty&&!confirm('Quitter sans enregistrer la note ?'))return;try{await envApi('/api/logout',{});location.replace('/')}catch(e){alert(e.message)}});
window.addEventListener('beforeunload',()=>socket?.close());
