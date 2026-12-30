const fail=(status,message)=>Object.assign(new Error(message),{status});
export const bounded=(value,max,label)=>{if(typeof value!=='string'||value.length>max)throw fail(400,label+' invalide.');return value;};
export const asText=(value,limit=12000)=>typeof value==='string'?value.slice(0,limit):value===undefined?'':JSON.stringify(value).slice(0,limit);
export const configOf=c=>({project:c.project||'',pinned:!!c.pinned,archived:!!c.archived,model:c.model||'',effort:c.effort||'',memory:c.memory||'',draft:c.draft||'',autoTitle:!!c.autoTitle});
export function conversationConfig(body){
  const model=bounded(body.model??'',100,'Modèle').trim(),effort=body.effort??'';
  if(model&&!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(model))throw fail(400,'Modèle invalide.');
  if(!['','none','minimal','low','medium','high','xhigh','max'].includes(effort))throw fail(400,'Effort invalide.');
  return {
    project:bounded(body.project??'',80,'Projet').trim(),model,effort,
    memory:bounded(body.memory??'',20000,'Mémoire'),
    pinned:body.pinned===true,archived:body.archived===true,
    draft:bounded(body.draft??'',30000,'Brouillon'),autoTitle:body.autoTitle===true
  };
}
export function summarizeActivity(job,entry,token=''){
  if(!entry)return;
  const clean=value=>{const text=asText(value);return token?text.replaceAll(token,'[masqué]'):text;};
  const key=String(entry.key||'').slice(0,200),previous=key?job.activity.find(a=>a.key===key):null;
  const tasks=Array.isArray(entry.tasks)?entry.tasks.slice(0,100).map(t=>({text:clean(t.text??t.content??t.subject).slice(0,500),completed:t.completed===true||t.status==='completed',active:t.status==='in_progress'})):previous?.tasks;
  const record={key,...(tasks?{tasks}:{}),label:clean(entry.label??previous?.label).slice(0,250),detail:clean(entry.detail??previous?.detail),result:clean(entry.result??previous?.result),state:entry.state||'completed',at:previous?.at||Date.now(),updatedAt:Date.now()};
  if(previous)Object.assign(previous,record);else job.activity.push(record);
  if(job.activity.length>150)job.activity.shift();
}
// Only display observable tools/commands; never retain reasoning or raw internal messages.
export function nativeActivity(provider,event){
  if(provider==='codex'){
    const item=event.item;
    if(!item||!['item.started','item.updated','item.completed'].includes(event.type))return [];
    const labels={command_execution:'Commande locale',file_change:'Fichiers modifiés',mcp_tool_call:'Outil MCP',web_search:'Recherche Web',todo_list:'Liste de tâches'};
    if(!labels[item.type])return [];
    const state=event.type==='item.completed'?(item.status==='failed'||typeof item.exit_code==='number'&&item.exit_code!==0?'error':'completed'):'running';
    return [{key:item.id,label:labels[item.type]+(item.tool?' · '+item.tool:''),detail:item.command??item.changes??item.arguments??item.query??item.items,result:item.aggregated_output??item.result??item.error,state,...(item.type==='todo_list'?{tasks:item.items}:{} )}];
  }
  if(event.type==='assistant')return (event.message?.content||[]).filter(x=>x.type==='tool_use').map(x=>({key:x.id,label:'Outil · '+x.name,detail:x.input,state:'running',...(Array.isArray(x.input?.todos)?{tasks:x.input.todos}:{})}));
  if(event.type==='user')return (event.message?.content||[]).filter(x=>x.type==='tool_result').map(x=>({key:x.tool_use_id,result:x.content,state:x.is_error?'error':'completed'}));
  return [];
}
export function usageFrom(provider,event){
  if(provider==='codex'&&event.type==='turn.completed'&&event.usage)return event.usage;
  if(provider==='claude'&&event.type==='result'&&event.usage)return {...event.usage,...(event.modelUsage?{models:event.modelUsage}:{})};
  return null;
}
