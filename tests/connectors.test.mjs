import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawnSync,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMcpClient} from '../app/connector-mcp.mjs';
import {createConnectors} from '../app/connectors.mjs';
import {createApprovalQueue} from '../app/connector-approvals.mjs';
import {localAdapter} from '../app/connector-adapters.mjs';
import {createConnectorRunner} from '../app/connector-runner.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const waitFor=async fn=>{for(let i=0;i<200;i++){const x=fn();if(x)return x;await delay(5);}throw Error('Timeout');};
const noopRunner={run:async()=>{throw Error('Unexpected helper');}};
const schema={type:'object',properties:{q:{type:'string'}},required:['q']};
const writeSchema={type:'object',properties:{text:{type:'string'}}};
const response=(message,result)=>({jsonrpc:'2.0',id:message.id,result});

test('MCP HTTP : session, pagination SSE, secrets, accès par conversation, persistance et suppression',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-connectors-'));let calls=[],deleted=0,initialized=0;
  const server=createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer test-secret');
    if(req.method==='DELETE'){deleted++;res.writeHead(204);return res.end();}
    const parts=[];for await(const chunk of req)parts.push(chunk);
    const msg=JSON.parse(Buffer.concat(parts));calls.push(msg);
    if(msg.method==='initialize'){initialized++;res.setHeader('Mcp-Session-Id','session-'+initialized);res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(response(msg,{protocolVersion:'2025-03-26',capabilities:{tools:{}}})));}
    assert.ok(req.headers['mcp-session-id']);assert.equal(req.headers['mcp-protocol-version'],'2025-03-26');
    if(msg.method==='notifications/initialized'){res.writeHead(202);return res.end();}
    if(msg.method==='tools/list'){
      const result=msg.params.cursor?{tools:[{name:'write',description:'Write',inputSchema:writeSchema}]}:{tools:[{name:'search',description:'Search',inputSchema:schema,annotations:{readOnlyHint:true}}],nextCursor:'second'};
      res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('event: message\r\ndata: '+JSON.stringify(response(msg,result))+'\r\n\r\n');return res.end();
    }
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(response(msg,{content:[{type:'text',text:'found '+msg.params.arguments.q}]})));
  });
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    let service=await createConnectors(dir,{runner:noopRunner});
    const c=await service.create({kind:'mcp',name:'MCP test',url:'http://127.0.0.1:'+server.address().port+'/mcp',bearer:'test-secret'});
    assert.doesNotMatch(JSON.stringify(service.list()),/test-secret/);
    assert.equal((await stat(join(dir,'connectors/state.json'))).mode&0o777,0o600);
    assert.deepEqual(service.available([]),[]);
    await assert.rejects(()=>service.tools(c.id,[]),{status:403});
    const read=service.validate([{id:c.id,mode:'read'}]);
    assert.deepEqual((await service.tools(c.id,read)).map(t=>t.name),['search']);
    await assert.rejects(()=>service.call(c.id,'write',{text:'no'},read),{status:403});
    assert.equal((await service.call(c.id,'search',{q:'abc'},read)).content[0].text,'found abc');
    assert.ok(calls.some(x=>x.method==='tools/list'&&x.params.cursor==='second'));assert.ok(deleted>=2);
    service=await createConnectors(dir,{runner:noopRunner});assert.equal(service.list()[0].name,'MCP test');
    await service.edit(c.id,{name:'Renommé',readOnly:true});
    assert.deepEqual((await service.tools(c.id,[{id:c.id,mode:'write'}])).map(t=>t.name),['search']);
    await service.remove(c.id);assert.deepEqual(service.list(),[]);assert.deepEqual(service.available(read),[]);
    assert.throws(()=>service.validate(read),{status:404});
  }finally{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('Google Workspace : OAuth PKCE, renouvellement, protocole stateless et approbation exacte',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-google-'));const remote=[],tokens=[];
  const fetcher=async(url,options)=>{
    if(url==='https://oauth2.googleapis.com/token'){
      const payload=Object.fromEntries(options.body);tokens.push(payload);
      return Response.json({access_token:'google-access-'+tokens.length,refresh_token:'google-refresh',expires_in:tokens.length===1?1:3600});
    }
    assert.equal(url,'https://gmailmcp.googleapis.com/mcp/v1');assert.match(options.headers.Authorization,/^Bearer google-access-/);
    const msg=JSON.parse(options.body);remote.push(msg);
    const h=new Headers(options.headers);
    if(h.get('MCP-Protocol-Version')!=='2026-07-28'||h.get('Mcp-Method')!==msg.method||h.get('Mcp-Name')!==(msg.method==='tools/call'?msg.params.name:null))return Response.json({jsonrpc:'2.0',id:msg.id,error:{code:-32020,message:'HeaderMismatch'}},{status:400});
    assert.equal(h.get('Mcp-Session-Id'),null);
    assert.equal(msg.params._meta['io.modelcontextprotocol/protocolVersion'],'2026-07-28');
    assert.deepEqual(msg.params._meta['io.modelcontextprotocol/clientCapabilities'],{elicitation:{form:{}}});
    let result;
    if(msg.method==='server/discover')result={};
    else if(msg.method==='tools/list')result={tools:[{name:'search_threads',inputSchema:schema},{name:'send_email',inputSchema:writeSchema}]};
    else if(msg.params.requestState){
      assert.equal(msg.params.requestState,'opaque-binding');
      assert.deepEqual(msg.params.arguments,{text:'bonjour'});
      const choice=msg.params.inputResponses.choice;
      assert.deepEqual(choice,{action:'accept',content:{approval_choice:'ALLOW_ONCE'}});
      result={resultType:'complete',content:[{type:'text',text:'sent'}]};
    }else result={resultType:'input_required',requestState:'opaque-binding',inputRequests:{choice:{method:'elicitation/create',params:{mode:'form',message:'Envoyer au destinataire ?',requestedSchema:{type:'object',required:['approval_choice'],properties:{approval_choice:{type:'string',enum:['ALLOW_ONCE','DENY_ONCE']}}}}}}};
    return Response.json(response(msg,result));
  };
  try{
    const service=await createConnectors(dir,{runner:noopRunner,fetcher});
    const c=await service.create({kind:'google',name:'Gmail',clientId:'client-id',clientSecret:'client-secret',services:['gmail']});
    const grants=[{id:c.id,mode:'write'}],redirect='https://pilot.example/auth/connectors/google/callback';
    await assert.rejects(()=>service.tools(c.id,grants),{status:409});
    const attempt=await service.begin(c.id,'owner',redirect),auth=new URL(attempt.url),state=auth.searchParams.get('state');
    assert.equal(auth.origin,'https://accounts.google.com');assert.equal(auth.searchParams.get('code_challenge_method'),'S256');assert.match(auth.searchParams.get('scope'),/gmail.modify/);
    assert.equal(await service.callback(new URLSearchParams({state:'wrong',code:'c'}),redirect),false);
    assert.equal(await service.callback(new URLSearchParams({state,code:'c'}),'https://wrong.example/callback'),false);
    assert.equal(await service.callback(new URLSearchParams({state,code:'c'}),redirect),true);
    assert.ok(tokens[0].code_verifier);assert.equal(await service.callback(new URLSearchParams({state,code:'c'}),redirect),false);
    assert.equal(service.list()[0].connected,true);
    assert.doesNotMatch(JSON.stringify(service.list()),/google-refresh|google-access|client-secret/);
    const list=await service.tools(c.id,[{id:c.id,mode:'read'}]);assert.deepEqual(list.map(t=>t.name),['gmail__search_threads']);
    assert.equal(tokens[1].grant_type,'refresh_token');assert.equal(tokens[1].refresh_token,'google-refresh');
    await assert.rejects(()=>service.call(c.id,'gmail__send_email',{text:'bonjour'},[{id:c.id,mode:'read'}]),{status:403});
    const queue=createApprovalQueue(),controller=new AbortController();
    const pending=service.call(c.id,'gmail__send_email',{text:'bonjour'},grants,{approve:req=>queue.request(req,controller.signal),signal:controller.signal});
    const prompt=await waitFor(()=>queue.list()[0]);
    assert.equal(remote.filter(m=>m.method==='tools/call').length,1);
    assert.throws(()=>queue.answer(prompt.id,{action:'accept',content:{approval_choice:'FORGED'}}),{status:400});
    queue.answer(prompt.id,{action:'accept',content:{approval_choice:'ALLOW_ONCE'}});
    assert.equal((await pending).content[0].text,'sent');assert.equal(queue.list().length,0);
    assert.equal(remote.filter(m=>m.method==='tools/call').length,2);
    await service.disconnect(c.id);assert.equal(service.list()[0].connected,false);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('Google Drive : trois niveaux OAuth, ancien connecteur conservé, consentement et filtrage',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-drive-'));
  const stateFile=join(dir,'connectors/state.json'),prefix='https://www.googleapis.com/auth/',redirect='https://pilot.example/auth/connectors/google/callback';
  const driveScopes=['drive','drive.readonly','drive.file'];
  let granted='',calls=0,tokenCount=0;
  const fetcher=async(url,options)=>{
    if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'access-'+(++tokenCount),refresh_token:'refresh-'+tokenCount,expires_in:3600,scope:granted});
    const msg=JSON.parse(options.body);
    const drive=url.includes('drivemcp.');
    if(msg.method==='server/discover')return Response.json(response(msg,{}));
    if(msg.method==='tools/list')return Response.json(response(msg,{tools:drive?[
      {name:'search_files',inputSchema:schema},{name:'trash_file',inputSchema:{type:'object',properties:{fileId:{type:'string'}}}}
    ]:[{name:'read_doc',inputSchema:schema},{name:'update_doc',inputSchema:writeSchema}]}));
    calls++;return Response.json(response(msg,{content:[{type:'text',text:'ok'}]}));
  };
  try{
    let service=await createConnectors(dir,{runner:noopRunner,fetcher});
    let c=await service.create({kind:'google',name:'Google',clientId:'client',clientSecret:'secret',services:['drive','docs']});
    assert.equal(c.config.driveAccess,'limited');
    const grants=[{id:c.id,mode:'write'}];
    const attempt=async(expected,{accept=expected,readOnly=false}={})=>{
      const login=await service.begin(c.id,'owner',redirect),url=new URL(login.url),scopes=url.searchParams.get('scope').split(' ').map(s=>s.replace(prefix,''));
      assert.deepEqual(scopes.filter(s=>driveScopes.includes(s)).sort(),[...expected].sort());
      assert.ok(scopes.includes('documents.readonly'));
      assert.equal(scopes.includes('documents'),!readOnly);
      granted=scopes.filter(s=>!driveScopes.includes(s)).concat(accept).map(s=>prefix+s).join(' ');
      return service.callback(new URLSearchParams({state:url.searchParams.get('state'),code:'c'}),redirect);
    };
    assert.equal(await attempt(['drive.readonly','drive.file']),true);
    // Simulate the state saved before v0.12.2 with no Drive mode property.
    const rows=JSON.parse(await readFile(stateFile,'utf8'));delete rows[0].config.driveAccess;
    await writeFile(stateFile,JSON.stringify(rows));
    service=await createConnectors(dir,{runner:noopRunner,fetcher});
    assert.equal(service.list()[0].config.driveAccess,'limited');
    c=await service.edit(c.id,{name:'Google renommé',driveAccess:'limited'});
    assert.equal(c.connected,true);
    assert.equal((await service.test(c.id)).tools,4);
    await assert.rejects(()=>service.edit(c.id,{driveAccess:'invalid'}),{status:400});
    assert.equal(service.list()[0].connected,true);

    const oldLogin=new URL((await service.begin(c.id,'owner',redirect)).url);
    c=await service.edit(c.id,{driveAccess:'full'});assert.equal(c.connected,false);
    assert.equal(await service.callback(new URLSearchParams({state:oldLogin.searchParams.get('state'),code:'c'}),redirect),false);
    await assert.rejects(()=>service.tools(c.id,grants),{status:409});
    assert.equal(await attempt(['drive.readonly','drive'],{accept:['drive.readonly','drive.file']}),false);
    assert.equal(service.list()[0].connected,false);
    assert.equal(await attempt(['drive.readonly','drive']),true);
    assert.equal((await service.call(c.id,'drive__trash_file',{fileId:'existing'},grants)).content[0].text,'ok');
    assert.equal(calls,1);

    c=await service.edit(c.id,{driveAccess:'read'});assert.equal(c.connected,false);
    assert.equal(await attempt(['drive.readonly'],{accept:['drive.readonly','drive']}),false);
    assert.equal(await attempt(['drive.readonly']),true);
    assert.equal((await service.test(c.id)).tools,3);
    assert.deepEqual((await service.catalog(c.id)).map(t=>t.name),['drive__search_files','docs__read_doc','docs__update_doc']);
    assert.deepEqual((await service.tools(c.id,grants)).map(t=>t.name),['drive__search_files','docs__read_doc','docs__update_doc']);
    await assert.rejects(()=>service.call(c.id,'drive__trash_file',{fileId:'existing'},grants),{status:403});
    assert.equal(calls,1);
    await service.call(c.id,'docs__update_doc',{text:'ok'},grants);
    assert.equal(calls,2);
    await service.edit(c.id,{driveAccess:'full',readOnly:true});
    assert.equal(await attempt(['drive.readonly'],{readOnly:true}),true);
    assert.equal((await service.test(c.id)).tools,2);
    assert.deepEqual((await service.tools(c.id,grants)).map(t=>t.name),['drive__search_files','docs__read_doc']);
    assert.doesNotMatch(JSON.stringify(service.list()),/refresh-|access-|clientSecret/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('MCP HTTP : diagnostic des erreurs sans exposer les secrets',async()=>{
  const client=createMcpClient({url:'https://example.com/mcp',google:true,fetcher:async()=>Response.json({error:{code:400,status:'FAILED_PRECONDITION',message:'secret-token',details:[{reason:'SERVICE_DISABLED',metadata:{token:'secret-token'}}]}},{status:400})});
  await assert.rejects(()=>client.list(),err=>{
    assert.equal(err.status,502);assert.match(err.message,/HTTP 400 · server\/discover · code 400 · FAILED_PRECONDITION · SERVICE_DISABLED/);assert.doesNotMatch(err.message,/secret-token/);return true;
  });
});

test('Approbations : refus, annulation, expiration de la demande',async()=>{
  const q=createApprovalQueue({timeout:1000}),schema={type:'object',properties:{choice:{type:'string',enum:['allow','deny']}},required:['choice']};
  const controller=new AbortController(),a=q.request({message:'test',schema},controller.signal);
  const id=q.list()[0].id;assert.throws(()=>q.answer(id,{action:'accept',content:{choice:'other'}}),{status:400});
  q.answer(id,{action:'decline'});assert.deepEqual(await a,{action:'decline'});assert.throws(()=>q.answer(id,{action:'accept',content:{choice:'allow'}}),{status:404});
  const b=q.request({message:'test',schema},controller.signal);controller.abort();assert.deepEqual(await b,{action:'cancel'});assert.deepEqual(q.list(),[]);
});

test('Connecteurs locaux : import Rclone protégé et IMAP/SMTP envoi confirmé, pièces jointes',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pp-local-'));const requests=[],writes=[];
  const runner={async run(kind,args,{stage,config}){
    if(kind==='rclone'){assert.match(await readFile(join(config,'rclone.conf'),'utf8'),/^\[remote\]/);return JSON.stringify([{Name:'file.txt',Size:4}]);}
    const req=JSON.parse(await readFile(join(stage,'request.json'),'utf8'));requests.push(req);
    assert.equal((await stat(join(stage,'request.json'))).mode&0o777,0o600);
    if(req.action==='attachment'){await writeFile(join(stage,'download'),Buffer.from('mail attachment'));return JSON.stringify({data:{filename:'a.txt'}});}
    if(req.action==='send'){assert.equal(await readFile(join(stage,'upload'),'utf8'),'source');return JSON.stringify({data:{sent:true}});}
    return JSON.stringify({data:{ok:true}});
  }};
  try{
    const service=await createConnectors(dir,{runner});
    await assert.rejects(()=>service.create({kind:'rclone',name:'Local',rcloneConfig:'[failed]\ntype = local'}),{status:400});
    await assert.rejects(()=>service.create({kind:'rclone',name:'Google',rcloneConfig:'[failed]\ntype = drive'}),{status:400});
    const storage=await service.create({kind:'rclone',name:'NAS',rcloneConfig:'[mycloud]\ntype = webdav\nurl = https://example.com\npass = hiddensecret'});
    assert.doesNotMatch(JSON.stringify(service.list()),/hiddensecret/);assert.equal((await service.test(storage.id)).ok,true);
    await assert.rejects(()=>service.call(storage.id,'list',{path:'../escape'},[{id:storage.id,mode:'read'}]),{status:400});
    const mail=await service.create({kind:'mail',name:'Mail',username:'test@example.com',fromAddress:'test@example.com',password:'mail-secret',imapHost:'imap.example.com',imapPort:993,imapMode:'tls',smtpHost:'smtp.example.com',smtpPort:587,smtpMode:'starttls'});
    assert.doesNotMatch(JSON.stringify(service.list()),/mail-secret/);
    const grants=[{id:mail.id,mode:'write'}],files={read:async()=>Buffer.from('source'),write:async(name,data)=>{writes.push([name,data.toString()]);return {path:'attachments/'+name};}};
    await assert.rejects(()=>service.call(mail.id,'send',{to:'x@example.com',subject:'S',body:'B',attachment:'source.txt'},[{id:mail.id,mode:'read'}]),{status:403});
    await assert.rejects(()=>service.call(mail.id,'send',{to:'x@example.com',subject:'S',body:'B'},grants,{approve:async()=>({action:'decline'}),files}),{status:403});
    assert.equal(requests.length,0);
    const sent=await service.call(mail.id,'send',{to:'x@example.com',subject:'S',body:'B',attachment:'source.txt'},grants,{approve:async()=>({action:'accept',content:{choice:'allow'}}),files});
    assert.equal(JSON.parse(sent.content[0].text).sent,true);assert.equal(requests[0].config.password,'mail-secret');
    await service.call(mail.id,'attachment',{uid:'12',index:0},grants,{files});assert.deepEqual(writes,[['a.txt','mail attachment']]);
    const jobs=join(dir,'connectors/jobs');assert.deepEqual(await (await import('node:fs/promises')).readdir(jobs),[]);
    await service.remove(storage.id);await assert.rejects(stat(join(dir,'connectors',storage.id)),{code:'ENOENT'});
  }finally{await rm(dir,{recursive:true,force:true});}
});

const hasRclone=spawnSync('rclone',['version'],{stdio:'ignore'}).status===0;
test('Rclone réel : liste, écriture, transfert binaire, lecture, suppression fichier',{skip:!hasRclone},async()=>{
  const temp=await mkdtemp(join(tmpdir(),'pp-rclone-real-')),remote=join(temp,'remote'),folder=join(temp,'state');
  await mkdir(remote);await mkdir(folder);const exec=promisify(execFile);
  const runner={async run(_kind,args,{stage}){const argv=args.map(a=>a.startsWith('remote:')?join(remote,a.slice(7)):a.startsWith('/transfer/')?join(stage,a.slice(10)):a);return (await exec('rclone',['--config','/dev/null',...argv],{maxBuffer:2*1024*1024})).stdout;}};
  const record={kind:'rclone',id:'test'},bytes=Buffer.from([0,255,7,42]),files={read:async()=>bytes,write:async(name,data)=>({name,data:[...data]})};
  const run=(action,args)=>localAdapter(record,action,args,{runner,folder,files});
  try{
    await run('mkdir',{path:'documents'});await run('write_text',{path:'documents/hello.txt',text:'Bonjour'});
    assert.equal((await run('read_text',{path:'documents/hello.txt'})).text,'Bonjour');
    assert.equal((await run('list',{path:'documents'}))[0].Name,'hello.txt');
    await run('upload',{path:'documents/test.bin',source:'test.bin'});
    assert.deepEqual(await run('download',{path:'documents/test.bin'}),{name:'test.bin',data:[...bytes]});
    await run('delete_file',{path:'documents/test.bin'});await assert.rejects(stat(join(remote,'documents/test.bin')),{code:'ENOENT'});
  }finally{await rm(temp,{recursive:true,force:true});}
});

test('Helper Docker : montage limité, framing stdout UTF-8, nettoyage',async()=>{
  const mounts=[],removed=[];const data=Buffer.from('é');
  const frame=bytes=>{const h=Buffer.alloc(8);h[0]=1;h.writeUInt32BE(bytes.length,4);return Buffer.concat([h,bytes]);};
  const c={start:async()=>{},wait:async()=>({StatusCode:0}),logs:async()=>Buffer.concat([frame(data.subarray(0,1)),frame(data.subarray(1))]),remove:async x=>removed.push(x)};
  const d={getImage:()=>({inspect:async()=>{}}),createContainer:async config=>{mounts.push(config);return c;}};
  const runner=createConnectorRunner(d,{hostDir:'/srv/pilot',dataDir:'/data'});
  assert.equal(await runner.run('rclone',['lsjson','remote:'],{config:'/data/connectors/id',stage:'/data/connectors/jobs/tmp'}),'é');
  assert.deepEqual(mounts[0].HostConfig.Mounts.map(x=>x.Source),['/srv/pilot/data/connectors/jobs/tmp','/srv/pilot/data/connectors/id']);
  assert.equal(mounts[0].HostConfig.NetworkMode,'bridge');assert.equal(removed.length,1);
});

test('Worker Python : MIME, UID IMAP, pièces jointes et SMTP',()=>{
  const code=String.raw`
import importlib.util, tempfile
from pathlib import Path
from email.message import EmailMessage
spec=importlib.util.spec_from_file_location("worker","app/connector-mail.py")
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
m=EmailMessage();m["From"]="sender@example.com";m["To"]="me@example.com";m["Subject"]="Bonjour";m.set_content("Corps du courriel")
m.add_attachment(b"\x00\xff",maintype="application",subtype="octet-stream",filename="test.bin")
raw=m.as_bytes()
class FakeIMAP:
 def __enter__(self): return self
 def __exit__(self,*a): pass
 def select(self,*a,**kw): return ("OK",[b"1"])
 def uid(self,op,*args):
  if op=="FETCH" and args[1]=="(RFC822.SIZE)": return ("OK",[("1 (RFC822.SIZE %d)"%len(raw)).encode()])
  if op=="FETCH": return ("OK",[(b"1",raw)])
  raise AssertionError(op)
class FakeSMTP:
 def __enter__(self): return self
 def __exit__(self,*a): pass
 def send_message(self,m):
  assert str(m["To"])=="other@example.com" and str(m["Subject"])=="Test"
  assert next(m.iter_attachments()).get_payload(decode=True)==b"\x00\xff"
  return {}
w.imap=lambda c: FakeIMAP()
w.smtp=lambda c: FakeSMTP()
with tempfile.TemporaryDirectory() as d:
 w.BASE=Path(d)
 result=w.main({},"read",{"uid":"123"})
 assert result["subject"]=="Bonjour" and "Corps du courriel" in result["body"]
 assert result["attachments"][0]["name"]=="test.bin"
 assert w.main({},"attachment",{"uid":"123","index":0})["size"]==2
 assert (w.BASE/"download").read_bytes()==b"\x00\xff"
 (w.BASE/"upload").write_bytes(b"\x00\xff")
 assert w.main({"fromAddress":"me@example.com"},"send",{"to":"other@example.com","subject":"Test","body":"text","attachmentName":"test.bin"})["sent"]
`;
  const result=spawnSync('python3',['-B','-c',code],{encoding:'utf8'});if(result.error?.code==='ENOENT')return;assert.equal(result.status,0,result.stderr);
});
