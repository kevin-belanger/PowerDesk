const swapApi=body=>envApi('/api/environments/host/swap',body);
let hostSwapBusy=false,hostSwapGeneration=0,hostSwapData=null,hostSwapSelection=null;
const swapStatus=text=>{$('hostSwapStatus').textContent=text;};
function swapUnits(kib){
  if(kib===null||kib===undefined)return '—';
  const gib=kib/1048576;
  return gib>=1?gib.toLocaleString('fr-CA',{maximumFractionDigits:2})+' Gio':(kib/1024).toLocaleString('fr-CA',{maximumFractionDigits:1})+' Mio';
}
function swapMetric(title,value,detail){
  const box=el('div','host-swap-stat');box.append(el('small','',title),el('strong','',value),el('small','',detail));return box;
}
function updateSwapForm(reset=false){
  const data=hostSwapData,selected=hostSwapSelection;
  $('hostSwapCancelResize').hidden=!selected;
  $('hostSwapFormTitle').textContent=selected?'Redimensionner le fichier':data?.managedSizeMiB?'Ajuster le fichier PowerPilot':'Ajouter un fichier de swap';
  $('hostSwapFormHelp').textContent=selected?selected.source+' · L’état actif et les paramètres de démarrage sont conservés.':'Fichier supplémentaire persistant. Les autres espaces de swap restent en place.';
  $('hostSwapApply').disabled=hostSwapBusy||!data?.canManage||data?.busy;
  $('hostSwapSize').disabled=$('hostSwapApply').disabled;
  $('hostSwapRefresh').disabled=hostSwapBusy;
  if(reset){const current=selected?.sizeKiB?selected.sizeKiB/1048576:data?.managedSizeMiB?data.managedSizeMiB/1024:2;$('hostSwapSize').value=String(Math.max(.5,Math.min(64,Math.round(current*2)/2)));}
}
function showSwap(data,reset=false){
  hostSwapData=data;
  $('hostSwapSetup').hidden=data.configured;
  $('hostSwapDetails').hidden=!data.configured;
  if(!data.configured){swapStatus('Machine hôte non configurée.');$('hostSwapRefresh').disabled=hostSwapBusy;return;}
  const used=Math.max(0,data.swapTotalKiB-data.swapFreeKiB);
  $('hostSwapStats').replaceChildren(swapMetric('RAM disponible',swapUnits(data.memoryAvailableKiB),'sur '+swapUnits(data.memoryTotalKiB)),swapMetric('Swap utilisée',swapUnits(used),'sur '+swapUnits(data.swapTotalKiB)),swapMetric('Disque disponible',swapUnits(data.diskAvailableKiB),data.filesystem||''));
  $('hostSwapPermissions').textContent=data.canManage?'Les opérations s’appliquent à la vraie swap du serveur. Une RAM disponible insuffisante peut empêcher sa désactivation.':'Lecture seule : le compte SSH doit être root ou disposer de sudo non interactif pour modifier la swap.';
  const list=$('hostSwapSources');list.replaceChildren();
  if(!data.sources.length)list.append(el('p','empty-env','Aucun espace de swap actif ou configuré.'));
  const disabled=!data.canManage||hostSwapBusy||data.busy;
  const button=(title,fn)=>{const b=commandButton(title,fn);b.disabled=disabled;return b;};
  for(const s of data.sources){
    const row=el('div','env-row'),info=el('div','host-swap-info'),actions=el('div','env-actions');
    info.append(el('strong','',s.source),el('small','',[
      s.path!==s.source?s.path:'',
      s.active?'Actif · '+swapUnits(s.sizeKiB)+' · '+swapUnits(s.usedKiB)+' utilisée':'Inactif'+(s.sizeKiB?' · '+swapUnits(s.sizeKiB):''),
      s.kind==='file'?'Fichier':s.kind==='partition'?'Partition / périphérique':'',
      s.managed?'PowerPilot':'',
      s.configured?(s.boot?'Démarrage : oui':'Démarrage : manuel'):'Hors fstab'
    ].filter(Boolean).join(' · ')));
    actions.append(button(s.active?'Désactiver':'Activer',()=>modifySwap({action:'active',source:s.source,enabled:!s.active},(s.active?'Désactiver':'Activer')+' la swap '+s.source+' ?'+(s.active?' Elle peut être réactivée au prochain démarrage selon sa configuration.':''))));
    if(s.configured||!String(s.path).startsWith('/dev/zram'))actions.append(button(s.boot?'Démarrage : désactiver':'Démarrage : activer',()=>modifySwap({action:'boot',source:s.source,enabled:!s.boot},'Modifier l’activation au démarrage de '+s.source+' ? Ceci ne change pas son état actuel.')));
    if(s.kind==='file'){
      actions.append(button('Taille…',()=>{hostSwapSelection=s;updateSwapForm(true);$('hostSwapSize').focus();}));
      const remove=button('Supprimer',()=>modifySwap({action:'remove',source:s.source},'Supprimer définitivement le fichier de swap '+s.source+' et son entrée de démarrage ?'));remove.classList.add('danger');actions.append(remove);
    }
    row.append(info,actions);list.append(row);
  }
  if(hostSwapSelection){hostSwapSelection=data.sources.find(s=>s.source===hostSwapSelection.source)||null;}
  updateSwapForm(reset);
  if(data.busy)swapStatus('Modification de la swap en cours sur le serveur.');
}
async function loadHostSwap(){
  if(hostSwapBusy)return;
  const generation=++hostSwapGeneration;
  $('hostSwapRefresh').disabled=true;swapStatus('Chargement des informations de la machine hôte…');
  try{
    const result=await swapApi();if(generation!==hostSwapGeneration)return;
    showSwap(result,true);if(result.configured&&!result.busy)swapStatus('');
  }catch(e){if(generation===hostSwapGeneration){hostSwapData=null;$('hostSwapDetails').hidden=true;$('hostSwapSetup').hidden=true;swapStatus(e.message);}}
  finally{if(generation===hostSwapGeneration)$('hostSwapRefresh').disabled=false;}
}
async function modifySwap(body,message){
  if(hostSwapBusy||!hostSwapData?.canManage||!confirm(message))return;
  hostSwapBusy=true;++hostSwapGeneration;showSwap(hostSwapData);
  swapStatus('Modification de la swap en cours… La création du fichier peut prendre quelques minutes.');
  try{
    const data=await swapApi(body);hostSwapSelection=null;hostSwapBusy=false;showSwap(data,true);swapStatus('Swap de la machine hôte mise à jour.');
  }catch(e){
    hostSwapBusy=false;await loadHostSwap();swapStatus(e.message);
  }finally{hostSwapBusy=false;$('hostSwapRefresh').disabled=false;}
}
$('hostSwap').onShow=loadHostSwap;
$('hostSwapRefresh').addEventListener('click',loadHostSwap);
$('hostSwapCancelResize').addEventListener('click',()=>{hostSwapSelection=null;updateSwapForm(true);});
$('hostSwapForm').addEventListener('submit',e=>{
  e.preventDefault();const gib=Number($('hostSwapSize').value),sizeMiB=gib*1024;
  if(!Number.isInteger(sizeMiB)||sizeMiB<512||sizeMiB>65536||sizeMiB%512){swapStatus('Taille de 0,5 à 64 Gio, par pas de 0,5 Gio.');return;}
  const selected=hostSwapSelection;
  return modifySwap(selected?{action:'resize',source:selected.source,sizeMiB}:{action:'apply',sizeMiB},selected?'Redimensionner '+selected.source+' à '+gib+' Gio ?':'Configurer un fichier swap PowerPilot de '+gib+' Gio en complément des autres espaces ?');
});
