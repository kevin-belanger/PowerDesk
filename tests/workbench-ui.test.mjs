import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

class Element{
  constructor(tag='',cls='',text=''){this.tag=tag;this.className=cls;this.textContent=text;this.value='';this.children=[];this.listeners={};this.hidden=false;this.disabled=false;this.checked=false;this.dataset={};this.attributes={};}
  get classList(){return {contains:n=>this.className.split(' ').includes(n),add:n=>{if(!this.classList.contains(n))this.className+=(this.className?' ':'')+n;},remove:n=>{this.className=this.className.split(' ').filter(x=>x!==n).join(' ');},toggle:(n,v)=>{(v??!this.classList.contains(n))?this.classList.add(n):this.classList.remove(n);}};}
  append(...items){for(const x of items){if(x instanceof Element){x.remove();x.parent=this;}this.children.push(x);}}
  replaceChildren(...items){for(const x of this.children)if(x instanceof Element)x.parent=null;this.children=[];this.append(...items);}
  remove(){if(this.parent){this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}}
  addEventListener(name,fn){this.listeners[name]=fn;}
  setAttribute(k,v){this.attributes[k]=v;}
  querySelectorAll(selector){
    const matches=x=>selector==='input:checked'?x.tag==='input'&&x.checked:selector.split(',').includes(x.tag);
    const all=[];function scan(n){for(const x of n.children){if(!(x instanceof Element))continue;if(matches(x))all.push(x);scan(x);}}scan(this);return all;
  }
  querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
  click(){return this.listeners.click?.({target:this,preventDefault(){}});}
}
const code=await readFile('app/public/workbench.js','utf8'),html=await readFile('app/public/index.html','utf8');
const tick=()=>new Promise(r=>setImmediate(r));
test('Interface unifiée : création rapide, projet, tâche, lancement, onglets et fenêtre flottante',async()=>{
  const nodes=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
  const $=id=>{assert.ok(nodes.has(id),id);return nodes.get(id);};
  const account={id:'engine1',name:'Codex',provider:'codex',state:'sleeping'},projects=[],tasks=[],runs=[],conversations=[],requests=[];
  const storage=new Map(),chatWindows=new Map(),wins=[],openApps=new Set(),desktop=new Element();
  let ctx,seq=0;
  const projectStats=p=>({...p,conversationCount:conversations.filter(c=>c.projectId===p.id).length,taskCount:tasks.filter(t=>t.projectId===p.id).length,agentCount:runs.filter(r=>r.projectId===p.id).length});
  const json=x=>JSON.parse(JSON.stringify(x)),agentApi=async(path,body)=>{
    requests.push({path,body:body?json(body):undefined});
    if(path==='/accounts')return [account];
    if(path==='/projects')if(body){const p={id:'p'+(++seq),...body,archived:false};projects.push(p);return projectStats(p);}else return projects.map(projectStats);
    if(path==='/tasks')if(body){const t={id:'t'+(++seq),...body,status:body.status||'todo',runs:[],projectName:projects.find(p=>p.id===body.projectId)?.name||'',blocked:false};tasks.push(t);return t;}else return tasks.slice();
    if(path==='/runs')if(body){const t=tasks.find(t=>t.id===body.taskId);const r={id:'r'+(++seq),kind:'agent',name:t.title,taskId:t.id,projectId:t.projectId,accountId:body.accountId,accountName:'Codex',provider:'codex',status:'queued'};runs.push(r);t.status='queued';return r;}else return runs.slice();
    if(path==='/conversations'&&body){const c={id:'c'+(++seq),kind:'conversation',...body,name:body.name||'Nouvelle conversation',accountName:'Codex',provider:'codex',status:'sleeping',updatedAt:Date.now(),messageCount:0};conversations.push(c);return c;}
    return [];
  };
  const chatNode=(tag,cls,text)=>new Element(tag,cls,text),chatButton=(label,fn,cls)=>{const n=new Element('button',cls,label);n.addEventListener('click',fn);return n;};
  const renderChatMarkdown=text=>new Element('div','markdown',text);
  const run=source=>vm.runInContext(source,ctx);
  async function openChat(id){
    let c=chatWindows.get(id);
    if(!c){
      const record=conversations.concat(runs).find(r=>r.id===id),w=new Element('section','window chat-window'),role={detach:new Element('button')};w.id='chat-'+id;w.hidden=true;w.onClose=()=>{chatWindows.delete(id);ctx.workbenchChatClosed(id);};
      c={id,record,w,r:key=>role[key]};chatWindows.set(id,c);wins.push(w);desktop.append(w);
    }
    ctx.openWorkbenchChat(c);return c;
  }
  ctx=vm.createContext({$,document:{createTextNode:t=>t},chatWindows,wins,openApps,desktop,active:null,
    chatNode,chatButton,renderChatMarkdown,agentApi,engineLabel:x=>x,chatStates:{sleeping:'En veille',queued:'En attente',running:'En cours'},
    openChat,openApp:id=>{const c=[...chatWindows.values()].find(c=>c.w.id===id);if(c){openApps.add(id);c.w.hidden=false;}},
    refreshChat(){},chatToast(){},updateDock(){},focusNext(){},setMaxButton(){},setInterval(){},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    loadAgentConversations:async preferred=>{ctx.updateWorkbenchConversations(conversations.slice());if(preferred)await openChat(preferred);},
    renderConnectorGrants:async()=>()=>[],envApi:async()=>[],chatPath:(id,action)=>'/conversations/'+id+(action?'/'+action:''),
    confirm:()=>true,prompt:()=>'',console
  });
  vm.runInContext(code,ctx);await tick();await tick();
  const pane=$('wbPane'),form=()=>pane.querySelector('form'),field=(title)=>form().children.find(x=>x.textContent===title)?.children[0],clickText=(root,text)=>root.children.find(x=>x.textContent===text)?.click(),submit=()=>form().listeners.submit({preventDefault(){}});
  assert.ok(form());assert.equal(field('Moteur IA').value,'engine1');
  await submit();assert.equal(conversations.length,1);assert.equal(requests.find(r=>r.path==='/conversations'&&r.body).body.projectId,null);
  assert.equal(storage.get('powerpilot.engine'),'engine1');assert.equal($('wbChatHost').hidden,false);assert.equal($('wbTabs').children.length,1);
  await $('wbNewProject').click();field('Nom').value='Mon projet';field('Instructions communes').value='Consignes';await submit();assert.equal(projects.length,1);assert.equal($('wbBreadcrumb').textContent,'Mon projet');
  run("wbFormNav('newChat',{projectId:wb.projects[0].id})");field('Nom (facultatif)').value='Projet chat';await submit();
  assert.equal(conversations[1].projectId,projects[0].id);assert.equal($('wbTabs').children.length,2);
  const second=chatWindows.get(conversations[1].id);ctx.second=second;
  run('toggleWorkbenchDetach(second)');assert.equal(second.detached,true);assert.equal(openApps.has(second.w.id),true);assert.equal($('wbTabs').children.length,1);
  run('toggleWorkbenchDetach(second)');assert.equal(second.detached,false);assert.equal(openApps.has(second.w.id),false);assert.equal($('wbTabs').children.length,2);
  run("wbFormNav('taskForm',{projectId:wb.projects[0].id,sourceConversationId:wb.conversations[1].id})");
  field('Titre').value='Développer';field('Objectif / description').value='Créer un module';await submit();
  assert.equal(tasks[0].title,'Développer');assert.equal(tasks[0].sourceConversationId,conversations[1].id);
  run("wbFormNav('runForm',{taskId:wb.tasks[0].id})");await tick();
  assert.equal(field('Moteur IA').value,'engine1');await submit();
  assert.equal(runs.length,1);assert.equal(requests.find(r=>r.path==='/runs'&&r.body).body.inheritFrom,conversations[1].id);assert.equal($('wbTabs').children.length,3);
  await $('wbAllRuns').click();assert.match(pane.children[0].children[0].textContent,/Agents autonomes/);
  assert.ok(pane.children.some(row=>row.classList.contains('wb-row')));
  await $('wbContextToggle').click();assert.equal($('workbench').classList.contains('wb-context-hidden'),true);
});
