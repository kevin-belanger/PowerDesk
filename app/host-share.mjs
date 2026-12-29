import {createRequire} from 'node:module';
import {resolve,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {writeFile,rename} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';

// symlink() échoue atomiquement si /shared existe déjà.
export const linkScript = `import {symlink,readlink} from 'node:fs/promises';
const link=process.env.HOST_ROOT+'/shared',target=process.env.SHARE_TARGET;
try{await symlink(target,link);}
catch(err){
  if(err.code!=='EEXIST')throw err;
  if(await readlink(link).catch(()=>null)===target)process.exit(0);
  process.exit(2);
}
`;

export async function createHostLink(docker,target){
  if(!isAbsolute(target)||target==='/shared')throw Error('Chemin partagé invalide');
  // Conteneur éphémère sans réseau ni privilèges supplémentaires.
  // Le moteur Docker monte la racine de l'hôte uniquement pour créer le lien.
  let helper;
  try{
    helper=await docker.createContainer({
      Image:'node:24-alpine',User:'0:0',
      Entrypoint:['node','--input-type=module','-e'],Cmd:[linkScript],
      Env:['HOST_ROOT=/host','SHARE_TARGET='+target],
      HostConfig:{
        NetworkMode:'none',ReadonlyRootfs:true,
        CapDrop:['ALL'],SecurityOpt:['no-new-privileges'],PidsLimit:32,
        Mounts:[{Type:'bind',Source:'/',Target:'/host'}]
      }
    });
    await helper.start();
    const {StatusCode}=await helper.wait();
    if(StatusCode===0)return 'ready';
    if(StatusCode===2)return 'conflict';
    return 'unavailable';
  }finally{
    if(helper)await helper.remove({force:true}).catch(err=>console.warn('Nettoyage du conteneur de création de /shared : '+err.message));
  }
}

async function main(){
  const hostDir=process.env.POWERPILOT_HOST_DIR;
  if(!hostDir)return;
  const target=resolve(hostDir,'data/shared');
  const dataDir=resolve(process.env.DATA_DIR||'/data');
  const deps=resolve(process.env.POWERPILOT_DEPS_DIR||'/data/dependencies');
  const require=createRequire(resolve(deps,'package.json'));
  const Docker=require('dockerode');
  let state;
  try{state=await createHostLink(new Docker({socketPath:'/var/run/docker.sock'}),target);}
  catch(err){state='unavailable';console.warn('Création de /shared : '+err.message);}
  const file=resolve(dataDir,'host-share.json'),tmp=file+'.'+randomUUID();
  await writeFile(tmp,JSON.stringify({state,target}),{mode:0o600});
  await rename(tmp,file);
  if(state==='ready')console.log('Machine hôte : /shared → '+target);
  else if(state==='conflict')console.warn('/shared existe déjà sur la machine hôte. Il est conservé. Utilise '+target);
  else console.warn('Impossible de créer /shared sur la machine hôte. Utilise '+target);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
