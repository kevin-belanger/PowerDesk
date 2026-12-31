import {requireDocker} from './infrastructure/host.mjs';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { readFile,writeFile,rename,unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
export const LABEL = 'io.powerpilot.environment';
const NAME = 'io.powerpilot.name';
export const images = ['ubuntu:24.04','debian:bookworm-slim','alpine:3.23'];
const fail = (status,message) => Object.assign(new Error(message),{status});
function nameOf(name){
  if(typeof name!=='string'||!name.trim()||name.trim().length>48||/[\x00-\x1f\x7f]/.test(name)) throw fail(400,'Nom invalide (1 à 48 caractères)');
  return name.trim();
}
export function options(body) {
  const {image,memory=1024,cpus=1} = body || {};
  const name=nameOf(body?.name);
  if(!images.includes(image)) throw fail(400,'Image non prise en charge');
  if(![0,256,512,1024,2048,4096,8192,16384].includes(memory)||![0,0.5,1,2,4,8].includes(cpus)) throw fail(400,'Limites de ressources invalides');
  return {name,image,memory,cpus};
}
export function createEnvironments(docker,{sharedPath,dataDir}={}) {
  const pulls = new Map();
  // Les labels Docker sont immuables. Un alias persistant garde l'identifiant,
  // les références des agents et les sessions existantes intacts.
  const nameFile=dataDir?resolve(dataDir,'environment-names.json'):null;
  let names,queue=Promise.resolve();
  function getNames(){
    if(!names)names=nameFile?readFile(nameFile,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return {};throw e;}):Promise.resolve({});
    return names;
  }
  function updateNames(fn){
    const operation=queue.then(async()=>{
      const next={...await getNames()},result=await fn(next);
      if(nameFile){
        const temporary=nameFile+'.'+randomUUID()+'.tmp';
        try{await writeFile(temporary,JSON.stringify(next),{mode:0o600});await rename(temporary,nameFile);}
        finally{await unlink(temporary).catch(()=>{});}
      }
      names=Promise.resolve(next);return result;
    });
    queue=operation.catch(()=>{});return operation;
  }
  async function pull(image) {
    if (pulls.has(image)) return pulls.get(image);
    const job=(async()=>{
      try { await docker.getImage(image).inspect(); return; }
      catch(e) { if(e.statusCode!==404) throw e; }
      const stream=await docker.pull(image);
      await new Promise((ok,no)=>docker.modem.followProgress(stream,(err,events)=> {
        const error=events?.find(e=>e.error)?.error;
        if(err||error) no(err||Error(error)); else ok();
      }));
    })();
    pulls.set(image,job);
    try { await job; } finally {pulls.delete(image);}
  }
  async function owned(id) {
    if(!/^[a-f0-9]{64}$/.test(id||'')) throw fail(404,'Environnement introuvable');
    requireDocker(docker);
    const container=docker.getContainer(id);
    let info;
    try {info=await container.inspect();}catch(e){if(e.statusCode===404)throw fail(404,'Environnement introuvable');throw e;}
    if(info.Config.Labels?.[LABEL]!=='true') throw fail(404,'Environnement introuvable');
    return {container,info};
  }
  return {
    async list() {
      if(!docker)return [];
      const rows=await docker.listContainers({all:true,filters:{label:[LABEL+'=true']}});
      const aliases=await getNames();
      return Promise.all(rows.filter(row=>row.Labels?.[LABEL]==='true').map(async row=>{
        const config=await docker.getContainer(row.Id).inspect().then(i=>i.HostConfig).catch(()=>null);
        return {id:row.Id,name:aliases[row.Id]||row.Labels[NAME]||row.Names[0],image:row.Image,state:row.State,status:row.Status,memory:config?Math.round((config.Memory||0)/1048576):null,cpus:config?(config.NanoCpus||0)/1e9:null,shared:row.Mounts?.some(m=>m.Type==='bind'&&m.Destination==='/shared'&&m.Source===sharedPath)||false};
      }));
    },
    async create(body) {
      const {name,image,memory,cpus}=options(body);
      requireDocker(docker);
      await pull(image);
      const c=await docker.createContainer({
        name:'powerpilot-env-'+randomUUID(),Image:image,Labels:{[LABEL]:'true',[NAME]:name},
        User:'0:0',WorkingDir:'/root',Env:['TERM=xterm-256color'],Cmd:['/bin/sh','-c','while :; do sleep 3600; done'],
        HostConfig:{Init:true,NetworkMode:'bridge',RestartPolicy:{Name:'unless-stopped'},Memory:memory*1048576,NanoCpus:Math.round(cpus*1e9), PidsLimit:1024,...(sharedPath?{Mounts:[{Type:'bind',Source:sharedPath,Target:'/shared'}]}:{})}
      });
      try { await c.start(); } catch(e) {await c.remove().catch(()=>{});throw e;}
      return {id:c.id,name,image,memory,cpus,state:'running'};
    },
    async rename(id,body){
      const name=nameOf(body?.name);
      return updateNames(async next=>{await owned(id);next[id]=name;return {id,name};});
    },
    async action(id,action) {
      const {container,info}=await owned(id);
      if(action==='start') {if(!info.State.Running)await container.start();}
      else if(action==='stop') {if(info.State.Running)await container.stop({t:5});}
      else if(action==='delete') {if(info.State.Running)throw fail(409,'Arrête cet environnement avant de le supprimer');await container.remove({v:true});
        await updateNames(next=>{delete next[id];}).catch(e=>console.error('Alias environnement : '+e.message));}
      else throw fail(400,'Action invalide');
      return {ok:true};
    },
    async command(id,command,{timeout=30000}={}) {
      const {container,info}=await owned(id);
      if(!info.State.Running)throw fail(409,'Environnement arrêté');
      const exec=await container.exec({AttachStdout:true,AttachStderr:true,Tty:false,User:'0:0',Cmd:['/bin/sh','-c',command]});
      const stream=await exec.start({hijack:true,stdin:false,Tty:false});
      const output=new PassThrough(),errors=new PassThrough();
      let stdout='';
      output.on('data',chunk=>{stdout=(stdout+chunk).slice(-16000);});
      errors.resume();
      await new Promise((resolve,reject)=>{
        let done=false;
        const finish=err=>{if(done)return;done=true;clearTimeout(timer);err?reject(err):resolve();};
        const timer=setTimeout(()=>{finish(fail(504,'Délai de commande dépassé'));stream.destroy();},timeout);
        stream.once('error',()=>finish(fail(502,'Commande interrompue')));
        stream.once('end',()=>finish());
        stream.once('close',()=>finish());
        docker.modem.demuxStream(stream,output,errors);
      });
      if((await exec.inspect()).ExitCode!==0)throw fail(422,'Échec de la commande dans cet environnement');
      return stdout;
    },
    async stdio(id,command) {
      const {container,info}=await owned(id);
      if(!info.State.Running)throw fail(409,'Environnement arrêté');
      const exec=await container.exec({AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:false,User:'0:0',Cmd:['/bin/sh','-c',command]});
      const stream=await exec.start({hijack:true,stdin:true,Tty:false});
      const stdout=new PassThrough(),stderr=new PassThrough();
      stderr.resume();
      docker.modem.demuxStream(stream,stdout,stderr);
      stream.on('end',()=>stdout.end());
      stream.on('close',()=>stdout.end());
      stream.on('error',()=>stdout.end());
      return {stdin:stream,stdout,close(){
        stream.end();
        const timer=setTimeout(()=>stream.destroy(),1000);timer.unref();
      }};
    },
    async terminal(id) {
      const {container,info}=await owned(id);
      if(!info.State.Running)throw fail(409,'Environnement arrêté');
      const exec=await container.exec({AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:true,User:'0:0',Env:['TERM=xterm-256color'],Cmd:['/bin/sh','-c','if command -v bash >/dev/null; then exec bash -il; else exec sh -il; fi']});
      const stream=await exec.start({hijack:true,stdin:true,Tty:true});
      return {exec,stream};
    }
  };
}
