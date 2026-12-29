let sharedFolder='',sharedBusy=false,mountBusy=false,sharedPortSet=false;
const sharedUrl=(path,params={})=>path+'?'+new URLSearchParams(params);
const sharedChild=name=>sharedFolder?sharedFolder+'/'+name:name;
function sharedMessage(message,error=false){sshStatus('sharedStatus',message,error?'error':'');}
function formatSharedSize(size){
  if(size<1024)return size+' o';
  const units=['Kio','Mio','Gio','Tio'];let index=-1;
  do{size/=1024;index++;}while(size>=1024&&index<units.length-1);
  return size.toLocaleString('fr-CA',{maximumFractionDigits:1})+' '+units[index];
}
function lockShared(value){
  sharedBusy=value;
  for(const id of ['sharedUp','sharedRefresh','sharedMkdir','sharedUpload'])$(id).disabled=value||(id==='sharedUp'&&!sharedFolder);
  $('sharedList').querySelectorAll('button').forEach(b=>b.disabled=value||b.dataset.unavailable==='true');
}
async function listShared(){
  if(sharedBusy)return;
  lockShared(true);sharedMessage('Chargement…');
  try{
    const data=await envApi(sharedUrl('/api/shared',{folder:sharedFolder}));
    $('sharedPath').textContent='/shared'+(sharedFolder?'/'+sharedFolder:'');
    $('sharedHostPath').textContent='Machine hôte : '+(data.hostAlias==='ready'?'/shared ('+data.hostPath+')':data.hostPath)+(data.hostAlias==='conflict'?' · /shared existe déjà, conservé.':data.hostAlias==='unavailable'?' · Lien /shared indisponible.':'');
    const list=$('sharedList');list.replaceChildren();
    if(!data.files.length)list.append(el('p','empty-env','Ce dossier est vide.'));
    for(const file of data.files){
      const row=el('div','shared-row'),name=el('button','shared-name',(file.type==='directory'?'▰ ':file.type==='file'?'▤ ':'↗ ')+file.name);
      name.type='button';name.title=file.modified;const path=sharedChild(file.name);
      if(file.type==='other'){name.disabled=true;name.dataset.unavailable='true';name.title='Lien ou fichier spécial';}
      else name.addEventListener('click',()=>{if(file.type==='directory'){sharedFolder=path;listShared();}else location.href=sharedUrl('/api/shared/download',{path});});
      row.append(name,el('span','shared-size',file.type==='file'?formatSharedSize(file.size):file.type==='directory'?'Dossier':'Lien/special'));
      if(file.type!=='other'){
        row.append(commandButton('Renommer',()=>{const next=prompt('Nouveau nom',file.name);if(next&&next!==file.name)sharedAction({action:'rename',path,name:next});}),
          commandButton('Supprimer',()=>{if(confirm('Supprimer « '+file.name+' » du partage pour tous les environnements ?'))sharedAction({action:'delete',path});}));
      }
      list.append(row);
    }
    sharedMessage(data.files.length+' élément(s)');
  }catch(e){sharedMessage(e.message,true);}finally{lockShared(false);}
}
async function sharedAction(body){
  if(sharedBusy)return;lockShared(true);
  try{await envApi('/api/shared/action',body);lockShared(false);await listShared();}
  catch(e){sharedMessage(e.message,true);}finally{lockShared(false);}
}
$('sharedUp').addEventListener('click',()=>{sharedFolder=sharedFolder.split('/').slice(0,-1).join('/');listShared();});
$('sharedRefresh').addEventListener('click',loadShared);
$('sharedMkdir').addEventListener('click',()=>{const name=prompt('Nom du nouveau dossier');if(name)sharedAction({action:'mkdir',folder:sharedFolder,name});});
$('sharedUpload').addEventListener('click',()=>$('sharedInput').click());
$('sharedInput').addEventListener('change',async()=>{
  if(sharedBusy)return;
  const files=[...$('sharedInput').files];$('sharedInput').value='';lockShared(true);
  const failures=[];
  try{
    for(let i=0;i<files.length;i++){
      const file=files[i];sharedMessage('Téléversement '+(i+1)+'/'+files.length+' : '+file.name);
      try{
        const res=await fetch(sharedUrl('/api/shared/upload',{folder:sharedFolder,name:file.name}),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});
        if(res.status===401){location.reload();return;}
        if(!res.ok)throw Error((await res.json()).error||'Transfert échoué');
      }catch(e){failures.push(file.name+' : '+e.message);}
    }
    lockShared(false);await listShared();
    if(failures.length)sharedMessage(failures.join(' · '),true);
  }finally{lockShared(false);}
});
async function loadSharedMounts(){
  if(mountBusy)return;
  try{
    const [status,remotes]=await Promise.all([envApi('/api/shared/mounts'),envApi('/api/remote-environments')]);
    $('sharedSftpStatus').textContent=status.ready?'SFTP configuré':'SFTP en démarrage / indisponible';
    if(!sharedPortSet){$('sharedPort').value=status.port;if(!['localhost','127.0.0.1','[::1]'].includes(location.hostname))$('sharedAddress').value=location.hostname;sharedPortSet=true;}
    const list=$('sharedRemotes');list.replaceChildren();
    const distant=remotes.filter(r=>r.kind==='ssh');
    if(!distant.length)list.append(el('p','empty-env','Aucune machine distante configurée.'));
    for(const remote of distant){
      const record=status.records.find(r=>r.id===remote.id);
      const row=el('div','env-row'),info=el('div','env-info'),actions=el('div','env-actions');
      info.append(el('i','dot'+(record?.state==='mounted'?' online':'')),el('strong','',remote.name),
        el('small','',record?(record.state==='mounted'?'Montage configuré':record.state==='revoked'?'Clé révoquée · nettoyage requis':'Configuration incomplète')+' · '+record.host+':'+record.port:'Non configuré'));
      if(record){
        actions.append(commandButton('Tester',()=>changeSharedMount(remote,'check',{})),
          commandButton('Désactiver',()=>{if(confirm('Révoquer la clé et démonter /shared sur '+remote.name+' ?'))changeSharedMount(remote,'unmount',{});}));
      }
      if(!record||record.state!=='mounted'){
        const b=commandButton(record?'Réessayer':'Monter /shared',()=>{
          const host=record?.host||$('sharedAddress').value.trim(),port=record?.port||Number($('sharedPort').value);
          if(!host){sshStatus('sharedMountStatus','Indique une adresse joignable depuis la machine distante.','error');return;}
          if(confirm('Configurer /shared sur '+remote.name+' ? SSHFS sera installé au besoin.'))changeSharedMount(remote,'mount',{host,port});
        },true);b.disabled=!status.ready;actions.append(b);
      }
      row.append(info,actions);list.append(row);
    }
  }catch(e){sshStatus('sharedMountStatus',e.message,'error');}
}
async function changeSharedMount(remote,action,body){
  if(mountBusy)return;mountBusy=true;
  $('sharedRemotes').querySelectorAll('button').forEach(b=>b.disabled=true);
  sshStatus('sharedMountStatus','Opération en cours… L’installation SSHFS peut prendre quelques minutes.');
  try{
    const result=await envApi('/api/shared/mounts/'+remote.id+'/'+action,body);
    sshStatus('sharedMountStatus',action==='check'?(result.mounted?'Montage actif.':'Montage inactif.'):action==='mount'?'Montage configuré et actif.':'Montage retiré et clé révoquée.','success');
  }catch(e){sshStatus('sharedMountStatus',e.message,'error');}
  finally{mountBusy=false;await loadSharedMounts();}
}
function loadShared(){listShared();loadSharedMounts();}
