import {mkdir,mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import {resolve,basename} from 'node:path';
const maxFile=8*1024*1024;
const fail=(status,message)=>Object.assign(Error(message),{status});
const str=(description,maxLength=1000)=>({type:'string',description,maxLength});
const num=(description,minimum,maximum)=>({type:'integer',description,minimum,maximum});
const bool=description=>({type:'boolean',description});
const tool=(name,description,properties={},required=[],readOnly=true,destructive=false)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},readOnly,destructive});
const path=str('Chemin relatif au dossier distant (vide = racine).');
const folder=str('Nom de boîte IMAP, INBOX par défaut.',512),uid=str('UID fourni par search.',10);
export const storageTools=[
  tool('list','Liste les fichiers et dossiers distants.',{path}),
  tool('read_text','Lit au maximum 40 000 octets d’un fichier texte.',{path},['path']),
  tool('download','Télécharge un fichier de 8 Mio maximum dans les pièces jointes de cette conversation.',{path},['path']),
  tool('upload','Transfère un fichier du dossier de conversation vers le stockage distant.',{path,source:str('Chemin dans la conversation.')},['path','source'],false),
  tool('write_text','Crée ou remplace un fichier texte distant.',{path,text:str('Contenu',40000)},['path','text'],false),
  tool('mkdir','Crée un dossier distant.',{path},['path'],false),
  tool('delete_file','Supprime un fichier distant (pas un dossier).',{path},['path'],false,true)
];
export const mailTools=[
  tool('folders','Liste les boîtes IMAP.'),
  tool('search','Recherche les courriels et retourne leurs en-têtes et UID.',{folder,from:str('Expéditeur'),to:str('Destinataire'),subject:str('Sujet'),text:str('Texte'),unread:bool('Seulement les non lus'),limit:num('Nombre de résultats',1,50)}),
  tool('read','Lit un courriel par UID, texte/HTML et liste des pièces jointes.',{folder,uid},['uid']),
  tool('attachment','Télécharge une pièce jointe dans la conversation.',{folder,uid,index:num('Index de la pièce jointe',0,500)},['uid','index']),
  tool('mark_read','Marque un courriel comme lu ou non lu.',{folder,uid,read:bool('Lu (true) ou non lu (false)')},['uid'],false),
  tool('move','Déplace un courriel vers une autre boîte IMAP.',{folder,uid,destination:folder},['uid','destination'],false),
  tool('send','Envoie un courriel via SMTP, éventuellement avec une pièce jointe locale.',{to:str('Destinataire(s)',1000),cc:str('Copie',1000),subject:str('Sujet',500),body:str('Texte du courriel',40000),attachment:str('Chemin dans la conversation')},['to','subject','body'],false,true)
];
export function validateArguments(schema,args){
  if(!args||typeof args!=='object'||Array.isArray(args))throw fail(400,'Arguments invalides.');
  for(const key of schema.required||[])if(!Object.hasOwn(args,key))throw fail(400,'Argument requis : '+key);
  for(const [key,value] of Object.entries(args)){
    const p=schema.properties?.[key];if(!p)throw fail(400,'Argument inconnu : '+key);
    if(p.enum&&!p.enum.includes(value))throw fail(400,'Choix invalide : '+key);
    if(p.type==='string'&&(typeof value!=='string'||value.length>(p.maxLength||1000)||value.includes('\0')))throw fail(400,'Argument invalide : '+key);
    if(p.type==='integer'&&(!Number.isInteger(value)||value<p.minimum||value>p.maximum))throw fail(400,'Argument invalide : '+key);
    if(p.type==='boolean'&&typeof value!=='boolean')throw fail(400,'Argument invalide : '+key);
  }
}
function remotePath(value='',required=false){
  if(typeof value!=='string'||value.startsWith('/')||value.startsWith('-')||/[\\\x00-\x1f]/.test(value)||value.split('/').some(x=>x==='..'||x==='.')||required&&!value.trim())throw fail(400,'Chemin distant invalide.');
  return 'remote:'+value;
}
function fileName(value){const name=basename(String(value)).replace(/[\\/\x00-\x1f]/g,'_').slice(0,180);return name&&name!=='.'&&name!=='..'?name:'download.bin';}
export async function localAdapter(record,action,args,{runner,folder,files,signal}){
  const base=resolve(folder,'jobs');await mkdir(base,{recursive:true,mode:0o700});
  const stage=await mkdtemp(resolve(base,'job-'));
  const run=command=>runner.run(record.kind,command,{config:record.kind==='rclone'?resolve(folder,record.id):undefined,stage,signal});
  async function transferIn(source){
    if(!files)throw fail(409,'Cette opération exige une conversation.');
    const data=await files.read(source);
    if(data.length>maxFile)throw fail(413,'Fichier supérieur à 8 Mio.');
    await writeFile(resolve(stage,'upload'),data,{mode:0o600});
  }
  async function transferOut(name){
    if(!files)throw fail(409,'Cette opération exige une conversation.');
    const file=resolve(stage,'download'),info=await stat(file);
    if(!info.isFile()||info.size>maxFile)throw fail(413,'Fichier supérieur à 8 Mio.');
    if(signal?.aborted)throw Error('Opération interrompue.');
    return files.write(fileName(name),await readFile(file));
  }
  try{
    if(record.kind==='mail'){
      if(action==='send'&&args.attachment){await transferIn(args.attachment);args={...args,attachmentName:fileName(args.attachment)};}
      if(action==='attachment'&&!files)throw fail(409,'Cette opération exige une conversation.');
      await writeFile(resolve(stage,'request.json'),JSON.stringify({config:record.config,action,args}),{mode:0o600});
      const result=JSON.parse(await run([]));if(result.error)throw fail(422,result.error);
      if(action==='attachment')return transferOut(result.data.filename);
      return result.data;
    }
    const remote=remotePath(args.path||'',!['list','test'].includes(action));
    if(action==='test'||action==='list')return JSON.parse(await run(['lsjson',remote,'--max-depth','1','--no-modtime','--no-mimetype']));
    if(action==='read_text')return {text:await run(['cat',remote,'--count','40000'])};
    if(action==='download'){
      if(!files)throw fail(409,'Cette opération exige une conversation.');
      const item=JSON.parse(await run(['lsjson',remote,'--stat']));
      if(item.IsDir||item.Size<0||item.Size>maxFile)throw fail(413,'Fichier non lisible ou supérieur à 8 Mio.');
      await run(['copyto',remote,'/transfer/download','--max-transfer','8M','--cutoff-mode','hard']);return transferOut(args.path);
    }
    if(action==='upload')await transferIn(args.source);
    if(action==='write_text')await writeFile(resolve(stage,'upload'),args.text,{mode:0o600});
    if(['upload','write_text'].includes(action)){await run(['copyto','/transfer/upload',remote,'--ignore-times']);return {ok:true};}
    if(action==='mkdir'){await run(['mkdir',remote]);return {ok:true};}
    if(action==='delete_file'){await run(['deletefile',remote]);return {ok:true};}
    throw fail(400,'Opération inconnue.');
  }finally{await rm(stage,{recursive:true,force:true});}
}
