let mountBusy=false,sharedPortSet=false,mountLoad=0;
async function loadSharedMounts(){
  if(mountBusy)return;
  const request=++mountLoad;
  try{
    const [status,remotes]=await Promise.all([envApi('/api/shared/mounts'),envApi('/api/remote-environments')]);
    if(request!==mountLoad||mountBusy)return;
    $('sharedHostPath').textContent='Machine hôte : '+(status.hostAlias==='ready'?'/shared ('+status.hostPath+')':status.hostPath)+(status.hostAlias==='conflict'?' · /shared existe déjà, conservé.':status.hostAlias==='unavailable'?' · Lien /shared indisponible.':'');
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

$('sharedOpenExplorer').addEventListener('click',()=>openApp('shared'));

$('mountRefresh').addEventListener('click',loadSharedMounts);
