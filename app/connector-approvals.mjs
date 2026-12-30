import {randomUUID} from 'node:crypto';
const fail=(status,message)=>Object.assign(Error(message),{status});
function validate(schema,content){
  if(!content||typeof content!=='object'||Array.isArray(content))throw fail(400,'Réponse de formulaire invalide.');
  const properties=schema.properties||{};
  for(const key of schema.required||[])if(!Object.hasOwn(content,key))throw fail(400,'Champ obligatoire : '+key);
  for(const [key,value] of Object.entries(content)){
    if(!Object.hasOwn(properties,key))throw fail(400,'Champ non autorisé.');
    const p=properties[key],choices=p.enum||p.oneOf?.map(x=>x.const);
    if(choices&&!choices.includes(value))throw fail(400,'Choix invalide.');
    if(p.type==='string'&&(typeof value!=='string'||value.length>Math.min(p.maxLength??4000,4000)||value.length<(p.minLength??0)))throw fail(400,'Texte invalide.');
    if(p.type==='boolean'&&typeof value!=='boolean')throw fail(400,'Valeur booléenne invalide.');
    if(['integer','number'].includes(p.type)&&(typeof value!=='number'||!Number.isFinite(value)||(p.type==='integer'&&!Number.isInteger(value))||value<(p.minimum??-Infinity)||value>(p.maximum??Infinity)))throw fail(400,'Nombre invalide.');
    if(!['string','boolean','integer','number'].includes(p.type)&&!choices)throw fail(400,'Type de champ non pris en charge.');
  }
}
export function createApprovalQueue({timeout=180000}={}){
  const pending=new Map();
  return {
    list:()=>[...pending.values()].map(p=>p.view),
    request({message,schema},signal){
      if(signal?.aborted)return Promise.resolve({action:'cancel'});
      if(schema?.type!=='object'||!schema.properties||Object.keys(schema.properties).length>20||JSON.stringify(schema).length>30000)throw fail(400,'Formulaire d’approbation non pris en charge.');
      // No synthetic consent: only the authenticated UI can resolve this promise.
      const id=randomUUID(),view={id,message:String(message||'Autorisation requise').slice(0,25000),schema,expiresAt:Date.now()+timeout};
      return new Promise(resolve=>{
        const cancel=()=>finish({action:'cancel'});
        const timer=setTimeout(cancel,timeout);timer.unref();
        const finish=value=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);pending.delete(id);resolve(value);};
        pending.set(id,{view,finish});signal?.addEventListener('abort',cancel,{once:true});
      });
    },
    answer(id,body){
      const p=pending.get(id);if(!p)throw fail(404,'Cette demande d’autorisation a expiré.');
      if(!['accept','decline','cancel'].includes(body.action))throw fail(400,'Décision invalide.');
      if(body.action==='accept')validate(p.view.schema,body.content);
      p.finish(body.action==='accept'?{action:'accept',content:body.content}:{action:body.action});return {ok:true};
    },
    cancel(){for(const p of [...pending.values()])p.finish({action:'cancel'});}
  };
}
