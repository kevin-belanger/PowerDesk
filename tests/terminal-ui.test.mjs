import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {once} from 'node:events';
import {resolve} from 'node:path';

const require=createRequire(new URL('../app/package.json',import.meta.url));
let chromium;
try{({chromium}=require('playwright'));}catch{}
const executable=process.env.CHROMIUM_PATH||chromium?.executablePath();

test('onglets indépendants et raccourcis du terminal dans Chromium', {skip:!chromium||!executable||!existsSync(executable),timeout:30000}, async()=>{
  const {WebSocketServer}=require('ws');
  const first={id:'a'.repeat(64),name:'Ubuntu test',state:'running',image:'ubuntu:24.04'};
  const second={id:'b'.repeat(64),name:'Debian test',state:'running',image:'debian:bookworm-slim'};
  const containers=[first,second],connections=[];
  const staticPaths={
    '/':'app/public/index.html','/assets/environments.js':'app/public/environments.js','/assets/ssh.js':'app/public/ssh.js',
    '/assets/brand.png':'app/public/brand.png','/assets/shared.js':'app/public/shared.js','/assets/mounts.js':'app/public/mounts.js','/assets/ai.js':'app/public/ai.js','/assets/codex.js':'app/public/codex.js',
    '/assets/xterm.js':'app/node_modules/@xterm/xterm/lib/xterm.js',
    '/assets/xterm.css':'app/node_modules/@xterm/xterm/css/xterm.css',
    '/assets/addon-fit.js':'app/node_modules/@xterm/addon-fit/lib/addon-fit.js'
  };
  for(const name of ['desktop','system','agents','marked','chat-render','agent-chat'])staticPaths['/assets/'+name+'.js']='app/public/'+name+'.js';
  staticPaths['/assets/desktop.css']='app/public/desktop.css';
  const server=createServer(async(req,res)=>{
    const path=req.url;
    if(staticPaths[path]){
      const type=path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':path.endsWith('.png')?'image/png':'text/html';
      res.writeHead(200,{'Content-Type':type});
      res.end(await readFile(resolve(staticPaths[path])));return;
    }
    let body={};
    if(path==='/api/environments')body=containers;
    else if(path==='/api/remote-environments')body=[{id:'host',name:'Machine hôte',kind:'host',state:'unconfigured',host:'host.docker.internal',port:22}];
    else if(path==='/api/ssh-keys')body=[];
    else if(path==='/api/environments/'+first.id+'/stop'){first.state='exited';body={ok:true};}
    else if(path==='/api/system')body={version:'test',uptime:1,memoryMiB:1,runtime:'test',platform:'test',arch:'test',host:'test',startedAt:new Date().toISOString()};
    else if(path==='/api/update')body={state:'current',version:'test'};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(body));
  });
  const wss=new WebSocketServer({server});
  wss.on('connection',(ws,req)=>{
    const connection={ws,env:req.url.split('/').at(-1),input:[],closed:false};
    connections.push(connection);
    ws.on('message',raw=>{const message=JSON.parse(raw.toString());if(message.type==='input')connection.input.push(message.data);});
    ws.on('close',()=>{connection.closed=true;});
    ws.send(JSON.stringify({type:'ready'}));ws.send(Buffer.from('root@session'+connections.length+':# '));
  });
  let browser;
  const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,50));}assert.fail('Condition attendue non atteinte');};
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox']});
    const context=await browser.newContext({permissions:['clipboard-read','clipboard-write'],viewport:{width:1280,height:850}});
    const page=await context.newPage();
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin);
    await page.locator('.shortcut[data-open=environments]:not(#sshKeysShortcut)').click();
    await page.locator('.env-row').filter({hasText:'Machine hôte'}).getByRole('button',{name:'Configurer'}).click();
    assert.equal(await page.locator('#sshRemoteHost').inputValue(),'host.docker.internal');
    assert.equal(await page.locator('#sshRemoteHost').getAttribute('readonly'),'');
    await page.locator('[data-env-mode=remote]').click();
    assert.equal(await page.locator('#sshRemoteHost').inputValue(),'');
    await page.locator('#envCreateCancel').click();
    
    await page.locator('.env-row').filter({hasText:first.name}).getByRole('button',{name:'Terminal'}).click();
    await page.waitForFunction(()=>document.querySelector('#terminalStatus').textContent==='Connecté · root');
    await page.locator('#terminalNew').click();
    await page.waitForFunction(()=>document.querySelectorAll('.terminal-tab').length===2&&document.querySelector('#terminalStatus').textContent==='Connecté · root');
    await wait(()=>connections.length===2);
    assert.equal(connections[0].env,first.id);assert.equal(connections[1].env,first.id);
    assert.equal(connections[0].closed,false);
    await page.evaluate(()=>navigator.clipboard.writeText('echo collage'));
    await page.locator('.terminal-pane:not([hidden]) .xterm-helper-textarea').focus();
    await page.keyboard.press('Control+v');
    await wait(()=>connections[1].input.join('').includes('echo collage'));
    assert.equal(connections[0].input.join(''),'');
    await page.keyboard.press('Control+c');
    await wait(()=>connections[1].input.includes('\u0003'));
    await page.getByRole('tab',{name:/Ubuntu test · 1/}).click();
    await page.evaluate(()=>navigator.clipboard.writeText('autre session'));
    await page.locator('.terminal-pane:not([hidden]) .xterm-helper-textarea').focus();
    await page.keyboard.press('Control+v');
    await wait(()=>connections[0].input.join('').includes('autre session'));
    await page.evaluate(()=>currentSession().term.select(0,0,4));
    await page.keyboard.press('Control+c');
    await page.waitForFunction(async()=>await navigator.clipboard.readText()==='root');
    const beforeEnter=connections[0].input.length;
    await page.evaluate(()=>currentSession().term.select(0,0,4));
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>!currentSession().term.hasSelection());
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'root');
    assert.equal(connections[0].input.length,beforeEnter,'Entrée ne doit pas être envoyée au shell si du texte est sélectionné');
    await page.keyboard.press('Enter');
    await wait(()=>connections[0].input.slice(beforeEnter).some(value=>value==='\r'));
    await page.locator('.dock-button[data-open=terminal]').click();
    assert.equal(await page.locator('#terminal').isVisible(),false);
    assert.equal(connections[0].closed,false);
    await page.locator('.dock-button[data-open=terminal]').click();
    assert.equal(await page.locator('#terminal').isVisible(),true);
    await page.getByRole('button',{name:'Fermer Ubuntu test · 2'}).click();
    await wait(()=>connections[1].closed);
    assert.equal(connections[0].closed,false);
    await page.locator('.dock-button[data-open=environments]').click();
    await page.locator('.env-row').filter({hasText:second.name}).getByRole('button',{name:'Terminal'}).click();
    await wait(()=>connections.length===3);
    assert.equal(connections[2].env,second.id);
    await page.locator('.dock-button[data-open=environments]').click();
    await page.locator('.env-row').filter({hasText:first.name}).getByRole('button',{name:'Arrêter'}).click();
    await wait(()=>connections[0].closed);
    assert.equal(connections[2].closed,false);
    await page.locator('.dock-button[data-open=terminal]').click();
    assert.equal(await page.getByRole('tab').count(),1);
    await page.locator('#terminal [data-action=close]').click();
    await wait(()=>connections[2].closed);
    assert.deepEqual(errors,[]);
  }finally{
    await browser?.close();
    for(const client of wss.clients)client.terminate();
    await new Promise(r=>wss.close(r));
    await new Promise(r=>server.close(r));
  }
});
