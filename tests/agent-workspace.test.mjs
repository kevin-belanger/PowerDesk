import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,symlink,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {workspaceScript} from '../app/agent-workspace.mjs';
import {nativeActivity,summarizeActivity,conversationConfig} from '../app/agent-conversation.mjs';

test('Dossier de conversation : fichiers binaires, collisions, téléchargement, confinement, suppression',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'pp-agent-files-')),root=join(temp,'conversation'),other=join(temp,'other');
  const execute=(action,path='',input)=>{const result=spawnSync(process.execPath,['-e',workspaceScript,'--',root,action,path],{input,encoding:'utf8',maxBuffer:16*1024*1024});assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);};
  try{
    await mkdir(other);await writeFile(join(other,'secret.txt'),'Autre conversation');
    const data=Buffer.from([0,42,255,10,0,42]);
    const uploaded=execute('upload','test.bin',data).data;
    assert.equal(uploaded.path,'attachments/test.bin');
    assert.deepEqual(Buffer.from(execute('read',uploaded.path).data.data,'base64'),data);
    assert.equal(execute('upload','test.bin',data).data.path,'attachments/1-test.bin');
    assert.equal(execute('list','attachments').data.length,2);
    assert.match(execute('read','../other/secret.txt').error,/Chemin/);
    await symlink(join(other,'secret.txt'),join(root,'link.txt'));
    assert.match(execute('read','link.txt').error,/hors/);
    assert.equal(execute('list').data.some(x=>x.name==='link.txt'),false);
    assert.deepEqual(execute('remove').data,{});
    assert.equal(await readFile(join(other,'secret.txt'),'utf8'),'Autre conversation');
    assert.deepEqual(execute('remove').data,{});
  }finally{await rm(temp,{recursive:true,force:true});}
});

test('Journal : uniquement les activités observables, fusion des résultats et masquage du token',()=>{
  assert.deepEqual(nativeActivity('codex',{type:'item.completed',item:{type:'reasoning',text:'privé'}}),[]);
  const job={activity:[]},token='secret-token';
  const events=nativeActivity('claude',{type:'assistant',message:{content:[{type:'thinking',thinking:'privé'},{type:'tool_use',id:'1',name:'Bash',input:{command:'echo '+token}}]}});
  for(const e of events)summarizeActivity(job,e,token);
  for(const e of nativeActivity('claude',{type:'user',message:{content:[{type:'tool_result',tool_use_id:'1',content:'OK'}]}}))summarizeActivity(job,e,token);
  assert.equal(job.activity.length,1);assert.match(job.activity[0].label,/Bash/);assert.equal(job.activity[0].result,'OK');assert.doesNotMatch(JSON.stringify(job),/privé|secret-token/);
  assert.throws(()=>conversationConfig({model:'--help'}),{status:400});
});
