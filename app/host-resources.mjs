import {readFile,statfs} from 'node:fs/promises';
import os from 'node:os';
import {nativeMemory} from './infrastructure/host.mjs';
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
  const [info,mem,disk,rows]=await Promise.all([
    Promise.resolve().then(()=>docker?.info()).catch(()=>null),
    nativeMemory(),statfs(dataDir).catch(()=>null),environments.list().catch(()=>[])
  ]);
  const active=rows.filter(e=>e.state==='running');
  return {hostId:'local',name:'Serveur PowerPilot',canCreateDocker:!!info,
    ...mem,platform:os.platform(),arch:os.arch(),processor:os.cpus()[0]?.model||null,
    cpus:os.availableParallelism(),load1:os.loadavg()[0],diskAvailableMiB:disk?Math.floor(disk.bavail*disk.bsize/mib):null,
    diskScope:'Volume de données PowerPilot',
    dockerMemoryMiB:info?number(Math.floor(info.MemTotal/mib)):null,dockerCpus:info?number(info.NCPU):null,
    dockerContainersRunning:info?number(info.ContainersRunning):null,runningEnvironments:active.length,stoppedEnvironments:rows.length-active.length,
    configuredMemoryMiB:active.reduce((n,e)=>n+(e.memory||0),0),configuredCpus:active.reduce((n,e)=>n+(e.cpus||0),0),
    unlimitedMemory:active.filter(e=>e.memory===0).length,unlimitedCpus:active.filter(e=>e.cpus===0).length,unknownLimits:active.filter(e=>e.memory==null||e.cpus==null).length,
    sampledAt:Date.now()};
}
export function checkCreationCapacity(options,host){
  if(!host.canCreateDocker)throw Error('La création Docker est disponible uniquement sur le serveur PowerPilot.');
  if(!options.memory||!options.cpus)throw Error('Une demande IA doit avoir des limites mémoire et CPU explicites.');
  if(host.memoryTotalMiB!=null&&options.memory>(host.dockerMemoryMiB??host.memoryTotalMiB)||host.cpus!=null&&options.cpus>(host.dockerCpus??host.cpus))throw Error('Les ressources demandées dépassent la capacité totale du serveur.');
  // We intentionally do not reserve RAM or reject overcommit: Docker limits aren't consumption.
}
