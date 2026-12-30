import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile,symlink,readlink,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {migrationScript} from '../app/agent-migration.mjs';
import {workspaceScript} from '../app/agent-workspace.mjs';
import {contextDocuments,historyPage} from '../app/agent-context.mjs';

test('Migration : copie intégrale, source intacte, reprise idempotente et conflit non destructif',async()=>{
  const tmp=await mkdtemp(join(tmpdir(),'pp-migration-')),old=join(tmp,'old'),source=join(old,'conversations'),target=join(tmp,'common');
  const id='01234567-89ab-4def-8123-456789abcdef',other='12345678-89ab-4def-8123-456789abcdef',account='a'.repeat(64);
  const run=who=>spawnSync(process.execPath,['-e',migrationScript,'--',source,target,who],{encoding:'utf8'});
  try{
    await mkdir(join(source,id,'.git'),{recursive:true});await mkdir(join(source,id,'attachments'));
    const binary=Buffer.from([0,255,2,0]);
    await writeFile(join(source,id,'attachments','a.bin'),binary);
    await writeFile(join(source,id,'.git','HEAD'),'ref: refs/heads/main\n');
    await writeFile(join(source,id,'.powerpilot-turn.pid'),'123');
    await writeFile(join(old,'credentials'),'secret');
    await symlink('.git/HEAD',join(source,id,'link'));
    const first=run(account);assert.equal(first.status,0,first.stderr);
    assert.deepEqual(await readFile(join(target,id,'attachments','a.bin')),binary);
    assert.equal(await readFile(join(target,id,'.git','HEAD'),'utf8'),'ref: refs/heads/main\n');
    assert.equal(await readlink(join(target,id,'link')),'.git/HEAD');
    await assert.rejects(stat(join(target,id,'.powerpilot-turn.pid')),{code:'ENOENT'});
    assert.equal(await readFile(join(source,id,'.powerpilot-turn.pid'),'utf8'),'123');
    await assert.rejects(stat(join(target,'credentials')),{code:'ENOENT'});
    await writeFile(join(target,id,'attachments','a.bin'),'changed');
    assert.equal(run(account).status,0);assert.equal(await readFile(join(target,id,'attachments','a.bin'),'utf8'),'changed');
    await rm(join(target,id),{recursive:true});assert.equal(run(account).status,0);await assert.rejects(stat(join(target,id)),{code:'ENOENT'});
    // A separate legacy account with a conflicting conversation cannot overwrite.
    await mkdir(join(source,other));await writeFile(join(source,other,'data'),'old');
    await mkdir(join(target,other));await writeFile(join(target,other,'data'),'new');
    const conflict=run('b'.repeat(64));assert.notEqual(conflict.status,0);assert.match(conflict.stderr,/Conflit/);
    assert.equal(await readFile(join(target,other,'data'),'utf8'),'new');
    assert.equal(await readFile(join(source,other,'data'),'utf8'),'old');
  }finally{await rm(tmp,{recursive:true,force:true});}
});

test('Contexte portable : projection de fichiers, conservation du handoff, texte intégral paginé',async()=>{
  const tmp=await mkdtemp(join(tmpdir(),'pp-context-')),root=join(tmp,'conversation'),outside=join(tmp,'outside');
  const execute=(action,input)=>{const run=spawnSync(process.execPath,['-e',workspaceScript,'--',root,action,''],{input,encoding:'utf8'});assert.equal(run.status,0,run.stderr);return JSON.parse(run.stdout);};
  try{
    const c={id:'test',name:'Développement',instructions:'Consigne',memory:'Mémoire',messages:[{role:'user',text:'Objectif'},{role:'assistant',engine:{name:'Codex'},text:'x'.repeat(20000)}],activity:[]};
    await mkdir(root);await writeFile(outside,'ne pas modifier');await symlink(outside,join(root,'AGENTS.md'));await writeFile(join(root,'HANDOFF.md'),'Travail en cours');
    const docs=contextDocuments(c,root);assert.deepEqual(execute('context',JSON.stringify(docs)).data,{});
    assert.equal(await readFile(outside,'utf8'),'ne pas modifier');assert.match(await readFile(join(root,'AGENTS.md'),'utf8'),/Consigne/);
    assert.equal(await readFile(join(root,'HANDOFF.md'),'utf8'),'Travail en cours');assert.match(await readFile(join(root,'POWERPILOT_CONTEXT.md'),'utf8'),/Objectif/);
    assert.equal(historyPage(c).messages[1].truncated,true);
    const first=historyPage(c,{messageIndex:1}),rest=historyPage(c,{messageIndex:1,charOffset:first.nextCharOffset});
    assert.equal(first.text+rest.text,c.messages[1].text);assert.equal(rest.nextCharOffset,null);
  }finally{await rm(tmp,{recursive:true,force:true});}
});
