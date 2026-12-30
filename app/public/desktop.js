const $=id=>document.getElementById(id);
const desktop=$('desktop'),wins=[...document.querySelectorAll('.window')],openApps=new Set();
let z=10,active=null,noteLoaded=false,noteDirty=false,settingsSection='system';
const taskbar=$('taskbar'),tasks=new Map();
const topHeight=()=>desktop.querySelector('.top').offsetHeight;
const margin=()=>desktop.clientWidth<=700?8:12;

function updateDock(){
  for(const [id,button] of tasks){
    const selected=active===id&&!$(id).hidden;
    button.classList.toggle('active',selected);
    button.classList.toggle('minimized',$(id).hidden);
    button.setAttribute('aria-pressed',String(selected));
    button.title=$(id).getAttribute('aria-label')+($(id).hidden?' — Restaurer':selected?' — Réduire':' — Afficher');
    button.setAttribute('aria-label',button.title);
  }
}
function addTask(w){
  if(tasks.has(w.id))return;
  const button=document.createElement('button');
  button.type='button';button.className='dock-button open';button.dataset.open=w.id;
  const icon=document.createElement('span');icon.className='glyph';icon.textContent=w.dataset.icon;
  const label=document.createElement('span');label.className='dock-label';label.textContent=w.getAttribute('aria-label');
  button.append(icon,label);taskbar.append(button);tasks.set(w.id,button);
}
function focus(w){
  if(!w||w.hidden)return;
  if(active!==w.id){
    wins.forEach(v=>v.classList.toggle('focused',v===w));
    w.style.zIndex=++z;active=w.id;
  }
  updateDock();
}
function focusNext(){
  const remaining=wins.filter(w=>!w.hidden).sort((a,b)=>Number(b.style.zIndex||0)-Number(a.style.zIndex||0));
  active=null;
  if(remaining.length)focus(remaining[0]);
  else {wins.forEach(w=>w.classList.remove('focused'));updateDock();}
}
function centerWindow(w){
  const m=margin(),top=topHeight();
  const width=Math.min(Number(w.dataset.width)||900,Math.max(1,desktop.clientWidth-2*m));
  const height=Math.min(Number(w.dataset.height)||650,Math.max(1,desktop.clientHeight-top-2*m));
  Object.assign(w.style,{width:width+'px',height:height+'px',
    left:Math.round((desktop.clientWidth-width)/2)+'px',
    top:Math.round(top+(desktop.clientHeight-top-height)/2)+'px'});
}
function clampWindow(w){
  if(w.hidden||w.classList.contains('max'))return;
  const m=margin(),top=topHeight();
  const width=Math.min(w.offsetWidth,desktop.clientWidth-2*m);
  const height=Math.min(w.offsetHeight,desktop.clientHeight-top-2*m);
  const left=Math.max(m,Math.min(w.offsetLeft,desktop.clientWidth-width-m));
  const y=Math.max(top+m,Math.min(w.offsetTop,desktop.clientHeight-height-m));
  Object.assign(w.style,{width:Math.max(1,width)+'px',height:Math.max(1,height)+'px',left:left+'px',top:y+'px'});
}
function selectSettings(section){
  if(!['system','updates','about'].includes(section))return;
  settingsSection=section;
  document.querySelectorAll('.settings-panel').forEach(panel=>panel.hidden=panel.id!==section);
  document.querySelectorAll('[data-settings]').forEach(b=>{
    const selected=b.dataset.settings===section;
    b.classList.toggle('selected',selected);
    if(selected)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
  });
  if(section==='updates')refreshUpdate();
  if(section==='system')refresh();
}
function onAppShown(id){
  if(id==='note'&&!noteLoaded)loadNote();
  else if(id==='environments')loadEnvironments();
  else if(id==='sshKeys')loadSshKeys();
  else if(id==='mounts')loadSharedMounts();
  else if(id==='shared')loadShared();
  else if(id==='aiAccounts')loadManagedAccounts();
  else if(id==='advancedIntegrations')loadAdvancedIntegrations();
  else if(id==='agents')loadAgentConversations();
  else if(id==='agentSetup')loadAgentChoices();
  else if(id==='settings')selectSettings(settingsSection);
  if(id==='terminal')requestAnimationFrame(()=>{resizeTerminal();if(active==='terminal'&&!$('terminal').hidden)currentSession()?.term.focus();});
}
function openApp(id){
  const section=['system','updates','about'].includes(id)?id:null;
  if(section)id='settings';
  const w=$(id);if(!w?.classList.contains('window'))return;
  const wasHidden=w.hidden,newWindow=!openApps.has(id);
  if(section)settingsSection=section;
  if(newWindow){openApps.add(id);w.classList.remove('max');setMaxButton(w,false);centerWindow(w);addTask(w);}
  w.hidden=false;clampWindow(w);focus(w);
  if(wasHidden||newWindow)onAppShown(id);
  else if(section)selectSettings(section);
  else if(id==='terminal')requestAnimationFrame(()=>currentSession()?.term.focus());
}
function minimizeApp(id){
  const w=$(id);if(!w||w.hidden)return;
  w.hidden=true;
  if(active===id)focusNext();else updateDock();
}
function closeApp(id,{completed=false}={}){
  const w=$(id);if(!w||!openApps.has(id))return;
  // Une création lancée continue en arrière-plan ; ne pas perdre son contexte.
  if(!completed&&((id==='environmentCreate'&&(envBusy||sshBusy))||(id==='accountCreate'&&managedCreateBusy)||(id==='agentSetup'&&agentCreateBusy))){
    minimizeApp(id);return;
  }
  if(id==='terminal'){
    if(!completed&&sessions.size>1&&!confirm('Fermer tous les terminaux ouverts ?'))return;
    closeTerminal();
  }
  if(id==='environmentCreate'&&!completed)cancelEnvironmentCreation();
  if(id==='sshKeys'){cancelKeyExport();if(!keyBusy){$('sshKeyText').value='';$('sshKeyFile').value='';$('sshKeyPass').value='';}}
  openApps.delete(id);tasks.get(id)?.remove();tasks.delete(id);
  w.hidden=true;
  if(active===id)focusNext();else updateDock();
}
function toggleTask(id){
  const w=$(id);
  if(w&&!w.hidden&&active===id)minimizeApp(id);else openApp(id);
}
function setMaxButton(w,maximized){
  const button=w.querySelector('[data-action=max]');
  button.setAttribute('aria-label',maximized?'Restaurer':'Agrandir');button.title=maximized?'Restaurer':'Agrandir';button.textContent=maximized?'❐':'□';
}
function maximizeApp(w){
  const next=!w.classList.contains('max');w.classList.toggle('max',next);setMaxButton(w,next);
  if(!next)clampWindow(w);
}

// Menu de lancement, distinct des fenêtres ouvertes.
const startMenu=$('startMenu'),startButton=$('startButton'),startSearch=$('startSearch');
const searchable=s=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
function filterStart(){
  const query=searchable(startSearch.value.trim());let count=0;
  for(const group of startMenu.querySelectorAll('.start-group')){
    let visible=0;
    for(const b of group.querySelectorAll('[data-open]')){
      b.hidden=!searchable(b.dataset.search).includes(query);
      if(!b.hidden)visible++;
    }
    group.hidden=!visible;count+=visible;
  }
  $('startEmpty').hidden=count!==0;
}
function closeStart(restoreFocus=false){
  if(startMenu.hidden)return;
  startMenu.hidden=true;startButton.setAttribute('aria-expanded','false');
  if(restoreFocus)startButton.focus();
}
function toggleStart(){
  if(!startMenu.hidden){closeStart(true);return;}
  startSearch.value='';filterStart();startMenu.hidden=false;startButton.setAttribute('aria-expanded','true');startSearch.focus();
}
startButton.addEventListener('click',toggleStart);
$('startClose').addEventListener('click',()=>closeStart(true));
startSearch.addEventListener('input',filterStart);
startSearch.addEventListener('keydown',e=>{
  if(e.key==='Enter'){
    const first=startMenu.querySelector('.start-group:not([hidden]) [data-open]:not([hidden])');
    if(first){e.preventDefault();first.click();}
  }
});
document.addEventListener('pointerdown',e=>{
  if(!startMenu.hidden&&!startMenu.contains(e.target)&&!startButton.contains(e.target))closeStart();
});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!startMenu.hidden){e.preventDefault();closeStart(true);}});
document.addEventListener('click',e=>{
  const b=e.target.closest('[data-open]');if(!b||b.disabled)return;
  closeStart();
  if(b.classList.contains('dock-button'))toggleTask(b.dataset.open);else openApp(b.dataset.open);
});
document.querySelectorAll('[data-settings]').forEach(b=>b.addEventListener('click',()=>selectSettings(b.dataset.settings)));

for(const w of wins){
  w.addEventListener('pointerdown',()=>focus(w));
  w.querySelectorAll('[data-action]').forEach(b=>b.addEventListener('click',()=>{
    if(b.dataset.action==='max')maximizeApp(w);
    else if(b.dataset.action==='min')minimizeApp(w.id);
    else closeApp(w.id);
  }));
  const bar=w.querySelector('.titlebar');
  bar.addEventListener('dblclick',e=>{if(!e.target.closest('button'))maximizeApp(w);});
  bar.addEventListener('pointerdown',e=>{
    if(e.button!==0||e.target.closest('button')||w.classList.contains('max')||desktop.clientWidth<=700)return;
    e.preventDefault();const initialX=e.clientX,initialY=e.clientY,x=w.offsetLeft,y=w.offsetTop,pointer=e.pointerId;
    bar.setPointerCapture(pointer);
    const move=ev=>{
      const m=margin();
      w.style.left=Math.max(m,Math.min(desktop.clientWidth-w.offsetWidth-m,x+ev.clientX-initialX))+'px';
      w.style.top=Math.max(topHeight()+m,Math.min(desktop.clientHeight-w.offsetHeight-m,y+ev.clientY-initialY))+'px';
    };
    const end=()=>{bar.removeEventListener('pointermove',move);bar.removeEventListener('pointerup',end);bar.removeEventListener('pointercancel',end);};
    bar.addEventListener('pointermove',move);bar.addEventListener('pointerup',end);bar.addEventListener('pointercancel',end);
  });
}
let wasCompact=desktop.clientWidth<=700;
window.addEventListener('resize',()=>{
  const compact=desktop.clientWidth<=700;
  for(const w of wins)if(!w.hidden){if((compact||wasCompact!==compact)&&!w.classList.contains('max'))centerWindow(w);else clampWindow(w);}
  wasCompact=compact;
});
