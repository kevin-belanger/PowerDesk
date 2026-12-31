// Executed inside the dedicated account container, never in the controller.
export const workspaceScript = String.raw`
const fs=require('node:fs/promises'),path=require('node:path'),{spawnSync}=require('node:child_process');
const [root,action,relative='',extra='']=process.argv.slice(1);
const limit=8*1024*1024;
const safe=(value)=>{if(typeof value!=='string'||value.length>1024||value.includes('\0')||value.startsWith('/')||value.split('/').some(s=>s==='..'||s==='.'||!s)&&value!=='')throw Error('Chemin invalide');return value;};
const within=(base,file)=>file===base||file.startsWith(base+'/');
async function existing(base,value){const dest=await fs.realpath(path.join(base,safe(value)));if(!within(base,dest))throw Error('Chemin hors du dossier');return dest;}
async function main(){
  if(action==='remove'){const st=await fs.lstat(root).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));if(st&&(!st.isDirectory()||await fs.realpath(root)!==root))throw Error('Dossier incompatible');if(st)await fs.rm(root,{recursive:true,force:true});return {};}
  await fs.mkdir(path.dirname(root),{recursive:true});if(await fs.realpath(path.dirname(root))!==path.dirname(root))throw Error('Dossier de travail incompatible');await fs.mkdir(root,{recursive:true});if(await fs.realpath(root)!==root)throw Error('Dossier de travail incompatible');
  if(action==='context'){
    const parts=[];let size=0;for await(const chunk of process.stdin){size+=chunk.length;if(size>2*1024*1024)throw Error('Contexte trop volumineux');parts.push(chunk);}
    const docs=JSON.parse(Buffer.concat(parts).toString('utf8'));
    for(const [filename,value] of Object.entries(docs)){
      if(!['AGENTS.md','CLAUDE.md','MEMORY.md','POWERPILOT_CONTEXT.md'].includes(filename)||typeof value!=='string')throw Error('Document de contexte invalide');
      const tmp=path.join(root,'.context-'+require('node:crypto').randomUUID());
      try{await fs.writeFile(tmp,value,{flag:'wx',mode:0o600});await fs.rename(tmp,path.join(root,filename));}finally{await fs.rm(tmp,{force:true});}
    }
    await fs.rm(path.join(root,'.powerpilot-turn.pid'),{force:true});return {};
  }
  if(action==='diff'){
    const check=spawnSync('git',['-C',root,'rev-parse','--is-inside-work-tree'],{encoding:'utf8',timeout:5000});
    if(check.status!==0)return {text:'Ce dossier ne fait pas partie d’un dépôt Git.'};
    const diff=spawnSync('git',['-C',root,'diff','--no-ext-diff','--no-color','HEAD','--','.'],{encoding:'utf8',timeout:10000,maxBuffer:512*1024});
    const status=spawnSync('git',['-C',root,'status','--short','--','.'],{encoding:'utf8',timeout:5000,maxBuffer:128*1024});
    return {text:(status.stdout||'')+'\n'+(diff.stdout||diff.stderr||'')};
  }
  if(action==='list'){
    const dir=await existing(root,relative),items=await fs.readdir(dir,{withFileTypes:true}),out=[];
    for(const entry of items.slice(0,1000)){
      if(entry.name==='.powerpilot-turn.pid'||entry.isSymbolicLink()||!entry.isFile()&&!entry.isDirectory())continue;
      const st=await fs.stat(path.join(dir,entry.name));out.push({name:entry.name,type:entry.isDirectory()?'directory':'file',size:st.size,modifiedAt:st.mtimeMs});
    }return out;
  }
  if(action==='read'){
    const file=await existing(root,relative),st=await fs.stat(file);if(!st.isFile()||st.size>limit)throw Error('Fichier non lisible ou supérieur à 8 Mio');
    return {data:(await fs.readFile(file)).toString('base64')};
  }
  // Project documents use the same portable volume, with explicit operations.
  if(['put','mkdir','rename','remove-entry'].includes(action)){
    const filename=safe(relative);if(!filename)throw Error('Le dossier racine est protégé.');
    const parent=await existing(root,path.dirname(filename)==='.'?'':path.dirname(filename)),dest=path.join(parent,path.basename(filename));
    if(action==='mkdir'){await fs.mkdir(dest);return {path:filename};}
    if(action==='remove-entry'){
      const st=await fs.lstat(dest);if(st.isDirectory())await fs.rmdir(dest);else await fs.unlink(dest);
      return {ok:true};
    }
    const parts=[];let size=0;for await(const chunk of process.stdin){size+=chunk.length;if(size>limit)throw Error('Fichier trop volumineux');parts.push(chunk);}
    const data=Buffer.concat(parts);
    if(action==='put'){await fs.writeFile(dest,data,{flag:'wx'});return {path:filename,size:data.length};}
    const next=safe(data.toString('utf8'));if(!next||next.includes('/'))throw Error('Nom de fichier invalide');
    const target=path.join(parent,next);
    if(target!==dest){try{await fs.lstat(target);throw Error('Le nom existe déjà');}catch(e){if(e.code!=='ENOENT')throw e;}await fs.rename(dest,target);}
    return {ok:true};
  }
  if(action==='upload'||action==='shared'){
    let input;
    if(action==='shared'){
      const shared=await fs.realpath(process.env.POWERPILOT_SHARED_PATH||'/shared'),file=await existing(shared,relative),st=await fs.stat(file);if(!st.isFile()||st.size>limit)throw Error('Fichier non lisible ou supérieur à 8 Mio');input=await fs.readFile(file);
    }else{
      const parts=[];let size=0;for await(const chunk of process.stdin){size+=chunk.length;if(size>limit)throw Error('Fichier trop volumineux');parts.push(chunk);}input=Buffer.concat(parts);
    }
    const filename=safe(action==='shared'?path.basename(relative):relative);if(!filename||filename.includes('/'))throw Error('Nom de fichier invalide');
    const dir=path.join(root,'attachments');await fs.mkdir(dir,{recursive:true});if(await fs.realpath(dir)!==dir)throw Error('Dossier de pièces jointes incompatible');
    for(let i=0;i<1000;i++){const candidate=i?i+'-'+filename:filename;try{await fs.writeFile(path.join(dir,candidate),input,{flag:'wx'});return {path:'attachments/'+candidate,size:input.length};}catch(e){if(e.code!=='EEXIST')throw e;}}
    throw Error('Trop de fichiers portant ce nom');
  }
  throw Error('Action inconnue');
}
main().then(data=>console.log(JSON.stringify({data}))).catch(error=>console.log(JSON.stringify({error:error.message})));
`;
