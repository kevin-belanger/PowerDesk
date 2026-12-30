import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('gestion des sessions de terminal et des raccourcis clavier',async()=>{
  class Element {
    children=[];hidden=false;listeners=new Map();
    addEventListener(name,fn){this.listeners.set(name,fn);}
    append(...items){for(const item of items){item.parent=this;this.children.push(item);}}
    replaceChildren(...items){this.children=[];this.append(...items);}
    setAttribute(){}
    querySelector(){return null;}
    querySelectorAll(){return [];}
    remove(){this.parent.children=this.parent.children.filter(child=>child!==this);}
  }
  class Socket {
    static OPEN=1;static sockets=[];
    readyState=1;listeners=new Map();sent=[];closed=false;
    constructor(url){this.url=url;Socket.sockets.push(this);}
    addEventListener(name,fn){this.listeners.set(name,fn);}
    send(raw){this.sent.push(JSON.parse(raw));}
    close(){this.closed=true;this.readyState=3;this.listeners.get('close')?.();}
    message(data){this.listeners.get('message')?.({data});}
  }
  class Terminal {
    rows=24;cols=80;selection='';output=[];disposed=false;
    loadAddon(){}open(){}focus(){}dispose(){this.disposed=true;}
    attachCustomKeyEventHandler(fn){this.keys=fn;}
    onData(fn){this.data=fn;}
    write(data){this.output.push(data);}
    writeln(data){this.output.push(data);}
    hasSelection(){return !!this.selection;}
    getSelection(){return this.selection;}
    clearSelection(){this.selection='';}
  }
  const elements=new Map(),$=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  let copied='';
  const ctx=vm.createContext({
    $,document:{createElement:()=>new Element(),execCommand(){}},
    prompt:()=> 'Ubuntu renommé',
    fetch:async(path,options)=>({ok:true,json:async()=>path.endsWith('/rename')?{id:'env-a',name:'Ubuntu renommé'}:[]}),
    window:{addEventListener(){}},location:{host:'localhost',protocol:'http:'},active:'terminal',
    openApp(){},requestAnimationFrame:fn=>fn(),Terminal,WebSocket:Socket,
    ResizeObserver:class{observe(){}},FitAddon:{FitAddon:class{fit(){}}},
    navigator:{clipboard:{writeText:async text=>{copied=text;}}},Uint8Array
  });
  vm.runInContext(await readFile('app/public/environments.js','utf8'),ctx);
  const run=code=>vm.runInContext(code,ctx);
  run("openTerminal({id:'env-a',name:'Ubuntu'});openTerminal({id:'env-a',name:'Ubuntu'});");
  assert.equal(run('sessions.size'),2);
  assert.equal(Socket.sockets[0].closed,false);
  assert.equal(run('currentSession().id'),'terminal-session-2');
  await run("renameEnvironment({id:'env-a',name:'Ubuntu'})");
  assert.equal(run('currentSession().item.name'),'Ubuntu renommé');
  assert.equal(run("sessions.get('terminal-session-1').item.name"),'Ubuntu renommé');
  assert.equal(Socket.sockets[0].closed,false);
  assert.equal(Socket.sockets[1].closed,false);
  run("sessions.get('terminal-session-1').term.data('first');currentSession().term.data('second')");
  assert.equal(Socket.sockets[0].sent.filter(s=>s.type==='input')[0].data,'first');
  assert.equal(Socket.sockets[1].sent.filter(s=>s.type==='input')[0].data,'second');
  const term=run('currentSession().term');
  const key=(k,options={})=>({key:k,ctrlKey:true,metaKey:false,altKey:false,shiftKey:false,type:'keydown',preventDefault(){},...options});
  assert.equal(term.keys(key('v')),false);
  assert.equal(term.keys(key('V',{shiftKey:true})),false);
  assert.equal(term.keys(key('c')),true);
  assert.equal(term.keys(key('v',{altKey:true})),true);
  term.selection='texte';
  assert.equal(term.keys(key('c')),false);
  assert.equal(term.keys(key('C',{shiftKey:true})),false);
  assert.equal(copied,'texte');
  term.selection='sélection Entrée';
  assert.equal(term.keys(key('Enter',{ctrlKey:false})),false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(copied,'sélection Entrée');assert.equal(term.selection,'');
  assert.equal(term.keys(key('Enter',{ctrlKey:false,type:'keyup'})),false);
  assert.equal(term.keys(key('Enter',{ctrlKey:false})),true);
  run("activateSession('terminal-session-1')");
  assert.equal(run('currentSession().id'),'terminal-session-1');
  assert.equal(run("sessions.get('terminal-session-2').pane.hidden"),true);
  run("closeSession('terminal-session-2')");
  assert.equal(term.disposed,true);
  assert.equal(Socket.sockets[1].closed,true);
  assert.equal(Socket.sockets[0].closed,false);
  run("openTerminal({id:'env-b',name:'Debian'});closeTerminal()");
  assert.equal(run('sessions.size'),0);
  assert.equal(Socket.sockets.every(socket=>socket.closed),true);
});
