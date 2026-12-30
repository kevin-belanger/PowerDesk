import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import net from 'node:net';
import {createAdmin} from '../app/auth.mjs';

const require=createRequire(new URL('../app/package.json',import.meta.url));
let chromium;
try{({chromium}=require('playwright'));}catch{}
const executable=process.env.CHROMIUM_PATH||chromium?.executablePath();
test('explorateur dans Chromium : navigation, copie, recherche et configuration séparée', {skip:!chromium||!executable||!existsSync(executable),timeout:30000},async()=>{
  const data=await mkdtemp(join(tmpdir(),'pp-shared-ui-'));
  let child,browser;
  try{
    const password=await createAdmin(data);
    const probe=net.createServer().listen(0,'127.0.0.1');await once(probe,'listening');
    const port=probe.address().port;await new Promise(r=>probe.close(r));
    const base='http://127.0.0.1:'+port;
    child=spawn(process.execPath,['app/server.mjs'],{env:{...process.env,PORT:String(port),DATA_DIR:data},stdio:['ignore','pipe','pipe']});
    await once(child.stdout,'data');
    browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox']});
    const page=await browser.newPage({viewport:{width:1280,height:850}});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(base);
    const code=await page.evaluate(password=>fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})}).then(r=>r.status),password);
    assert.equal(code,200);
    await page.reload();
    await page.locator('#workbench [data-open=shared]').click();
    await page.locator('#sharedEmpty').waitFor({state:'visible'});
    page.once('dialog',dialog=>dialog.accept('Projets'));
    await page.locator('#sharedMkdir').click();
    await page.locator('#sharedList tr').filter({hasText:'Projets'}).waitFor();
    await page.locator('#sharedInput').setInputFiles({name:'test.txt',mimeType:'text/plain',buffer:Buffer.from('test')});
    const row=page.locator('#sharedList tr').filter({hasText:'test.txt'});
    await row.click();
    await page.locator('#sharedCopy').click();
    await page.locator('#sharedList tr').filter({hasText:'Projets'}).dblclick();
    await page.locator('#sharedPath').getByRole('button',{name:'Projets'}).waitFor();
    await page.locator('#sharedPaste').click();
    await row.waitFor();
    await page.locator('#sharedSearch').fill('introuvable');
    await page.locator('#sharedEmpty').getByText('Aucun résultat').waitFor();
    await page.locator('#sharedSearch').clear();
    await row.click();
    await page.locator('#sharedCut').click();
    await page.locator('#sharedBack').click();
    await page.locator('#sharedPath').getByRole('button',{name:'Projets'}).waitFor({state:'detached'});
    assert.equal(await page.locator('#shared').locator('#sharedAddress').count(),0);
    await page.locator('#startButton').click();
    await page.locator('#startMenu [data-open=environments]').click();
    await page.locator('#environments [data-open=mounts]').click();
    await page.locator('#envPanelShare').waitFor({state:'visible'});
    assert.equal(await page.locator('#sharedAddress').isVisible(),true);
    await page.locator('#sharedOpenExplorer').click();
    assert.equal(await page.locator('#sharedList').isVisible(),true);
    assert.deepEqual(errors,[]);
  }finally{
    await browser?.close();
    if(child&&child.exitCode===null){const done=once(child,'exit');child.kill();await done;}
    await rm(data,{recursive:true,force:true});
  }
});
