import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin } from '../app/auth.mjs';
const require=createRequire(new URL('../app/package.json',import.meta.url));
const {WebSocket}=require('ws');

test('API Docker HTTP simulée et terminal WebSocket bidirectionnel', {timeout:15000}, async()=>{
  const data=await mkdtemp(join(tmpdir(),'powerpilot-docker-'));
  const id='a'.repeat(64),execIds=['b'.repeat(64),'c'.repeat(64),'d'.repeat(64),'e'.repeat(64),'f'.repeat(64)];
  let execCount=0;
  const password=await createAdmin(data);
  let config,running=false,pulled=false,removed=false,resize,execConfig,child;
  const sockets=new Set();
  const engine=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://docker');
    const send=(status,d={})=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(d));};
    const body=async()=>{let data='';for await(const b of req)data+=b;return JSON.parse(data||'{}');};
    if(url.pathname==='/images/ubuntu:24.04/json'||url.pathname==='/images/ubuntu%3A24.04/json')return send(pulled?200:404,{});
    if(url.pathname==='/images/create'){pulled=true;res.writeHead(200,{'Content-Type':'application/json'});return res.end('{"status":"Downloaded"}\n');}
    if(url.pathname==='/containers/create'){config=await body();return send(201,{Id:id,Warnings:[]});}
    if(url.pathname==='/info')return send(200,{MemTotal:8*1024**3,NCPU:4});
    if(url.pathname==='/containers/json')return send(200,config&&!removed?[{Id:id,Labels:config.Labels,Image:config.Image,State:running?'running':'exited',Names:['/powerpilot-test'],Status:running?'Up':'Exited'}]:[]);
    if(url.pathname==='/containers/'+id+'/json')return send(200,{Config:config,HostConfig:config.HostConfig,State:{Running:running}});
    if(url.pathname==='/containers/'+id+'/start'){running=true;return send(204);}
    if(url.pathname==='/containers/'+id+'/stop'){running=false;return send(204);}
    if(url.pathname==='/containers/'+id+'/exec'){execConfig=await body();return send(201,{Id:execIds[execCount++]});}
    if(execIds.some(execId=>url.pathname==='/exec/'+execId+'/json'))return send(200,{ExitCode:0});
    if(execIds.some(execId=>url.pathname==='/exec/'+execId+'/resize')){resize=Object.fromEntries(url.searchParams);return send(200);}
    if(url.pathname==='/containers/'+id&&req.method==='DELETE'){removed=true;return send(204);}
    return send(404,{message:'Missing '+url.pathname});
  });
  engine.on('upgrade',(req,socket,head)=>{
    assert.ok(execIds.some(execId=>req.url==='/exec/'+execId+'/start'));
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));
    socket.on('error',()=>{});
    socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    const frame=(type,value)=>{const data=Buffer.from(value),header=Buffer.alloc(8);header[0]=type;header.writeUInt32BE(data.length,4);socket.write(Buffer.concat([header,data]));};
    if(!execConfig.Tty){
      if(!execConfig.AttachStdin){frame(1,'installed');socket.end();return;}
      let buffer='';
      socket.on('data',data=>{
        buffer+=data.toString();const lines=buffer.split('\n');buffer=lines.pop();
        for(const line of lines){
          if(!line)continue;
          const msg=JSON.parse(line);if(msg.id===undefined)continue;
          frame(2,'Diagnostic ignoré\n');
          const result=msg.method==='account/read'?{account:{type:'chatgpt',email:'demo@example.com',planType:'plus'},requiresOpenaiAuth:true}:{};
          frame(1,JSON.stringify({id:msg.id,result})+'\n');
        }
      });
      return;
    }
    socket.on('data',d=>socket.write(d));
    // First bytes sent after headers demonstrate server-to-browser binary transmission.
    setTimeout(()=>{if(!socket.destroyed)socket.write('root@test:# ');},250);
  });
  try{
    engine.listen(0,'127.0.0.1');await once(engine,'listening');
    const probe=net.createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
    const base='http://127.0.0.1:'+port;
    child=spawn(process.execPath,['app/server.mjs'],{env:{...process.env,PORT:String(port),DATA_DIR:data,POWERPILOT_TEST_DOCKER_PORT:String(engine.address().port)},stdio:['ignore','pipe','pipe']});
    child.stderr.on('data',d=>process.stderr.write(d));
    await once(child.stdout,'data');
    const login=await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})});
    assert.equal(login.status,200);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const api=async(path,body)=>{const res=await fetch(base+path,{headers:{Cookie:cookie,'content-type':'application/json'},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});const d=await res.json();assert.ok(res.ok,JSON.stringify(d));return d;};
    assert.deepEqual(await api('/api/environments'),[]);
    assert.equal((await api('/api/environments',{name:'Agent test',image:'ubuntu:24.04'})).id,id);
    assert.equal(pulled,true);assert.equal(running,true);
    assert.equal((await api('/api/environments'))[0].name,'Agent test');
    const project=await api('/api/agents/projects',{name:'Test ressources',environmentIds:[id]});
    await api('/api/agents/resources/'+id+'/description',{description:'Tests Docker'});
    const inventory=await api('/api/agents/resources');
    const resource=inventory.environments.find(e=>e.id===id);assert.equal(resource.memory,1024);assert.equal(resource.cpus,1);assert.equal(resource.description,'Tests Docker');assert.equal(resource.projects[0].id,project.id);
    const host=await api('/api/agents/resources/host');assert.equal(host.dockerCpus,4);assert.equal(host.dockerMemoryMiB,8192);assert.ok(host.memoryTotalMiB>0);assert.equal(host.configuredMemoryMiB,1024);
    assert.equal((await api('/api/environments'))[0].projects[0].id,project.id);
    const ws=new WebSocket(base.replace('http','ws')+'/api/terminal/'+id,{origin:base,headers:{Cookie:cookie}});
    await new Promise((resolve,reject)=>{
      let output='',ready=false;
      ws.on('error',reject);
      ws.on('message',(d,binary)=>{
        if(binary){output+=d.toString();if(ready&&output.includes('echo test')&&output.includes('root@test:#'))resolve();}
        else if(JSON.parse(d).type==='ready'){ready=true;ws.send(JSON.stringify({type:'resize',rows:24,cols:80}));ws.send(JSON.stringify({type:'input',data:'echo test\r'}));}
      });
      ws.on('close',()=>reject(Error('Terminal fermé trop tôt')));
    });
    assert.equal(execConfig.Tty,true);
    for(let i=0;i<10&&!resize;i++)await new Promise(r=>setTimeout(r,50));
    assert.equal(resize.w,'80');assert.equal(resize.h,'24');
    const ws2=new WebSocket(base.replace('http','ws')+'/api/terminal/'+id,{origin:base,headers:{Cookie:cookie}});
    await new Promise((resolve,reject)=>{
      ws2.on('error',reject);
      ws2.on('message',(d,binary)=>{
        if(!binary&&JSON.parse(d).type==='ready')resolve();
      });
    });
    assert.equal(execCount,2);assert.equal(ws.readyState,WebSocket.OPEN);
    const renamed=await api('/api/environments/'+id+'/rename',{name:'Agent renommé'});
    assert.deepEqual(renamed,{id,name:'Agent renommé'});
    assert.equal((await api('/api/environments'))[0].name,'Agent renommé');
    assert.equal(running,true);assert.equal(ws.readyState,WebSocket.OPEN);assert.equal(ws2.readyState,WebSocket.OPEN);
    const echo=(socket,input)=>new Promise((resolve,reject)=>{
      const listener=(data,binary)=>{if(binary&&data.toString().includes(input)){socket.off('message',listener);resolve();}};
      socket.on('message',listener);socket.once('error',reject);
      socket.send(JSON.stringify({type:'input',data:input}));
    });
    await Promise.all([echo(ws,'premiere session'),echo(ws2,'deuxieme session')]);
    ws.close();await once(ws,'close');assert.equal(ws2.readyState,WebSocket.OPEN);
    await echo(ws2,'encore active');
    ws2.close();await once(ws2,'close');
    const codex=await api('/api/ai/codex/'+id+'/status');
    assert.deepEqual(codex,{installed:true,connected:true,method:'chatgpt',email:'demo@example.com',subscription:'plus'});
    assert.equal(execConfig.Tty,false);assert.equal(execConfig.AttachStdin,true);
    await api('/api/environments/'+id+'/stop',{});assert.equal(running,false);
    await api('/api/environments/'+id+'/delete',{});assert.equal(removed,true);assert.deepEqual((await api('/api/agents/projects/'+project.id)).environmentIds,[]);
  }finally{
    if(child&&child.exitCode===null){const ended=once(child,'exit');child.kill();await ended;}
    for(const sock of sockets)sock.destroy();
    if(engine.listening)await new Promise(r=>engine.close(r));
    await rm(data,{recursive:true,force:true});
  }
});
