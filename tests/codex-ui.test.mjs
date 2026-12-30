import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../app/package.json',import.meta.url));
let chromium;try{({chromium}=require('playwright'));}catch{}
const executable=process.env.CHROMIUM_PATH||chromium?.executablePath();
test('Interface Chromium : connexion Codex sans tunnel, copie du code, résultat, quota et OAuth conservé',{skip:!chromium||!executable||!existsSync(executable),timeout:30000},async()=>{
  const id='a'.repeat(64),attempt='abcdefab-1234-1234-1234-abcdefabcdef',base='/api/ai/codex/'+id;
  let connected=false,status='pending',browser;
  const newId='d'.repeat(64),containers=[{id,name:'Ubuntu agent',state:'running'}];
  const staticPaths={'/':'app/public/index.html','/assets/brand.png':'app/public/brand.png','/assets/xterm.js':'app/node_modules/@xterm/xterm/lib/xterm.js','/assets/xterm.css':'app/node_modules/@xterm/xterm/css/xterm.css','/assets/addon-fit.js':'app/node_modules/@xterm/addon-fit/lib/addon-fit.js'};
  for(const name of ['environments','ssh','shared','mounts','ai','codex','agents','marked','chat-render','agent-chat','desktop','system'])staticPaths['/assets/'+name+'.js']='app/public/'+name+'.js';
  staticPaths['/assets/desktop.css']='app/public/desktop.css';
  const server=createServer(async(req,res)=>{
    const path=req.url;
    if(staticPaths[path]){
      res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':path.endsWith('.png')?'image/png':'text/html'});
      return res.end(await readFile(resolve(staticPaths[path])));
    }
    let data={};
    if(path==='/api/environments'){
      if(req.method==='POST'){let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);const created={id:newId,name:body.name,state:'running',image:body.image};containers.push(created);data=created;}
      else data=containers;
    }
    if(path==='/api/remote-environments')data=[];
    if(path==='/api/system')data={version:'0.7.1',uptime:1,memoryMiB:24,runtime:'node',platform:'linux',arch:'x64',host:'test',startedAt:new Date().toISOString()};
    if(path==='/api/update')data={state:'current',version:'0.7.1'};
    if(path==='/api/ai/accounts')data={accounts:[],sshPort:8085};
    if(path===base+'/status'||path==='/api/ai/codex/'+newId+'/status')data={installed:true,connected,...(connected?{email:'demo@example.com',method:'chatgpt',subscription:'plus'}:{})};
    if(path===base+'/login'||path==='/api/ai/codex/login/'+attempt)data={attemptId:attempt,target:id,status,...(status==='pending'?{userCode:'ABCD-1234',verificationUrl:'https://auth.openai.com/codex/device'}:{message:'Compte ChatGPT connecté à Codex.'})};
    if(path===base+'/quota')data={ok:true,primary:{usedPercent:25,windowDurationMins:300,resetsAt:null}};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(data));
  });
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox']});
    const context=await browser.newContext({permissions:['clipboard-read','clipboard-write'],viewport:{width:1280,height:850}});
    const page=await context.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.locator('#startButton').click();
    await page.locator('#startMenu [data-open=aiAccounts]').click();
    assert.equal(await page.locator('#aiAccounts [data-ai-mode]').count(),0);
    await page.locator('#aiAccounts [data-open=advancedIntegrations]').click();
    assert.equal(await page.locator('#advancedIntegrations').isVisible(),true);
    await page.locator('[data-ai-mode=codex]').click();
    await page.locator('#codexNewEnvironment').click();
    await page.locator('#envName').fill('Créé depuis Codex');
    await page.locator('#envCreate button[type=submit]').click();
    await page.waitForFunction(id=>document.querySelector('#codexTarget').value===id,newId);
    assert.equal(await page.locator('#environmentCreate').isVisible(),false);
    await page.locator('#codexTarget').selectOption(id);
    await page.getByRole('button',{name:'Connecter ChatGPT',exact:true}).click();
    await page.locator('#codexUserCode').waitFor({state:'visible'});
    assert.equal(await page.locator('#codexUserCode').textContent(),'ABCD-1234');
    assert.equal(await page.locator('#codexLink').getAttribute('href'),'https://auth.openai.com/codex/device');
    await page.locator('#codexCopy').click();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'ABCD-1234');
    connected=true;status='done';
    await page.getByRole('button',{name:'Vérifier la connexion et le quota'}).click();
    await page.waitForFunction(()=>document.querySelector('#codexStatus').textContent.includes('25 %'));
    assert.equal(await page.locator('#codexAttempt').isVisible(),false);
    await page.locator('[data-ai-mode=openai]').click();
    await page.locator('#aiConnectButton').waitFor({state:'visible'});
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();await new Promise(r=>server.close(r));}
});

test('Interface Codex : état de la fenêtre, affichage et copie du code, progression et vérification',async()=>{
  const vm=await import('node:vm');
  class Element{
    children=[];listeners=new Map();hidden=false;disabled=false;value='';textContent='';href='';
    addEventListener(name,fn){this.listeners.set(name,fn);}
    append(...items){this.children.push(...items);if(!this.value&&this.children[0]?.value)this.value=this.children[0].value;}
    replaceChildren(...items){this.children=[];this.value='';this.append(...items);}
    removeAttribute(name){delete this[name];}
  }
  const elements=new Map(),$=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  const id='a'.repeat(64),newId='d'.repeat(64),attempt='abcdefab-1234-1234-1234-abcdefabcdef',target='/codex/'+id;
  let connected=false,done=false,copied='',timer=null;
  const ctx=vm.createContext({
    $,el:(tag,cls,text)=>Object.assign(new Element(),{textContent:text||''}),
    commandButton:(label,fn)=>Object.assign(new Element(),{textContent:label,click:fn}),
    envApi:async path=>path==='/api/environments'?[{id,name:'Test',state:'running'},{id:newId,name:'Nouveau',state:'running'}]:[],
    aiApi:async path=>{
      if(path===target+'/status'||path==='/codex/'+newId+'/status')return {installed:true,connected,...(connected?{method:'chatgpt',email:'test@example.com',subscription:'plus'}:{})};
      if(path===target+'/login'||path==='/codex/login/'+attempt)return {attemptId:attempt,status:done?'done':'pending',message:done?'Compte ChatGPT connecté à Codex.':'',userCode:'ABCD-1234',verificationUrl:'https://auth.openai.com/codex/device'};
      if(path===target+'/quota')return {ok:true,primary:{usedPercent:25,windowDurationMins:300}};
      assert.fail(path);
    },
    setTimeout:fn=>{timer=fn;return 1;},clearTimeout:()=>{timer=null;},
    navigator:{clipboard:{writeText:async value=>{copied=value;}}},confirm:()=>true
  });
  vm.runInContext(await readFile('app/public/codex.js','utf8'),ctx);
  await vm.runInContext('loadCodex()',ctx);
  assert.equal($('codexTarget').value,id);
  await vm.runInContext(`loadCodex('${newId}')`,ctx);
  assert.equal($('codexTarget').value,newId);
  await vm.runInContext(`loadCodex('${id}')`,ctx);
  const connect=$('codexAccount').children.at(-1).children.find(e=>e.textContent==='Connecter ChatGPT');
  await connect.click();
  assert.equal($('codexAttempt').hidden,false);
  assert.equal($('codexUserCode').textContent,'ABCD-1234');
  assert.equal($('codexLink').href,'https://auth.openai.com/codex/device');
  assert.equal($('codexTarget').disabled,true);
  await $('codexCopy').listeners.get('click')();assert.equal(copied,'ABCD-1234');
  done=true;connected=true;
  await vm.runInContext("pollCodex(codexAttempt)",ctx);
  assert.equal($('codexAttempt').hidden,true);
  assert.equal($('codexTarget').disabled,false);
  assert.equal(timer,null);
  const quota=$('codexAccount').children.at(-1).children.find(e=>e.textContent==='Vérifier la connexion et le quota');
  await quota.click();assert.match($('codexStatus').textContent,/25 % utilisé/);
});
