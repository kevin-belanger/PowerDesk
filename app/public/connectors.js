const connectorApi=(path='',body)=>envApi('/api/connectors'+path,body);
const connectorKinds={google:'Google Workspace',mcp:'MCP HTTP',rclone:'Stockage Rclone',mail:'Courriel IMAP / SMTP',git:'Git (dépôt)',github:'GitHub (compte)',searxng:'SearXNG',brave:'Brave Search API',web_fetch:'Lecture web PowerPilot',openai_images:'OpenAI Images API'};
const googleLabels={gmail:'Gmail',drive:'Google Drive',calendar:'Google Agenda',docs:'Google Docs',sheets:'Google Sheets',slides:'Google Slides',tasks:'Google Tasks',chat:'Google Chat'};
const driveAccessLabels={read:'Lecture seule',limited:'Écriture limitée',full:'Accès complet'};
const driveAccessHelp={
  read:'Consulter et télécharger les fichiers. Les opérations d’écriture de Drive sont désactivées.',
  limited:'Lire tous les fichiers accessibles ; modifier les fichiers créés par cette application ou partagés avec elle.',
  full:'Gérer tous les fichiers accessibles à ton compte, y compris les déplacer, les renommer et les mettre à la corbeille. Google doit accorder cette permission étendue.'
};
const builtinServiceKinds=['searxng','brave','web_fetch','openai_images'];
const connectorCategories={productivity:'Productivité',storage:'Stockage',development:'Développement',web:'Web',image:'Images',audio:'Audio',custom:'Personnalisés'};
function connectorCategory(c){
  if(c.kind==='google'){const services=c.config?.services||c.services||[];return services.length===1&&services[0]==='drive'?'storage':'productivity';}
  if(c.kind==='mcp')return Object.hasOwn(connectorCategories,c.serviceCategory)?c.serviceCategory:'custom';
  if(c.kind==='mail')return 'productivity';
  if(c.kind==='rclone')return 'storage';
  if(['git','github'].includes(c.kind))return 'development';
  if(['searxng','brave','web_fetch'].includes(c.kind))return 'web';
  if(c.kind==='openai_images')return 'image';
  return 'custom';
}
function updateConnectorOptions(){
  $('servicePreferredLabel').hidden=!builtinServiceKinds.includes($('connectorKind').value);
  $('connectorGlobalHelp').hidden=!$('connectorGlobal').checked;
}
let updateDriveEditor=()=>{};
let connectorEditing=null,connectorBusy=false,connectorGeneration=0,connectorInputs={};
const connectorStatus=value=>{$('connectorStatus').textContent=value;};
function connectorAction(label,fn,primary=false){
  const b=commandButton(label,async()=>{b.disabled=true;try{await fn();}catch(e){connectorStatus(e.message);}finally{b.disabled=false;}},primary);return b;
}
async function loadConnectors(){
  if(!$('connectorForm').hidden)return;
  const generation=++connectorGeneration;
  try{
    const all=await connectorApi();if(generation!==connectorGeneration||!$('connectorForm').hidden)return;const filter=$('connectorFilter').value;
    const order=Object.keys(connectorCategories);
    const data=all.filter(c=>!filter||connectorCategory(c)===filter).sort((a,b)=>order.indexOf(connectorCategory(a))-order.indexOf(connectorCategory(b))||a.name.localeCompare(b.name,'fr'));
    const list=$('connectorList');list.replaceChildren();
    if(!data.length)list.append(el('p','empty-env',filter?'Aucun connecteur dans cette catégorie.':'Aucun connecteur configuré.'));
    let category;
    for(const c of data){
      const next=connectorCategory(c);if(next!==category){category=next;list.append(el('h2','connector-category',connectorCategories[category]));}
      const row=el('article','connector-card'),info=el('div','connector-info'),actions=el('div','ai-actions');
      const title=el('strong','',c.name),kind=el('small','',connectorKinds[c.kind]+(c.readOnly?' · Lecture seule':'')+(c.kind==='google'?' · '+(c.connected?'Connecté':'À connecter'):' · Configuré'));
      info.append(title,kind);
      info.append(el('p','small-copy',[c.global?'Accès global':'Accès ciblé',c.preferred?'Fournisseur préféré':'',c.kind==='searxng'?(c.config.local?'Docker local':c.config.url):'',c.kind==='openai_images'?c.config.imageModel:''].filter(Boolean).join(' · ')));
      if(typeof resourceLinks==='function'){if(!c.global)info.append(resourceLinks(c,{links:true}));actions.append(connectorAction('Utilité',async()=>{if(await editResourceDescription(c))await loadConnectors();}));}
      if(c.kind==='google'){
        info.append(el('p','small-copy',c.config.services.map(s=>googleLabels[s]).join(' · ')));
        if(c.config.services.includes('drive'))info.append(el('p','small-copy','Drive : '+driveAccessLabels[c.readOnly?'read':c.config.driveAccess||'limited']));
      }
      if(c.kind==='mail')info.append(el('p','small-copy',c.config.fromAddress));
      if(c.kind==='mcp'||c.kind==='git')info.append(el('p','small-copy',c.config.url));
      if(c.kind==='rclone')info.append(el('p','small-copy',c.config.type));
      if(c.kind==='google'){
        actions.append(connectorAction(c.connected?'Reconnecter':'Connecter Google',async()=>{
          if(!confirm('Autoriser PowerPilot à demander l’accès à ces services Google ? Les données consultées pourront être transmises au moteur IA que tu sélectionnes. Utilise un compte et des paramètres compatibles avec les règles de Google sur les données.'))return;
          const result=await connectorApi('/'+c.id+'/connect',{}),box=$('connectorAuthLink');
          const link=el('a','button','Ouvrir la connexion Google');link.href=result.url;link.target='_blank';link.rel='noopener noreferrer';
          box.replaceChildren(link,el('p','small-copy','Termine l’autorisation dans le nouvel onglet, puis clique sur Actualiser.'));box.hidden=false;
          connectorStatus('Connexion prête.');
        },!c.connected));
        if(c.connected)actions.append(connectorAction('Déconnecter',async()=>{if(confirm('Retirer les jetons Google de PowerPilot ?')){await connectorApi('/'+c.id+'/disconnect',{});await loadConnectors();connectorStatus('Compte déconnecté localement.');}}));
      }
      if(c.kind==='github')actions.append(connectorAction('Dépôts',()=>showGithubRepositories(c,1)));
      actions.append(connectorAction('Tester',async()=>{
        connectorStatus('Vérification de « '+c.name+' »… La première opération Docker peut télécharger une image.');
        const result=await connectorApi('/'+c.id+'/test',{});connectorStatus('Connexion vérifiée : '+result.tools+' outils disponibles.'+(c.kind==='github'&&result.result?.login?' Compte : @'+result.result.login+'.':'')+(c.kind==='git'&&result.result?.defaultBranch?' Branche par défaut : '+result.result.defaultBranch+'.':'')+(result.warnings?.length?' '+result.warnings.join(' ; '):''));
      }),connectorAction('Outils',async()=>{
        connectorStatus('Découverte des outils…');const tools=await connectorApi('/'+c.id+'/catalog');
        const list=el('div','connector-catalog'),header=el('div','section');header.append(el('h2','','Outils · '+c.name),commandButton('Fermer',()=>list.remove()));list.append(header);
        if(!tools.length)list.append(el('p','small-copy','Aucun outil compatible avec les permissions du connecteur.'));
        for(const t of tools){const details=el('details','activity-item');details.append(el('summary','',t.name+(t.readOnly?' · Lecture':' · Action')),el('p','small-copy',t.description),el('pre','',JSON.stringify(t.inputSchema,null,2)));list.append(details);}
        const previous=$('connectorList').querySelector('.connector-catalog');previous?.remove();$('connectorList').append(list);connectorStatus(tools.length+' outil(s).');
      }),connectorAction('Modifier',()=>showConnectorEditor(c)));
      const remove=connectorAction('Supprimer',async()=>{
        if(!confirm('Retirer « '+c.name+' » et ses identifiants locaux ? Les données du service externe ne seront pas supprimées.'))return;
        await connectorApi('/'+c.id+'/remove',{});await loadConnectors();connectorStatus('Connecteur supprimé.');
      });remove.classList.add('danger');actions.append(remove);
      row.append(info,actions);list.append(row);
    }
  }catch(e){if(generation===connectorGeneration)connectorStatus(e.message);}
}
async function showGithubRepositories(c,page){
  connectorStatus('Chargement des dépôts GitHub…');
  const result=await connectorApi('/'+c.id+'/repositories?page='+page);
  if(!$('connectorForm').hidden)return;
  const box=el('div','connector-catalog'),header=el('div','section');
  header.append(el('h2','','Dépôts · '+c.name),commandButton('Fermer',()=>box.remove()));box.append(header);
  if(!result.items.length)box.append(el('p','small-copy','Aucun dépôt accessible avec ce jeton sur cette page.'));
  for(const r of result.items){
    const row=el('article','connector-card'),info=el('div','connector-info');
    const name=el('a','',r.repository);name.href='https://github.com/'+String(r.repository).split('/').map(encodeURIComponent).join('/');name.target='_blank';name.rel='noopener noreferrer';
    info.append(name,el('small','',[(r.private?'Privé':'Public'),r.archived?'Archivé':'',r.defaultBranch,r.permissions?.push?'Écriture':''].filter(Boolean).join(' · ')));
    if(r.description)info.append(el('p','small-copy',r.description));row.append(info);box.append(row);
  }
  const paging=el('div','ai-actions');
  if(page>1)paging.append(connectorAction('Précédent',()=>showGithubRepositories(c,page-1)));
  paging.append(el('small','small-copy','Page '+page));
  if(result.nextPage)paging.append(connectorAction('Suivant',()=>showGithubRepositories(c,result.nextPage)));
  box.append(paging);$('connectorList').querySelector('.connector-catalog')?.remove();$('connectorList').append(box);
  connectorStatus(result.items.length+' dépôt(s) sur cette page.');
}
function connectorField(root,key,label,{value='',type='text',required=false,placeholder='',options=null,max=1000}={}){
  const wrap=el('label','',label),input=el(options?'select':type==='textarea'?'textarea':'input');
  if(options){for(const [v,title] of options){const opt=el('option','',title);opt.value=v;input.append(opt);}}
  else if(type!=='textarea')input.type=type;
  input.value=value;input.required=required;input.placeholder=placeholder;input.maxLength=max;
  if(type==='password')input.autocomplete='new-password';
  wrap.append(input);root.append(wrap);connectorInputs[key]=input;return input;
}
function renderConnectorFields(){
  const root=$('connectorFields'),kind=$('connectorKind').value,c=connectorEditing?.config||{};root.replaceChildren();connectorInputs={};updateDriveEditor=()=>{};
  if(kind==='searxng'){
    const mode=connectorField(root,'deployment','Hébergement',{value:c.local===false?'remote':'local',options:[['local','Conteneur Docker local (géré par PowerPilot)'],['remote','Instance SearXNG existante']]});
    const url=connectorField(root,'url','Adresse de l’instance',{value:c.url||'',placeholder:'https://recherche.exemple.com',max:2000});
    const help=el('p','small-copy');root.append(help);
    const update=()=>{const local=mode.value==='local';url.parentElement.hidden=local;url.required=!local;help.textContent=local?'Le bouton Tester démarre le conteneur si nécessaire (512 Mio, 1 vCPU, aucun port public). Il reste indépendant des moteurs IA.':'Active le format JSON dans les paramètres de SearXNG. L’instance doit être accessible depuis le serveur PowerPilot.';};
    mode.addEventListener('change',update);update();
  }else if(kind==='brave'||kind==='openai_images'){
    connectorField(root,'token','Clé API',{type:'password',required:!connectorEditing,placeholder:connectorEditing?'Laisser vide pour conserver':'',max:8000});
    if(kind==='openai_images'){
      connectorField(root,'imageModel','Modèle de génération et modification',{value:c.imageModel||'gpt-image-2',required:true,max:150});
      connectorField(root,'visionModel','Modèle d’analyse (facultatif)',{value:c.visionModel||'',placeholder:'Nom du modèle visuel accessible via API',max:150});
      root.append(el('p','small-copy','Les images sont enregistrées dans la conversation. Clé API distincte d’un abonnement ChatGPT ; la génération, la modification et l’analyse sont facturées par le fournisseur.'));
    }else root.append(el('p','small-copy','Clé Brave Search API. Les recherches sont soumises aux quotas de ton offre.'));
  }else if(kind==='web_fetch'){
    root.append(el('p','small-copy','Lecture de pages HTML et texte publiques depuis PowerPilot, sans navigateur ni clé API. Les URL internes sont refusées.'));
  }else if(kind==='google'){
    const help=el('p','small-copy','Crée un client OAuth Web dans Google Cloud (mode Personnel conseillé), destiné à un agent IA. Active les API MCP des services choisis et enregistre cette URL de retour :');
    const redirect=el('code','connector-redirect',location.origin+'/auth/connectors/google/callback');
    const link=el('a','button secondary','Configuration Google Cloud');link.href='https://developers.google.com/workspace/guides/configure-mcp-servers';link.target='_blank';link.rel='noopener noreferrer';
    root.append(help,redirect,link);
    connectorField(root,'clientId','Client ID',{value:c.clientId||'',required:true});
    connectorField(root,'clientSecret','Client secret',{type:'password',required:!connectorEditing,placeholder:connectorEditing?'Laisser vide pour conserver':''});
    root.append(el('h3','','Services Google'));
    const checks=el('div','connector-services');connectorInputs.services=[];
    for(const [key,label] of Object.entries(googleLabels)){const wrap=el('label','connector-check'),input=el('input');input.type='checkbox';input.value=key;input.checked=(c.services||['gmail','drive']).includes(key);wrap.append(input,document.createTextNode(label));checks.append(wrap);connectorInputs.services.push(input);}
    root.append(checks);
    const driveFields=el('div','connector-fields');
    const driveSelect=connectorField(driveFields,'driveAccess','Accès Google Drive',{value:c.driveAccess||'limited',options:Object.entries(driveAccessLabels)});
    const driveHelp=el('p','small-copy');driveFields.append(driveHelp);root.append(driveFields);
    updateDriveEditor=()=>{
      driveFields.hidden=!connectorInputs.services.some(x=>x.value==='drive'&&x.checked);
      const forced=$('connectorReadOnly').checked;
      driveSelect.disabled=forced;
      driveHelp.textContent=forced?'Lecture seule imposée à tous les services.':driveAccessHelp[driveSelect.value]+(driveSelect.value==='full'?' Les conversations déjà autorisées en écriture auront aussi cet accès après reconnexion.':'')+' Ce réglage concerne les outils Drive ; les autres services conservent leurs propres permissions.';
    };
    driveSelect.addEventListener('change',updateDriveEditor);
    for(const field of connectorInputs.services)field.addEventListener('change',updateDriveEditor);
    updateDriveEditor();
    root.append(el('p','small-copy','Les demandes d’approbation Google apparaissent dans le chat. Modifier les services, le client OAuth ou les permissions nécessite une reconnexion.'));

  }else if(kind==='github'){
    root.append(el('p','small-copy','Un compte GitHub pour tous les dépôts accessibles à ton jeton. Les agents peuvent consulter les dépôts, cloner, publier du code, et gérer les issues, pull requests et releases sans créer un connecteur par dépôt.'));
    const link=el('a','button secondary','Créer un jeton GitHub');link.href='https://github.com/settings/tokens';link.target='_blank';link.rel='noopener noreferrer';root.append(link);
    connectorField(root,'token','Jeton d’accès personnel GitHub',{type:'password',required:!connectorEditing,placeholder:connectorEditing?'Laisser vide pour conserver':'Jeton GitHub',max:8000});
    root.append(el('p','small-copy','Choisis les dépôts et les permissions nécessaires dans GitHub. La lecture seule de PowerPilot bloque toutes les écritures ; les actions distantes en écriture nécessitent une confirmation.'));
  }else if(kind==='git'){
    root.append(el('p','small-copy','Connecte un dépôt Git HTTPS (GitHub, GitLab, Forgejo ou autre). Pour un dépôt privé, crée un jeton d’accès limité au dépôt et aux droits nécessaires. Le jeton reste dans PowerPilot, jamais dans les conteneurs IA.'));
    connectorField(root,'url','URL HTTPS du dépôt',{value:c.url||'',placeholder:'https://github.com/organisation/depot.git',required:true,max:2000});
    connectorField(root,'username','Identifiant Git (si authentification)',{value:c.username||'',placeholder:'Nom d’utilisateur GitHub / GitLab',max:200});
    connectorField(root,'token','Jeton d’accès (facultatif pour un dépôt public)',{type:'password',placeholder:connectorEditing?'Laisser vide pour conserver':'',max:8000});
    if(connectorEditing){const label=el('label','connector-check'),field=el('input');field.type='checkbox';label.append(field,document.createTextNode('Supprimer le jeton existant'));connectorInputs.clearToken=field;root.append(label);}
    root.append(el('p','small-copy','Lecture : branches, clone, fetch. Écriture : push d’une branche avec confirmation dans le chat. Les commits, fusions et rebases se font localement avec Git.'));
  }else if(kind==='mcp'){
    connectorField(root,'serviceCategory','Catégorie',{value:connectorEditing?(connectorEditing.serviceCategory==='other'?'':connectorEditing.serviceCategory||''):['productivity','storage','development','web','image','audio'].includes($('connectorFilter').value)?$('connectorFilter').value:'',options:[['','Personnalisés'],...Object.entries(connectorCategories).filter(([key])=>key!=='custom')]});
    connectorField(root,'url','URL du serveur MCP Streamable HTTP',{value:c.url||'',placeholder:'https://exemple.com/mcp',required:true,max:2000});
    connectorField(root,'bearer','Jeton Bearer (facultatif)',{type:'password',placeholder:connectorEditing?'Laisser vide pour conserver':'',max:8000});
    if(connectorEditing){const label=el('label','connector-check'),field=el('input');field.type='checkbox';label.append(field,document.createTextNode('Supprimer le jeton existant'));connectorInputs.clearBearer=field;root.append(label);}
    root.append(el('p','small-copy','Le serveur doit être accessible depuis PowerPilot. Privilégie HTTPS pour un serveur distant. Les outils seront découverts automatiquement.'));
  }else if(kind==='rclone'){
    root.append(el('p','small-copy','Sur une machine équipée de Rclone : configure un remote avec rclone config, puis copie uniquement sa section [nom] depuis rclone config show. Colle-la directement ici (elle contient des secrets). Google Drive utilise le connecteur Google Workspace.'));
    connectorField(root,'rcloneConfig','Configuration du remote',{type:'textarea',required:!connectorEditing,placeholder:connectorEditing?'Laisser vide pour conserver':'[monstockage]\ntype = webdav\n…',max:60000});
  }else if(kind==='mail'){
    root.append(el('p','small-copy','Utilise les paramètres IMAP/SMTP de ton fournisseur. Pour Gmail, préfère le connecteur Google Workspace. TLS est obligatoire.'));
    connectorField(root,'username','Identifiant',{value:c.username||'',required:true});
    connectorField(root,'fromAddress','Adresse expéditeur',{value:c.fromAddress||'',type:'email',required:true});
    connectorField(root,'password','Mot de passe / mot de passe d’application',{type:'password',required:!connectorEditing,placeholder:connectorEditing?'Laisser vide pour conserver':''});
    for(const [prefix,title,defaultPort] of [['imap','IMAP',993],['smtp','SMTP',465]]){
      root.append(el('h3','',title));const grid=el('div','form-grid');
      connectorField(grid,prefix+'Host','Serveur',{value:c[prefix+'Host']||'',required:true});
      connectorField(grid,prefix+'Port','Port',{value:String(c[prefix+'Port']||defaultPort),type:'number',required:true});
      connectorField(grid,prefix+'Mode','Sécurité',{value:c[prefix+'Mode']||'tls',options:[['tls','TLS'],['starttls','STARTTLS']]});root.append(grid);
    }
  }
  updateConnectorOptions();
}
function showConnectorEditor(c=null){
  connectorEditing=c;connectorStatus('');$('connectorAuthLink').hidden=true;
  $('connectorFormTitle').textContent=c?'Modifier le connecteur':'Nouveau connecteur';$('connectorName').value=c?.name||'';
  const suggested={storage:'rclone',development:'github',web:'searxng',image:'openai_images',audio:'mcp',custom:'mcp'};
  $('connectorKind').value=c?.kind||suggested[$('connectorFilter').value]||'google';$('connectorKind').disabled=!!c;$('connectorReadOnly').checked=!!c?.readOnly;$('connectorGlobal').checked=!!c?.global;$('servicePreferred').checked=!!c?.preferred;
  $('connectorOverview').hidden=true;$('connectorForm').hidden=false;renderConnectorFields();
}
function closeConnectorEditor(){if(connectorBusy)return;connectorEditing=null;$('connectorFields').replaceChildren();$('connectorForm').hidden=true;$('connectorOverview').hidden=false;connectorStatus('');loadConnectors();}
$('connectorFilter').addEventListener('change',loadConnectors);
$('connectorGlobal').addEventListener('change',updateConnectorOptions);
$('connectorNew').addEventListener('click',()=>showConnectorEditor());
$('connectorRefresh').addEventListener('click',()=>{$('connectorAuthLink').hidden=true;connectorStatus('');loadConnectors();});
$('connectorBack').addEventListener('click',closeConnectorEditor);
$('connectorCancel').addEventListener('click',closeConnectorEditor);
$('connectorKind').addEventListener('change',renderConnectorFields);
$('connectorReadOnly').addEventListener('change',()=>updateDriveEditor());
$('connectorForm').addEventListener('submit',async e=>{
  e.preventDefault();if(connectorBusy)return;
  connectorBusy=true;$('connectorSave').disabled=true;connectorStatus('Enregistrement…');
  try{
    const body={name:$('connectorName').value,kind:$('connectorKind').value,readOnly:$('connectorReadOnly').checked};
    for(const [key,field] of Object.entries(connectorInputs))body[key]=Array.isArray(field)?field.filter(x=>x.checked).map(x=>x.value):field.type==='checkbox'?field.checked:field.value;
    if(body.kind==='searxng'){body.local=body.deployment==='local';delete body.deployment;}
    body.global=$('connectorGlobal').checked===true;body.preferred=!$('servicePreferredLabel').hidden&&$('servicePreferred').checked;
    const saved=await connectorApi(connectorEditing?'/'+connectorEditing.id+'/edit':'',body);
    connectorBusy=false;if($('connectorFilter').value&&$('connectorFilter').value!==connectorCategory(saved))$('connectorFilter').value='';closeConnectorEditor();connectorStatus(saved.kind==='google'&&!saved.connected?'Connecteur enregistré. Clique sur « Connecter Google » pour autoriser les permissions, puis teste la connexion.':'Connecteur enregistré. Teste la connexion avant de l’utiliser.');
  }catch(e){connectorStatus(e.message);}finally{connectorBusy=false;$('connectorSave').disabled=false;}
});
async function renderConnectorGrants(root,grants=[]){
  root.replaceChildren(el('p','small-copy','Chargement des connecteurs…'));
  const selected=new Map(grants.map(g=>[g.id,g.mode])),fields=[];
  try{
    const connectors=await connectorApi();root.replaceChildren();
    if(!connectors.length)root.append(el('p','small-copy','Aucun connecteur configuré.'));
    for(const c of connectors){
      const label=el('label','connector-grant'),name=el('span','',c.name+' · '+connectorKinds[c.kind]),select=el('select');
      for(const [v,t] of [['',c.global?'Hériter de l’accès global':'Aucun accès'],['read','Lecture seule'],...(!c.readOnly?[['write','Lecture et écriture']]:[])]){const option=el('option','',t);option.value=v;select.append(option);}
      const chosen=selected.get(c.id)||'';select.value=c.readOnly&&chosen==='write'?'read':chosen;label.append(name,select);fields.push({id:c.id,select});root.append(label);
    }
    return ()=>fields.filter(f=>f.select.value).map(f=>({id:f.id,mode:f.select.value}));
  }catch(e){root.replaceChildren(el('p','chat-error','Connecteurs indisponibles : '+e.message));return ()=>undefined;}
}
