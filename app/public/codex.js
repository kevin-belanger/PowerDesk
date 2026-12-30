let codexItems=[],codexGeneration=0,codexAttempt=null,codexPoll=null,codexStarting=false;
const codexPrefix='export PATH="$HOME/.local/bin:$HOME/.codex/bin:$PATH"; ';
const codexInstall=codexPrefix+'if ! command -v curl >/dev/null; then if command -v apt-get >/dev/null; then if [ "$(id -u)" = 0 ]; then apt-get update && apt-get install -y curl ca-certificates tar gzip; else sudo apt-get update && sudo apt-get install -y curl ca-certificates tar gzip; fi; elif command -v apk >/dev/null; then apk add --no-cache curl ca-certificates tar gzip; fi; fi; if command -v curl >/dev/null; then curl -fsSL https://chatgpt.com/codex/install.sh | sh; else echo "Installe curl avant de continuer."; fi';
function selectedCodex(){return codexItems.find(item=>item.id===$('codexTarget').value);}
const codexMessage=message=>{$('codexStatus').textContent=message;};
function clearCodexAttempt(){
  clearTimeout(codexPoll);codexPoll=null;codexAttempt=null;
  $('codexAttempt').hidden=true;$('codexLink').removeAttribute('href');
  $('codexUserCode').textContent='';$('codexTarget').disabled=false;$('codexNewEnvironment').disabled=false;$('codexCancel').disabled=false;
}
function showCodexAttempt(attempt){
  clearTimeout(codexPoll);
  codexAttempt=attempt.attemptId;
  $('codexTarget').disabled=true;$('codexNewEnvironment').disabled=true;$('codexAttempt').hidden=false;
  $('codexAttemptMessage').textContent=attempt.status==='starting'?'Préparation du code…':'Ouvre le lien officiel, entre ce code et accepte la connexion.';
  const ready=attempt.status==='pending'&&!!attempt.userCode&&!!attempt.verificationUrl;
  $('codexUserCode').textContent=ready?attempt.userCode:'';
  $('codexUserCode').hidden=!ready;$('codexCopy').hidden=!ready;$('codexLink').hidden=!ready;
  if(ready)$('codexLink').href=attempt.verificationUrl;else $('codexLink').removeAttribute('href');
  codexPoll=setTimeout(()=>pollCodex(attempt.attemptId),1200);
}
async function pollCodex(id){
  if(codexAttempt!==id)return;
  try{
    const attempt=await aiApi('/codex/login/'+id);
    if(codexAttempt!==id)return;
    if(attempt.status==='pending'||attempt.status==='starting'){showCodexAttempt(attempt);return;}
    clearCodexAttempt();await inspectCodex();codexMessage(attempt.message);
  }catch(e){
    if(codexAttempt===id){clearCodexAttempt();codexMessage(e.message+' Actualise pour revoir l’état de la connexion.');}
  }
}
async function beginCodex(item){
  if(codexAttempt||codexStarting)return;
  codexStarting=true;$('codexTarget').disabled=true;$('codexNewEnvironment').disabled=true;codexMessage('Préparation de la connexion…');
  try{
    const attempt=await aiApi('/codex/'+item.id+'/login',{});
    if(attempt.status==='pending'||attempt.status==='starting'){
      $('codexAccount').replaceChildren(el('p','','Connexion Codex en cours…'));
      codexMessage('');showCodexAttempt(attempt);
    }else {codexStarting=false;clearCodexAttempt();await inspectCodex();codexMessage(attempt.message);}
  }catch(e){clearCodexAttempt();codexMessage(e.message);}
  finally{codexStarting=false;}
}
$('codexCancel').addEventListener('click',async()=>{
  if(!codexAttempt)return;
  const id=codexAttempt;$('codexCancel').disabled=true;
  try{
    const result=await aiApi('/codex/login/'+id+'/cancel',{});
    if(codexAttempt===id){clearCodexAttempt();await inspectCodex();codexMessage(result.message);}
  }catch(e){codexMessage(e.message);}
  finally{$('codexCancel').disabled=false;}
});
$('codexCopy').addEventListener('click',async()=>{
  const code=$('codexUserCode').textContent;if(!code)return;
  try{await navigator.clipboard.writeText(code);codexMessage('Code copié.');}
  catch{const range=document.createRange();range.selectNodeContents($('codexUserCode'));const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);codexMessage('Code sélectionné : utilise Ctrl+C.');}
});
function quotaLabel(q,name){
  if(!q)return '';
  const minutes=q.windowDurationMins;
  const period=minutes?(minutes>=1440?Math.round(minutes/1440*10)/10+' j':minutes>=60?Math.round(minutes/60*10)/10+' h':minutes+' min'):name;
  return period+' : '+Math.round(q.usedPercent)+' % utilisé'+(q.resetsAt?' · réinitialisation '+new Date(q.resetsAt*1000).toLocaleString():'');
}
async function loadCodex(preferredId){
  if(codexAttempt||codexStarting)return;
  const select=$('codexTarget'),previous=preferredId||select.value,generation=++codexGeneration;
  codexMessage('Chargement des environnements…');
  const results=await Promise.allSettled([envApi('/api/environments'),envApi('/api/remote-environments')]);
  if(generation!==codexGeneration)return;
  const remote=results[1].status==='fulfilled'?results[1].value:[];
  const local=results[0].status==='fulfilled'?results[0].value:[];
  codexItems=[...remote.filter(x=>x.kind==='host'&&x.state!=='unconfigured'),...local,...remote.filter(x=>x.kind!=='host')].filter(item=>item.id);
  select.replaceChildren();
  for(const item of codexItems){const option=el('option','',item.name+(item.state==='exited'?' · arrêté':''));option.value=item.id;select.append(option);}
  if(codexItems.some(item=>item.id===previous))select.value=previous;
  if(!codexItems.length){$('codexAccount').replaceChildren(el('p','','Aucun environnement configuré.'));codexMessage(results.some(r=>r.status==='rejected')?'Certains environnements ne sont pas accessibles.':'Crée un environnement avec le bouton ci-dessus.');return;}
  await inspectCodex();
}
async function inspectCodex(){
  if(codexAttempt||codexStarting)return;
  const item=selectedCodex(),generation=++codexGeneration,box=$('codexAccount');
  if(!item)return;
  const base='/codex/'+item.id;
  if(item.state==='exited'||item.state==='created'){
    box.replaceChildren(el('p','','Ce conteneur est arrêté.'),commandButton('Démarrer le conteneur',async()=>{
      try{await envApi('/api/environments/'+item.id+'/start',{});await loadCodex(item.id);}catch(e){codexMessage(e.message);}
    },true));codexMessage('');return;
  }
  box.replaceChildren(el('p','','Vérification de Codex…'));codexMessage('');
  function action(label,fn,primary=false){
    const button=commandButton(label,async()=>{
      button.disabled=true;
      try{await fn();}catch(e){if(generation===codexGeneration)codexMessage(e.message);}
      finally{button.disabled=false;}
    },primary);return button;
  }
  const install=()=>{if(confirm('Installer ou mettre à jour Codex sur '+item.name+' avec l’installateur officiel ?'))openTerminal(item,codexInstall);};
  try{
    const info=await aiApi(base+'/status');if(generation!==codexGeneration)return;
    if(info.attempt){box.replaceChildren(el('p','','Connexion Codex en cours…'));showCodexAttempt(info.attempt);return;}
    const actions=el('div','ai-actions');
    box.replaceChildren(el('strong','',info.installed?'Codex installé':'Codex non installé'),
      el('p','',info.connected?[info.email,info.method==='chatgpt'?'ChatGPT':info.method,info.subscription].filter(Boolean).join(' · ')||'Connecté':'Non connecté'));
    if(!info.installed)actions.append(action('Installer Codex',install,true));
    else{
      if(!info.connected)actions.append(action('Connecter ChatGPT',()=>beginCodex(item),true));
      else{
        if(info.method==='chatgpt')actions.append(action('Vérifier la connexion et le quota',async()=>{
          codexMessage('Vérification du quota…');const result=await aiApi(base+'/quota',{});
          if(generation===codexGeneration)codexMessage(['Connexion vérifiée.',quotaLabel(result.primary,'Quota principal'),quotaLabel(result.secondary,'Quota secondaire')].filter(Boolean).join('\n'));
        },true));
        actions.append(action('Déconnecter',async()=>{if(confirm('Déconnecter Codex de '+item.name+' ?')){await aiApi(base+'/logout',{});await inspectCodex();}}));
      }
      actions.append(action('Mettre à jour Codex',install));
    }
    actions.append(action('Terminal',()=>openTerminal(item)),action('Actualiser',inspectCodex));box.append(actions);
  }catch(e){if(generation===codexGeneration){box.replaceChildren(el('p','',e.message));box.append(action('Installer / mettre à jour Codex',install),action('Terminal',()=>openTerminal(item)),action('Actualiser',inspectCodex));}}
}
$('codexTarget').addEventListener('change',inspectCodex);

$('codexNewEnvironment').addEventListener('click',()=>{if(!codexAttempt&&!codexStarting)createEnvironmentForAi('codex');});
