import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

class Element{
  constructor(id='',classes=''){this.id=id;this.classes=new Set(classes.split(' ').filter(Boolean));}
  children=[];listeners=new Map();attributes={};dataset={};style={};hidden=false;disabled=false;value='';textContent='';title='';
  classes=new Set();
  classList={contains:n=>this.classes.has(n),add:n=>this.classes.add(n),remove:n=>this.classes.delete(n),toggle:(n,on)=>{const value=on??!this.classes.has(n);value?this.classes.add(n):this.classes.delete(n);return value;}};
  get options(){return this.children;}
  get parentElement(){return this.parent;}
  get className(){return [...this.classes].join(' ');}
  set className(value){this.classes=new Set(value.split(' ').filter(Boolean));}
  get offsetWidth(){return parseInt(this.style.width)||0;}
  get offsetHeight(){return parseInt(this.style.height)||0;}
  get offsetLeft(){return parseInt(this.style.left)||0;}
  get offsetTop(){return parseInt(this.style.top)||0;}
  addEventListener(name,fn){this.listeners.set(name,fn);}
  removeEventListener(name){this.listeners.delete(name);}
  setAttribute(name,value){this.attributes[name]=String(value);}
  getAttribute(name){return this.attributes[name]??null;}
  removeAttribute(name){delete this.attributes[name];}
  append(...items){
    for(const item of items){if(item&&typeof item==='object')item.parent=this;this.children.push(item);}
    if(!this.value&&this.children[0]?.value)this.value=this.children[0].value;
  }
  replaceChildren(...items){this.children=[];this.value='';this.append(...items);}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(child=>child!==this);}
  querySelectorAll(selector){return this.selectors?.[selector]??[];}
  querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
  closest(selector){return selector==='[data-open]'&&this.dataset.open?this:null;}
  scrollIntoView(){}
  focus(){this.focused=true;}
  contains(node){return node===this||this.children.some(child=>child?.contains?.(node));}
}
const html=await readFile('app/public/index.html','utf8');
const scripts={};
for(const name of ['desktop','environments','ai','codex','connectors','agents','chat-render','agent-chat','host-swap'])scripts[name]=await readFile('app/public/'+name+'.js','utf8');
const connectorCards=root=>root.children.filter(n=>n.classList.contains('connector-card'));
function nodesFromHtml(){
  const nodes=new Map();
  for(const id of html.matchAll(/\bid="([^"]+)"/g))nodes.set(id[1],new Element(id[1]));
  const $=id=>{if(!nodes.has(id))throw Error('Élément HTML manquant : '+id);return nodes.get(id);};
  return {nodes,$};
}
test('Bureau 2.0 : lancement, fenêtres centrées, réduction, restauration, paramètres et recherche',()=>{
  const {nodes,$}=nodesFromHtml(),wins=[];
  for(const match of html.matchAll(/<section class="window" id="([^"]+)" hidden data-width="(\d+)" data-height="(\d+)" data-icon="([^"]+)" aria-label="([^"]+)"/g)){
    const w=$(match[1]);w.className='window';w.hidden=true;w.dataset={width:match[2],height:match[3],icon:match[4]};w.setAttribute('aria-label',match[5]);
    const controls=['min','max','close'].map(action=>{const b=new Element();b.dataset.action=action;return b;});
    w.selectors={'[data-action]':controls,'[data-action=max]':[controls[1]],'.titlebar':[new Element()]};wins.push(w);
  }
  assert.equal(wins.length,15);
  const desktop=$('desktop');desktop.clientWidth=1280;desktop.clientHeight=794;
  const top=new Element();top.style.height='54px';desktop.selectors={'.top':[top]};
  const settings=['system','updates','about'].map(id=>{const b=new Element();b.dataset.settings=id;return b;});
  const start=$('startMenu');start.hidden=true;
  const startEntries=[['agents','agents conversations IA'],['sshKeys','clés SSH trousseau'],['settings','paramètres état système']];
  const groups=startEntries.map(([id,search])=>{
    const group=new Element(),button=new Element();button.dataset={open:id,search};group.selectors={'[data-open]':[button]};return group;
  });
  start.selectors={'.start-group':groups};
  const doc=new Element();doc.getElementById=$;doc.createElement=()=>new Element();
  doc.selectors={'.window':wins,'.settings-panel':['system','updates','about'].map($),'[data-settings]':settings};
  const opened=[],window=new Element();let terminalClosed=0;
  const ctx=vm.createContext({document:doc,window,requestAnimationFrame:fn=>fn(),
    loadEnvironments:()=>opened.push('environments'),loadSshKeys:()=>opened.push('sshKeys'),loadNote:()=>opened.push('note'),
    loadShared:()=>opened.push('shared'),loadManagedAccounts:()=>opened.push('aiAccounts'),loadAdvancedIntegrations:()=>opened.push('advancedIntegrations'),loadAgentConversations:()=>opened.push('agents'),
    loadSharedMounts:()=>opened.push('mounts'),loadAgentChoices:()=>opened.push('agentSetup'),
    refreshUpdate:()=>opened.push('updates'),refresh:()=>opened.push('system'),
    resizeTerminal(){},currentSession:()=>null,sessions:new Map(),closeTerminal:()=>terminalClosed++,
    confirm:()=>true
  });
  vm.runInContext(scripts.desktop,ctx);
  const run=source=>vm.runInContext(source,ctx);
  run("openApp('environments')");
  assert.equal($('environments').hidden,false);
  assert.equal($('environments').style.width,'1000px');assert.equal($('environments').style.left,'140px');
  assert.equal($('environments').style.top,'89px');
  const task=$('taskbar').children[0];assert.equal(task.dataset.open,'environments');
  doc.listeners.get('click')({target:task});assert.equal($('environments').hidden,true);assert.equal($('taskbar').children.length,1);
  doc.listeners.get('click')({target:task});assert.equal($('environments').hidden,false);
  run("openApp('terminal');maximizeApp(document.getElementById('terminal'))");
  assert.equal($('terminal').classList.contains('max'),true);
  run("toggleTask('terminal')");assert.equal($('terminal').hidden,true);assert.equal(terminalClosed,0);assert.equal(run('active'),'environments');
  run("toggleTask('terminal')");assert.equal($('terminal').hidden,false);assert.equal($('terminal').classList.contains('max'),true);
  run("closeApp('terminal')");assert.equal(terminalClosed,1);assert.equal($('taskbar').children.length,1);
  run("openApp('updates');openApp('about')");
  assert.equal($('settings').hidden,false);assert.equal($('about').hidden,false);assert.equal($('updates').hidden,true);
  assert.equal($('taskbar').children.filter(b=>b.dataset.open==='settings').length,1);
  run("openApp('sshKeys')");assert.ok(opened.includes('sshKeys'));assert.equal($('sshKeys').hidden,false);
  // Two windows of the same application share one taskbar entry and a popup.
  run("openApp('agents')");
  const chat=new Element('chat-test','window');chat.hidden=true;chat.dataset={dynamic:'true',group:'agents',groupLabel:'Agents',width:'900',height:'700',icon:'◈'};chat.setAttribute('aria-label','Conversation de test');
  const controls=['min','max','close'].map(action=>{const b=new Element();b.dataset.action=action;return b;});
  chat.selectors={'[data-action]':controls,'[data-action=max]':[controls[1]],'.titlebar':[new Element()]};nodes.set(chat.id,chat);
  ctx.testChat=chat;run("registerWindow(testChat);openApp('chat-test')");
  assert.equal($('taskbar').children.filter(b=>b.dataset.open==='agents').length,1);
  run("toggleTask('agents')");assert.equal($('taskPopup').hidden,false);
  assert.equal($('taskPopup').children.length,3);
  run("closeApp('chat-test')");assert.equal($('taskPopup').hidden,true);
  assert.equal($('taskbar').children.filter(b=>b.dataset.open==='agents').length,1);
  run("closeApp('agents')");
  $('startButton').listeners.get('click')();assert.equal(start.hidden,false);
  $('startSearch').value='cles';$('startSearch').listeners.get('input')();
  assert.equal(groups[0].hidden,true);assert.equal(groups[1].hidden,false);assert.equal(groups[2].hidden,true);
  doc.listeners.get('click')({target:groups[1].selectors['[data-open]'][0]});
  assert.equal(start.hidden,true);assert.equal(run('active'),'sshKeys');
  run("openApp('aiAccounts');openApp('advancedIntegrations')");
  assert.ok(opened.includes('aiAccounts'));assert.ok(opened.includes('advancedIntegrations'));
  assert.equal($('taskbar').children.filter(b=>['aiAccounts','advancedIntegrations'].includes(b.dataset.open)).length,2);
  desktop.clientWidth=390;desktop.clientHeight=694;window.listeners.get('resize')();
  assert.equal($('sshKeys').style.width,'374px');
});
test('Intégrations avancées : retour vers le CLI choisi avec le nouvel environnement et création dédiée indépendante',async()=>{
  const {nodes,$}=nodesFromHtml();
  const local=[{id:'a'.repeat(64),name:'Ubuntu',image:'ubuntu:24.04',state:'running'}],remote=[];
  let seq=0,confirmDelete=false,confirmation='';
  const requests=[],opened=[],closed=[],accounts=[];
  for(const id of ['environments','aiAccounts','environmentCreate','advancedIntegrations','accountCreate','agentSetup','agents'])$(id).hidden=true;
  const document=new Element();document.createElement=()=>new Element();
  const modes=['codex','claude','openai'].map(mode=>{const b=new Element();b.dataset.aiMode=mode;return b;});
  document.selectors={'[data-ai-mode]':modes};
  $('envMemory').value='1024';$('envCpus').value='1';$('envImage').value='ubuntu:24.04';
  const fetch=async(path,options)=>{
    requests.push([path,options?.method,options?.body]);
    let body={};
    if(path==='/api/environments'){
      if(options?.method==='POST'){const input=JSON.parse(options.body);body={id:('bc'[seq++]).repeat(64),...input,state:'running'};local.push(body);}
      else body=local;
    }else if(path==='/api/remote-environments')body=remote;
    else if(path==='/api/agents/accounts'){
      if(options?.method==='POST'){body={id:'account1',...JSON.parse(options.body),state:'preparing'};accounts.push(body);}
      else body=accounts;
    }
    else if(path==='/api/agents/accounts/account1/remove'){
      accounts.splice(0);body={ok:true,preservedConversations:2,deletedConversations:0};
    }
    else if(path==='/api/agents/conversations'||path==='/api/connectors')body=[];
    else if(path.includes('/status'))body={installed:false,connected:false};
    return {ok:true,status:200,json:async()=>body};
  };
  const ctx=vm.createContext({$,document,fetch,location:{protocol:'http:',hostname:'localhost',host:'localhost',port:''},
    window:new Element(),ResizeObserver:class{observe(){}},requestAnimationFrame:fn=>fn(),
    openApp:id=>{opened.push(id);$(id).hidden=false;},closeApp:id=>{closed.push(id);$(id).hidden=true;},
    sshBusy:false,setSshMode(){},navigator:{clipboard:{writeText:async()=>{}}},
    prompt(){},confirm:message=>{confirmation=message;return confirmDelete;},setTimeout:()=>0,clearTimeout(){},WebSocket:class{static OPEN=1;}
  });
  for(const name of ['environments','ai','codex','connectors','agents','chat-render','agent-chat'])vm.runInContext(scripts[name],ctx);
  await vm.runInContext("setAdvancedMode('codex')",ctx);
  $('codexNewEnvironment').listeners.get('click')();
  assert.equal($('environmentCreate').hidden,false);
  $('envName').value='Depuis Codex';
  await $('envCreate').listeners.get('submit')({preventDefault(){}});
  assert.equal($('environmentCreate').hidden,true);assert.equal($('codexTarget').value,'b'.repeat(64));
  assert.equal(vm.runInContext('advancedMode',ctx),'codex');
  await vm.runInContext("setAdvancedMode('claude')",ctx);
  $('claudeNewEnvironment').listeners.get('click')();
  $('envName').value='Depuis Claude';
  await $('envCreate').listeners.get('submit')({preventDefault(){}});
  assert.equal($('environmentCreate').hidden,true);assert.equal($('claudeTarget').value,'c'.repeat(64));
  assert.equal(vm.runInContext('advancedMode',ctx),'claude');
  assert.equal(closed.length,2);
  assert.ok(opened.includes('advancedIntegrations'));assert.ok(!opened.includes('aiAccounts'));
  assert.equal(requests.filter(([path,method])=>path==='/api/environments'&&method==='POST').length,2);
  // Le même mécanisme est utilisé par le formulaire SSH, à partir de son objet retourné.
  $('claudeNewEnvironment').listeners.get('click')();
  const ssh={id:'ssh-'+'d'.repeat(32),name:'VPS distant',kind:'ssh',state:'remote'};
  remote.push(ssh);
  await vm.runInContext(`completeEnvironmentCreation(${JSON.stringify(ssh)})`,ctx);
  assert.equal($('claudeTarget').value,ssh.id);
  assert.equal(vm.runInContext('envCreation',ctx),null);
  // Les comptes dédiés ne modifient pas l'onglet des intégrations avancées.
  $('managedNew').listeners.get('click')();
  $('managedName').value='Compte Claude';$('managedProvider').value='claude';
  await $('managedCreate').listeners.get('submit')({preventDefault(){}});
  assert.equal($('accountCreate').hidden,true);
  assert.equal($('aiAccounts').hidden,false);
  assert.equal(vm.runInContext('advancedMode',ctx),'claude');
  assert.deepEqual(accounts,[{id:'account1',name:'Compte Claude',provider:'claude',state:'preparing'}]);
  assert.equal(requests.filter(([path,method])=>path==='/api/agents/accounts'&&method==='POST').length,1);
  accounts[0].state='sleeping';accounts[0].conversationCount=2;
  await vm.runInContext('loadManagedAccounts()',ctx);
  const card=$('managedAccounts').children[0],button=card.children.at(-1).children.find(b=>b.textContent==='Supprimer');
  assert.ok(button);assert.ok(card.children.some(n=>n.textContent==='2 conversations'));
  await button.listeners.get('click')();
  assert.match(confirmation,/Les conversations de ce compte \(2\)/);
  assert.equal(accounts.length,1);
  confirmDelete=true;await button.listeners.get('click')();
  assert.equal(accounts.length,0);
  assert.equal(requests.filter(([path])=>path==='/api/agents/accounts/account1/remove').length,1);
  assert.match($('managedStatus').textContent,/2 conversation/);
});
test('HTML : identifiants uniques, formulaires séparés et ressources du bureau',async()=>{
  const unique=new Set();
  for(const [,id] of html.matchAll(/\bid="([^"]+)"/g)){assert.equal(unique.has(id),false,id);unique.add(id);}
  for(const name of ['desktop','system','environments','ssh','shared','mounts','ai','codex','connectors','agents','chat-render','agent-chat']){
    const script=await readFile('app/public/'+name+'.js','utf8');
    for(const [,id] of script.matchAll(/\$\(['"]([^'"]+)['"]\)/g))assert.ok(unique.has(id),name+': '+id);
    assert.match(html,new RegExp('/assets/'+name+'\\.js'));
  }
  assert.match(html,/\/assets\/desktop\.css/);
  assert.equal((html.match(/class="shortcut"/g)||[]).length,4);
  assert.match(html,/data-open="sshKeys"/);
  assert.match(html,/data-open="advancedIntegrations"/);
  const managed=html.match(/<section class="window" id="aiAccounts"[^>]*>[\s\S]*?<\/section>/)[0];
  const advanced=html.match(/<section class="window" id="advancedIntegrations"[^>]*>[\s\S]*?<\/section>/)[0];
  assert.doesNotMatch(managed,/data-ai-mode=|id="aiCodex"|id="aiOpenai"|id="aiClaude"/);
  assert.match(managed,/id="managedNew"/);
  assert.equal((advanced.match(/data-ai-mode=/g)||[]).length,3);
  assert.doesNotMatch(html,/id="managedPlacement"/);
});

test('Connecteurs : création, édition, aperçu des services et permissions explicites',async()=>{
  const {$}=nodesFromHtml(),doc=new Element();doc.createElement=()=>new Element();doc.createTextNode=t=>t;
  $('connectorForm').hidden=true;
  const rows=[],requests=[];
  const ctx=vm.createContext({$,document:doc,location:{origin:'https://pilot.example'},confirm:()=>true,
    el:(tag,cls,text)=>{const n=new Element('',cls||'');n.tag=tag;n.textContent=text||'';return n;},
    commandButton:(label,fn)=>{const b=new Element();b.textContent=label;b.addEventListener('click',fn);return b;},
    envApi:async(path,body)=>{
      requests.push({path,body});
      if(path==='/api/connectors'&&body){const c={id:'id1',name:body.name,kind:body.kind,config:{url:body.url},readOnly:body.readOnly,connected:true};rows.push(c);return c;}
      if(path==='/api/connectors'&&body===undefined)return rows;
      if(path.endsWith('/edit')){rows[0].name=body.name;return rows[0];}
      if(path.endsWith('/test'))return {ok:true,tools:2};
      if(path.endsWith('/remove')){rows.splice(0);return {ok:true};}
      return {};
    }
  });
  vm.runInContext(scripts.connectors,ctx);
  await vm.runInContext('loadConnectors()',ctx);
  $('connectorNew').listeners.get('click')();assert.equal($('connectorForm').hidden,false);
  $('connectorKind').value='mcp';$('connectorKind').listeners.get('change')();
  $('connectorName').value='Mon MCP';
  vm.runInContext("connectorInputs.url.value='https://mcp.example/mcp';connectorInputs.bearer.value='secret'",ctx);
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(rows.length,1);assert.equal(rows[0].name,'Mon MCP');assert.equal($('connectorForm').hidden,true);
  assert.equal($('connectorFields').children.length,0);
  await vm.runInContext('loadConnectors()',ctx);assert.equal(connectorCards($('connectorList')).length,1);
  const actions=connectorCards($('connectorList'))[0].children[1];
  await actions.children.find(b=>b.textContent==='Tester').listeners.get('click')();
  assert.match($('connectorStatus').textContent,/2 outils/);
  const root=new Element();ctx.grantRoot=root;
  const read=await vm.runInContext("renderConnectorGrants(grantRoot,[])",ctx);
  const select=root.children[0].children[1];assert.equal(select.value,'');
  select.value='read';assert.equal(JSON.stringify(read()),JSON.stringify([{id:'id1',mode:'read'}]));
  select.value='write';assert.equal(JSON.stringify(read()),JSON.stringify([{id:'id1',mode:'write'}]));
  rows[0].readOnly=true;const forced=await vm.runInContext("renderConnectorGrants(grantRoot,[{id:'id1',mode:'write'}])",ctx);assert.equal(JSON.stringify(forced()),JSON.stringify([{id:'id1',mode:'read'}]));
});

test('Connecteurs : choix du niveau Drive, priorité de la lecture seule et reconnexion',async()=>{
  const {$}=nodesFromHtml(),doc=new Element();doc.createElement=()=>new Element();doc.createTextNode=t=>t;
  $('connectorForm').hidden=true;
  const rows=[{id:'google',name:'Google',kind:'google',config:{services:['drive','gmail'],clientId:'client'},readOnly:false,connected:true}],requests=[];
  const ctx=vm.createContext({$,document:doc,location:{origin:'https://pilot.example'},confirm:()=>true,
    el:(tag,cls,text)=>{const n=new Element('',cls||'');n.tag=tag;n.textContent=text||'';return n;},
    commandButton:(label,fn)=>{const b=new Element();b.textContent=label;b.addEventListener('click',fn);return b;},
    envApi:async(path,body)=>{
      requests.push({path,body});
      if(path.endsWith('/edit')){rows[0].config.driveAccess=body.driveAccess;rows[0].connected=false;return rows[0];}
      return rows;
    }
  });
  vm.runInContext(scripts.connectors,ctx);
  await vm.runInContext('loadConnectors()',ctx);
  const card=connectorCards($('connectorList'))[0];assert.match(card.children[0].children.at(-1).textContent,/Écriture limitée/);
  await card.children[1].children.find(b=>b.textContent==='Modifier').listeners.get('click')();
  const drive=vm.runInContext('connectorInputs.driveAccess',ctx),fields=drive.parent.parent;
  assert.equal(drive.value,'limited');
  assert.deepEqual(drive.children.map(x=>x.value),['read','limited','full']);
  drive.value='full';drive.listeners.get('change')();assert.match(fields.children.at(-1).textContent,/conversations déjà autorisées/);
  $('connectorReadOnly').checked=true;$('connectorReadOnly').listeners.get('change')();assert.equal(drive.disabled,true);
  $('connectorReadOnly').checked=false;$('connectorReadOnly').listeners.get('change')();assert.equal(drive.disabled,false);
  const driveCheck=vm.runInContext("connectorInputs.services.find(x=>x.value==='drive')",ctx);
  driveCheck.checked=false;driveCheck.listeners.get('change')();assert.equal(fields.hidden,true);
  driveCheck.checked=true;driveCheck.listeners.get('change')();assert.equal(fields.hidden,false);
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests.find(x=>x.path.endsWith('/edit')).body.driveAccess,'full');
  assert.match($('connectorStatus').textContent,/Connecter Google/);
  await vm.runInContext('loadConnectors()',ctx);
  assert.match(connectorCards($('connectorList'))[0].children[0].children.at(-1).textContent,/Accès complet/);
});

test('Connecteur Git : configuration HTTPS, jeton masqué, édition et test de la branche',async()=>{
  const {$}=nodesFromHtml(),doc=new Element();doc.createElement=()=>new Element();doc.createTextNode=t=>t;
  $('connectorForm').hidden=true;
  const rows=[],requests=[];
  const ctx=vm.createContext({$,document:doc,location:{origin:'https://pilot.example'},confirm:()=>true,
    el:(tag,cls,text)=>{const n=new Element('',cls||'');n.tag=tag;n.textContent=text||'';return n;},
    commandButton:(label,fn)=>{const b=new Element();b.textContent=label;b.addEventListener('click',fn);return b;},
    envApi:async(path,body)=>{
      requests.push({path,body});
      if(path==='/api/connectors'&&body){const c={id:'git1',kind:'git',name:body.name,config:{url:body.url,username:body.username},readOnly:body.readOnly,hasSecret:true,connected:true};rows.push(c);return c;}
      if(path.endsWith('/test'))return {ok:true,tools:4,result:{defaultBranch:'main'}};
      if(path.endsWith('/edit')){rows[0].hasSecret=!body.clearToken;return rows[0];}
      return rows;
    }
  });
  vm.runInContext(scripts.connectors,ctx);
  $('connectorNew').listeners.get('click')();$('connectorKind').value='git';$('connectorKind').listeners.get('change')();$('connectorName').value='Git test';
  vm.runInContext("connectorInputs.url.value='https://example.com/repo.git';connectorInputs.username.value='gituser';connectorInputs.token.value='token-test'",ctx);
  assert.equal(vm.runInContext('connectorInputs.token.type',ctx),'password');
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests.find(x=>x.body?.kind==='git').body.token,'token-test');
  await vm.runInContext('loadConnectors()',ctx);
  const card=connectorCards($('connectorList'))[0];
  assert.equal(card.children[0].children.at(-1).textContent,'https://example.com/repo.git');
  await card.children[1].children.find(b=>b.textContent==='Tester').listeners.get('click')();
  assert.match($('connectorStatus').textContent,/4 outils.*main/);
  await card.children[1].children.find(b=>b.textContent==='Modifier').listeners.get('click')();
  assert.equal(vm.runInContext('connectorInputs.token.value',ctx),'');
  vm.runInContext('connectorInputs.clearToken.checked=true',ctx);
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests.find(x=>x.path.endsWith('/edit')).body.clearToken,true);
});

test('Connecteur de compte GitHub : création, vérification et exploration des dépôts',async()=>{
  const {$}=nodesFromHtml(),doc=new Element();doc.createElement=()=>new Element();doc.createTextNode=t=>t;
  $('connectorForm').hidden=true;
  const rows=[],requests=[];
  const ctx=vm.createContext({$,document:doc,location:{origin:'https://pilot.example'},confirm:()=>true,
    el:(tag,cls,text)=>{const n=new Element('',cls||'');n.tag=tag;n.textContent=text||'';return n;},
    commandButton:(label,fn)=>{const b=new Element();b.textContent=label;b.addEventListener('click',fn);return b;},
    envApi:async(path,body)=>{
      requests.push({path,body});
      if(path==='/api/connectors'&&body){const c={id:'github1',kind:'github',name:body.name,config:{},hasSecret:true,connected:true};rows.push(c);return c;}
      if(path.endsWith('/test'))return {ok:true,tools:27,result:{login:'pilot'}};
      if(path.includes('/repositories?page='))return {items:[{repository:'pilot/repo',private:true,defaultBranch:'main',permissions:{push:true}}],nextPage:path.endsWith('=1')?2:null};
      return rows;
    }
  });
  vm.runInContext(scripts.connectors,ctx);
  $('connectorNew').listeners.get('click')();$('connectorKind').value='github';$('connectorKind').listeners.get('change')();$('connectorName').value='Mon GitHub';
  vm.runInContext("connectorInputs.token.value='github-token-test'",ctx);
  assert.equal(vm.runInContext('connectorInputs.token.type',ctx),'password');
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests.find(x=>x.body?.kind==='github').body.token,'github-token-test');
  await vm.runInContext('loadConnectors()',ctx);
  const card=connectorCards($('connectorList'))[0],actions=card.children[1];
  await actions.children.find(b=>b.textContent==='Tester').listeners.get('click')();
  assert.match($('connectorStatus').textContent,/27 outils.*@pilot/);
  await actions.children.find(b=>b.textContent==='Dépôts').listeners.get('click')();
  const browser=$('connectorList').children.at(-1);
  assert.equal(browser.children[1].children[0].children[0].href,'https://github.com/pilot/repo');
  assert.match(browser.children[1].children[0].children[1].textContent,/Privé.*main.*Écriture/);
  await browser.children.at(-1).children.find(b=>b.textContent==='Suivant').listeners.get('click')();
  assert.ok(requests.some(r=>r.path.endsWith('/repositories?page=2')));
  await actions.children.find(b=>b.textContent==='Modifier').listeners.get('click')();
  assert.equal(vm.runInContext('connectorInputs.token.value',ctx),'');
});

test('Swap hôte : consultation des sources, désactivation, démarrage et resize dans la fenêtre',async()=>{
  const {$}=nodesFromHtml(),requests=[];
  const data={configured:true,busy:false,canManage:true,memoryTotalKiB:8388608,memoryAvailableKiB:4194304,swapTotalKiB:1048572,swapFreeKiB:1048000,diskAvailableKiB:20000000,filesystem:'ext2/ext3',managedSizeMiB:0,sources:[{source:'/swapfile',path:'/swapfile',active:true,configured:true,boot:true,kind:'file',sizeKiB:1048576,usedKiB:200},{source:'UUID=abc',path:'/dev/sda2',active:false,configured:true,boot:false,kind:'partition'}]};
  const ctx=vm.createContext({$,confirm:()=>true,
    el:(tag,cls,text)=>{const n=new Element('',cls||'');n.tag=tag;n.textContent=text||'';return n;},
    commandButton:(label,fn)=>{const b=new Element();b.textContent=label;b.addEventListener('click',fn);return b;},
    envApi:async(path,body)=>{requests.push({path,body});return structuredClone(data);}
  });
  vm.runInContext(scripts['host-swap'],ctx);
  await $('hostSwap').onShow();
  assert.equal($('hostSwapSources').children.length,2);
  assert.equal($('hostSwapStats').children.length,3);
  const row=$('hostSwapSources').children[0],partition=$('hostSwapSources').children[1];
  assert.ok(!partition.children[1].children.some(b=>b.textContent==='Supprimer'||b.textContent==='Taille…'));
  await row.children[1].children.find(b=>b.textContent==='Désactiver').listeners.get('click')();
  assert.equal(JSON.stringify(requests.find(r=>r.body?.action==='active').body),JSON.stringify({action:'active',source:'/swapfile',enabled:false}));
  await $('hostSwapSources').children[0].children[1].children.find(b=>b.textContent==='Taille…').listeners.get('click')();
  $('hostSwapSize').value='2';
  await $('hostSwapForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests.find(r=>r.body?.action==='resize').body.sizeMiB,2048);
  data.canManage=false;await $('hostSwap').onShow();
  assert.equal($('hostSwapApply').disabled,true);
  assert.ok($('hostSwapSources').children[0].children[1].children.every(b=>b.disabled));
  data.configured=false;await $('hostSwap').onShow();assert.equal($('hostSwapSetup').hidden,false);assert.equal($('hostSwapDetails').hidden,true);
});

test('Connecteurs unifiés : catégories, filtre, service local, MCP personnalisé et portée globale',async()=>{
  const {$}=nodesFromHtml(),doc=new Element();doc.createElement=()=>new Element();doc.createTextNode=t=>t;
  $('connectorForm').hidden=true;
  const rows=[{id:'existing-google',name:'Compte Google',kind:'google',config:{services:['gmail','drive']},connected:true},{id:'existing-git',name:'Dépôt',kind:'git',config:{url:'https://git.example/repo.git'},connected:true}],requests=[];
  const ctx=vm.createContext({$,document:doc,location:{origin:'https://pilot.example'},confirm:()=>true,
    el:(tag,cls,text)=>{const n=new Element('',cls||'');n.tag=tag;n.textContent=text||'';return n;},
    commandButton:(label,fn)=>{const b=new Element();b.textContent=label;b.addEventListener('click',fn);return b;},
    envApi:async(path,body)=>{
      if(path==='/api/connectors'&&body){requests.push(body);const c={id:'id'+rows.length,name:body.name,kind:body.kind,serviceCategory:body.serviceCategory,global:body.global,preferred:body.preferred,config:{local:body.local,url:body.url},connected:true};rows.push(c);return c;}
      if(path.endsWith('/edit')){requests.push(body);Object.assign(rows.find(x=>path.includes(x.id)),{global:body.global});return rows.find(x=>path.includes(x.id));}
      return rows;
    }
  });
  vm.runInContext(scripts.connectors,ctx);
  assert.doesNotMatch(html,/data-open="services"|id="serviceTab"/);
  await vm.runInContext('loadConnectors()',ctx);assert.equal(connectorCards($('connectorList')).length,2);
  $('connectorFilter').value='web';await $('connectorFilter').listeners.get('change')();
  assert.equal(connectorCards($('connectorList')).length,0);
  $('connectorNew').listeners.get('click')();assert.equal($('connectorKind').value,'searxng');assert.equal($('servicePreferredLabel').hidden,false);
  $('connectorName').value='Recherche locale';$('connectorGlobal').checked=true;$('servicePreferred').checked=true;
  $('connectorGlobal').listeners.get('change')();assert.equal($('connectorGlobalHelp').hidden,false);
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests[0].local,true);assert.equal(requests[0].global,true);assert.equal(requests[0].preferred,true);
  assert.equal($('connectorForm').hidden,true);
  $('connectorFilter').value='image';await $('connectorFilter').listeners.get('change')();
  $('connectorNew').listeners.get('click')();$('connectorKind').value='mcp';$('connectorKind').listeners.get('change')();
  $('connectorName').value='MCP Images';vm.runInContext("connectorInputs.url.value='https://image.example/mcp'",ctx);
  assert.equal($('servicePreferredLabel').hidden,true);
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests[1].serviceCategory,'image');assert.equal(requests[1].global,false);
  $('connectorFilter').value='';await $('connectorFilter').listeners.get('change')();
  assert.equal(connectorCards($('connectorList')).length,4);
  assert.deepEqual($('connectorList').children.filter(n=>n.classList.contains('connector-category')).map(n=>n.textContent),['Productivité','Développement','Web','Images']);
  const repo=connectorCards($('connectorList')).find(n=>n.children[0].children[0].textContent==='Dépôt');
  await repo.children[1].children.find(b=>b.textContent==='Modifier').listeners.get('click')();
  assert.equal($('connectorGlobal').checked,false);$('connectorGlobal').checked=true;
  await $('connectorForm').listeners.get('submit')({preventDefault(){}});
  assert.equal(requests[2].global,true);assert.equal(rows[1].global,true);
});
