// Runs in a short-lived Docker helper. The source account volume is mounted
// read-only; each destination is published by an atomic rename.
export const migrationScript=String.raw`
const fs=require('node:fs/promises'),path=require('node:path'),{spawnSync}=require('node:child_process');
const [source,target,account]=process.argv.slice(1);
async function stat(file){try{return await fs.lstat(file)}catch(e){if(e.code==='ENOENT')return null;throw e}}
async function read(file){try{return await fs.readFile(file,'utf8')}catch(e){if(e.code==='ENOENT')return '';throw e}}
async function write(file,text){await fs.writeFile(file+'.tmp',text);await fs.rename(file+'.tmp',file)}
async function main(){
  if(!/^[a-f0-9]{64}$/.test(account))throw Error('Compte invalide.');
  await fs.mkdir(target,{recursive:true});
  const base=path.join(target,'.powerpilot-migrations'),journal=path.join(base,account);
  await fs.mkdir(journal,{recursive:true});
  if(await fs.realpath(journal)!==journal)throw Error('Journal de migration incompatible.');
  if(await read(path.join(journal,'complete'))==='done')return;
  const sourceInfo=await stat(source);
  if(!sourceInfo){await write(path.join(journal,'complete'),'done');return;}
  if(!sourceInfo.isDirectory())throw Error('Ancien dossier de conversations incompatible.');
  const entries=await fs.readdir(source,{withFileTypes:true});
  for(const entry of entries){
    if(!/^[a-f0-9-]{36}$/.test(entry.name))continue;
    if(!entry.isDirectory())throw Error('Ancien dossier incompatible : '+entry.name);
    const id=entry.name,dest=path.join(target,id),stage=path.join(journal,id+'.staging'),record=path.join(journal,id+'.status'),status=await read(record);
    if(status==='done')continue;
    if(await stat(dest)){
      // A crash after rename and before marking done must not overwrite newer work.
      if(status==='ready'&&!await stat(stage)){await write(record,'done');continue;}
      throw Error('Conflit de migration : '+id+'. Le dossier existant est conservé.');
    }
    await fs.rm(stage,{recursive:true,force:true});
    const copied=spawnSync('cp',['-a','--',path.join(source,id),stage],{encoding:'utf8',timeout:600000,maxBuffer:1024*1024});
    if(copied.status!==0)throw Error('Copie de '+id+' : '+(copied.stderr||copied.error?.message||'échec'));
    await fs.rm(path.join(stage,'.powerpilot-turn.pid'),{force:true});
    await write(record,'ready');
    await fs.rename(stage,dest);
    await write(record,'done');
  }
  await write(path.join(journal,'complete'),'done');
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
`;
