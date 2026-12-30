const agentApi=(path,body)=>envApi('/api/agents'+path,body);
const managedMessage=text=>{$('managedStatus').textContent=text;};
const agentMessage=text=>{$('agentStatus').textContent=text;};
let managedAttempt=null,managedPoll=null,managedLoadGeneration=0,managedRefreshTimer=null,managedCreateBusy=false;
const managedStates={new:'À préparer',preparing:'Installation en cours…',running:'Disponible',sleeping:'En veille',error:'Erreur',deleting:'Suppression en cours…'};
const managedInfo=new Map();
function managedAction(label,fn,primary=false){
  const button=commandButton(label,async()=>{button.disabled=true;try{await fn();}catch(e){managedMessage(e.message);}finally{button.disabled=false;}},primary);
  return button;
}
async function loadManagedAccounts(){
  const generation=++managedLoadGeneration;clearTimeout(managedRefreshTimer);
  try{
    const accounts=await agentApi('/accounts'),list=$('managedAccounts');
    if(generation!==managedLoadGeneration)return;
    list.replaceChildren();
    if(!accounts.length)list.append(el('p','empty-env','Aucun compte dédié.'));
    for(const a of accounts){
      const box=el('div','ai-account'),actions=el('div','ai-actions'),info=managedInfo.get(a.id),base='/accounts/'+a.id;
      box.append(el('strong','',a.name+' · '+(a.provider==='codex'?'Codex':'Claude Code')),el('p','',managedStates[a.state]||a.state));
      const count=a.conversationCount||0;
      box.append(el('p','',count+' conversation'+(count===1?'':'s')));
      if(a.error)box.append(el('p','',a.error));
      if(info)box.append(el('p','',info.connected?[info.email,info.subscription,'Connecté'].filter(Boolean).join(' · '):'Non connecté'));
      if(!['preparing','deleting'].includes(a.state)){
        if(['error','new'].includes(a.state))actions.append(managedAction('Préparer',async()=>{await agentApi(base+'/prepare',{});await loadManagedAccounts();},true));
        else{
          actions.append(managedAction('Vérifier la connexion',async()=>{
            managedMessage('Vérification du compte…');const status=await agentApi(base+'/status');managedInfo.set(a.id,status);if(status.attempt)showManagedLogin(status.attempt,a.id);managedMessage('');await loadManagedAccounts();
          }));
          if(!info?.connected)actions.append(managedAction('Connecter',async()=>{
            if(a.provider==='claude'){openTerminal({id:'ai-'+a.id,name:a.name},'claude auth login');managedMessage('Termine la connexion dans le terminal, puis vérifie le compte.');}
            else {if(managedAttempt)throw Error('Une connexion est déjà en cours.');const attempt=await agentApi(base+'/login',{});showManagedLogin(attempt,a.id);}
          },true));
          if(info?.connected)actions.append(managedAction('Déconnecter',async()=>{if(confirm('Déconnecter '+a.name+' ?')){await agentApi(base+'/logout',{});managedInfo.delete(a.id);await loadManagedAccounts();}}));
          actions.append(managedAction('Terminal',()=>openTerminal({id:'ai-'+a.id,name:a.name})));
        }
      }
      if(a.state!=='deleting'){
        const remove=managedAction('Supprimer',async()=>{
          if(!confirm('Supprimer définitivement « '+a.name+' » ?\n\nToutes les conversations de ce compte ('+count+'), leur historique, leurs fichiers de travail et les identifiants locaux seront perdus. Le conteneur et son volume seront supprimés.\n\nLes autres comptes, les environnements, /shared et ton abonnement ne sont pas supprimés.\n\nCette action est irréversible.'))return;
          managedMessage('Suppression du compte…');
          const result=await agentApi(base+'/remove',{});
          managedInfo.delete(a.id);
          await loadManagedAccounts();
          await loadAgentConversations();
          if(!$('agentSetup').hidden)await loadAgentChoices();
          managedMessage('Compte supprimé, '+result.deletedConversations+' conversation(s) supprimée(s).');
        });
        remove.classList.add('danger');
        if(a.state==='preparing'){remove.disabled=true;remove.title='Attends la fin de la préparation du compte.';}
        actions.append(remove);
      }
      box.append(actions);list.append(box);
    }
    if(accounts.some(a=>['preparing','deleting'].includes(a.state))){
      managedRefreshTimer=setTimeout(()=>{if(!$('aiAccounts').hidden)loadManagedAccounts();},2000);
    }
  }catch(e){if(generation===managedLoadGeneration)managedMessage(e.message);}
}
$('aiRefresh').addEventListener('click',loadManagedAccounts);
$('managedNew').addEventListener('click',()=>{
  $('managedCreateStatus').textContent='';openApp('accountCreate');
});
$('managedCreateCancel').addEventListener('click',()=>closeApp('accountCreate'));
$('managedCreate').addEventListener('submit',async e=>{
  e.preventDefault();if(managedCreateBusy)return;
  const provider=$('managedProvider').value;
  managedCreateBusy=true;const btn=$('managedCreateSubmit');btn.disabled=true;
  $('managedCreateStatus').textContent='Création du compte…';
  try{
    await agentApi('/accounts',{name:$('managedName').value,provider});$('managedName').value='';
    closeApp('accountCreate',{completed:true});openApp('aiAccounts');await loadManagedAccounts();
    managedMessage('Installation lancée en arrière-plan.');
    if(!$('agentSetup').hidden)loadAgentChoices();
  }catch(e){$('managedCreateStatus').textContent=e.message;}finally{managedCreateBusy=false;btn.disabled=false;}
});
function showManagedLogin(attempt,accountId){
  clearTimeout(managedPoll);
  if(attempt.status!=='pending'&&attempt.status!=='starting'){
    managedAttempt=null;$('managedLogin').hidden=true;managedMessage(attempt.message);managedInfo.delete(accountId);loadManagedAccounts();return;
  }
  managedAttempt={id:attempt.attemptId,accountId};
  $('managedLogin').hidden=false;$('managedCode').textContent=attempt.userCode||'';
  $('managedLink').hidden=!attempt.verificationUrl;$('managedCopy').hidden=!attempt.userCode;
  if(attempt.verificationUrl)$('managedLink').href=attempt.verificationUrl;
  managedPoll=setTimeout(async()=>{
    if(managedAttempt?.id!==attempt.attemptId)return;
    try{const result=await agentApi('/login/'+attempt.attemptId);if(managedAttempt?.id===attempt.attemptId)showManagedLogin(result,accountId);}
    catch(e){managedAttempt=null;$('managedLogin').hidden=true;managedMessage(e.message);}
  },1200);
}
$('managedCopy').addEventListener('click',async()=>{try{await navigator.clipboard.writeText($('managedCode').textContent);managedMessage('Code copié.');}catch{managedMessage('Sélectionne le code et copie-le.');}});
$('managedCancel').addEventListener('click',async()=>{if(!managedAttempt)return;try{const {id,accountId}=managedAttempt;showManagedLogin(await agentApi('/login/'+id+'/cancel',{}),accountId);}catch(e){managedMessage(e.message);}});

let agentSelected='',agentTimer=null,agentGeneration=0,agentRendering='',agentSending=false,agentCreateBusy=false,agentChoicesGeneration=0,agentListGeneration=0;
let agentConversations=[],agentListTimer=null;
const agentDrafts=new Map();
const agentStates={sleeping:'En veille · session conservée',running:'En cours…',interrupted:'Interrompue · reprise possible',error:'Erreur · reprise possible'};
const agentListStates={sleeping:'En veille',running:'En cours',interrupted:'Interrompue',error:'Erreur'};
function renderAgentNavigation(){
  const select=$('agentConversation'),list=$('agentConversationList');
  select.replaceChildren();list.replaceChildren();
  if(!agentConversations.length)list.append(el('p','small-copy','Aucune conversation.'));
  const empty=el('option','','Choisir une conversation');empty.value='';select.append(empty);
  for(const c of agentConversations){
    const opt=el('option','',c.name+(c.status==='running'?' · en cours':''));opt.value=c.id;select.append(opt);
    const button=el('button','conversation-item'+(c.id===agentSelected?' selected':''));
    button.type='button';button.setAttribute('aria-pressed',String(c.id===agentSelected));
    button.append(el('strong','',c.name),el('small','',agentListStates[c.status]||c.status));
    button.addEventListener('click',()=>selectAgent(c.id));list.append(button);
  }
  select.value=agentSelected;
  $('agentConversationTitle').textContent=agentConversations.find(c=>c.id===agentSelected)?.name||'Aucune conversation';
}
async function loadAgentConversations(preferredId){
  clearTimeout(agentListTimer);
  const request=++agentListGeneration;
  try{
    const list=await agentApi('/conversations');
    if(request!==agentListGeneration)return;
    agentConversations=list;
    for(const id of agentDrafts.keys())if(!list.some(c=>c.id===id))agentDrafts.delete(id);
    const preferred=preferredId||agentSelected;
    await selectAgent(list.some(c=>c.id===preferred)?preferred:list[0]?.id||'');
  }catch(e){agentMessage(e.message);}
  finally{if(request===agentListGeneration&&!$('agents').hidden)agentListTimer=setTimeout(syncAgentList,5000);}
}
async function syncAgentList(){
  if($('agents').hidden)return;
  const request=agentListGeneration;
  try{
    const list=await agentApi('/conversations');
    if(request!==agentListGeneration)return;
    if(JSON.stringify(list)!==JSON.stringify(agentConversations)){
      agentConversations=list;
      for(const id of agentDrafts.keys())if(!list.some(c=>c.id===id))agentDrafts.delete(id);
      if(agentSelected&&!list.some(c=>c.id===agentSelected))await selectAgent(list[0]?.id||'');
      else renderAgentNavigation();
    }
  }catch{}
  finally{if(request===agentListGeneration&&!$('agents').hidden)agentListTimer=setTimeout(syncAgentList,5000);}
}
async function selectAgent(id){
  clearTimeout(agentTimer);
  if(id!==agentSelected){
    if(agentSelected&&agentConversations.some(c=>c.id===agentSelected))agentDrafts.set(agentSelected,$('agentPrompt').value);
    $('agentPrompt').value=agentDrafts.get(id)||'';
    agentRendering='';
  }
  agentSelected=id;agentGeneration++;renderAgentNavigation();$('agentStop').hidden=true;
  $('agentSend').hidden=!id;$('agentSendButton').disabled=!id||agentSending||agentConversations.find(c=>c.id===id)?.status==='running';
  if(!id){$('agentTranscript').replaceChildren(el('p','','Crée une conversation pour démarrer.'));agentMessage('');return;}
  await refreshAgent(agentGeneration);
}
async function refreshAgent(generation){
  if(generation!==agentGeneration||!agentSelected||$('agents').hidden)return;
  try{
    const c=await agentApi('/conversations/'+agentSelected);
    if(generation!==agentGeneration)return;
    const cached=agentConversations.find(row=>row.id===c.id);
    if(cached&&cached.status!==c.status){cached.status=c.status;renderAgentNavigation();}
    const running=c.status==='running',history=[...c.messages,...(c.partial?[{role:'assistant',text:c.partial}]:[])];
    const signature=JSON.stringify(history);
    if(signature!==agentRendering){
      const transcript=$('agentTranscript'),atBottom=transcript.scrollHeight-transcript.scrollTop-transcript.clientHeight<80;
      transcript.replaceChildren();
      if(!history.length)transcript.append(el('p','','Dossier de travail prêt au premier message.'));
      for(const m of history){const item=el('div','agent-message '+m.role);item.append(el('strong','',m.role==='user'?'Toi':'Agent'),document.createTextNode(m.text));transcript.append(item);}
      if(atBottom||!agentRendering)transcript.scrollTop=transcript.scrollHeight;agentRendering=signature;
    }
    $('agentSendButton').disabled=running||agentSending;$('agentStop').hidden=!running;
    agentMessage((agentStates[c.status]||c.status)+(c.error?' — '+c.error:''));
  }catch(e){if(generation===agentGeneration)agentMessage(e.message);}
  finally{if(generation===agentGeneration&&!$('agents').hidden)agentTimer=setTimeout(()=>refreshAgent(generation),1500);}
}
$('agentConversation').addEventListener('change',()=>selectAgent($('agentConversation').value));
$('agentRefresh').addEventListener('click',()=>loadAgentConversations());
$('agentNew').addEventListener('click',()=>openApp('agentSetup'));
async function loadAgentChoices(){
  if(agentCreateBusy)return;
  const request=++agentChoicesGeneration,select=$('agentAccount'),allowed=$('agentAllowed');
  const old=select.value,checks=new Set([...allowed.querySelectorAll('input:checked')].map(i=>i.value));
  $('agentSetupStatus').textContent='Chargement des comptes et environnements…';
  try{
    const [accounts,local,remote]=await Promise.all([agentApi('/accounts'),envApi('/api/environments').catch(()=>[]),envApi('/api/remote-environments').catch(()=>[])]);
    if(request!==agentChoicesGeneration)return;
    select.replaceChildren();
    const available=accounts.filter(a=>a.state!=='deleting');
    for(const a of available){const opt=el('option','',a.name+' · '+a.provider);opt.value=a.id;select.append(opt);}
    if(available.some(a=>a.id===old))select.value=old;
    allowed.replaceChildren();
    const envs=[...remote,...local].filter(i=>i.state!=='unconfigured');
    for(const item of envs){
      const label=el('label'),check=el('input');check.type='checkbox';check.value=item.id;check.checked=checks.has(item.id);
      label.append(check,document.createTextNode(item.name));allowed.append(label);
    }
    if(!envs.length)allowed.append(el('p','small-copy','Aucun environnement configuré. Les accès MCP sont facultatifs.'));
    $('agentCreate').querySelector('button[type=submit]').disabled=!available.length;
    $('agentSetupStatus').textContent=!available.length?'Crée et connecte d’abord un compte dédié dans Comptes IA.':'Les accès MCP sont facultatifs.';
  }catch(e){if(request===agentChoicesGeneration)$('agentSetupStatus').textContent=e.message;}
}
$('agentOpenAccounts').addEventListener('click',()=>openApp('aiAccounts'));
$('agentNewEnvironment').addEventListener('click',()=>beginEnvironmentCreation({origin:'agentSetup',context:'Le nouvel environnement sera disponible dans les accès de la conversation.',onCreated:()=>loadAgentChoices()}));
$('agentReloadChoices').addEventListener('click',loadAgentChoices);
$('agentCancelCreate').addEventListener('click',()=>closeApp('agentSetup'));
$('agentCreate').addEventListener('submit',async e=>{
  e.preventDefault();if(agentCreateBusy)return;agentCreateBusy=true;const button=e.target.querySelector('button[type=submit]');button.disabled=true;
  try{
    const c=await agentApi('/conversations',{accountId:$('agentAccount').value,name:$('agentName').value,instructions:$('agentInstructions').value,environmentIds:[...$('agentAllowed').querySelectorAll('input:checked')].map(i=>i.value)});
    $('agentName').value='';$('agentInstructions').value='';$('agentAllowed').querySelectorAll('input:checked').forEach(i=>i.checked=false);
    closeApp('agentSetup',{completed:true});openApp('agents');await loadAgentConversations(c.id);
  }catch(e){$('agentSetupStatus').textContent=e.message;}finally{agentCreateBusy=false;button.disabled=false;}
});
$('agentSend').addEventListener('submit',async e=>{
  e.preventDefault();if(!agentSelected||agentSending)return;
  const id=agentSelected,text=$('agentPrompt').value;
  agentSending=true;$('agentSendButton').disabled=true;
  try{
    await agentApi('/conversations/'+id+'/send',{text});
    if(agentSelected===id){
      if($('agentPrompt').value===text)$('agentPrompt').value='';
      agentMessage('Démarrage du moteur IA…');
    }
    if(agentDrafts.get(id)===text)agentDrafts.delete(id);
  }catch(e){if(agentSelected===id)agentMessage(e.message);}
  finally{agentSending=false;clearTimeout(agentTimer);refreshAgent(agentGeneration);}
});
$('agentPrompt').addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();$('agentSend').requestSubmit();}});
$('agentStop').addEventListener('click',async()=>{try{await agentApi('/conversations/'+agentSelected+'/stop',{});agentMessage('Interruption demandée…');}catch(e){agentMessage(e.message);}});
