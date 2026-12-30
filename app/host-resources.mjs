import {readFile,statfs} from 'node:fs/promises';
import os from 'node:os';
const mib=1024*1024;
const number=v=>Number.isFinite(v)&&v>=0?v:null;
const memoryFrom=text=>Object.fromEntries([...String(text).matchAll(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s+kB/mg)].map(m=>[m[1],Math.floor(Number(m[2])/1024)]));
const formatMemory=m=>({memoryTotalMiB:m.MemTotal??null,memoryAvailableMiB:m.MemAvailable??null,swapTotalMiB:m.SwapTotal??null,swapFreeMiB:m.SwapFree??null});
// A fixed read-only Linux probe. No user/model-supplied shell fragments.
const probe="cat /proc/meminfo; printf 'CPUS '; getconf _NPROCESSORS_ONLN; printf 'LOAD '; cat /proc/loadavg; printf 'DISK '; df -Pk . | tail -n 1 | awk '{print $4}'";
export async function inspectRemoteResources(ssh,env){
  const raw=await ssh.command(env.id,probe,'',{timeout:15000});
  const field=key=>raw.match(new RegExp('^'+key+' (.+)$','m'))?.[1];
  const mem=memoryFrom(raw);
  return {hostId:env.id,name:env.name,canCreateDocker:false,...formatMemory(mem),cpus:number(Number(field('CPUS'))),load1:number(Number(field('LOAD')?.split(' ')[0])),diskAvailableMiB:number(Math.floor(Number(field('DISK'))/1024)),diskScope:'Dossier de connexion SSH',sampledAt:Date.now()};
}
export async function inspectLocalResources(docker,environments,dataDir){
  const [info,raw,disk,rows]=await Promise.all([
    Promise.resolve().then(()=>docker.info()),
    readFile('/proc/meminfo','utf8').catch(()=>''),statfs(dataDir).catch(()=>null),environments.list()
  ]);
  const total=number(Math.floor(info.MemTotal/mib)),mem=memoryFrom(raw);
  // /proc is normally host-wide in Linux Docker. Don't mix measurements if the totals differ.
  const matching=total!==null&&mem.MemTotal!==undefined&&Math.abs(total-mem.MemTotal)<=16;
  const active=rows.filter(e=>e.state==='running');
  return {hostId:'local',name:'Serveur PowerPilot',canCreateDocker:true,
    memoryTotalMiB:total,memoryAvailableMiB:matching?mem.MemAvailable??null:null,swapTotalMiB:matching?mem.SwapTotal??null:null,swapFreeMiB:matching?mem.SwapFree??null:null,
    cpus:number(info.NCPU),load1:matching?os.loadavg()[0]:null,diskAvailableMiB:disk?Math.floor(disk.bavail*disk.bsize/mib):null,diskScope:'Volume de données PowerPilot (pas nécessairement le stockage Docker)',
    dockerContainersRunning:number(info.ContainersRunning),runningEnvironments:active.length,stoppedEnvironments:rows.length-active.length,
    configuredMemoryMiB:active.reduce((n,e)=>n+(e.memory||0),0),configuredCpus:active.reduce((n,e)=>n+(e.cpus||0),0),
    unlimitedMemory:active.filter(e=>e.memory===0).length,unlimitedCpus:active.filter(e=>e.cpus===0).length,unknownLimits:active.filter(e=>e.memory==null||e.cpus==null).length,
    sampledAt:Date.now()};
}
export function checkCreationCapacity(options,host){
  if(!host.canCreateDocker)throw Error('La création Docker est disponible uniquement sur le serveur PowerPilot.');
  if(!options.memory||!options.cpus)throw Error('Une demande IA doit avoir des limites mémoire et CPU explicites.');
  if(host.memoryTotalMiB!=null&&options.memory>host.memoryTotalMiB||host.cpus!=null&&options.cpus>host.cpus)throw Error('Les ressources demandées dépassent la capacité totale du serveur.');
  // We intentionally do not reserve RAM or reject overcommit: Docker limits aren't consumption.
}
