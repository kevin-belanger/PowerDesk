let envBusy=false,envCreation=null,envItems=[],envFailures=[],envLoad=0;
const sessions=new Map();
let activeTerminal=null, nextTerminal=0;
const MAX_TERMINALS=10;
const envList=$('envList'), envStatus=$('envStatus');
async function envApi(path,body){
  const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(r.status===401){location.reload();throw Error('Session expirée')}
  const data=await r.json();if(!r.ok)throw Error(data.error||'Erreur du serveur');return data;
}
function el(tag, cls, text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n}
function commandButton(text,fn,primary=false){const b=el('button','button'+(primary?'':' secondary'),text);b.type='button';b.addEventListener('click',fn);return b}
async function loadEnvironments(){
  if(envBusy)return;
  const request=++envLoad;envStatus.textContent='Chargement…';
  try{
    const [local,remote]=await Promise.allSettled([envApi('/api/environments'),envApi('/api/remote-environments')]);
    if(request!==envLoad||envBusy)return;
    const remoteList=remote.status==='fulfilled'&&Array.isArray(remote.value)?remote.value:[];
    envItems=[...remoteList.filter(item=>item.kind==='host'),...(local.status==='fulfilled'&&Array.isArray(local.value)?local.value:[]),...remoteList.filter(item=>item.kind!=='host')];
    if(typeof renderHostCapacity==='function')renderHostCapacity($('envCapacity'));
    envFailures=[local.status==='rejected'?'Docker : '+local.reason.message:'',remote.status==='rejected'?'SSH : '+remote.reason.message:''].filter(Boolean);
    renderEnvironmentList();
  }catch(e){if(request===envLoad)envStatus.textContent=e.message;}
}
function renderEnvironmentList(){
  const query=($('envSearch').value||'').trim().toLocaleLowerCase();
  const list=envItems.filter(item=>[item.name,item.host,item.image,item.username,item.description,...(item.projects||[]).map(p=>p.name),...(item.conversations||[]).map(c=>c.name)].filter(Boolean).join(' ').toLocaleLowerCase().includes(query));
  envList.replaceChildren();
  if(!list.length)envList.append(el('p','empty-env',query?'Aucun résultat.':'Aucun environnement. Utilise « Nouvel environnement » pour commencer.'));
  for(const item of list){
    const row=el('div','env-row'),left=el('div','env-info'),controls=el('div','env-actions');
    const description=item.kind==='host'
      ?(item.state==='unconfigured'?'Serveur PowerPilot AI · À configurer':'Serveur PowerPilot AI · SSH · '+item.username)
      :item.kind==='ssh'?'SSH · '+item.username+'@'+item.host+':'+item.port
      :(typeof resourceSummary==='function'?resourceSummary(item):item.image)+' · '+(item.shared?'/shared':'Sans partage');
    const title=el('strong','',item.name),info=el('small','',description),light=el('i','dot'+(item.state==='running'?' online':''));
    if(item.kind==='host')row.classList.add('host-environment');
    left.append(light,title,info);
    if(typeof resourceLinks==='function')left.append(resourceLinks(item,{links:true}));
    if(item.kind==='host'){
      controls.append(commandButton('Swap',()=>openApp('hostSwap')));
      if(item.state==='unconfigured')controls.append(commandButton('Configurer',()=>configureHostEnvironment(item),true));
      else controls.append(commandButton('Terminal',()=>openTerminal(item),true),commandButton('Réinitialiser',()=>removeRemoteEnvironment(item)));
    }else if(item.kind==='ssh'){
      controls.append(commandButton('Terminal',()=>openTerminal(item),true),commandButton('Partage',()=>openApp('mounts')),commandButton('Retirer',()=>removeRemoteEnvironment(item)));
    }else if(item.state==='running'){
      controls.append(commandButton('Terminal',()=>openTerminal(item),true),commandButton('Arrêter',()=>changeEnvironment(item,'stop')));
    }else{
      controls.append(commandButton('Démarrer',()=>changeEnvironment(item,'start'),true),commandButton('Supprimer',()=>changeEnvironment(item,'delete')));
    }
    controls.append(commandButton('Renommer',()=>renameEnvironment(item)));
    if(typeof editResourceDescription==='function')controls.append(commandButton('Utilité',async()=>{try{if(await editResourceDescription(item))loadEnvironments();}catch(e){envStatus.textContent=e.message;}}));
    if((item.kind==='ssh'||item.kind==='host')&&item.state!=='unconfigured'&&typeof renderHostCapacity==='function')controls.append(commandButton('Ressources',()=>{const existing=row.querySelector('.resource-capacity');if(existing){existing.remove();return;}const box=el('div','resource-capacity');left.append(box);renderHostCapacity(box,item.id);}));

    row.append(left,controls);envList.append(row);
  }
  envStatus.textContent=(query?list.length+' sur '+envItems.length:envItems.length)+' environnement'+(envItems.length!==1?'s':'')+(envFailures.length?' · '+envFailures.join(' · '):'');
}
function beginEnvironmentCreation({origin='environments',onCreated=null,mode='local',host=null,context=''}={}){
  if(envBusy||sshBusy){openApp('environmentCreate');return;}
  envCreation={origin,onCreated};
  if($('envPurpose'))$('envPurpose').value='';
  $('envCreateTitle').textContent=host?'Configurer la machine hôte':'Nouvel environnement';
  $('envCreateContext').textContent=context||'Crée un conteneur Linux ou ajoute une connexion SSH.';
  $('envCreateStatus').textContent='';$('sshRemoteStatus').textContent='';
  if(host){sshHostAddress=host.host;sshHostName=host.name;setSshMode('remote','host');$('sshRemotePort').value=host.port||22;clearFingerprint();}
  else setSshMode(mode,'remote');
  openApp('environmentCreate');
  if(typeof renderHostCapacity==='function')renderHostCapacity($('envCreateCapacity'));
  requestAnimationFrame(()=>$(mode==='remote'||host?'sshRemoteUser':'envName').focus());
}
function cancelEnvironmentCreation(){
  envCreation=null;
  $('sshRemotePassword').value='';
}
async function completeEnvironmentCreation(item){
  const request=envCreation;envCreation=null;
  const purpose=$('envPurpose')?.value.trim();
  closeApp('environmentCreate',{completed:true});
  if(purpose)try{await envApi('/api/agents/resources/'+item.id+'/description',{description:purpose});}catch(e){if(typeof chatError==='function')chatError(Error('Environnement créé, utilité non enregistrée : '+e.message));else envStatus.textContent=e.message;}
  if(!$('environments').hidden)loadEnvironments();
  const origin=request?.origin||'environments';
  openApp(origin);
  if(request?.onCreated)try{await request.onCreated(item);}catch(e){if(typeof chatError==='function')chatError(Error('Environnement créé, association non enregistrée : '+e.message));else envStatus.textContent=e.message;}
}
function lockEnvironments(value){
  envBusy=value;
  if($('envPurpose'))$('envPurpose').disabled=value;
  $('envCreate').querySelectorAll('input,select,button').forEach(b=>b.disabled=value);
  envList.querySelectorAll('button').forEach(b=>b.disabled=value);
  $('envRefresh').disabled=value;
  $('envNew').disabled=value;$('envSearch').disabled=value;
  $('envCreateCancel').disabled=value;
}
async function renameEnvironment(item){
  if(envBusy)return;
  const input=prompt('Nouveau nom de l’environnement',item.name);
  if(input===null||input.trim()===item.name)return;
  const name=input.trim();
  if(!name||name.length>48){envStatus.textContent='Nom invalide (1 à 48 caractères).';return;}
  lockEnvironments(true);envStatus.textContent='Renommage…';
  try{
    const base=item.kind==='host'||item.kind==='ssh'?'/api/remote-environments':'/api/environments';
    const result=await envApi(base+'/'+item.id+'/rename',{name});
    item.name=result.name;
    if(item.kind==='host'){sshHostName=result.name;if(sshTarget==='host')$('sshRemoteName').value=result.name;}
    for(const session of sessions.values())if(session.item.id===item.id)session.item.name=result.name;
    if(sessions.size)renderTerminals();
    lockEnvironments(false);await loadEnvironments();
  }catch(e){envStatus.textContent=e.message;}finally{lockEnvironments(false);}
}
async function changeEnvironment(item,action){
  if(envBusy)return;
  if(action==='delete'&&!confirm('Supprimer définitivement « '+item.name+' » et tous ses fichiers locaux ? Les associations aux projets et conversations seront retirées. Le dossier partagé sera conservé.'))return;
  lockEnvironments(true);envStatus.textContent='Opération en cours…';
  try{
    await envApi('/api/environments/'+item.id+'/'+action,{});
    if(action!=='start')for(const session of [...sessions.values()])if(session.item.id===item.id)closeSession(session.id);
    lockEnvironments(false);await loadEnvironments();
  }catch(e){envStatus.textContent=e.message;}finally{lockEnvironments(false);}
}
$('envRefresh').addEventListener('click',loadEnvironments);
$('envSearch').addEventListener('input',renderEnvironmentList);
$('envNew').addEventListener('click',()=>beginEnvironmentCreation());
$('envCreateCancel').addEventListener('click',()=>closeApp('environmentCreate'));
$('envCreate').addEventListener('submit',async e=>{
  e.preventDefault();if(envBusy)return;
  const body={name:$('envName').value,image:$('envImage').value,memory:Number($('envMemory').value),cpus:Number($('envCpus').value)};
  lockEnvironments(true);$('envCreateStatus').textContent='Création… Le premier téléchargement peut prendre quelques minutes.';
  try{
    const item=await envApi('/api/environments',body);$('envName').value='';$('envCreateStatus').textContent='';
    lockEnvironments(false);await completeEnvironmentCreation(item);
  }catch(e){$('envCreateStatus').textContent=e.message;}finally{lockEnvironments(false);}
});
function currentSession(){return sessions.get(activeTerminal)}
function renderTerminals(){
  const tabs=$('terminalTabs'), selected=currentSession();
  tabs.replaceChildren();
  for(const session of sessions.values()){
    const tab=el('div','terminal-tab'+(session===selected?' selected':''));
    const switcher=el('button','terminal-tab-label');
    switcher.type='button';switcher.setAttribute('role','tab');
    switcher.setAttribute('aria-selected',String(session===selected));
    switcher.setAttribute('aria-controls',session.pane.id);
    switcher.title=session.item.name+' · Terminal '+session.number;
    switcher.append(el('i','dot'+(session.connected?' online':'')),el('span','',session.item.name+' · '+session.number));
    switcher.addEventListener('click',()=>activateSession(session.id));
    const close=el('button','terminal-tab-close','×');
    close.type='button';close.title='Fermer ce terminal';close.setAttribute('aria-label','Fermer '+session.item.name+' · '+session.number);
    close.addEventListener('click',()=>closeSession(session.id));
    tab.append(switcher,close);tabs.append(tab);
  }
  $('terminalName').textContent=selected?' · '+selected.item.name:'';
  $('terminalStatus').textContent=selected?.status||'Aucun terminal connecté';
  $('terminalEmpty').hidden=!!selected;
  $('terminalNew').disabled=sessions.size>=MAX_TERMINALS;
  $('terminalCopy').disabled=!selected;$('terminalPaste').disabled=!selected?.connected;
  $('terminalNew').title=selected?'Nouveau terminal dans '+selected.item.name:'Choisir un environnement';
  for(const session of sessions.values())session.pane.hidden=session!==selected;
  tabs.querySelector('.selected')?.scrollIntoView({block:'nearest',inline:'nearest'});
}
function setSessionStatus(session,status,connected=false){
  if(!sessions.has(session.id))return;
  session.status=status;session.connected=connected;
  renderTerminals();
}
function activateSession(id,focusTerminal=true){
  if(!sessions.has(id))return;
  activeTerminal=id;renderTerminals();
  requestAnimationFrame(()=>{
    if(activeTerminal!==id||$('terminal').hidden)return;
    resizeTerminal();
    if(focusTerminal&&active==='terminal')currentSession()?.term.focus();
  });
}
function closeSession(id){
  const session=sessions.get(id);
  if(!session)return;
  const ids=[...sessions.keys()],index=ids.indexOf(id);
  sessions.delete(id);
  session.ws.close();session.term.dispose();session.pane.remove();
  if(activeTerminal===id){
    activeTerminal=null;
    const next=ids[index+1]||ids[index-1];
    if(next){activateSession(next);return;}
  }
  renderTerminals();
}
function closeTerminal(){
  for(const id of [...sessions.keys()])closeSession(id);
}
function resizeTerminal(){
  const session=currentSession();
  if(!session||$('terminal').hidden||session.pane.hidden)return;
  try{
    session.fit.fit();
    if(session.ws.readyState===WebSocket.OPEN)session.ws.send(JSON.stringify({type:'resize',rows:session.term.rows,cols:session.term.cols}));
  }catch{}
}
function clipboardFallback(text,term){
  const field=document.createElement('textarea');
  field.value=text;field.setAttribute('readonly','');
  Object.assign(field.style,{position:'fixed',left:'-9999px',top:'0'});
  document.body.append(field);field.select();
  try{return document.execCommand('copy');}finally{field.remove();term.focus();}
}
async function copyTerminalSelection(term,clear=false){
  if(!term?.hasSelection()){$('terminalClipboard').textContent='Sélectionne du texte à copier.';return false;}
  const text=term.getSelection();
  try{
    if(navigator.clipboard?.writeText){try{await navigator.clipboard.writeText(text);}catch{if(!clipboardFallback(text,term))throw Error('copie refusée');}}
    else if(!clipboardFallback(text,term))throw Error('copie refusée');
    if(clear&&term.getSelection()===text)term.clearSelection();
    $('terminalClipboard').textContent='Sélection copiée.';
    return true;
  }catch{$('terminalClipboard').textContent='Copie refusée. Utilise le menu contextuel du navigateur.';return false;}
}
async function pasteTerminal(){
  const session=currentSession();if(!session?.connected)return;
  try{const text=await navigator.clipboard.readText();session.term.paste(text);session.term.focus();$('terminalClipboard').textContent='Texte collé.';}
  catch{$('terminalClipboard').textContent='Utilise Ctrl+V ou le menu contextuel pour coller.';session.term.focus();}
}
const enterCopied=new WeakSet();
function terminalKeys(term,event){
  const key=event.key.toLowerCase();
  if(key==='enter'&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.shiftKey){
    if(event.type==='keyup'&&enterCopied.has(term)){enterCopied.delete(term);return false;}
    if(event.type!=='keydown'&&enterCopied.has(term))return false;
    if(event.type==='keydown'&&event.repeat&&enterCopied.has(term)){event.preventDefault();return false;}
    if(term.hasSelection()){
      if(event.type==='keydown'){event.preventDefault();enterCopied.add(term);copyTerminalSelection(term,true);}
      return false;
    }
  }
  if(!(event.ctrlKey||event.metaKey)||event.altKey)return true;
  // Laisser le navigateur produire l'événement paste natif, traité par xterm.
  if(key==='v')return false;
  if(key==='c'&&(event.shiftKey||term.hasSelection()||event.metaKey)){
    if(event.type==='keydown'){
      event.preventDefault();
      if(term.hasSelection())copyTerminalSelection(term);
    }
    return false;
  }
  // Sans sélection, Ctrl+C conserve son rôle d'interruption du shell.
  return true;
}
function openTerminal(item,initialCommand){
  if(sessions.size>=MAX_TERMINALS){openApp('terminal');$('terminalStatus').textContent='Maximum de 10 terminaux. Ferme un onglet pour en ouvrir un autre.';return;}
  const number=++nextTerminal,id='terminal-session-'+number;
  const pane=el('div','terminal-pane');pane.id=id;pane.setAttribute('role','tabpanel');
  $('terminalSurface').append(pane);
  const term=new Terminal({cursorBlink:true,fontSize:14,fontFamily:'ui-monospace, SFMono-Regular, Consolas, monospace',theme:{background:'#0d1723',foreground:'#e6edf5'},scrollback:3000});
  const fit=new FitAddon.FitAddon();term.loadAddon(fit);
  const ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/api/terminal/'+item.id);
  ws.binaryType='arraybuffer';
  const session={id,number,item,pane,term,fit,ws,status:'Connexion à '+item.name+'…',connected:false};
  sessions.set(id,session);
  activeTerminal=id;openApp('terminal');renderTerminals();
  term.open(pane);term.attachCustomKeyEventHandler(event=>terminalKeys(term,event));
  activateSession(id);
  term.onData(data=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'input',data}));});
  ws.addEventListener('message',e=>{
    if(!sessions.has(id))return;
    if(typeof e.data!=='string'){term.write(new Uint8Array(e.data));return;}
    const msg=JSON.parse(e.data);
    if(msg.type==='ready'){
      setSessionStatus(session,'Connecté · '+(msg.username||item.username||'root'),true);
      if(initialCommand){ws.send(JSON.stringify({type:'input',data:initialCommand+'\r'}));initialCommand=null;}
      if(activeTerminal===id&&!$('terminal').hidden){resizeTerminal();if(active==='terminal')term.focus();}
    }
    if(msg.type==='error'){session.error=msg.message;setSessionStatus(session,msg.message);term.writeln('\r\n'+msg.message);}
  });
  ws.addEventListener('error',()=>setSessionStatus(session,'Connexion impossible'));
  ws.addEventListener('close',()=>{
    if(!sessions.has(id))return;
    setSessionStatus(session,session.error||'Déconnecté · Ouvre un nouveau terminal pour te reconnecter');
    term.writeln('\r\n[Terminal déconnecté]');
  });
}
function newTerminal(){
  const selected=currentSession();
  if(selected)openTerminal(selected.item);
  else openApp('environments');
}
$('terminalNew').addEventListener('click',newTerminal);
$('terminalChooseEnvironment').addEventListener('click',()=>openApp('environments'));
$('terminalOther').addEventListener('click',()=>openApp('environments'));
$('terminalCopy').addEventListener('pointerdown',e=>e.preventDefault());
$('terminalCopy').addEventListener('click',()=>copyTerminalSelection(currentSession()?.term));
$('terminalPaste').addEventListener('click',pasteTerminal);
const terminalObserver=new ResizeObserver(resizeTerminal);
terminalObserver.observe($('terminalSurface'));
renderTerminals();
$('logout').addEventListener('click',async()=>{if(noteDirty&&!confirm('Quitter sans enregistrer la note ?'))return;try{await envApi('/api/logout',{});location.replace('/')}catch(e){alert(e.message)}});
window.addEventListener('beforeunload',()=>{for(const session of sessions.values())session.ws.close();});
