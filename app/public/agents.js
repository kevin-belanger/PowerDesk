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
      if(a.agentCount)box.append(el('p','',a.agentCount+' exécution(s) autonome(s)'));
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
          if(!confirm('Supprimer définitivement « '+a.name+' » ?\n\nLes conversations de ce compte ('+count+'), leur historique et leurs fichiers seront conservés, mais n’auront plus de moteur attribué. Les sessions natives, les identifiants locaux, le conteneur et son volume personnel seront supprimés.\n\nLes autres comptes, les environnements, /shared et ton abonnement ne sont pas supprimés.\n\nCette action est irréversible.'))return;
          managedMessage('Suppression du compte…');
          const result=await agentApi(base+'/remove',{});
          managedInfo.delete(a.id);
          await loadManagedAccounts();
          await loadAgentConversations();
          if(!$('agentSetup').hidden)await loadAgentChoices();
          managedMessage('Compte supprimé, '+result.preservedConversations+' conversation(s) et '+(result.preservedAgents||0)+' exécution(s) conservée(s), sans moteur.');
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

let agentCreateBusy=false,agentChoicesGeneration=0,agentPreset=null,readAgentConnectorGrants=()=>[];
async function loadAgentChoices(){
  if(agentCreateBusy)return;
  const request=++agentChoicesGeneration,select=$('agentAccount'),allowed=$('agentAllowed');
  const preset=agentPreset,old=preset?.accountId||select.value,projectId=preset?.projectId??$('agentProject').value,checks=new Set([...allowed.querySelectorAll('input:checked')].map(i=>i.value));
  $('agentSetupStatus').textContent='Chargement des comptes et environnements…';
  try{
    const [accounts,local,remote,projects]=await Promise.all([agentApi('/accounts'),envApi('/api/environments').catch(()=>[]),envApi('/api/remote-environments').catch(()=>[]),agentApi('/projects')]);
    if(request!==agentChoicesGeneration)return;
    select.replaceChildren();
    const available=accounts.filter(a=>a.state!=='deleting');
    for(const a of available){const opt=el('option','',a.name+' · '+a.provider);opt.value=a.id;select.append(opt);}
    if(available.some(a=>a.id===old))select.value=old;
    const projectSelect=$('agentProject'),none=el('option','','Sans projet');none.value='';projectSelect.replaceChildren(none);
    for(const project of projects.filter(p=>!p.archived)){const option=el('option','',project.name);option.value=project.id;projectSelect.append(option);}
    if(projects.some(p=>p.id===projectId&&!p.archived))projectSelect.value=projectId;
    allowed.replaceChildren();
    const envs=[...remote,...local].filter(i=>i.state!=='unconfigured');
    for(const item of envs){
      const label=el('label'),check=el('input');check.type='checkbox';check.value=item.id;check.checked=checks.has(item.id);
      const detail=el('span','resource-choice-text',item.name);if(typeof resourceSummary==='function')detail.append(el('small','small-copy',[resourceSummary(item),item.description].filter(Boolean).join(' · ')));label.append(check,detail);allowed.append(label);
    }
    if(!envs.length)allowed.append(el('p','small-copy','Aucun environnement configuré. Les accès MCP sont facultatifs.'));
    if(typeof renderConnectorGrants==='function'){const read=await renderConnectorGrants($('agentConnectorAllowed'),readAgentConnectorGrants()||[]);if(request!==agentChoicesGeneration)return;readAgentConnectorGrants=read;}
    if(agentPreset===preset)agentPreset=null;
    $('agentCreate').querySelector('button[type=submit]').disabled=!available.length;
    $('agentSetupStatus').textContent=!available.length?'Crée et connecte d’abord un compte dédié dans Comptes IA.':'Les accès MCP supplémentaires sont facultatifs ; les ressources du projet sont héritées.';
  }catch(e){if(request===agentChoicesGeneration)$('agentSetupStatus').textContent=e.message;}
}
$('agentOpenAccounts').addEventListener('click',()=>openApp('aiAccounts'));
$('agentNewEnvironment').addEventListener('click',()=>beginEnvironmentCreation({origin:'agentSetup',context:'Le nouvel environnement sera disponible dans les accès de la conversation.',onCreated:()=>loadAgentChoices()}));
$('agentReloadChoices').addEventListener('click',loadAgentChoices);
$('agentCancelCreate').addEventListener('click',()=>closeApp('agentSetup'));
$('agentCreate').addEventListener('submit',async e=>{
  e.preventDefault();if(agentCreateBusy)return;agentCreateBusy=true;const button=e.target.querySelector('button[type=submit]');button.disabled=true;
  try{
    const c=await agentApi('/conversations',{accountId:$('agentAccount').value,name:$('agentName').value,projectId:$('agentProject').value||null,instructions:$('agentInstructions').value,environmentIds:[...$('agentAllowed').querySelectorAll('input:checked')].map(i=>i.value),connectorGrants:readAgentConnectorGrants()||[]});
    $('agentName').value='';$('agentProject').value='';$('agentInstructions').value='';$('agentAllowed').querySelectorAll('input:checked').forEach(i=>i.checked=false);readAgentConnectorGrants=()=>[];
    if(typeof wbRememberAccount==='function')wbRememberAccount(c.accountId);
    closeApp('agentSetup',{completed:true});if(typeof openWorkbenchChat!=='function')openApp('agents');await loadAgentConversations(c.id);
  }catch(e){$('agentSetupStatus').textContent=e.message;}finally{agentCreateBusy=false;button.disabled=false;}
});
