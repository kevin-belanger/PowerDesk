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
test('Agents dans Chromium : fenêtres indépendantes, groupe, Markdown, brouillons et fichiers',{skip:!chromium||!executable||!existsSync(executable),timeout:30000},async()=>{
  const ids=['01234567-0000-4000-8000-000000000001','01234567-0000-4000-8000-000000000002'],accountId='a'.repeat(64);
  const rows=ids.map((id,i)=>({id,name:'Conversation '+(i+1),provider:'codex',accountName:'ChatGPT',accountId,status:'sleeping',updatedAt:Date.now()+i,project:'',projectId:null,messages:[{role:'assistant',text:'**Bienvenue**\n\n```js\nconst x=1;\n```',at:Date.now()}],environmentIds:[],instructions:'',memory:'',draft:'',activity:[],workspace:'/home/node/conversations/'+id}));
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'),path=url.pathname;
    if(path==='/'||path.startsWith('/assets/')){
      const name=path==='/'?'index.html':path.split('/').at(-1);
      const special={'xterm.js':'app/node_modules/@xterm/xterm/lib/xterm.js','xterm.css':'app/node_modules/@xterm/xterm/css/xterm.css','addon-fit.js':'app/node_modules/@xterm/addon-fit/lib/addon-fit.js'};
      try{const content=await readFile(special[name]||'app/public/'+name);res.writeHead(200,{'Content-Type':name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':name.endsWith('.png')?'image/png':'text/html'});return res.end(content);}catch{res.writeHead(404);return res.end();}
    }
    let body={};const reqParts=[];for await(const chunk of req)reqParts.push(chunk);
    if(path==='/api/agents/accounts')body=[{id:accountId,name:'ChatGPT',provider:'codex',state:'sleeping'}];
    else if(['/api/agents/projects','/api/agents/tasks','/api/agents/runs'].includes(path))body=[];
    else if(path==='/api/agents/conversations')body=rows.map(c=>({...c,messageCount:c.messages.length}));
    else if(path.startsWith('/api/agents/conversations/')){
      const [id,action]=path.split('/').slice(4),row=rows.find(c=>c.id===id);
      if(!row){res.writeHead(404,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Absent'}));}
      body=row;if(action==='edit')Object.assign(row,JSON.parse(Buffer.concat(reqParts).toString()));
      if(action==='files')body=[{name:'test.txt',type:'file',size:4}];
      if(action==='upload')body={path:'attachments/'+url.searchParams.get('name'),size:4};
      if(action==='send'){row.status='running';row.messages.push({role:'user',text:JSON.parse(Buffer.concat(reqParts).toString()).text});body={accepted:true};}
      if(action==='stop'){row.status='interrupted';body={ok:true};}
    }else if(path==='/api/system')body={version:'test',uptime:1,memoryMiB:1,runtime:'test',platform:'test',arch:'test',host:'test',startedAt:new Date().toISOString()};
    else if(path==='/api/update')body={state:'current',version:'test'};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(body));
  });
  let browser;
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');browser=await chromium.launch({executablePath:executable,args:['--no-sandbox']});const page=await browser.newPage({viewport:{width:1440,height:960}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.locator('#wbConversations button').filter({hasText:'Conversation 1'}).click();
    const one=page.locator('#chat-'+ids[0]);await one.locator('.chat-code').waitFor();
    await one.locator('[data-role=prompt]').fill('Mon brouillon');await page.waitForFunction(()=>document.querySelector('.chat-window textarea').value==='Mon brouillon');
    await page.locator('#wbConversations button').filter({hasText:'Conversation 2'}).click();
    const two=page.locator('#chat-'+ids[1]);await two.waitFor();
    assert.equal(await page.locator('#wbTabs .wb-tab').count(),2);
    await two.locator('[data-role=detach]').click();assert.equal(await page.locator('#taskbar [data-open=agents]').count(),1);
    await two.locator('[data-role=detach]').click();await page.locator('#wbTabs button').filter({hasText:'Conversation 1'}).click();
    assert.equal(await one.locator('[data-role=prompt]').inputValue(),'Mon brouillon');
    await one.locator('[data-role=upload]').setInputFiles({name:'test.txt',mimeType:'text/plain',buffer:Buffer.from('test')});
    await page.waitForFunction(id=>document.querySelector('#chat-'+id+' [data-role=prompt]').value.includes('attachments/test.txt'),ids[0]);
    await one.locator('[data-role=send]').click();await one.locator('[data-role=stop]').waitFor();
    await one.locator('[data-role=stop]').click();assert.equal(await two.locator('[data-role=prompt]').inputValue(),'');
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();await new Promise(r=>server.close(r));}
});
