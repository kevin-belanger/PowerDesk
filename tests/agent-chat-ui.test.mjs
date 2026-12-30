import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';

const renderer=await readFile('app/public/chat-render.js','utf8'),marked=await readFile('app/public/marked.js','utf8');
test('Markdown : tableaux, listes imbriquées, code, liens sûrs et HTML non exécuté',()=>{
  class Node{
    constructor(tag,text=''){this.tag=tag;this.textContent=text;this.children=[];}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    addEventListener(){}
  }
  const document={createElement:tag=>new Node(tag),createTextNode:text=>new Node('#text',text)};
  const ctx=vm.createContext({document,URL});vm.runInContext(marked,ctx);vm.runInContext(renderer,ctx);
  ctx.source='# Titre\n\n**Gras**\n\n- Un\n  - Deux\n\n| A | B |\n| --- | --- |\n| x | y |\n\n```js\nconst n=42;\n```\n\n[correct](https://example.com)\n\n[dangereux](javascript:alert%281%29)\n\n<script>alert(1)</script>';
  const root=vm.runInContext('renderChatMarkdown(source)',ctx);
  const flatten=n=>[n,...n.children.flatMap(flatten)],all=flatten(root);
  assert.ok(all.some(n=>n.tag==='table'));assert.equal(all.filter(n=>n.tag==='ul').length,2);assert.ok(all.some(n=>n.tag==='code'));assert.ok(all.some(n=>n.tag==='strong'));
  assert.equal(all.filter(n=>n.tag==='script').length,0);assert.deepEqual(all.filter(n=>n.tag==='a').map(n=>n.href),['https://example.com/']);
});
const require=createRequire(new URL('../app/package.json',import.meta.url));
let chromium;try{({chromium}=require('playwright'));}catch{}
const executable=process.env.CHROMIUM_PATH||chromium?.executablePath();
test('Agents dans Chromium : navigation, ressources, brouillons, images, survol et mise à jour',{skip:!chromium||!executable||!existsSync(executable),timeout:30000},async()=>{
  const ids=['01234567-0000-4000-8000-000000000001','01234567-0000-4000-8000-000000000002'],accountId='a'.repeat(64);
  const rows=ids.map((id,i)=>({id,name:'Conversation '+(i+1),provider:'codex',accountName:'ChatGPT',accountId,status:'sleeping',updatedAt:Date.now()+i,project:'',projectId:null,messages:[{role:'assistant',text:'**Bienvenue**\n\n```js\nconst x=1;\n```',at:Date.now()}],environmentIds:[],instructions:'',memory:'',draft:'',activity:[],workspace:'/home/node/conversations/'+id}));
  const projectId='01234567-0000-4000-8000-000000000003';
  rows[1].projectId=projectId;rows[1].project='Mon projet';
  const uploads=[],edits=[],png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9GQAAAAASUVORK5CYII=','base64');
  let update={state:'available',version:'test',availableVersion:'test-next',online:true,pending:false,current:'a'.repeat(40),latest:'b'.repeat(40),message:'Nouvelle version.'};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'),path=url.pathname;
    if(path==='/'||path.startsWith('/assets/')){
      const name=path==='/'?'index.html':path.split('/').at(-1);
      const special={'xterm.js':'app/node_modules/@xterm/xterm/lib/xterm.js','xterm.css':'app/node_modules/@xterm/xterm/css/xterm.css','addon-fit.js':'app/node_modules/@xterm/addon-fit/lib/addon-fit.js'};
      try{const content=await readFile(special[name]||'app/public/'+name);res.writeHead(200,{'Content-Type':name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':name.endsWith('.png')?'image/png':'text/html'});return res.end(content);}catch{res.writeHead(404);return res.end();}
    }
    let body={};const reqParts=[];for await(const chunk of req)reqParts.push(chunk);
    if(path==='/api/agents/accounts')body=[{id:accountId,name:'ChatGPT',provider:'codex',state:'sleeping'}];
    else if(path==='/api/agents/projects')body=[{id:projectId,name:'Mon projet',description:'',archived:false,conversationCount:1}];
    else if(['/api/agents/tasks','/api/agents/runs'].includes(path))body=[];
    else if(path==='/api/environments')body=[{id:'env1',name:'Ubuntu',state:'running'}];
    else if(path==='/api/remote-environments')body=[];
    else if(path==='/api/connectors')body=[{id:'git1',name:'Git',kind:'git',readOnly:false}];
    else if(path==='/api/agents/conversations')body=rows.map(c=>({...c,messageCount:c.messages.length}));
    else if(path.startsWith('/api/agents/conversations/')){
      const [id,action]=path.split('/').slice(4),row=rows.find(c=>c.id===id);
      if(!row){res.writeHead(404,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Absent'}));}
      body=row;if(action==='edit'){const patch=JSON.parse(Buffer.concat(reqParts).toString());edits.push(patch);Object.assign(row,patch);}
      if(action==='files')body=[{name:'test.txt',type:'file',size:4}];
      if(action==='upload'){const name=url.searchParams.get('name');uploads.push(name);body={path:'attachments/'+name,size:4};}
      if(action==='download'){res.writeHead(200,{'Content-Type':'application/octet-stream'});return res.end(png);}
      if(action==='send'){row.status='running';row.messages.push({role:'user',text:JSON.parse(Buffer.concat(reqParts).toString()).text});body={accepted:true};}
      if(action==='stop'){row.status='interrupted';body={ok:true};}
    }else if(path==='/api/system')body={version:'test',uptime:1,memoryMiB:1,runtime:'test',platform:'test',arch:'test',host:'test',startedAt:new Date().toISOString()};
    else if(path==='/api/update'){if(req.method==='POST'){update={...update,state:'applying',message:'Installation technique…'};body={accepted:true};}else body=update;}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(body));
  });
  let browser;
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');browser=await chromium.launch({executablePath:executable,args:['--no-sandbox']});const page=await browser.newPage({viewport:{width:1440,height:960}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.locator('#wbConversations button').filter({hasText:'Conversation 1'}).click();
    const one=page.locator('#chat-'+ids[0]);await one.locator('.chat-code').waitFor();
    assert.equal(await page.locator('#wbTabs').count(),0);assert.equal(await one.locator('[data-role=detach]').count(),0);
    assert.ok((await page.locator('#wbSidebar').boundingBox()).x<(await page.locator('.wb-main').boundingBox()).x);
    assert.ok((await page.locator('#wbContext').boundingBox()).x>(await page.locator('.wb-main').boundingBox()).x);
    const assistant=one.locator('.chat-message.assistant').first(),meta=assistant.locator('.chat-message-meta');
    await page.mouse.move(5,5);assert.equal(await meta.evaluate(n=>getComputedStyle(n).opacity),'0');
    const before=await assistant.boundingBox();await assistant.hover();await page.waitForFunction(()=>getComputedStyle(document.querySelector('.chat-message-meta')).opacity==='1');assert.deepEqual(await assistant.boundingBox(),before);
    await one.locator('[data-role=prompt]').fill('Mon brouillon');
    const project=page.locator('#wbProjects .wb-project-group').first();
    await project.locator('.wb-project-toggle').first().click();assert.equal(await project.locator('.wb-project-children').count(),0);
    await project.locator('.wb-project-toggle').first().click();
    await project.getByRole('button',{name:/Conversation 2/}).click();
    const two=page.locator('#chat-'+ids[1]);await two.waitFor();
    rows[0].messages.push({role:'assistant',text:'Nouveau message',at:Date.now()});rows[0].updatedAt=Date.now();
    await page.locator('#wbConversations .unread').waitFor();
    await page.locator('#wbConversations button').filter({hasText:'Conversation 1'}).click();
    await page.locator('#wbConversations .unread').waitFor({state:'detached'});
    assert.equal(await one.locator('[data-role=prompt]').inputValue(),'Mon brouillon');
    await one.locator('[data-role=environmentToggle]').click();await one.getByLabel('Ubuntu').check();await one.getByRole('button',{name:'Enregistrer les accès'}).click();
    await page.waitForFunction(()=>document.querySelector('.desktop-toast').textContent.includes('enregistrées'));
    assert.ok(edits.some(e=>JSON.stringify(e.environmentIds)==='["env1"]'&&!('connectorGrants'in e)));
    await one.locator('[data-role=connectorToggle]').click();await one.locator('.connector-grant select').selectOption('read');await one.getByRole('button',{name:'Enregistrer les accès'}).click();
    assert.ok(edits.some(e=>e.connectorGrants?.[0]?.mode==='read'&&!('environmentIds'in e)));
    await one.locator('[data-role=configToggle]').click();await one.getByLabel('Instructions',{exact:true}).waitFor();assert.equal(await one.getByLabel('Modèle (vide = défaut du moteur)').count(),0);assert.equal(await one.getByLabel('Ubuntu').count(),0);
    await one.locator('[data-role=engineToggle]').click();await one.getByLabel('Modèle (vide = défaut du moteur)').waitFor();
    await one.locator('[data-role=panelClose]').click();
    await one.locator('[data-role=prompt]').evaluate((node,b64)=>{const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob(b64),c=>c.charCodeAt(0))],'collee.png',{type:'image/png'}));node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));},png.toString('base64'));
    await one.locator('.chat-attachment img').waitFor();await page.waitForFunction(()=>document.querySelector('.chat-attachment img')?.naturalWidth>0);
    assert.equal(uploads.length,0);await one.getByRole('button',{name:'Retirer collee.png'}).click();assert.equal(await one.locator('.chat-attachment').count(),0);
    await one.locator('[data-role=upload]').setInputFiles([{name:'test.txt',mimeType:'text/plain',buffer:Buffer.from('test')},{name:'gardee.png',mimeType:'image/png',buffer:png}]);
    assert.equal(await one.locator('.chat-attachment').count(),2);assert.equal(uploads.length,0);
    await one.locator('[data-role=send]').click();await one.locator('[data-role=stop]').waitFor();
    assert.deepEqual(uploads,['test.txt','gardee.png']);assert.ok(rows[0].messages.at(-1).text.includes('attachments/gardee.png'));assert.ok(!rows[0].messages.at(-1).text.includes('collee.png'));
    await one.locator('.chat-sent-image').waitFor();await page.waitForFunction(()=>document.querySelector('.chat-sent-image')?.naturalWidth>0);
    assert.equal(await one.locator('[data-role=feedback]').isVisible(),false);
    await one.locator('[data-role=stop]').click();assert.equal(await two.locator('[data-role=prompt]').inputValue(),'');
    await page.locator('#updateNotice').click();await page.locator('#applyUpdate').click();await page.locator('#updateOverlay[open]').waitFor();
    await page.waitForFunction(()=>document.querySelector('#updateOverlayMessage').textContent.includes('Installation'));
    update={...update,state:'rollback',message:'Restauration en cours'};
    await page.waitForFunction(()=>document.querySelector('#updateOverlayMessage').textContent.includes('Restauration'));
    update={...update,state:'error',message:'Version précédente restaurée.'};
    await page.locator('#updateOverlayClose').waitFor();assert.equal(await page.locator('#updateOverlayTechnical').isVisible(),true);
    await page.locator('#updateOverlayClose').click();assert.equal(await page.locator('#updateOverlay[open]').count(),0);
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();await new Promise(r=>server.close(r));}
});

test('Pièces jointes : aperçus locaux, retrait avant transfert, envoi et image dans le fil',async()=>{
  const source=await readFile('app/public/agent-chat.js','utf8');
  class Node{
    constructor(tag='',cls='',text=''){this.tag=tag;this.className=cls;this.textContent=text;this.children=[];this.hidden=false;this.value='';this.listeners={};}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    addEventListener(name,fn){this.listeners[name]=fn;}
    setAttribute(key,value){this[key]=value;}
    click(){return this.listeners.click?.();}
  }
  const nodes=new Map(),uploads=[],calls=[],revoked=[],chatNode=(...args)=>new Node(...args);
  const chatButton=(label,fn,cls)=>{const b=chatNode('button',cls,label);b.addEventListener('click',fn);return b;};
  let seq=0;
  const ctx=vm.createContext({$:id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);},
    window:{addEventListener(){}},chatNode,chatButton,Blob,URL:{createObjectURL:()=>('blob:'+ ++seq),revokeObjectURL:url=>revoked.push(url)},
    agentApi:async(path,body)=>{calls.push({path,body});if(path==='/conversations')return [];return {accepted:true};},
    fetch:async(url,opts)=>{if(opts?.method==='POST'){const name=new globalThis.URL(url,'http://localhost').searchParams.get('name');uploads.push(name);return {ok:true,json:async()=>({path:'attachments/'+name})};}return {ok:true,arrayBuffer:async()=>new ArrayBuffer(4)};},
    setTimeout(){},clearTimeout(){},renderChatMarkdown:text=>chatNode('div','markdown',text),console});
  vm.runInContext(source,ctx);
  vm.runInContext('loadAgentConversations=async()=>{};refreshChat=()=>{};',ctx);
  const fields=new Map(),r=id=>{if(!fields.has(id))fields.set(id,new Node());return fields.get(id);};
  const chat={id:'test',record:{status:'sleeping',accountId:'a'},attachments:[],imageCache:new Map(),r,draftPromise:Promise.resolve(),draftDirty:false};
  ctx.chat=chat;ctx.files=[Object.assign(new Blob(['img'],{type:'image/png'}),{name:'retirer.png'}),Object.assign(new Blob(['img'],{type:'image/png'}),{name:'garder.png'})];r('prompt').value='Analyse ceci';
  vm.runInContext('stageChatFiles(chat,files)',ctx);
  assert.equal(chat.attachments.length,2);assert.equal(uploads.length,0);assert.equal(r('attachments').children[0].children[0].tag,'img');
  r('attachments').children[0].children.at(-1).click();assert.equal(chat.attachments.length,1);assert.equal(revoked.length,1);
  await vm.runInContext('sendChat(chat)',ctx);
  assert.deepEqual(uploads,['garder.png']);assert.equal(chat.attachments.length,0);assert.equal(r('attachments').hidden,true);assert.equal(r('prompt').value,'');
  const sent=calls.find(c=>c.path.endsWith('/send')).body.text;assert.equal(sent,'Analyse ceci\n\nFichier joint : attachments/garder.png');
  ctx.sent=sent;const body=vm.runInContext('renderUserMessage(chat,sent)',ctx);assert.equal(body.children[1].children[0].tag,'img');
  assert.equal(body.children[1].children[1].textContent,'garder.png');
  await chat.imageCache.get('attachments/garder.png');assert.match(body.children[1].children[0].src,/^blob:/);
});

test('Mise à jour : indicateur, dialogue bloquant, reconnexion, restauration et rechargement',async()=>{
  const source=await readFile('app/public/system.js','utf8');
  class Node {
    constructor(){this.hidden=true;this.textContent='';this.listeners={};this.classList={add(){},remove(){},toggle(){}};}
    addEventListener(name,fn){this.listeners[name]=fn;}
    showModal(){this.open=true;}
    close(){this.open=false;}
    append(){}
    setAttribute(){}
  }
  const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);};let reloads=0,offline=false;
  let update={state:'available',version:'0.13.3',availableVersion:'0.13.4',online:true,pending:false,current:'a'.repeat(40),latest:'b'.repeat(40),message:'Version disponible.'};
  const ctx=vm.createContext({$,document:{createElement:()=>new Node(),querySelectorAll:()=>[]},setInterval(){},noteDirty:false,noteLoaded:false,AbortSignal,
    fetch:async(url,opts)=>{if(url==='/api/system')return {ok:true,json:async()=>({version:update.version,uptime:0,startedAt:Date.now()})};if(offline)throw Error('offline');
      if(opts?.method==='POST'){update={...update,state:'applying'};return {ok:true,json:async()=>({accepted:true})};}
      return {ok:true,json:async()=>({...update})};},
    location:{reload:()=>reloads++},console});
  vm.runInContext(source,ctx);await new Promise(r=>setImmediate(r));
  assert.equal($('updateNotice').hidden,false);assert.match($('updateNotice').textContent,/disponible/);
  await vm.runInContext("sendUpdate('apply')",ctx);assert.equal($('updateOverlay').open,true);assert.equal($('updateOverlayClose').hidden,true);
  offline=true;await vm.runInContext('refreshUpdate()',ctx);assert.match($('updateOverlayMessage').textContent,/Reconnexion/);assert.equal($('updateOverlay').open,true);
  offline=false;update={...update,state:'rollback',message:'Restauration…'};await vm.runInContext('refreshUpdate()',ctx);assert.match($('updateOverlayMessage').textContent,/Restauration/);
  update={...update,state:'error',message:'La version précédente est restaurée.'};await vm.runInContext('refreshUpdate()',ctx);assert.equal($('updateOverlayClose').hidden,false);assert.equal($('updateOverlayTechnical').hidden,false);
  $('updateOverlayClose').listeners.click();assert.equal($('updateOverlay').open,false);
  update={...update,state:'available'};await vm.runInContext('refreshUpdate()',ctx);await vm.runInContext("sendUpdate('apply')",ctx);
  update={...update,state:'current',version:'0.13.4',current:update.latest};await vm.runInContext('refreshUpdate()',ctx);assert.equal(reloads,1);
});
