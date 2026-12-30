import {randomUUID} from 'node:crypto';
import {bounded} from './agent-conversation.mjs';
export const fail=(status,message)=>Object.assign(Error(message),{status});
const label=(v,max=80)=>{v=bounded(v,max,'Titre').trim();if(!v)throw fail(400,'Titre requis.');return v;};
export const statuses=['todo','in_progress','queued','running','done','failed','interrupted','cancelled'];
export const priorities=['low','normal','high','urgent'];
export const isAgent=c=>c.kind==='agent';
export const activeAgent=c=>isAgent(c)&&['queued','running'].includes(c.status);
export const projectOf=(s,id)=>{const p=s.projects.find(p=>p.id===id);if(!p)throw fail(404,'Projet introuvable.');return p;};
export const taskOf=(s,id)=>{const t=s.tasks.find(t=>t.id===id);if(!t)throw fail(404,'Tâche introuvable.');return t;};
export function newProject(body){
  const at=Date.now();
  return {id:randomUUID(),name:label(body.name),description:bounded(body.description??'',8000,'Description'),instructions:bounded(body.instructions??'',20000,'Instructions'),environmentIds:[],connectorGrants:[],archived:false,createdAt:at,updatedAt:at};
}
// Earlier versions used a free-text project label. Keep the name and assign a durable ID.
export function migrateWorkbench(s){
  let changed=!Array.isArray(s.projects)||!Array.isArray(s.tasks);
  s.projects??=[];s.tasks??=[];
  for(const c of s.conversations){
    if(c.projectId===undefined){
      const title=(c.project||'').trim();let p=title&&s.projects.find(p=>p.name===title);
      if(title&&!p){p=newProject({name:title});s.projects.push(p);}
      c.projectId=p?.id||null;changed=true;
    }
  }
  return changed;
}
export function linkProject(s,body,previous=null){
  if(Object.hasOwn(body,'projectId')){
    if(body.projectId!==null&&body.projectId!==''){const p=projectOf(s,body.projectId);if(p.archived&&p.id!==previous)throw fail(409,'Restaure le projet avant de le sélectionner.');return {projectId:p.id,project:p.name};}
    return {projectId:null,project:''};
  }
  if(Object.hasOwn(body,'project')){
    const title=bounded(body.project,80,'Projet').trim();
    if(!title)return {projectId:null,project:''};
    let p=s.projects.find(p=>p.name===title&&!p.archived);
    if(!p){p=newProject({name:title});s.projects.push(p);}
    return {projectId:p.id,project:p.name};
  }
  return previous?{projectId:previous,project:projectOf(s,previous).name}:{projectId:null,project:''};
}
export function editProject(s,id,body){
  const p=projectOf(s,id);
  if('name'in body)p.name=label(body.name);
  if('description'in body)p.description=bounded(body.description,8000,'Description');
  if('instructions'in body)p.instructions=bounded(body.instructions,20000,'Instructions');
  if(typeof body.archived==='boolean')p.archived=body.archived;
  p.updatedAt=Date.now();
  for(const c of s.conversations)if(c.projectId===id)c.project=p.name;
  return p;
}
export function taskRecord(s,body,old=null){
  const projectId='projectId'in body?(body.projectId||null):old?.projectId||null;
  if(projectId){const p=projectOf(s,projectId);if(p.archived&&projectId!==old?.projectId)throw fail(409,'Projet archivé.');}
  const status=body.status??old?.status??'todo',priority=body.priority??old?.priority??'normal';
  if(!statuses.includes(status)||!priorities.includes(priority))throw fail(400,'Statut ou priorité invalide.');
  if(['queued','running'].includes(status)&&status!==old?.status)throw fail(400,'Lance un agent pour exécuter cette tâche.');
  const dependencies=body.dependencies??old?.dependencies??[];
  if(!Array.isArray(dependencies)||dependencies.length>100||dependencies.some(id=>typeof id!=='string'))throw fail(400,'Dépendances invalides.');
  const id=old?.id||randomUUID();
  const seen=new Set();
  function visit(dep){
    if(dep===id)throw fail(400,'Dépendance circulaire.');
    if(seen.has(dep))return;seen.add(dep);
    const t=taskOf(s,dep);
    if(t.projectId!==projectId)throw fail(400,'Les dépendances doivent appartenir au même projet.');
    for(const next of t.dependencies||[])visit(next);
  }
  for(const dep of dependencies)visit(dep);
  if(old&&old.projectId!==projectId&&s.tasks.some(t=>t.dependencies.includes(id)))throw fail(409,'Cette tâche est une dépendance dans son projet actuel.');
  return {...old,id,projectId,title:label(body.title??old?.title,160),description:bounded(body.description??old?.description??'',20000,'Description'),
    deliverables:bounded(body.deliverables??old?.deliverables??'',8000,'Livrables'),result:bounded(body.result??old?.result??'',30000,'Résultat'),assignee:bounded(body.assignee??old?.assignee??'',160,'Responsable'),status,priority,dependencies:[...new Set(dependencies)],createdAt:old?.createdAt||Date.now(),updatedAt:Date.now()};
}
export const taskBlocked=(s,t)=>t.dependencies.some(id=>s.tasks.find(x=>x.id===id)?.status!=='done');
export function projectView(s,p){
  const conversations=s.conversations.filter(c=>c.projectId===p.id);
  return {...p,environmentIds:p.environmentIds||[],connectorGrants:p.connectorGrants||[],conversationCount:conversations.filter(c=>!isAgent(c)).length,agentCount:conversations.filter(isAgent).length,taskCount:s.tasks.filter(t=>t.projectId===p.id).length,folder:'/conversations/'+p.id};
}
export function taskView(s,t){
  return {...t,projectName:s.projects.find(p=>p.id===t.projectId)?.name||'',blocked:taskBlocked(s,t),runs:s.conversations.filter(c=>c.taskId===t.id).map(c=>({id:c.id,accountId:c.accountId,status:c.status,updatedAt:c.updatedAt,createdAt:c.createdAt}))};
}
export function updateRunTask(s,c,status){
  if(!isAgent(c))return;
  const t=s.tasks.find(t=>t.id===c.taskId);
  if(t){t.status=status;t.updatedAt=Date.now();if(status==='done')t.result=(c.messages?.findLast(m=>m.role==='assistant')?.text||'').slice(0,30000);}
}
