import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
class Element {
  constructor(tag,cls,text=''){this.tag=tag;this.className=cls;this.textContent=text;this.children=[];this.value='';this.type='';this.checked=false;}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
  setAttribute(k,v){this[k]=v;}
}
test('Éditeur de ressources : choix hérités, exclusions et accès directs sans aplatir le projet',async()=>{
  const ctx=vm.createContext({el:(...args)=>new Element(...args),connectorKinds:{git:'Git'},agentApi:async()=>({}),commandButton:()=>new Element('button')});
  vm.runInContext(await readFile('app/public/resources.js','utf8'),ctx);
  const rows=[{id:'env1',name:'Ubuntu',kind:'docker',memory:1024,cpus:1,state:'running',projects:[{name:'Projet'}],conversations:[{name:'Conversation',status:'running',inUse:true}],description:'Développement'},{id:'env2',name:'Debian',kind:'docker',state:'exited'}];
  const root=new Element('div');
  const record={environmentIds:[],projectResources:{environmentIds:['env1'],connectorGrants:[{id:'git',mode:'write'}]},connectorGrants:[]};
  const read=ctx.renderResourceChoices(root,rows,record,'environment');
  const fields=Object.fromEntries(root.children.map(x=>[x.children[0].children[1]['aria-label'],x.children[0].children[1]]));
  assert.equal(fields.Ubuntu.value,'inherit');assert.equal(fields.Debian.checked,false);
  assert.deepEqual(JSON.parse(JSON.stringify(read())),{environmentIds:[],excludedEnvironmentIds:[]});
  fields.Ubuntu.value='';fields.Debian.checked=true;
  assert.deepEqual(JSON.parse(JSON.stringify(read())),{environmentIds:['env2'],excludedEnvironmentIds:['env1']});
  const connectorRead=ctx.renderResourceChoices(root,[{id:'git',name:'Git',kind:'git'}],record,'connector');
  const selector=root.children[0].children[0].children[1];assert.equal(selector.value,'inherit');selector.value='read';
  assert.deepEqual(JSON.parse(JSON.stringify(connectorRead())),{connectorGrants:[{id:'git',mode:'read'}],excludedConnectorIds:[]});
  selector.value='';assert.deepEqual(JSON.parse(JSON.stringify(connectorRead())),{connectorGrants:[],excludedConnectorIds:['git']});
  const projectRead=ctx.renderResourceChoices(root,rows,{environmentIds:['env1']},'environment',{project:true});
  assert.deepEqual(JSON.parse(JSON.stringify(projectRead())),{environmentIds:['env1']});
});

test('Connecteur global : hérité dynamiquement, exclusion et accès direct explicite',async()=>{
  const ctx=vm.createContext({el:(...args)=>new Element(...args),connectorKinds:{github:'GitHub'},agentApi:async()=>({}),commandButton:()=>new Element('button')});
  vm.runInContext(await readFile('app/public/resources.js','utf8'),ctx);
  const root=new Element('div'),rows=[{id:'github',name:'GitHub',kind:'github',global:true}];
  const read=ctx.renderResourceChoices(root,rows,{connectorGrants:[]},'connector');
  const select=root.children[0].children[0].children[1];assert.equal(select.value,'inherit');
  assert.deepEqual(JSON.parse(JSON.stringify(read())),{connectorGrants:[],excludedConnectorIds:[]});
  select.value='';assert.deepEqual(JSON.parse(JSON.stringify(read())),{connectorGrants:[],excludedConnectorIds:['github']});
});
