function tick(){const now=new Date();$('clock').textContent=now.toLocaleTimeString('fr-CA',{hour:'2-digit',minute:'2-digit'});const day=document.createElement('span');day.textContent=now.toLocaleDateString('fr-CA',{day:'numeric',month:'short'});$('clock').append(day)}tick();setInterval(tick,1000);
const duration=s=>{if(s<60)return s+' s'; if(s<3600)return Math.floor(s/60)+' min';return Math.floor(s/3600)+' h '+Math.floor((s%3600)/60)+' min'};
async function refresh(){
 try{const r=await fetch('/api/system');if(r.status===401){location.reload();return}if(!r.ok)throw Error();const d=await r.json();
 $('version').textContent=d.version;$('desktopVersion').textContent='v'+d.version;$('aboutVersion').textContent='v'+d.version;$('uptime').textContent=duration(d.uptime);$('memory').textContent=d.memoryMiB+' Mio';$('runtime').textContent='Node.js '+d.runtime;$('platform').textContent=d.platform+' / '+d.arch;$('host').textContent=d.host;$('hostName').textContent='· '+d.host;$('started').textContent=new Date(d.startedAt).toLocaleString('fr-CA');$('connectionText').textContent='En ligne';$('connectionDot').classList.add('online');$('statusPill').innerHTML='<i class="dot online"></i> Opérationnel';$('lastSync').textContent='Actualisé à '+new Date().toLocaleTimeString('fr-CA');
 }catch{$('connectionText').textContent='Hors ligne';$('connectionDot').classList.remove('online');$('statusPill').textContent='Indisponible';$('lastSync').textContent='Impossible de joindre le serveur'}
}
$('refresh').addEventListener('click',refresh);refresh();setInterval(refresh,5000);
async function loadNote(){try{const r=await fetch('/api/note');if(!r.ok)throw Error();const d=await r.json();if(!noteDirty)$('noteBody').value=d.text;noteLoaded=true;$('saveNote').disabled=false;$('noteStatus').textContent=d.savedAt?'Enregistrée le '+new Date(d.savedAt).toLocaleString('fr-CA'):'Aucune note enregistrée'}catch{$('noteStatus').textContent='Chargement impossible — rouvrir le bloc-notes'}}
$('noteBody').addEventListener('input',()=>{noteDirty=true;$('noteStatus').textContent='Modifications non enregistrées'});
$('saveNote').addEventListener('click',async()=>{const value=$('noteBody').value;$('saveNote').disabled=true;$('noteStatus').textContent='Enregistrement…';try{const r=await fetch('/api/note',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:value})});if(!r.ok)throw Error();const d=await r.json();noteDirty=$('noteBody').value!==value;$('noteStatus').textContent=noteDirty?'Modifications non enregistrées':'Enregistrée à '+new Date(d.savedAt).toLocaleTimeString('fr-CA')}catch{$('noteStatus').textContent='Erreur d’enregistrement'}finally{$('saveNote').disabled=false}});
let updateInfo=null,updatePending=false,initialVersion=null,updateChanged=false,updateSession=null,updateFetching=false;
const labels={offline:'Hors ligne',checking:'Vérification',current:'À jour',available:'Disponible',applying:'Installation',rollback:'Restauration',manual:'Intervention requise',error:'Erreur'};
const updateText={offline:'Le service de mise à jour est indisponible.',checking:'Recherche de nouvelles versions…',current:'PowerPilot AI est à jour.',available:'Une nouvelle version est disponible.',applying:'Installation de la nouvelle version…',rollback:'Restauration de la version précédente…',manual:'Une intervention est nécessaire.',error:'La mise à jour a échoué.'};
const updateProblems=new Set(['offline','manual','error']);
function showUpdateOverlay(message,{detail='',finished=false,failed=false}={}){
  const overlay=$('updateOverlay');if(!overlay.open)overlay.showModal();
  $('updateOverlayTitle').textContent=failed?'Mise à jour non terminée':'Mise à jour de PowerPilot AI';
  $('updateOverlayVersion').textContent=updateSession?.target?'Version '+updateSession.target:'';
  $('updateOverlayMessage').textContent=message;
  $('updateSpinner').hidden=finished;
  $('updateOverlayClose').hidden=!finished;
  $('updateOverlayTechnical').hidden=!detail;
  $('updateOverlayDetail').textContent=detail;
}
function closeUpdateOverlay(){if($('updateOverlay').open)$('updateOverlay').close();updateSession=null;}
$('updateOverlayClose').addEventListener('click',closeUpdateOverlay);
$('updateOverlay').addEventListener('cancel',e=>{e.preventDefault();if(!$('updateOverlayClose').hidden)closeUpdateOverlay();});
function startUpdateOverlay(d,local=false){
  updateSession={version:d.version,target:d.availableVersion,commit:d.latest,started:Date.now(),accepted:!local,observed:!local,lastOnline:Date.now(),finished:false};
  showUpdateOverlay('Préparation de l’installation…');
}
function chatDraftsPending(){return (typeof activeDictation!=='undefined'&&!!activeDictation)||typeof chatWindows!=='undefined'&&[...chatWindows.values()].some(c=>c.attachments?.length||c.sending);}
function updateOverlayState(d){
  if(['applying','rollback'].includes(d.state)&&(!updateSession||updateSession.finished))startUpdateOverlay(d);
  const session=updateSession;if(!session||session.finished)return;
  session.lastOnline=Date.now();
  if(!session.accepted)return;
  if(d.pending||['checking','applying','rollback'].includes(d.state)){
    session.observed=true;showUpdateOverlay(d.state==='rollback'?updateText.rollback:d.state==='checking'?'Vérification de la version…':'Installation de la nouvelle version…');return;
  }
  if(d.state==='offline'){
    showUpdateOverlay('En attente du service de mise à jour…',{detail:Date.now()-session.started>120000?d.message:'',finished:Date.now()-session.started>120000});return;
  }
  if(d.state==='current'&&(!session.commit||d.current===session.commit||d.version===session.target&&d.version!==session.version)){
    session.finished=true;
    if(d.version!==initialVersion){updateChanged=true;}
    // Recharger les assets après redémarrage. Ne pas perdre une pièce jointe locale
    // ni une note que l’utilisateur aurait préparée pendant une mise à jour externe.
    if(updateChanged&&!noteDirty&&!chatDraftsPending()){
      showUpdateOverlay('Mise à jour terminée. Rechargement…');
      location.reload();return;
    }
    closeUpdateOverlay();return;
  }
  if(d.state==='available'&&!session.observed&&Date.now()-session.started<5000){showUpdateOverlay('Préparation de l’installation…');return;}
  if(d.state==='current'&&!session.observed&&Date.now()-session.started<5000)return;
  session.finished=true;
  showUpdateOverlay(d.state==='available'?'La version proposée a changé. Relance l’installation.':updateText[d.state]||'L’installation n’a pas abouti.',{detail:d.message,finished:true,failed:true});
}
async function refreshUpdate(){
  if(updateFetching)return;updateFetching=true;
  try{
    const r=await fetch('/api/update',{signal:AbortSignal.timeout(8000)});
    if(!r.ok)throw Error();
    const d=await r.json();updateInfo=d;
    if(!initialVersion)initialVersion=d.version;
    if(d.version!==initialVersion)updateChanged=true;
    const busy=d.pending||['checking','applying','rollback'].includes(d.state)||updatePending;
    const available=d.state==='available';
    $('updateBadge').textContent=labels[d.state]||'En attente';
    $('updateNotice').hidden=!available&&!updateChanged;
    $('settingsUpdateIndicator').hidden=!available;
    $('updateNotice').textContent=available?'↻ Mise à jour disponible':'↻ Version installée';
    document.querySelectorAll('[data-open="updates"]').forEach(b=>{
      b.classList.toggle('update-available',available);
      b.setAttribute('aria-label',available?'Mises à jour — nouvelle version disponible':'Mises à jour');
      b.title=available?'Nouvelle version disponible':'Mises à jour';
    });
    $('updateCurrent').textContent=d.version||'—';
    $('updateLatest').textContent=d.availableVersion||'—';
    $('updateCommit').textContent=d.latest?'Commit : '+d.latest.slice(0,8):'Dépôt GitHub';
    $('updateMessage').textContent=updateText[d.state]||'En attente du service…';
    $('updateTechnical').hidden=!updateProblems.has(d.state);
    $('updateDetail').textContent=d.message||'';
    $('updateActivity').textContent='Dernière activité : '+(d.updatedAt?new Date(d.updatedAt).toLocaleString('fr-CA'):'—');
    $('checkUpdate').disabled=!d.online||busy;
    $('applyUpdate').disabled=!d.online||busy||!available;
    $('refreshDesktop').hidden=!updateChanged;
    updateOverlayState(d);
  }catch{
    $('updateBadge').textContent='Reconnexion…';
    $('updateMessage').textContent='Le serveur est temporairement indisponible.';
    $('checkUpdate').disabled=true;$('applyUpdate').disabled=true;
    if(updateSession&&!updateSession.finished){
      const expired=Date.now()-updateSession.lastOnline>120000;
      showUpdateOverlay('Reconnexion au serveur…',{finished:expired,detail:expired?'Le serveur ne répond pas depuis plus de deux minutes. La mise à jour peut encore se poursuivre.':''});
    }
  }finally{updateFetching=false;}
}
async function sendUpdate(action){
  if(!updateInfo||updatePending)return;
  if(action==='apply'&&(noteDirty||chatDraftsPending())){
    $('updateMessage').textContent=noteDirty?'Enregistre le bloc-notes avant de lancer la mise à jour.':'Termine la dictée ou envoie ou retire les pièces jointes en attente avant d’installer la mise à jour.';return;
  }
  updatePending=true;$('checkUpdate').disabled=true;$('applyUpdate').disabled=true;
  const d=updateInfo;
  if(action==='apply')startUpdateOverlay(d,true);
  else $('updateMessage').textContent=updateText.checking;
  try{
    if(action==='apply'&&typeof chatWindows!=='undefined')await Promise.all([...chatWindows.values()].map(saveChatDraft));
    const r=await fetch('/api/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,commit:d.latest})});
    const result=await r.json();
    if(!r.ok)throw Error(result.error||'Demande refusée');
    if(action==='apply'&&updateSession)updateSession.accepted=true;
  }catch(e){
    $('updateMessage').textContent='Impossible de lancer l’opération.';
    $('updateTechnical').hidden=false;$('updateDetail').textContent=e.message;
    if(action==='apply'&&updateSession){updateSession.finished=true;showUpdateOverlay('Impossible de lancer l’installation.',{detail:e.message,finished:true,failed:true});}
    return;
  }finally{updatePending=false;}
  await refreshUpdate();
}
$('checkUpdate').addEventListener('click',()=>sendUpdate('check'));
$('applyUpdate').addEventListener('click',()=>sendUpdate('apply'));
$('refreshDesktop').addEventListener('click',()=>{if((!noteDirty&&!chatDraftsPending())||confirm('Recharger sans enregistrer les brouillons locaux et la note ?'))location.reload();});
refreshUpdate();setInterval(refreshUpdate,2000);
