import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createCodexAccounts,codexRpc} from '../app/codex-accounts.mjs';

const dockerId='a'.repeat(64),sshId='ssh-'+'b'.repeat(32),loginId='abcdefab-1234-1234-1234-abcdefabcdef';
function runtime(){
  const accounts=new Map(),installed=new Set(),processes=[],calls=[];
  const command=async id=>installed.has(id)?'installed':'missing';
  async function stdio(id,command){
    assert.match(command,/exec codex app-server --listen stdio:\/\//);
    const stdin=new PassThrough(),stdout=new PassThrough();
    const p={id,stdin,stdout,closed:false,send(msg){
      if(!p.closed)stdout.write(JSON.stringify(msg)+'\n');
    },complete(success=true,idOverride=loginId){
      if(success&&idOverride===loginId)accounts.set(id,{type:'chatgpt',email:'test@example.com',planType:'plus',secret:'do-not-expose'});
      p.send({method:'account/login/completed',params:{loginId:idOverride,success,error:success?null:'failed'}});
    },close(){if(p.closed)return;p.closed=true;stdin.end();stdout.end();}};
    processes.push(p);
    stdin.on('data',chunk=>{
      const msg=JSON.parse(chunk.toString());calls.push({target:id,...msg});
      if(msg.id===undefined)return;
      let result={};
      if(msg.method==='account/read')result={account:accounts.get(id)||null,requiresOpenaiAuth:true};
      if(msg.method==='account/login/start'){
        assert.deepEqual(msg.params,{type:'chatgptDeviceCode'});
        result={type:'chatgptDeviceCode',loginId,verificationUrl:'https://auth.openai.com/codex/device',userCode:'ABCD-1234'};
      }
      if(msg.method==='account/login/cancel'){assert.equal(msg.params.loginId,loginId);p.complete(false);}
      if(msg.method==='account/logout')accounts.delete(id);
      if(msg.method==='model/list')result={data:[{model:'gpt-test',displayName:'GPT Test',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'none'},{reasoningEffort:'medium'},{reasoningEffort:'unrecognized'},{reasoningEffort:'medium'}],secret:'not public'},{model:'hidden',hidden:true}]};
      if(msg.method==='account/rateLimits/read')result={rateLimits:{primary:{usedPercent:25,windowDurationMins:300,resetsAt:1000},secondary:{usedPercent:44,windowDurationMins:10080,resetsAt:1234},secret:'do-not-expose'}};
      p.send({id:msg.id,result});
    });
    return p;
  }
  const docker={command,stdio},ssh={command:async(id,cmd,input)=>{assert.equal(input,'');return command(id,cmd);},stdio};
  return {docker,ssh,accounts,installed,processes,calls};
}
test('Codex natif : connexion par code, isolation par environnement et session, quota et déconnexion',async()=>{
  const r=runtime(),m=createCodexAccounts(r.docker,r.ssh);
  try{
    assert.deepEqual(await m.status(dockerId,'owner'),{installed:false,connected:false});
    r.installed.add(dockerId);r.installed.add(sshId);
    assert.equal((await m.status(dockerId,'owner')).connected,false);
    const login=await m.begin(dockerId,'owner');
    assert.equal(login.status,'pending');assert.equal(login.userCode,'ABCD-1234');assert.equal(login.verificationUrl,'https://auth.openai.com/codex/device');
    assert.equal((await m.status(dockerId,'owner')).attempt.attemptId,login.attemptId);
    assert.throws(()=>m.poll(login.attemptId,'other'),/expirée/);
    await assert.rejects(m.status(dockerId,'other'),/en cours/);
    await assert.rejects(m.begin(dockerId,'owner'),/en cours/);
    await assert.rejects(m.logout(dockerId),/en cours/);
    assert.equal((await m.status(sshId,'owner')).connected,false);
    const process=r.processes.findLast(p=>p.id===dockerId&&!p.closed);
    process.complete(true,'wrong-id');assert.equal(m.poll(login.attemptId,'owner').status,'pending');
    process.complete();
    const finished=m.poll(login.attemptId,'owner');assert.equal(finished.status,'done');assert.equal(finished.userCode,undefined);assert.equal(process.closed,true);
    assert.deepEqual(await m.status(dockerId,'owner'),{installed:true,connected:true,method:'chatgpt',email:'test@example.com',subscription:'plus'});
    assert.deepEqual(await m.models(dockerId),[{id:'gpt-test',name:'GPT Test',isDefault:true,defaultEffort:'medium',efforts:['none','medium']}]);
    assert.deepEqual(await m.quota(dockerId),{ok:true,primary:{usedPercent:25,windowDurationMins:300,resetsAt:1000},secondary:{usedPercent:44,windowDurationMins:10080,resetsAt:1234}});
    await assert.rejects(m.begin(dockerId,'owner'),/Déconnecte/);
    assert.deepEqual(await m.logout(dockerId),{ok:true});assert.equal((await m.status(dockerId,'owner')).connected,false);
    r.accounts.set(sshId,{type:'apiKey',secret:'not public'});
    await assert.rejects(m.quota(sshId),/ChatGPT/);
    assert.equal(r.calls.filter(c=>c.method==='account/rateLimits/read').length,1);
  }finally{m.close();}
});
test('Annulation native, expiration, déconnexion utilisateur et rupture de la connexion',async()=>{
  const r=runtime(),m=createCodexAccounts(r.docker,r.ssh,{loginTimeout:60});
  try{
    let login=await m.begin(sshId,'owner');
    assert.equal((await m.cancel(login.attemptId,'owner')).status,'cancelled');
    assert.ok(r.calls.some(c=>c.method==='account/login/cancel'&&c.target===sshId));
    login=await m.begin(sshId,'owner');
    m.cancelOwner('owner');assert.equal(m.poll(login.attemptId,'owner').status,'cancelled');
    login=await m.begin(sshId,'owner');
    r.processes.at(-1).close();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(m.poll(login.attemptId,'owner').status,'error');
    login=await m.begin(sshId,'owner');
    await new Promise(resolve=>setTimeout(resolve,80));assert.equal(m.poll(login.attemptId,'owner').status,'error');
    assert.equal(m.poll(login.attemptId,'owner').userCode,undefined);
    assert.ok(r.processes.every(p=>p.closed));
  }finally{m.close();}
});
test('JSONL Codex : fragments, notifications et refus des requêtes entrantes',async()=>{
  const stdin=new PassThrough(),stdout=new PassThrough(),messages=[];
  const rpc=codexRpc({stdin,stdout,close(){stdin.end();stdout.end();}},{timeout:500,onNotification:m=>messages.push(m)});
  const requests=[];
  stdin.on('data',chunk=>{
    const msg=JSON.parse(chunk.toString());requests.push(msg);
    if(msg.method==='initialize') {
      stdout.write('{"id":'+msg.id+',');
      stdout.write('"result":{}}\n{"method":"account/updated","params":{}}\n');
    }
  });
  await rpc.initialize();
  stdout.write('{"method":"item/commandExecution/requestApproval","id":55,"params":{}}\n');
  assert.ok(requests.some(r=>r.id===55&&r.error.code===-32601));
  assert.equal(messages[0].method,'account/updated');
  rpc.close();
});
