import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,chmod,truncate,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parseHostSwap,createHostSwap} from '../app/host-swap.mjs';
const exec=promisify(execFile);
const managed='/var/lib/powerpilot-ai-swap/swap-a';
const report='memory\t8388608\t4194304\t4194300\t4190204\ndisk\t20000000\text2/ext3\nmanage\t1\nswap\t/dev/sda2\tpartition\t2097148\t4096\t-2\nswap\t'+managed+'\tfile\t2097152\t0\t-3\npersistent\t'+managed+'\nfstab\tUUID=abc\t/dev/sda2\tsw\tpartition\t\nfstab\t/swapfile\t/swapfile\tsw,noauto\tfile\t1048576\nfstab\t'+managed+'\t'+managed+'\tsw,nofail\tfile\t2097152\n';
test('Swap : lecture de toutes les sources et association des UUID, boot, taille et utilisation',()=>{
  const s=parseHostSwap(report);
  assert.equal(s.swapTotalKiB,4194300);assert.equal(s.managedSizeMiB,2048);assert.equal(s.sources.length,3);
  assert.equal(s.sources[0].source,'UUID=abc');assert.equal(s.sources[0].active,true);assert.equal(s.sources[0].boot,true);
  assert.equal(s.sources[1].active,false);assert.equal(s.sources[1].boot,false);assert.equal(s.sources[1].sizeKiB,1048576);
  assert.equal(s.sources[2].managed,true);
  assert.throws(()=>parseHostSwap('garbage'),{status:502});
});
test('Swap : sélection stricte de la machine hôte, validation et commandes SSH privilégiées',async()=>{
  let configured=false;const calls=[];
  const ssh={listRemotes:()=>[...(configured?[{kind:'host',state:'remote',id:'actual-host'}]:[{kind:'host',state:'unconfigured',id:'host'}]),{kind:'ssh',state:'remote',id:'other'}],
    command:async(id,cmd,input)=>{calls.push({id,cmd,input});assert.equal(id,'actual-host');assert.match(input,/\/proc\/swaps/);return cmd.includes('sh -s -- status')?report:'ok';}};
  const service=createHostSwap(ssh);assert.deepEqual(await service.status(),{configured:false,busy:false});
  await assert.rejects(()=>service.apply({sizeMiB:2048}),{status:409});
  configured=true;assert.equal((await service.status()).sources.length,3);
  for(const sizeMiB of [1,-512,66048,'1024',null])await assert.rejects(()=>service.apply({sizeMiB}),{status:400});
  assert.equal((await service.apply({sizeMiB:2048})).managedSizeMiB,2048);
  assert.match(calls.at(-2).cmd,/sudo -n sh -s -- 'apply' '2048'/);
  await service.apply({action:'active',source:'UUID=abc',enabled:false});assert.match(calls.at(-2).cmd,/'active' 'UUID=abc' '0'/);
  await service.apply({action:'boot',source:'/swapfile',enabled:true});
  await service.apply({action:'resize',source:'/swapfile',sizeMiB:1024});
  await service.apply({action:'remove',source:'/swapfile'});
  for(const source of ['','a\nb','/swap file','/file\\040space'])await assert.rejects(()=>service.apply({action:'remove',source}),{status:400});
  await assert.rejects(()=>service.apply({action:'boot',source:'UUID=abc',enabled:'yes'}),{status:400});
});
const script=await readFile('app/host-swap.sh','utf8');
// Execute the actual script against a disposable simulated Linux host, never its real swap or fstab.
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'pp-swap-')),bin=join(root,'bin'),managedDir=join(root,'managed'),fstab=join(root,'fstab'),swaps=join(root,'swaps'),mem=join(root,'meminfo'),external=join(root,'existing'),other=join(root,'other');
  await mkdir(bin);
  await writeFile(external,'',{mode:0o600});await truncate(external,1024*1024*1024);
  await writeFile(other,'',{mode:0o600});await truncate(other,512*1024*1024);
  const header='Filename\tType\tSize\tUsed\tPriority\n';
  const row=(p,size,used=0)=>p+'\tfile\t'+(size*1024-4)+'\t'+used+'\t-2\n';
  const original='# retain this comment\nUUID=root / ext4 defaults 0 1\n'+external+' none swap sw,pri=3 0 0\nUUID=other none swap sw,noauto 0 0\n';
  await writeFile(fstab,original,{mode:0o644});await writeFile(swaps,header+row(external,1024));
  const memory=async available=>writeFile(mem,'MemTotal: 8388608 kB\nMemAvailable: '+available+' kB\nSwapTotal: 1048572 kB\nSwapFree: 1048572 kB\n');
  await memory(4194304);
  const stubs={
    stat:'if [ "$1" = -f ]; then case "$3" in "%T") echo ext2/ext3;; *) echo "50000000 4096";; esac; else exec /usr/bin/stat "$@"; fi',
    dd:'for arg in "$@"; do case "$arg" in of=*) file=${arg#of=};; count=*) count=${arg#count=};; esac; done; [ "${FAIL_DD:-0}" = 0 ] || exit 1; truncate -s "$((count*1048576))" "$file"',
    mkswap:'exit 0',
    blkid:'echo swap',
    findfs:'[ "$1" = "UUID=other" ] && echo "$PP_OTHER"',
    swapon:'for path do :; done; if [ "${FAIL_NEW:-0}" = 1 ] && [ "$(stat -c %s "$path")" = 2147483648 ]; then exit 1; fi; bytes=$(stat -c %s "$path"); printf "%s\\tfile\\t%s\\t0\\t-3\\n" "$path" "$((bytes/1024-4))" >> "$PP_SWAPS"',
    swapoff:'for path do :; done; [ "${FAIL_STOP:-}" != "$path" ] || exit 1; awk -v p="$path" \'$1!=p\' "$PP_SWAPS" > "$PP_SWAPS.tmp"; mv "$PP_SWAPS.tmp" "$PP_SWAPS"',
    systemctl:'exit 0'
  };
  for(const [name,body] of Object.entries(stubs)){const p=join(bin,name);await writeFile(p,'#!/bin/sh\nset -eu\n'+body+'\n');await chmod(p,0o755);}
  const fake=script.replace('PATH=/usr/sbin:/usr/bin:/sbin:/bin','PATH='+bin+':/usr/sbin:/usr/bin:/sbin:/bin').replace('dir=/var/lib/powerpilot-ai-swap','dir='+managedDir).replace('swaps=/proc/swaps','swaps='+swaps).replace('meminfo=/proc/meminfo','meminfo='+mem).replace('fstab=/etc/fstab','fstab='+fstab).replace('lock=/run/lock/powerpilot-ai-swap.lock','lock='+join(root,'lock')).replace('required_uid=0','required_uid='+process.getuid());
  const run=(args,env={})=>exec('sh',['-c',fake,'pp-test',...args.map(String)],{env:{...process.env,PP_SWAPS:swaps,PP_OTHER:other,...env}});
  const current=()=>readFile(swaps,'utf8'),boot=()=>readFile(fstab,'utf8');
  return {root,managedDir,fstab,swaps,external,other,header,row,original,memory,run,current,boot};
}
test('Swap : administration des espaces existants, activation UUID, boot, resize et suppression sans toucher les autres',async()=>{
  const f=await fixture();
  try{
    assert.match((await f.run(['status'])).stdout,/fstab\tUUID=other\t/);
    await f.run(['active','UUID=other','1']);assert.ok((await f.current()).includes(f.other));
    await f.run(['boot','UUID=other','1']);assert.match(await f.boot(),/UUID=other\s+none\s+swap\s+sw\s+0/);
    await f.run(['boot','UUID=other','0']);assert.match(await f.boot(),/UUID=other\s+none\s+swap\s+sw,noauto/);
    await f.run(['active','UUID=other','0']);assert.ok(!(await f.current()).includes(f.other));
    await assert.rejects(()=>f.run(['remove',join(f.root,'not-a-swap')]));
    await writeFile(f.swaps,f.header+f.row(f.external,1024,900000));await f.memory(100000);
    await assert.rejects(()=>f.run(['active',f.external,'0']),/RAM disponible insuffisante/);
    assert.ok((await f.current()).includes(f.external));
    await f.memory(4194304);await writeFile(f.swaps,f.header+f.row(f.external,1024));
    // Inject a failure activating a new 2 GiB file: old file and boot entry remain.
    const bootBefore=await f.boot();
    await assert.rejects(()=>f.run(['resize',f.external,'2048'],{FAIL_NEW:'1'}),/n'a pas pu être activé/);
    assert.equal((await stat(f.external)).size,1024*1024*1024);
    assert.ok((await f.current()).includes(f.external));assert.equal(await f.boot(),bootBefore);
    await f.run(['resize',f.external,'2048']);
    assert.equal((await stat(f.external)).size,2*1024*1024*1024);assert.equal(await f.boot(),bootBefore);
    assert.match(await f.current(),/2097148/);
    await f.run(['remove',f.external]);await assert.rejects(stat(f.external),{code:'ENOENT'});
    assert.ok(!(await f.boot()).includes(f.external));assert.ok((await f.boot()).includes('UUID=other'));assert.ok((await f.boot()).includes('UUID=root'));assert.ok((await f.boot()).includes('# retain this comment'));
  }finally{await rm(f.root,{recursive:true,force:true});}
});
test('Swap : créer/agrandir un fichier supplémentaire persistant, annuler sans casser le précédent',async()=>{
  const f=await fixture();
  try{
    const a=join(f.managedDir,'swap-a'),b=join(f.managedDir,'swap-b');
    await f.run(['apply','1024']);
    assert.ok((await f.current()).includes(a));assert.ok((await f.boot()).includes(a));assert.ok((await f.boot()).includes(f.external));assert.equal((await stat(a)).mode&0o777,0o600);
    const before=await f.boot();
    await assert.rejects(()=>f.run(['apply','2048'],{FAIL_STOP:a}),/Désactivation refusée/);
    assert.ok((await f.current()).includes(a));assert.ok(!(await f.current()).includes(b));assert.equal(await f.boot(),before);
    await assert.rejects(()=>f.run(['apply','2048'],{FAIL_DD:'1'}),/Allocation/);
    await f.run(['apply','2048']);assert.ok((await f.current()).includes(b));assert.ok(!(await f.current()).includes(a));assert.ok((await f.boot()).includes(b));
    await f.run(['apply','0']);assert.ok(!(await f.current()).includes(f.managedDir));assert.ok((await f.current()).includes(f.external));assert.equal(await f.boot(),f.original);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
