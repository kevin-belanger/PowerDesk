let sshKeys=[],sshMode='local',sshTarget='remote',sshHostAddress='host.docker.internal',sshHostName='Machine hôte',sshFingerprint=null,sshBusy=false,keyBusy=false,exportId=null;
function sshStatus(id,text,kind=''){$(id).textContent=text;$(id).className='ssh-status'+(kind?' '+kind:'')}
function setSshMode(mode,target='remote'){
  if(sshBusy||envBusy)return;
  if(mode==='keys'){openApp('sshKeys');return;}
  if(mode==='share'){openApp('mounts');return;}
  if(mode==='remote'&&target!==sshTarget){
    sshTarget=target;$('sshRemoteForm').reset();clearFingerprint();updateRemoteAuth();
  }
  if(mode==='remote')applyRemoteTarget();
  sshMode=mode;
  $('envPanelLocal').hidden=mode!=='local';$('envPanelRemote').hidden=mode!=='remote';
  document.querySelectorAll('[data-env-mode]').forEach(b=>{const on=b.dataset.envMode===mode;b.classList.toggle('selected',on);b.setAttribute('aria-pressed',String(on))});
  if(mode==='remote'){
    $('envCreateTitle').textContent=target==='host'?'Configurer la machine hôte':'Nouvel environnement';
    loadSshKeys();
  }else $('envCreateTitle').textContent='Nouvel environnement';
}
document.querySelectorAll('[data-env-mode]').forEach(b=>b.addEventListener('click',()=>setSshMode(b.dataset.envMode)));
$('sshGoKeys').addEventListener('click',()=>openApp('sshKeys'));
$('sshKeyRefresh').addEventListener('click',loadSshKeys);
$('sshNewKey').addEventListener('click',()=>{
  const panel=$('sshKeyCreatePanel');panel.hidden=!panel.hidden;$('sshNewKey').textContent=panel.hidden?'+ Ajouter une clé':'Masquer le formulaire';
  if(!panel.hidden){panel.scrollIntoView({block:'nearest'});$('sshKeyName').focus();}
});
function filename(name,suffix){return (name.replace(/[^a-zA-Z0-9_-]+/g,'-').replace(/^-+|-+$/g,'')||'powerpilot-ssh')+suffix}
function downloadKey(name,content){
  const url=URL.createObjectURL(new Blob([content],{type:'application/octet-stream'}));
  const a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function renderSshKeys(){
  const select=$('sshRemoteKey'),prev=select.value;
  select.replaceChildren(new Option('Choisir une clé SSH',''));
  for(const key of sshKeys)select.append(new Option(key.name+' · '+key.algorithm,key.id));
  if(sshKeys.some(k=>k.id===prev))select.value=prev;
  const list=$('sshKeyList');list.replaceChildren();
  if(!sshKeys.length)list.append(el('p','empty-env','Aucune clé SSH. Génère ou importe une première clé.'));
  for(const key of sshKeys){
    const card=el('div','ssh-key-card');
    card.append(el('strong','',key.name),el('small','key-fingerprint',key.algorithm+' · '+key.fingerprint));
    const actions=el('div','ssh-actions');
    actions.append(commandButton('Copier la clé publique',async()=>{
      try{await navigator.clipboard.writeText(key.publicKey+'\n');sshStatus('sshKeyStatus','Clé publique copiée.','success');}
      catch{window.prompt('Copie la clé publique :',key.publicKey);}
    }),commandButton('Exporter .pub',()=>downloadKey(filename(key.name,'.pub'),key.publicKey+'\n')),
    commandButton('Exporter la clé privée',()=>beginKeyExport(key)),commandButton('Renommer',()=>renameSshKey(key)),commandButton('Supprimer',()=>deleteSshKey(key)));
    card.append(actions);list.append(card);
  }
  updateRemoteSubmit();
}
async function loadSshKeys(){
  try{sshKeys=await envApi('/api/ssh-keys');renderSshKeys();}
  catch(e){sshStatus('sshKeyStatus',e.message,'error');sshStatus('sshRemoteStatus',e.message,'error');}
}
function applyRemoteTarget(){
  const host=sshTarget==='host';
  $('sshRemoteTitle').textContent=host?'Configurer la machine hôte':'Nouvelle connexion SSH';
  $('sshHostHelp').hidden=!host;
  $('sshRemoteName').readOnly=host;$('sshRemoteHost').readOnly=host;
  if(host){$('sshRemoteName').value=sshHostName;$('sshRemoteHost').value=sshHostAddress;}
  $('sshRemoteHelp').textContent=host
    ?'Le service SSH de l’hôte doit être accessible depuis le conteneur PowerPilot AI. Utilise ton compte SSH habituel ou une clé autorisée.'
    :'La machine doit être accessible depuis le serveur PowerPilot AI. Aucun logiciel supplémentaire n’est installé sur la machine distante.';
}
function configureHostEnvironment(item){
  if(sshBusy)return;
  beginEnvironmentCreation({mode:'remote',host:item,origin:'environments',context:'Connecte un compte SSH existant du serveur PowerPilot AI.'});
}
function remoteAddress(){return {target:sshTarget,host:$('sshRemoteHost').value.trim(),port:Number($('sshRemotePort').value)}}
function clearFingerprint(){
  sshFingerprint=null;$('sshFingerprintSection').hidden=true;$('sshTrust').checked=false;updateRemoteSubmit();
}
function updateRemoteSubmit(){
  const keyAuth=$('sshRemoteAuth').value==='key';
  $('sshRemoteSubmit').disabled=sshBusy||!sshFingerprint||!$('sshTrust').checked||(keyAuth&&!$('sshRemoteKey').value);
  $('sshProbe').disabled=sshBusy;
}
function updateRemoteAuth(){
  const key=$('sshRemoteAuth').value==='key';
  $('sshRemoteKeyField').hidden=!key;$('sshKeyHelp').hidden=!key;$('sshRemotePasswordField').hidden=key;
  $('sshRemoteKey').required=key;$('sshRemotePassword').required=!key;
  if(key)$('sshRemotePassword').value='';
  updateRemoteSubmit();
}
$('sshRemoteAuth').addEventListener('change',updateRemoteAuth);
$('sshRemoteKey').addEventListener('change',updateRemoteSubmit);
$('sshTrust').addEventListener('change',updateRemoteSubmit);
$('sshRemoteHost').addEventListener('input',clearFingerprint);
$('sshRemotePort').addEventListener('input',clearFingerprint);
function lockRemote(value){
  sshBusy=value;$('sshRemoteForm').querySelectorAll('input,select').forEach(e=>e.disabled=value);
  updateRemoteSubmit();
}
$('sshProbe').addEventListener('click',async()=>{
  if(sshBusy)return;
  if(!$('sshRemoteHost').reportValidity()||!$('sshRemotePort').reportValidity())return;
  clearFingerprint();lockRemote(true);sshStatus('sshRemoteStatus','Lecture de la clé du serveur…');
  try{
    const result=await envApi('/api/remote-environments/probe',remoteAddress());
    sshFingerprint=result.fingerprint;$('sshFingerprint').textContent=result.fingerprint;$('sshFingerprintAlgorithm').textContent=result.algorithm;
    $('sshFingerprintSection').hidden=false;sshStatus('sshRemoteStatus','Compare l’empreinte avec celle du serveur avant de continuer.');
  }catch(e){sshStatus('sshRemoteStatus',e.message,'error');}
  finally{lockRemote(false);}
});
$('sshRemoteForm').addEventListener('submit',async event=>{
  event.preventDefault();if(sshBusy||!sshFingerprint||!$('sshTrust').checked)return;
  const auth=$('sshRemoteAuth').value;
  const body={...remoteAddress(),name:$('sshRemoteName').value,username:$('sshRemoteUser').value,auth,fingerprint:sshFingerprint,confirmFingerprint:true,
    ...(auth==='key'?{keyId:$('sshRemoteKey').value}:{password:$('sshRemotePassword').value})};
  lockRemote(true);sshStatus('sshRemoteStatus','Test de la connexion SSH…');
  try{
    const item=await envApi('/api/remote-environments',body);
    $('sshRemoteForm').reset();$('sshRemotePassword').value='';clearFingerprint();updateRemoteAuth();applyRemoteTarget();
    sshStatus('sshRemoteStatus','Connexion SSH testée et enregistrée.','success');
    lockRemote(false);await completeEnvironmentCreation(item);
  }catch(e){sshStatus('sshRemoteStatus',e.message,'error');}
  finally{lockRemote(false);}
});
async function removeRemoteEnvironment(item){
  const message=item.kind==='host'?'Réinitialiser la connexion à la machine hôte ? Le serveur ne sera ni arrêté ni modifié.':'Retirer « '+item.name+' » de PowerPilot AI ? Les fichiers et la machine distante ne seront pas supprimés.';
  if(envBusy||!confirm(message))return;
  lockEnvironments(true);
  try{
    await envApi('/api/remote-environments/'+item.id+'/delete',{});
    for(const session of [...sessions.values()])if(session.item.id===item.id)closeSession(session.id);
    lockEnvironments(false);await loadEnvironments();
  }catch(e){envStatus.textContent=e.message;}finally{lockEnvironments(false);}
}
function updateKeyMode(){
  const importing=$('sshKeyMode').value==='import';
  for(const id of ['sshKeyFileField','sshKeyTextField','sshKeyPassField'])$(id).hidden=!importing;
  $('sshKeyText').required=importing;$('sshKeySubmit').textContent=importing?'Importer la clé':'Générer la clé';
  if(!importing){$('sshKeyText').value='';$('sshKeyFile').value='';$('sshKeyPass').value='';}
}
$('sshKeyMode').addEventListener('change',updateKeyMode);
$('sshKeyFile').addEventListener('change',async()=>{
  const f=$('sshKeyFile').files[0];if(!f)return;
  if(f.size>64000){sshStatus('sshKeyStatus','Fichier trop volumineux (maximum 64 Ko).','error');$('sshKeyFile').value='';return;}
  try{$('sshKeyText').value=await f.text();}catch{sshStatus('sshKeyStatus','Impossible de lire le fichier.','error');}
});
function lockKeys(value){keyBusy=value;$('sshKeyForm').querySelectorAll('input,select,textarea,button').forEach(e=>e.disabled=value);$('sshExportSubmit').disabled=value;}
$('sshKeyForm').addEventListener('submit',async event=>{
  event.preventDefault();if(keyBusy)return;
  const mode=$('sshKeyMode').value,body={name:$('sshKeyName').value,mode,...(mode==='import'?{privateKey:$('sshKeyText').value,passphrase:$('sshKeyPass').value}:{})};
  lockKeys(true);sshStatus('sshKeyStatus','Enregistrement de la clé…');
  try{
    const key=await envApi('/api/ssh-keys',body);$('sshKeyForm').reset();updateKeyMode();await loadSshKeys();
    $('sshKeyCreatePanel').hidden=true;$('sshNewKey').textContent='+ Ajouter une clé';
    if(!$('environmentCreate').hidden&&sshMode==='remote'&&!$('sshRemoteKey').value){$('sshRemoteKey').value=key.id;updateRemoteSubmit();}
    sshStatus('sshKeyStatus','Clé disponible dans le trousseau.','success');
  }
  catch(e){sshStatus('sshKeyStatus',e.message,'error');}
  finally{lockKeys(false);}
});
async function renameSshKey(key){
  if(keyBusy)return;const name=window.prompt('Nouveau nom de la clé SSH',key.name);if(name===null||name.trim()===key.name)return;
  lockKeys(true);try{await envApi('/api/ssh-keys/'+key.id+'/rename',{name});await loadSshKeys();sshStatus('sshKeyStatus','Clé renommée.','success');}
  catch(e){sshStatus('sshKeyStatus',e.message,'error');}finally{lockKeys(false);}
}
async function deleteSshKey(key){
  if(keyBusy||!confirm('Supprimer cette clé du trousseau ? Les clés autorisées sur les serveurs distants ne seront pas modifiées.'))return;
  lockKeys(true);
  try{await envApi('/api/ssh-keys/'+key.id+'/delete',{});if(exportId===key.id)cancelKeyExport();await loadSshKeys();sshStatus('sshKeyStatus','Clé supprimée.','success');}
  catch(e){sshStatus('sshKeyStatus',e.message,'error');}
  finally{lockKeys(false);}
}
function beginKeyExport(key){
  if(keyBusy)return;
  exportId=key.id;$('sshExportName').textContent=key.name;$('sshExportPassword').value='';$('sshExportForm').hidden=false;
  $('sshExportForm').scrollIntoView({block:'nearest'});$('sshExportPassword').focus();
}
function cancelKeyExport(){exportId=null;$('sshExportPassword').value='';$('sshExportForm').hidden=true;}
$('sshExportCancel').addEventListener('click',cancelKeyExport);
$('sshExportForm').addEventListener('submit',async event=>{
  event.preventDefault();if(!exportId||keyBusy)return;
  const id=exportId,password=$('sshExportPassword').value;
  $('sshExportPassword').value='';lockKeys(true);
  try{const result=await envApi('/api/ssh-keys/'+id+'/export',{password});downloadKey(filename(result.name,'.key'),result.privateKey);cancelKeyExport();sshStatus('sshKeyStatus','Clé privée exportée.','success');}
  catch(e){sshStatus('sshKeyStatus',e.message,'error');}
  finally{lockKeys(false);}
});
updateRemoteAuth();updateKeyMode();
