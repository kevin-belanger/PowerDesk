import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectLocalResources,inspectRemoteResources,checkCreationCapacity} from '../app/host-resources.mjs';
import {readFile} from 'node:fs/promises';
test('Capacités locales : mémoire réelle, limites distinctes, ressources illimitées et inconnues',async()=>{
  const raw=await readFile('/proc/meminfo','utf8'),total=Number(raw.match(/^MemTotal:\s+(\d+)/m)[1])*1024;
  const docker={info:async()=>({MemTotal:total,NCPU:8})};
  const envs={list:async()=>[{state:'running',memory:1024,cpus:1},{state:'running',memory:0,cpus:0},{state:'running',memory:null,cpus:null},{state:'exited',memory:8192,cpus:4}]};
  const h=await inspectLocalResources(docker,envs,'.');
  assert.equal(h.memoryTotalMiB,Math.floor(total/1048576));assert.ok(h.memoryAvailableMiB>0);
  assert.equal(h.configuredMemoryMiB,1024);assert.equal(h.configuredCpus,1);assert.equal(h.runningEnvironments,3);assert.equal(h.stoppedEnvironments,1);assert.equal(h.unlimitedMemory,1);assert.equal(h.unknownLimits,1);
  assert.throws(()=>checkCreationCapacity({memory:1024,cpus:9},h),/capacité/);
  assert.throws(()=>checkCreationCapacity({memory:0,cpus:1},h),/explicites/);
  assert.doesNotThrow(()=>checkCreationCapacity({memory:256,cpus:1},h));
  const mismatch=await inspectLocalResources({info:async()=>({MemTotal:0,NCPU:1})},envs,'.');assert.ok(mismatch.memoryAvailableMiB>0);assert.equal(mismatch.dockerMemoryMiB,0);assert.equal(mismatch.dockerCpus,1);
  const noDocker=await inspectLocalResources(null,{list:async()=>[]},'.');assert.equal(noDocker.canCreateDocker,false);assert.ok(noDocker.memoryTotalMiB>0);
});
test('Capacités SSH : sonde fixe, données mesurées et aucune création distante',async()=>{
  const ssh={command:async(id,cmd)=>{assert.equal(id,'remote');assert.match(cmd,/\/proc\/meminfo/);return 'MemTotal: 4194304 kB\nMemAvailable: 2097152 kB\nSwapTotal: 1048576 kB\nSwapFree: 524288 kB\nCPUS 2\nLOAD 0.4 0.5 0.2 2/50 55\nDISK 10485760\n';}};
  const h=await inspectRemoteResources(ssh,{id:'remote',name:'VPS'});
  assert.equal(h.memoryTotalMiB,4096);assert.equal(h.memoryAvailableMiB,2048);assert.equal(h.cpus,2);assert.equal(h.load1,0.4);assert.equal(h.diskAvailableMiB,10240);assert.equal(h.canCreateDocker,false);
  assert.throws(()=>checkCreationCapacity({memory:512,cpus:1},h),/uniquement/);
});
