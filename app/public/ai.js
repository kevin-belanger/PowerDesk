let advancedMode='codex',aiAttempt=null,aiPoll=null,aiWorking=false,aiHostPort=8085,claudeItems=[],claudeGeneration=0;
const aiBase='/api/ai';
async function aiApi(path,body){
  const r=await fetch(aiBase+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await r.json();if(!r.ok)throw Error(data.error||'Erreur du fournisseur');return data;
}
const aiMessage=(text)=>{$('aiStatus').textContent=text;};
function updateAiTunnel(){
  const port=Number($('aiPort').value);
  const direct=location.protocol==='http:'&&location.hostname==='127.0.0.1'&&Number(location.port||80)===port;
  $('aiTunnel').hidden=direct;
  $('aiTunnelCommand').textContent='ssh -N -L '+port+':127.0.0.1:'+aiHostPort+' utilisateur@adresse-du-vps';
}
if(location.protocol==='http:'&&location.hostname==='127.0.0.1'&&Number(location.port)>=1024)$('aiPort').value=location.port;
$('aiPort').addEventListener('input',updateAiTunnel);
function aiAction(label,fn,primary=false){
  const btn=commandButton(label,async()=>{
    btn.disabled=true;
    try{await fn();}catch(e){aiMessage(e.message);}
    finally{btn.disabled=false;}
  },primary);
  return btn;
}
async function loadOpenai(){
  try{
    const {accounts,sshPort}=await aiApi('/accounts');aiHostPort=sshPort;updateAiTunnel();
    const list=$('aiList');list.replaceChildren();
    if(!accounts.length)list.append(el('p','empty-env','Aucun compte ChatGPT connecté.'));
    for(const account of accounts){
      const box=el('div','ai-account'),actions=el('div','ai-actions'),testArea=el('div','ai-actions');
      box.append(el('strong','',account.label),el('p','', [account.email,account.connected?(account.plan?'Abonnement autorisé':'Abonnement non autorisé'):'Déconnecté'].filter(Boolean).join(' · ')));
      const base='/accounts/'+account.id;
      actions.append(aiAction('Renommer',async()=>{
        const label=prompt('Nouveau nom du compte',account.label);if(label?.trim()){await aiApi(base+'/rename',{label});await loadOpenai();}
      }),aiAction('Reconnecter',()=>beginAi(account.id)));
      if(account.connected)actions.append(aiAction('Déconnecter',async()=>{
        if(!confirm('Déconnecter ce compte ChatGPT ?'))return;
        const result=await aiApi(base+'/logout',{});await loadOpenai();
        aiMessage(result.revoked?'Compte déconnecté.':'Jetons locaux effacés. Révocation non confirmée par OpenAI : vérifie les autorisations dans ton compte.');
      }));
      else actions.append(aiAction('Retirer',async()=>{
        if(!confirm('Retirer ce compte de PowerPilot AI ?'))return;
        await aiApi(base+'/remove',{});await loadOpenai();
      }));
      if(account.connected&&account.plan)actions.append(aiAction('Charger les modèles',async()=>{
        const models=await aiApi(base+'/models');
        testArea.replaceChildren();
        if(!models.length){testArea.append(el('p','','Aucun modèle disponible pour ce compte.'));return;}
        const select=el('select');select.setAttribute('aria-label','Modèle ChatGPT');
        for(const model of models){const opt=el('option','',model.name);opt.value=model.id;select.append(opt);}
        testArea.append(select,aiAction('Tester (quota)',async()=>{
          if(!confirm('Envoyer une courte requête avec ton abonnement ChatGPT ?'))return;
          aiMessage('Test en cours…');const result=await aiApi(base+'/test',{model:select.value});aiMessage('Réponse ChatGPT : '+result.text);
        },true));
      }));
      box.append(actions,testArea);list.append(box);
    }
  }catch(e){aiMessage(e.message);}
}
function clearAiAttempt(){
  clearTimeout(aiPoll);aiPoll=null;aiAttempt=null;$('aiAttempt').hidden=true;
  $('aiAuthLink').removeAttribute('href');$('aiConnectButton').disabled=false;$('aiCancel').disabled=false;
}
async function pollAi(id){
  if(aiAttempt!==id)return;
  try{
    const result=await aiApi('/login/'+id);
    if(aiAttempt!==id)return;
    $('aiAttemptStatus').textContent=result.status==='exchanging'?'Validation de la connexion…':'En attente de l’autorisation dans le navigateur…';
    $('aiCancel').disabled=result.status==='exchanging';
    if(result.status==='done'||result.status==='error'){
      clearAiAttempt();await loadOpenai();aiMessage(result.message);if(result.firstPlan)alert('Tu utilises ton abonnement ChatGPT. Les requêtes admissibles utilisent son quota ou tes crédits. Tu peux gérer ces limites dans les paramètres ChatGPT.');return;
    }
  }catch(e){if(aiAttempt===id){clearAiAttempt();aiMessage(e.message);}return;}
  aiPoll=setTimeout(()=>pollAi(id),1500);
}
async function beginAi(accountId){
  if(aiAttempt||aiWorking){aiMessage('Une connexion est déjà en cours.');return;}
  const port=Number($('aiPort').value);
  if(!Number.isInteger(port)||port<1024||port>65535){aiMessage('Port local invalide.');return;}
  aiWorking=true;$('aiConnectButton').disabled=true;
  try{
    const data=await aiApi('/login',{accountId,label:$('aiName').value.trim(),port});
    aiAttempt=data.attemptId;$('aiAuthLink').href=data.url;$('aiAttempt').hidden=false;
    $('aiAttemptStatus').textContent='Ouvre la connexion ChatGPT lorsque ton tunnel est prêt.';
    aiMessage('');aiPoll=setTimeout(()=>pollAi(data.attemptId),1500);
  }catch(e){aiMessage(e.message);$('aiConnectButton').disabled=false;}
  finally{aiWorking=false;}
}
$('aiConnect').addEventListener('submit',e=>{e.preventDefault();beginAi();});
$('aiCancel').addEventListener('click',async()=>{
  if(!aiAttempt)return;
  const id=aiAttempt;
  try{await aiApi('/login/'+id+'/cancel',{});if(aiAttempt===id)clearAiAttempt();aiMessage('Connexion annulée.');}
  catch(e){aiMessage(e.message);}
});
const claudePrefix='export PATH="$HOME/.local/bin:$PATH"; ';
const claudeInstall=claudePrefix+'if ! command -v curl >/dev/null || ! command -v bash >/dev/null; then if command -v apt-get >/dev/null; then if [ "$(id -u)" = 0 ]; then apt-get update && apt-get install -y curl bash; else sudo apt-get update && sudo apt-get install -y curl bash; fi; elif command -v apk >/dev/null; then apk add --no-cache curl bash; fi; fi; if command -v curl >/dev/null && command -v bash >/dev/null; then curl -fsSL https://claude.ai/install.sh | bash; else echo "Installe curl et bash avant de continuer."; fi';
function selectedClaude(){return claudeItems.find(item=>item.id===$('claudeTarget').value);}
async function loadClaude(preferredId){
  const select=$('claudeTarget'),previous=preferredId||select.value,generation=++claudeGeneration;
  $('claudeStatus').textContent='Chargement des environnements…';
  const results=await Promise.allSettled([envApi('/api/environments'),envApi('/api/remote-environments')]);
  if(generation!==claudeGeneration)return;
  claudeItems=results.flatMap(r=>r.status==='fulfilled'&&Array.isArray(r.value)?r.value:[]).filter(item=>item.id&&item.state!=='unconfigured');
  select.replaceChildren();
  for(const item of claudeItems){const option=el('option','',item.name+(item.state==='exited'?' · arrêté':''));option.value=item.id;select.append(option);}
  if(claudeItems.some(item=>item.id===previous))select.value=previous;
  if(!claudeItems.length){$('claudeAccount').replaceChildren(el('p','','Aucun environnement configuré.'));$('claudeStatus').textContent=results.some(r=>r.status==='rejected')?'Certains environnements ne sont pas accessibles.':'';return;}
  await inspectClaude();
}
async function inspectClaude(){
  const item=selectedClaude(),generation=++claudeGeneration,box=$('claudeAccount'),status=$('claudeStatus');
  if(!item)return;
  const base='/claude/'+item.id;
  if(item.state==='exited'||item.state==='created'){
    box.replaceChildren(el('p','','Ce conteneur est arrêté.'),commandButton('Démarrer le conteneur',async()=>{
      try{await envApi('/api/environments/'+item.id+'/start',{});await loadClaude(item.id);}catch(e){status.textContent=e.message;}
    },true));status.textContent='';return;
  }
  box.replaceChildren(el('p','','Vérification de Claude Code…'));status.textContent='';
  function action(label,fn,primary=false){const b=commandButton(label,async()=>{
    b.disabled=true;
    try{await fn();}catch(e){if(generation===claudeGeneration)status.textContent=e.message;}
    finally{b.disabled=false;}
  },primary);return b;}
  try{
    const info=await aiApi(base+'/status');if(generation!==claudeGeneration)return;
    const actions=el('div','ai-actions');
    box.replaceChildren(el('strong','',info.installed?'Claude Code installé':'Claude Code non installé'),el('p','',info.connected?[info.email,info.method,info.subscription].filter(Boolean).join(' · ')||'Connecté':'Non connecté'));
    if(!info.installed)actions.append(action('Installer dans le terminal',()=>{
      if(confirm('Installer Claude Code sur '+item.name+' avec l’installateur officiel ?'))openTerminal(item,claudeInstall);
    },true));
    else {
      actions.append(action('Connexion Claude Code',()=>openTerminal(item,claudePrefix+'claude auth login'),true));
      if(info.connected){
        actions.append(action('Déconnecter',async()=>{if(confirm('Déconnecter Claude Code de '+item.name+' ?')){await aiApi(base+'/logout',{});await inspectClaude();}}));
        if(info.method==='claude.ai')actions.append(action('Tester (quota)',async()=>{
          if(!confirm('Envoyer un court test via Claude Code ?'))return;
          status.textContent='Test en cours…';const response=await aiApi(base+'/test',{});
          if(generation===claudeGeneration)status.textContent='Réponse Claude : '+response.text;
        }));
      }
    }
    actions.append(action('Terminal',()=>openTerminal(item)),action('Actualiser',inspectClaude));box.append(actions);
  }catch(e){if(generation===claudeGeneration){box.replaceChildren(el('p','',e.message));box.append(action('Terminal',()=>openTerminal(item)),action('Actualiser',inspectClaude));}}
}
$('claudeTarget').addEventListener('change',inspectClaude);
function loadAdvancedIntegrations(preferredId){return advancedMode==='openai'?loadOpenai():advancedMode==='claude'?loadClaude(preferredId):loadCodex(preferredId);}
function setAdvancedMode(mode,preferredId){
  advancedMode=mode;
  document.querySelectorAll('[data-ai-mode]').forEach(b=>{const selected=b.dataset.aiMode===mode;b.classList.toggle('selected',selected);b.setAttribute('aria-pressed',String(selected));});
  $('aiOpenai').hidden=mode!=='openai';$('aiClaude').hidden=mode!=='claude';$('aiCodex').hidden=mode!=='codex';
  return loadAdvancedIntegrations(preferredId);
}
function createEnvironmentForAi(provider){
  beginEnvironmentCreation({
    origin:'advancedIntegrations',
    context:'L’environnement créé sera sélectionné dans la connexion '+(provider==='codex'?'Codex':'Claude Code')+'.',
    onCreated:item=>setAdvancedMode(provider,item.id)
  });
}
$('advancedRefresh').addEventListener('click',()=>loadAdvancedIntegrations());
document.querySelectorAll('[data-ai-mode]').forEach(b=>b.addEventListener('click',()=>setAdvancedMode(b.dataset.aiMode)));
$('claudeNewEnvironment').addEventListener('click',()=>createEnvironmentForAi('claude'));
updateAiTunnel();
