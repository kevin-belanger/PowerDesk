import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {createAiAccounts,readResponseStream,validateIdToken} from '../app/ai-accounts.mjs';
import {createClaudeAccounts} from '../app/claude-accounts.mjs';
const auth='https://auth.openai.com',resource='https://api.openai.com/v1',scope='openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),kid:'test-key',alg:'RS256'};
const jwt=payload=>{
  const parts=[Buffer.from(JSON.stringify({alg:'RS256',kid:'test-key'})).toString('base64url'),Buffer.from(JSON.stringify(payload)).toString('base64url')].join('.');
  return parts+'.'+sign('RSA-SHA256',Buffer.from(parts),privateKey).toString('base64url');
};
const json=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
const event=value=>'data: '+JSON.stringify(value)+'\n\n';
test('OAuth, PKCE, identité signée, stockage persistant, modèles, rotation et révocation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'powerpilot-ai-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=Date.now(),params,subject='test-user',issued='oaiapp_test',granted=scope,refreshes=0,revoked=false,exchanges=0;
  const fetcher=async(url,opts={})=>{
    if(url===auth+'/.well-known/openid-configuration')return json({issuer:auth,jwks_uri:auth+'/keys',revocation_endpoint:auth+'/revoke'});
    if(url===auth+'/keys')return json({keys:[jwk]});
    if(url===auth+'/api/accounts/oauth/token'){
      assert.equal(opts.body.get('resource'),resource);
      assert.equal(opts.body.get('client_id'),issued);
      if(opts.body.get('grant_type')==='authorization_code'){
        exchanges++;
        assert.equal(opts.body.get('redirect_uri'),params.get('redirect_uri'));
        assert.equal(createHash('sha256').update(opts.body.get('code_verifier')).digest('base64url'),params.get('code_challenge'));
        return json({access_token:'secret-access',refresh_token:'secret-refresh',scope:granted,expires_in:3600,token_type:'Bearer',id_token:jwt({iss:auth,aud:issued,sub:subject,nonce:params.get('nonce'),exp:now/1000+3600,email:'test@example.com',email_verified:true})});
      }
      assert.equal(opts.body.get('grant_type'),'refresh_token');assert.equal(opts.body.get('refresh_token'),'secret-refresh');refreshes++;
      return json({access_token:'rotated-access',refresh_token:'rotated-refresh',expires_in:3600});
    }
    if(url===resource+'/models'){
      assert.equal(opts.headers.Authorization,'Bearer '+(refreshes?'rotated-access':'secret-access'));
      return json({models:[{slug:'test-model',display_name:'Test',visibility:'list'},{slug:'hidden',visibility:'hidden'}]});
    }
    if(url===resource+'/responses'){
      const body=JSON.parse(opts.body);assert.equal(body.store,false);assert.equal(body.stream,true);assert.equal(body.model,'test-model');
      return new Response(event({type:'response.output_text.delta',delta:'POWERPILOT_OK'})+event({type:'response.completed'}));
    }
    if(url===auth+'/revoke'){assert.equal(opts.body.get('token'),'rotated-refresh');revoked=true;return json({});}
    assert.fail('Unexpected request: '+url);
  };
  const options={fetcher,clock:()=>now};
  let ai=await createAiAccounts(dir,options);
  let login=ai.begin({label:'Personnel',port:1455},'owner');
  params=new URL(login.url).searchParams;
  assert.equal(params.get('client_id'),'dynamic_agent_client');
  assert.equal(params.get('scope'),scope);
  const hostId=params.get('ext_agent_host_id');
  assert.match(hostId,/^urn:uuid:/);
  assert.throws(()=>ai.status(login.attemptId,'other'),/expirée/);
  const callback=()=>new URLSearchParams({state:params.get('state'),code:'test-code',client_id:issued});
  await assert.rejects(ai.callback(callback(),'example.com'),/invalide/);
  await assert.rejects(ai.callback(new URLSearchParams({state:'bad'}),'127.0.0.1:1455'),/invalide/);
  assert.equal(exchanges,0);
  assert.equal(await ai.callback(callback(),'127.0.0.1:1455'),true);
  assert.equal(ai.status(login.attemptId,'owner').status,'done');
  const [record]=ai.list();assert.equal(record.email,'test@example.com');assert.equal(record.connected,true);assert.equal(record.plan,true);
  assert.ok(!JSON.stringify(record).includes('secret-'));
  const encrypted=await readFile(join(dir,'ai','accounts.enc'),'utf8');assert.ok(!encrypted.includes('secret-'));assert.equal((await stat(join(dir,'ai','accounts.enc'))).mode&0o777,0o600);
  ai=await createAiAccounts(dir,options);assert.deepEqual(ai.list(),[record]);
  login=ai.begin({accountId:record.id,port:1455},'owner');params=new URL(login.url).searchParams;
  assert.equal(params.get('client_id'),issued);assert.equal(params.get('ext_agent_host_id'),hostId);
  subject='different-user';assert.equal(await ai.callback(callback(),'127.0.0.1:1455'),false);assert.equal(ai.list()[0].email,'test@example.com');
  assert.deepEqual(await ai.models(record.id),[{id:'test-model',name:'Test'}]);
  assert.deepEqual(await ai.test(record.id,'test-model'),{text:'POWERPILOT_OK'});
  now+=3600*1000;
  await Promise.all([ai.models(record.id),ai.models(record.id)]);assert.equal(refreshes,1);
  await assert.rejects(ai.remove(record.id),/Déconnecte/);
  assert.deepEqual(await ai.logout(record.id),{revoked:true});assert.ok(revoked);
  assert.equal(ai.list()[0].connected,false);await ai.remove(record.id);assert.deepEqual(ai.list(),[]);
});
test('Refus OAuth, absence de permission plan et flux interrompu',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'powerpilot-ai-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let calls=0;
  const ai=await createAiAccounts(dir,{fetcher:async()=>{calls++;return json({access_token:'a',refresh_token:'r',scope:'openid',expires_in:3600,id_token:'id'});},verifyIdentity:async()=>({sub:'a'})});
  let attempt=ai.begin({label:'Compte'},'owner'),state=new URL(attempt.url).searchParams.get('state');
  assert.equal(await ai.callback(new URLSearchParams({state,error:'access_denied'}),'127.0.0.1:1455'),false);
  assert.equal(calls,0);
  attempt=ai.begin({label:'Compte'},'owner');state=new URL(attempt.url).searchParams.get('state');
  assert.equal(await ai.callback(new URLSearchParams({state,code:'code',client_id:'oaiapp_test'}),'127.0.0.1:1455'),true);
  const record=ai.list()[0];assert.equal(record.plan,false);await assert.rejects(ai.models(record.id),/pas été autorisée/);
  await assert.rejects(readResponseStream(new Response(event({type:'response.output_text.delta',delta:'partial'})).body),/interrompu/);
  await assert.rejects(readResponseStream(new Response(event({type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}})).body),/Quota/);
  await assert.rejects(validateIdToken('bad',{clientId:'oaiapp_test',nonce:'n'}),/invalide/);
});
test('Claude Code : Docker et SSH, état, test limité à la connexion abonnement',async()=>{
  const dockerId='a'.repeat(64),sshId='ssh-'+'b'.repeat(32);
  let response={installed:false},testCalls=0;
  const run=async(id,command)=>{
    if(command.includes('auth status'))return JSON.stringify(response);
    if(command.includes('--safe-mode')){testCalls++;assert.match(command,/--tools ""/);return JSON.stringify({result:'POWERPILOT_OK',is_error:false});}
    if(command.includes('auth logout'))return '';
    assert.fail(command);
  };
  const manager=createClaudeAccounts({command:run},{command:async(id,cmd,input)=>{assert.equal(id,sshId);assert.equal(input,'');return run(id,cmd);}});
  assert.equal((await manager.status(dockerId)).installed,false);
  response={loggedIn:true,authMethod:'api_key',secret:'not public'};assert.equal((await manager.status(sshId)).method,'api_key');
  await assert.rejects(manager.test(sshId),/abonnement/);assert.equal(testCalls,0);
  response={loggedIn:true,authMethod:'claude.ai',email:'test@example.com',subscriptionType:'pro',secret:'not public'};
  assert.deepEqual(await manager.status(dockerId),{installed:true,connected:true,method:'claude.ai',email:'test@example.com',subscription:'pro'});
  assert.deepEqual(await manager.test(dockerId),{text:'POWERPILOT_OK'});assert.equal(testCalls,1);
  assert.deepEqual(await manager.logout(sshId),{ok:true});
  await assert.rejects(manager.status('invalid'),/introuvable/);
});
