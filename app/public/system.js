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
let updateInfo=null, updatePending=false, initialVersion=null, updateChanged=false;
const labels={offline:'Hors ligne',checking:'Vérification',current:'À jour',available:'Disponible',applying:'Installation',rollback:'Restauration',manual:'Intervention requise',error:'Erreur'};
async function refreshUpdate(){
  try {
    const r=await fetch('/api/update');
    if(!r.ok)throw Error();
    const d=await r.json();
    updateInfo=d;
    if(!initialVersion)initialVersion=d.version;
    if(d.version!==initialVersion)updateChanged=true;
    const busy=d.pending||['checking','applying','rollback'].includes(d.state)||updatePending;
    $('updateBadge').textContent=labels[d.state]||'En attente';
    $('updateNotice').hidden=d.state!=='available'&&!updateChanged;
    $('settingsUpdateIndicator').hidden=d.state!=='available';
    $('updateNotice').textContent=updateChanged?'↻ Version installée':'↻ Mise à jour';
    document.querySelectorAll('[data-open="updates"]').forEach(b=>{
      const available=d.state==='available';
      b.classList.toggle('update-available',available);
      b.setAttribute('aria-label',available?'Mises à jour — nouvelle version disponible':'Mises à jour');
      b.title=available?'Nouvelle version disponible':'Mises à jour';
    });
    $('updateCurrent').textContent=d.version||'—';
    $('updateLatest').textContent=d.availableVersion||'—';
    $('updateCommit').textContent=d.latest?d.latest.slice(0,8):'Dépôt GitHub';
    $('updateMessage').textContent=d.message;
    $('updateActivity').textContent='Dernière activité : '+(d.updatedAt?new Date(d.updatedAt).toLocaleString('fr-CA'):'—');
    $('checkUpdate').disabled=!d.online||busy;
    $('applyUpdate').disabled=!d.online||busy||d.state!=='available';
    $('refreshDesktop').hidden=!updateChanged;
  }catch{
    $('updateBadge').textContent='Reconnexion…';
    $('updateMessage').textContent='Le serveur redémarre ou est indisponible.';
    $('checkUpdate').disabled=true;$('applyUpdate').disabled=true;
  }
}
async function sendUpdate(action){
  if(!updateInfo||updatePending)return;
  if(action==='apply'&&noteDirty){$('updateMessage').textContent='Enregistre le bloc-notes avant de lancer la mise à jour.';return}
  updatePending=true;$('checkUpdate').disabled=true;$('applyUpdate').disabled=true;
  $('updateMessage').textContent=action==='apply'?'Demande d’installation envoyée…':'Vérification en cours…';
  try{
    const r=await fetch('/api/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,commit:updateInfo.latest})});
    const d=await r.json();
    if(!r.ok)throw Error(d.error||'Demande refusée');
  }catch(e){$('updateMessage').textContent=e.message;return}
  finally{updatePending=false}
  await refreshUpdate();
}
$('checkUpdate').addEventListener('click',()=>sendUpdate('check'));
$('applyUpdate').addEventListener('click',()=>sendUpdate('apply'));
$('refreshDesktop').addEventListener('click',()=>{if(!noteDirty||confirm('Recharger sans enregistrer la note ?'))location.reload()});
refreshUpdate();setInterval(refreshUpdate,2000);
