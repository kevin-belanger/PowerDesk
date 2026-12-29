const agentApi=(path,body)=>envApi('/api/agents'+path,body);
const managedMessage=text=>{$('managedStatus').textContent=text;};
const agentMessage=text=>{$('agentStatus').textContent=text;};
let managedAttempt=null,managedPoll=null,managedBusy=false,managedRefreshTimer=null;
const managedStates={new:'À préparer',preparing:'Installation en cours…',running:'Disponible',sleeping:'En veille',error:'Erreur'};
const managedInfo=new Map();
function managedAction(label,fn,primary=false){
  const button=commandButton(label,async()=>{button.disabled=true;try{await fn();}catch(e){managedMessage(e.message);}finally{button.disabled=false;}},primary);
  return button;
}
async function loadManagedAccounts(){
  if(managedBusy)return;
  managedBusy=true;clearTimeout(managedRefreshTimer);
  try{
    const accounts=await agentApi('/accounts'),list=$('managedAccounts');
    list.replaceChildren();
    if(!accounts.length)list.append(el('p','empty-env','Aucun compte dédié.'));
    for(const a of accounts){
      const box=el('div','ai-account'),actions=el('div','ai-actions'),info=managedInfo.get(a.id),base='/accounts/'+a.id;
      box.append(el('strong','',a.name+' · '+(a.provider==='codex'?'Codex':'Claude Code')),el('p','',managedStates[a.state]||a.state));
      if(a.error)box.append(el('p','',a.error));
      if(info)box.append(el('p','',info.connected?[info.email,info.subscription,'Connecté'].filter(Boolean).join(' · '):'Non connecté'));
      if(a.state!=='preparing'){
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
      box.append(actions);list.append(box);
    }
    if(accounts.some(a=>a.state==='preparing')){
      managedRefreshTimer=setTimeout(()=>{if(!$('aiAccounts').hidden&&aiMode==='managed')loadManagedAccounts();},2000);
    }
  }catch(e){managedMessage(e.message);}
  finally{managedBusy=false;}
}
$('managedCreate').addEventListener('submit',async e=>{
  e.preventDefault();const btn=e.target.querySelector('button');btn.disabled=true;
  try{await agentApi('/accounts',{name:$('managedName').value,provider:$('managedProvider').value});$('managedName').value='';managedMessage('Installation lancée en arrière-plan.');await loadManagedAccounts();}
  catch(e){managedMessage(e.message);}finally{btn.disabled=false;}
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

let agentSelected='',agentTimer=null,agentGeneration=0,agentRendering='',agentSending=false;
const agentStates={sleeping:'En veille · session conservée',running:'En cours…',interrupted:'Interrompue · reprise possible',error:'Erreur · reprise possible'};
async function loadAgentConversations(){
  try{
    const list=await agentApi('/conversations'),select=$('agentConversation');
    const old=agentSelected;select.replaceChildren();
    const empty=el('option','','Choisir une conversation');empty.value='';select.append(empty);
    for(const c of list){const opt=el('option','',c.name+(c.status==='running'?' · en cours':''));opt.value=c.id;select.append(opt);}
    if(list.some(c=>c.id===old))select.value=old;
    else if(list.length)select.value=list[0].id;
    await selectAgent(select.value);
  }catch(e){agentMessage(e.message);}
}
async function selectAgent(id){
  clearTimeout(agentTimer);agentSelected=id;agentRendering='';agentGeneration++;
  $('agentCreate').hidden=true;$('agentSend').hidden=!id;
  if(!id){$('agentTranscript').replaceChildren(el('p','','Crée une conversation pour démarrer.'));agentMessage('');return;}
  await refreshAgent(agentGeneration);
}
async function refreshAgent(generation){
  if(generation!==agentGeneration||!agentSelected||$('agents').hidden)return;
  try{
    const c=await agentApi('/conversations/'+agentSelected);
    if(generation!==agentGeneration)return;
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
$('agentRefresh').addEventListener('click',loadAgentConversations);
$('agentNew').addEventListener('click',async()=>{
  clearTimeout(agentTimer);agentGeneration++;$('agentCreate').hidden=false;$('agentSend').hidden=true;
  try{
    const [accounts,local,remote]=await Promise.all([agentApi('/accounts'),envApi('/api/environments').catch(()=>[]),envApi('/api/remote-environments').catch(()=>[])]);
    const select=$('agentAccount');select.replaceChildren();
    for(const a of accounts){const opt=el('option','',a.name+' · '+a.provider);opt.value=a.id;select.append(opt);}
    const allowed=$('agentAllowed');allowed.replaceChildren();
    for(const item of [...remote,...local].filter(i=>i.state!=='unconfigured')){
      const label=el('label'),check=el('input');check.type='checkbox';check.value=item.id;label.append(check,document.createTextNode(item.name));allowed.append(label);
    }
    if(!accounts.length)agentMessage('Crée et connecte d’abord un compte dans Comptes IA.');else agentMessage('Les accès MCP sont facultatifs.');
  }catch(e){agentMessage(e.message);}
});
$('agentCancelCreate').addEventListener('click',()=>selectAgent(agentSelected));
$('agentCreate').addEventListener('submit',async e=>{
  e.preventDefault();const button=e.target.querySelector('button[type=submit]');button.disabled=true;
  try{
    const c=await agentApi('/conversations',{accountId:$('agentAccount').value,name:$('agentName').value,instructions:$('agentInstructions').value,environmentIds:[...$('agentAllowed').querySelectorAll('input:checked')].map(i=>i.value)});
    agentSelected=c.id;$('agentName').value='';$('agentInstructions').value='';await loadAgentConversations();
  }catch(e){agentMessage(e.message);}finally{button.disabled=false;}
});
$('agentSend').addEventListener('submit',async e=>{
  e.preventDefault();if(!agentSelected||agentSending)return;
  agentSending=true;$('agentSendButton').disabled=true;
  try{await agentApi('/conversations/'+agentSelected+'/send',{text:$('agentPrompt').value});$('agentPrompt').value='';agentMessage('Démarrage du moteur IA…');}
  catch(e){agentMessage(e.message);}finally{agentSending=false;clearTimeout(agentTimer);refreshAgent(agentGeneration);}
});
$('agentStop').addEventListener('click',async()=>{try{await agentApi('/conversations/'+agentSelected+'/stop',{});agentMessage('Interruption demandée…');}catch(e){agentMessage(e.message);}});
