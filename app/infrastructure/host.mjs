// Native host capabilities. Docker is an optional resource, never the host OS.
import os from 'node:os';
import {access, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
export const platform=process.platform;
export const hostAddress=process.env.POWERPILOT_HOST_SSH_HOST|| '127.0.0.1';
export async function openDocker(Docker,{env=process.env,home=os.homedir(),platform:osName=platform}={}){
  if(env.POWERPILOT_TEST_DOCKER_PORT)return new Docker({host:'127.0.0.1',port:Number(env.POWERPILOT_TEST_DOCKER_PORT),protocol:'http'});
  if(env.POWERPILOT_DOCKER==='off')return null;
  const socket=env.DOCKER_HOST?.startsWith('unix://')?env.DOCKER_HOST.slice(7):null;
  const candidates=socket?[socket]:[resolve(home,'.docker/run/docker.sock'),resolve(home,'.colima/default/docker.sock'),'/var/run/docker.sock'];
  for(const path of candidates){
    try{await access(path);const docker=new Docker({socketPath:path,timeout:3000});await docker.ping();const client=new Docker({socketPath:path});if(path.includes('/.colima/'))process.env.POWERPILOT_MCP_HOST??='host.lima.internal';return client;}catch{}
  }
  return null;
}
export function requireDocker(docker){
  if(!docker)throw Object.assign(Error('Docker indisponible. Installe ou démarre Docker, puis redémarre PowerPilot.'),{status:503});
  return docker;
}
// On Linux the host-gateway maps to the default bridge gateway; on macOS
// Docker Desktop/Colima forward host.docker.internal to the host.
export async function dockerBridgeAddress(docker){
  if(!docker||platform!=='linux')return null;
  const info=await docker.getNetwork('bridge').inspect();
  return info.IPAM?.Config?.find(x=>x.Gateway?.includes('.'))?.Gateway||null;
}
export async function nativeMemory(){
  const mib=1024*1024;
  const result={memoryTotalMiB:Math.floor(os.totalmem()/mib),memoryAvailableMiB:Math.floor(os.freemem()/mib),swapTotalMiB:null,swapFreeMiB:null};
  if(platform==='linux'){
    const raw=await readFile('/proc/meminfo','utf8').catch(()=>'');
    const fields=Object.fromEntries([...raw.matchAll(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s+kB/mg)].map(m=>[m[1],Math.floor(Number(m[2])/1024)]));
    return {...result,memoryTotalMiB:fields.MemTotal??result.memoryTotalMiB,memoryAvailableMiB:fields.MemAvailable??result.memoryAvailableMiB,swapTotalMiB:fields.SwapTotal??null,swapFreeMiB:fields.SwapFree??null};
  }
  if(platform==='darwin'){
    // vm_stat: free + inactive + speculative, an estimate, not the pressure metric.
    try{
      const {stdout}=await exec('/usr/bin/vm_stat',[],{timeout:3000});
      const page=Number(stdout.match(/page size of (\d+) bytes/)?.[1]);
      const pages=['free','inactive','speculative'].reduce((n,k)=>n+Number(stdout.match(new RegExp('Pages '+k+':\\s+(\\d+)'))?.[1]||0),0);
      if(page)result.memoryAvailableMiB=Math.floor(page*pages/mib);
    }catch{}
    try{
      const {stdout}=await exec('/usr/sbin/sysctl',['-n','vm.swapusage'],{timeout:3000});
      const value=k=>{const m=stdout.match(new RegExp(k+'\\s*=\\s*([\\d.]+)([KMG])'));return m?Math.round(Number(m[1])*({K:1/1024,M:1,G:1024}[m[2]])):null;};
      result.swapTotalMiB=value('total');result.swapFreeMiB=value('free');
    }catch{}
  }
  return result;
}
