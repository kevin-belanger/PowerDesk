let sharedFolder='',sharedBusy=false,sharedFiles=[],sharedLoaded=false;
let sharedHistory=[''],sharedHistoryIndex=0,sharedSort='name',sharedDirection=1;
let sharedSelection=new Set(),sharedAnchor=null,sharedClipboard=null;
const sharedTreeCache=new Map(),sharedExpanded=new Set(['']);
const sharedUrl=(path,params={})=>path+'?'+new URLSearchParams(params);
const sharedChild=(folder,name)=>folder?folder+'/'+name:name;
const sharedParent=path=>path.split('/').slice(0,-1).join('/');
const sharedBase=path=>path.split('/').at(-1);
function sharedMessage(message,error=false){sshStatus('sharedStatus',message,error?'error':'');}
function formatSharedSize(size){
  if(size<1024)return size+' o';
  const units=['Kio','Mio','Gio','Tio'];let index=-1;
  do{size/=1024;index++;}while(size>=1024&&index<units.length-1);
  return size.toLocaleString('fr-CA',{maximumFractionDigits:1})+' '+units[index];
}
function sharedType(file){return file.type==='directory'?'Dossier':file.type==='other'?'Lien / spécial':(file.name.includes('.')?file.name.split('.').at(-1).toUpperCase():'Fichier');}
function sharedGlyph(type){const icon=el('span','file-glyph '+(type==='directory'?'folder':type));icon.setAttribute('aria-hidden','true');return icon;}
function visibleShared(){
  const search=$('sharedSearch').value.trim().toLocaleLowerCase('fr');
  return sharedFiles.filter(file=>file.name.toLocaleLowerCase('fr').includes(search)).sort((a,b)=>{
    if(a.type==='directory'&&b.type!=='directory')return -1;
    if(b.type==='directory'&&a.type!=='directory')return 1;
    let result=sharedSort==='size'?a.size-b.size:sharedSort==='type'?sharedType(a).localeCompare(sharedType(b),'fr'):String(a[sharedSort]).localeCompare(String(b[sharedSort]),'fr',{numeric:true});
    return sharedDirection*result||a.name.localeCompare(b.name,'fr',{numeric:true});
  });
}
function selectedShared(){return sharedFiles.filter(f=>sharedSelection.has(f.name));}
function updateSharedActions(){
  const selected=selectedShared(),one=selected.length===1?selected[0]:null,usable=selected.length>0&&selected.every(f=>f.type!=='other');
  const disabled={
    sharedBack:sharedHistoryIndex===0,sharedForward:sharedHistoryIndex>=sharedHistory.length-1,sharedUp:!sharedFolder,
    sharedRefresh:false,sharedMkdir:!sharedLoaded,sharedUpload:!sharedLoaded,sharedDownload:one?.type!=='file',
    sharedCopy:!usable,sharedCut:!usable,sharedPaste:!sharedClipboard||!sharedLoaded,sharedRename:!one,sharedDelete:!selected.length
  };
  for(const [id,value] of Object.entries(disabled))$(id).disabled=sharedBusy||value;
  $('sharedAgentAttach').disabled=sharedBusy||!selected.some(f=>f.type==='file');
  $('sharedTree').querySelectorAll('button').forEach(button=>button.disabled=sharedBusy);
  $('sharedPath').querySelectorAll('button').forEach(button=>button.disabled=sharedBusy);
  $('sharedSearch').disabled=sharedBusy;
  $('sharedClipboard').textContent=sharedClipboard?sharedClipboard.paths.length+' élément(s) '+(sharedClipboard.action==='move'?'à déplacer':'à copier'):'';
}
function lockShared(value){sharedBusy=value;updateSharedActions();if(value)hideSharedMenu();}
function renderSharedPath(){
  const nav=$('sharedPath');nav.replaceChildren();
  const root=el('button','','/shared');root.type='button';root.addEventListener('click',()=>navigateShared(''));nav.append(root);
  let path='';
  for(const part of sharedFolder?sharedFolder.split('/'):[]){
    path=sharedChild(path,part);const dest=path;
    const b=el('button','',part);b.type='button';b.addEventListener('click',()=>navigateShared(dest));
    nav.append(el('span','','›'),b);
  }
  nav.lastElementChild?.setAttribute('aria-current','page');nav.scrollLeft=nav.scrollWidth;
}
function renderSharedTree(){
  const tree=$('sharedTree');tree.replaceChildren();
  function node(path,label,depth){
    const row=el('div','tree-row'+(path===sharedFolder?' current':''));row.style.paddingLeft=(depth*12+3)+'px';
    const expanded=sharedExpanded.has(path),known=sharedTreeCache.has(path),children=sharedTreeCache.get(path)||[];
    const toggle=el('button','tree-toggle',expanded?'⌄':'›');toggle.type='button';toggle.title=expanded?'Réduire':'Développer';
    toggle.setAttribute('aria-label',(expanded?'Réduire ':'Développer ')+label);toggle.setAttribute('aria-expanded',String(expanded));
    if(known&&!children.length)toggle.style.visibility='hidden';
    toggle.addEventListener('click',async()=>{
      if(sharedBusy)return;
      if(expanded){sharedExpanded.delete(path);renderSharedTree();return;}
      sharedExpanded.add(path);
      try{if(!known)await cacheSharedTree(path);renderSharedTree();}
      catch(e){sharedExpanded.delete(path);sharedMessage(e.message,true);renderSharedTree();}
    });
    const open=el('button','tree-open');open.type='button';open.append(sharedGlyph('directory'),el('span','',label));
    open.addEventListener('click',()=>navigateShared(path));row.append(toggle,open);tree.append(row);
    if(expanded)for(const folder of children)node(sharedChild(path,folder.name),folder.name,depth+1);
  }
  node('','Fichiers partagés',0);
}
async function cacheSharedTree(folder,data){
  if(!data)data=await envApi(sharedUrl('/api/shared',{folder}));
  sharedTreeCache.set(folder,data.files.filter(f=>f.type==='directory'));
}
function renderSharedSelection(){
  $('sharedList').querySelectorAll('tr.file-row').forEach(row=>{
    const selected=sharedSelection.has(row.dataset.name);
    row.classList.toggle('selected',selected);row.setAttribute('aria-selected',String(selected));
    row.classList.toggle('cut',sharedClipboard?.action==='move'&&sharedClipboard.paths.includes(sharedChild(sharedFolder,row.dataset.name)));
  });
  const total=visibleShared().length;
  sharedMessage(total+' élément'+(total!==1?'s':'')+(sharedSelection.size?' · '+sharedSelection.size+' sélectionné(s)':''));
  updateSharedActions();
}
function selectShared(file,event){
  const rows=visibleShared();
  if(event.shiftKey&&sharedAnchor&&rows.some(f=>f.name===sharedAnchor)){
    const a=rows.findIndex(f=>f.name===sharedAnchor),b=rows.findIndex(f=>f.name===file.name);
    if(!event.ctrlKey&&!event.metaKey)sharedSelection.clear();
    for(const row of rows.slice(Math.min(a,b),Math.max(a,b)+1))sharedSelection.add(row.name);
  }else if(event.ctrlKey||event.metaKey){if(sharedSelection.has(file.name))sharedSelection.delete(file.name);else sharedSelection.add(file.name);sharedAnchor=file.name;}
  else{sharedSelection=new Set([file.name]);sharedAnchor=file.name;}
  renderSharedSelection();
}
function renderSharedFiles(){
  const list=$('sharedList'),rows=visibleShared();list.replaceChildren();
  $('sharedEmpty').hidden=rows.length>0;
  $('sharedEmptyTitle').textContent=sharedFiles.length?'Aucun résultat':'Ce dossier est vide';
  $('sharedEmptyDescription').textContent=sharedFiles.length?'Essaie un autre terme.':'Dépose des fichiers ici ou téléverse-les.';
  document.querySelectorAll('[data-file-sort]').forEach(b=>{
    b.textContent=({name:'Nom',type:'Type',size:'Taille',modified:'Date de modification'})[b.dataset.fileSort]+(b.dataset.fileSort===sharedSort?(sharedDirection===1?' ↑':' ↓'):'');
    b.parentElement.setAttribute('aria-sort',b.dataset.fileSort===sharedSort?(sharedDirection===1?'ascending':'descending'):'none');
  });
  for(const file of rows){
    const row=el('tr','file-row');row.dataset.name=file.name;row.tabIndex=0;
    const label=el('span','file-label');label.append(sharedGlyph(file.type),el('span','',file.name));label.title=file.name;
    const name=el('td');name.append(label);
    const date=new Date(file.modified);
    row.append(name,el('td','',sharedType(file)),el('td','',file.type==='file'?formatSharedSize(file.size):'—'),el('td','',date.toLocaleString('fr-CA',{dateStyle:'medium',timeStyle:'short'})));
    row.addEventListener('click',event=>{if(!sharedBusy)selectShared(file,event);});
    row.addEventListener('dblclick',()=>{if(!sharedBusy)openSharedFile(file);});
    row.addEventListener('contextmenu',event=>{event.preventDefault();if(sharedBusy)return;if(!sharedSelection.has(file.name)){sharedSelection=new Set([file.name]);sharedAnchor=file.name;renderSharedSelection();}showSharedMenu(event);});
    row.addEventListener('keydown',event=>{if(event.key===' '&&!sharedBusy){event.preventDefault();selectShared(file,event);}else if(event.key==='Enter'&&!sharedBusy){event.preventDefault();event.stopPropagation();openSharedFile(file);}});
    list.append(row);
  }
  renderSharedSelection();
}
function openSharedFile(file){
  if(!file)return;
  if(file.type==='directory')navigateShared(sharedChild(sharedFolder,file.name));
  if(file.type==='file'){
    const link=el('a');link.href=sharedUrl('/api/shared/download',{path:sharedChild(sharedFolder,file.name)});link.download=file.name;document.body.append(link);link.click();link.remove();
  }
}
async function navigateShared(folder,history='push',refresh=false){
  if(sharedBusy)return;
  lockShared(true);sharedMessage('Chargement…');
  try{
    const data=await envApi(sharedUrl('/api/shared',{folder}));
    if(refresh){sharedTreeCache.clear();sharedExpanded.clear();}
    if(folder!==sharedFolder)$('sharedSearch').value='';
    if(history==='push'&&folder!==sharedHistory[sharedHistoryIndex]){
      sharedHistory=sharedHistory.slice(0,sharedHistoryIndex+1);sharedHistory.push(folder);sharedHistoryIndex=sharedHistory.length-1;
    }else if(typeof history==='number')sharedHistoryIndex=history;
    sharedFolder=data.folder;sharedFiles=data.files;sharedLoaded=true;sharedSelection.clear();sharedAnchor=null;
    await cacheSharedTree(folder,data);
    let parent=folder;
    while(parent){
      parent=sharedParent(parent);sharedExpanded.add(parent);
      if(!sharedTreeCache.has(parent))await cacheSharedTree(parent).catch(()=>{});
    }
    sharedExpanded.add(folder);renderSharedPath();renderSharedTree();renderSharedFiles();
  }catch(e){sharedMessage(e.message,true);}finally{lockShared(false);}
}
async function sharedAction(action,body){
  if(sharedBusy)return;lockShared(true);sharedMessage('Opération en cours…');
  try{await envApi('/api/shared/action',{action,...body});lockShared(false);await navigateShared(sharedFolder,'keep',true);}
  catch(e){sharedMessage(e.message,true);}finally{lockShared(false);}
}
function copyShared(action){
  if(sharedBusy)return;
  const files=selectedShared();if(!files.length||files.some(f=>f.type==='other'))return;
  sharedClipboard={action,paths:files.map(f=>sharedChild(sharedFolder,f.name))};renderSharedSelection();
}
async function pasteShared(){
  if(!sharedClipboard||sharedBusy)return;
  const clipboard=sharedClipboard,failures=[],remaining=[];
  lockShared(true);sharedMessage('Opération en cours…');
  try{
    for(const path of clipboard.paths){
      try{await envApi('/api/shared/action',{action:clipboard.action,path,folder:sharedFolder});}
      catch(e){failures.push(sharedBase(path)+' : '+e.message);remaining.push(path);}
    }
    if(clipboard.action==='move')sharedClipboard=remaining.length?{action:'move',paths:remaining}:null;
    lockShared(false);await navigateShared(sharedFolder,'keep',true);
    if(failures.length)sharedMessage(failures.join(' · '),true);
  }finally{lockShared(false);}
}
function renameShared(){
  const file=selectedShared()[0];if(sharedBusy||sharedSelection.size!==1||!file)return;
  const name=prompt('Nouveau nom',file.name);
  if(name&&name!==file.name)sharedAction('rename',{path:sharedChild(sharedFolder,file.name),name});
}
async function deleteShared(){
  if(sharedBusy||!sharedSelection.size)return;
  const files=selectedShared();if(!confirm('Supprimer '+(files.length===1?'« '+files[0].name+' »':files.length+' éléments')+' du partage pour tous les environnements ?'))return;
  lockShared(true);const failures=[];
  try{
    for(const file of files){try{await envApi('/api/shared/action',{action:'delete',path:sharedChild(sharedFolder,file.name)});}catch(e){failures.push(file.name+' : '+e.message);}}
    lockShared(false);await navigateShared(sharedFolder,'keep',true);
    if(failures.length)sharedMessage(failures.join(' · '),true);
  }finally{lockShared(false);}
}
async function uploadShared(files){
  if(sharedBusy||!files.length||!sharedLoaded)return;
  lockShared(true);const failures=[];
  try{
    for(let i=0;i<files.length;i++){
      const file=files[i];sharedMessage('Téléversement '+(i+1)+'/'+files.length+' : '+file.name);
      try{
        const res=await fetch(sharedUrl('/api/shared/upload',{folder:sharedFolder,name:file.name}),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});
        if(res.status===401){location.reload();return;}
        if(!res.ok)throw Error((await res.json()).error||'Transfert échoué');
      }catch(e){failures.push(file.name+' : '+e.message);}
    }
    lockShared(false);await navigateShared(sharedFolder,'keep',true);
    if(failures.length)sharedMessage(failures.join(' · '),true);
  }finally{lockShared(false);}
}
function hideSharedMenu(){$('sharedMenu').hidden=true;}
function showSharedMenu(event){
  const menu=$('sharedMenu'),one=selectedShared().length===1?selectedShared()[0]:null;
  menu.replaceChildren();
  const actions=[
    ['Ouvrir',()=>openSharedFile(one),!one||one.type==='other'],
    ['Copier',()=>copyShared('copy'),$('sharedCopy').disabled],
    ['Couper',()=>copyShared('move'),$('sharedCut').disabled],
    ['Coller',pasteShared,$('sharedPaste').disabled],
    ['Renommer',renameShared,$('sharedRename').disabled],
    ['Supprimer',deleteShared,$('sharedDelete').disabled],
    ['Nouveau dossier',()=>createSharedFolder(),$('sharedMkdir').disabled]
  ];
  for(const [label,action,disabled] of actions){const b=el('button','',label);b.type='button';b.disabled=disabled;b.setAttribute('role','menuitem');b.addEventListener('click',()=>{hideSharedMenu();action();});menu.append(b);}
  menu.hidden=false;const rect=$('shared').getBoundingClientRect();
  menu.style.left=Math.max(5,Math.min(event.clientX-rect.left,rect.width-menu.offsetWidth-8))+'px';
  menu.style.top=Math.max(45,Math.min(event.clientY-rect.top,rect.height-menu.offsetHeight-8))+'px';
}
function createSharedFolder(){
  if(sharedBusy)return;const name=prompt('Nom du nouveau dossier');
  if(name)sharedAction('mkdir',{folder:sharedFolder,name});
}
$('sharedBack').addEventListener('click',()=>navigateShared(sharedHistory[sharedHistoryIndex-1],sharedHistoryIndex-1));
$('sharedForward').addEventListener('click',()=>navigateShared(sharedHistory[sharedHistoryIndex+1],sharedHistoryIndex+1));
$('sharedUp').addEventListener('click',()=>navigateShared(sharedParent(sharedFolder)));
$('sharedRefresh').addEventListener('click',()=>navigateShared(sharedFolder,'keep',true));
$('sharedMkdir').addEventListener('click',createSharedFolder);
$('sharedUpload').addEventListener('click',()=>$('sharedInput').click());
$('sharedInput').addEventListener('change',()=>{const files=[...$('sharedInput').files];$('sharedInput').value='';uploadShared(files);});
$('sharedDownload').addEventListener('click',()=>openSharedFile(selectedShared()[0]));
$('sharedCopy').addEventListener('click',()=>copyShared('copy'));
$('sharedCut').addEventListener('click',()=>copyShared('move'));
$('sharedPaste').addEventListener('click',pasteShared);
$('sharedRename').addEventListener('click',renameShared);
$('sharedDelete').addEventListener('click',deleteShared);
$('sharedSearch').addEventListener('input',()=>{sharedSelection.clear();sharedAnchor=null;renderSharedFiles();});
document.querySelectorAll('[data-file-sort]').forEach(b=>b.addEventListener('click',()=>{if(sharedSort===b.dataset.fileSort)sharedDirection*=-1;else{sharedSort=b.dataset.fileSort;sharedDirection=1;}renderSharedFiles();}));
$('sharedSurface').addEventListener('contextmenu',event=>{event.preventDefault();if(!sharedBusy&&!event.target.closest('.file-row')){sharedSelection.clear();renderSharedSelection();showSharedMenu(event);}});
$('sharedSurface').addEventListener('dragover',event=>{if([...event.dataTransfer.types].includes('Files')){event.preventDefault();if(!sharedBusy&&sharedLoaded)$('sharedSurface').classList.add('drag-target');}});
$('sharedSurface').addEventListener('dragleave',event=>{if(!$('sharedSurface').contains(event.relatedTarget))$('sharedSurface').classList.remove('drag-target');});
$('sharedSurface').addEventListener('drop',event=>{
  event.preventDefault();$('sharedSurface').classList.remove('drag-target');
  if([...event.dataTransfer.items].some(item=>item.webkitGetAsEntry?.()?.isDirectory)){sharedMessage('Dépose des fichiers, pas des dossiers.',true);return;}
  uploadShared([...event.dataTransfer.files]);
});
document.addEventListener('pointerdown',event=>{if(!$('sharedMenu').contains(event.target))hideSharedMenu();});
document.addEventListener('keydown',event=>{
  if(active!=='shared'||$('shared').hidden||sharedBusy||['INPUT','TEXTAREA'].includes(event.target.tagName))return;
  const key=event.key.toLowerCase(),command=event.ctrlKey||event.metaKey;
  if(command&&['a','c','x','v'].includes(key)){
    event.preventDefault();
    if(key==='a'){sharedSelection=new Set(visibleShared().map(f=>f.name));renderSharedSelection();}
    else if(key==='c')copyShared('copy');else if(key==='x')copyShared('move');else pasteShared();
  }else if(key==='delete'){event.preventDefault();deleteShared();}
  else if(key==='f2'){event.preventDefault();renameShared();}
  else if(key==='escape'){hideSharedMenu();sharedSelection.clear();renderSharedSelection();}
});
function loadShared(){navigateShared(sharedFolder,'keep');}
updateSharedActions();
