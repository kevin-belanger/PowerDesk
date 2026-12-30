// HTTP MCP client: standard Streamable HTTP, plus the stateless Google protocol.
// No remote headers, tool results or credentials are written to the activity log.
const fail=(status,message)=>Object.assign(Error(message),{status});
const maxResponse=2*1024*1024;
// Keep diagnostics useful without displaying arbitrary remote messages or credentials.
async function errorDetails(response){
  const reader=response.body?.getReader();if(!reader)return '';
  try{
    const decoder=new TextDecoder();let body='',size=0;
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>16384)return '';body+=decoder.decode(value,{stream:true});}
    body+=decoder.decode();
    const error=JSON.parse(body)?.error,details=new Set();
    if(Number.isSafeInteger(error?.code))details.add('code '+error.code);
    const add=value=>{if(typeof value==='string'&&/^[A-Z][A-Z0-9_]{1,79}$/.test(value))details.add(value);};
    add(error?.status);add(error?.data?.reason);
    for(const item of Array.isArray(error?.details)?error.details.slice(0,5):[])add(item?.reason);
    return [...details].join(' · ');
  }catch{return '';}finally{await reader.cancel().catch(()=>{});}
}
export async function responseJSON(response,id,method='',responseLimit=maxResponse){
  if(response.status===202||response.status===204){if(id!==undefined)throw fail(502,'Le serveur MCP n’a pas renvoyé de résultat.');return null;}
  if(!response.ok){
    const details=await errorDetails(response);
    throw fail(response.status===401?422:502,'Serveur MCP : HTTP '+response.status+[method,details].filter(Boolean).map(x=>' · '+x).join('')+(response.status===401?' (vérifie les identifiants du connecteur).':''));
  }
  const sse=(response.headers.get('content-type')||'').includes('text/event-stream');
  const reader=response.body?.getReader();
  if(!reader)throw fail(502,'Réponse MCP vide.');
  const decoder=new TextDecoder();let size=0,buffer='';
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(value){size+=value.byteLength;if(size>responseLimit)throw fail(413,'Résultat MCP trop volumineux. Affine la recherche.');buffer+=decoder.decode(value,{stream:!done});}
      if(done)buffer+=decoder.decode();
      if(sse){
        let sep;
        while((sep=/\r?\n\r?\n/.exec(buffer))){
          const event=buffer.slice(0,sep.index);buffer=buffer.slice(sep.index+sep[0].length);
          const data=event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
          if(data){const parsed=JSON.parse(data);if(parsed.id===id&&('result'in parsed||'error'in parsed))return parsed;}
        }
      }
      if(done)break;
    }
    if(!sse)return JSON.parse(buffer);
    throw fail(502,'Flux MCP terminé sans résultat.');
  }finally{await reader.cancel().catch(()=>{});}
}
export function createMcpClient({url,bearer='',google=false,fetcher=fetch,version='0.15.1',signal,responseLimit=maxResponse,toolTimeoutMs=45000}){
  let session='',protocol='2025-03-26',sequence=0,initialized=false;
  const googleProtocol='2026-07-28';
  const meta={'io.modelcontextprotocol/protocolVersion':googleProtocol,'io.modelcontextprotocol/clientInfo':{name:'PowerPilot AI',version},'io.modelcontextprotocol/clientCapabilities':{elicitation:{form:{}}}};
  const headers=(method,params)=>({'Content-Type':'application/json','Accept':'application/json, text/event-stream',...(bearer?{Authorization:'Bearer '+bearer}:{}),...(session?{'Mcp-Session-Id':session}:{}),...(google?{'MCP-Protocol-Version':googleProtocol,'Mcp-Method':method,...(method==='tools/call'?{'Mcp-Name':params.name}:{})}:initialized?{'MCP-Protocol-Version':protocol}:{})});
  const deadline=method=>{const ms=method==='tools/call'?toolTimeoutMs:45000;return signal?AbortSignal.any([signal,AbortSignal.timeout(ms)]):AbortSignal.timeout(ms);};
  async function rpc(method,params={},notification=false){
    const id=notification?undefined:++sequence;
    const response=await fetcher(url,{method:'POST',redirect:'error',headers:headers(method,params),body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id}),method,params:google?{...params,_meta:meta}:params}),signal:deadline(method)});
    if(!google&&response.headers.get('mcp-session-id'))session=response.headers.get('mcp-session-id');
    if(notification&&response.ok){await response.body?.cancel();return null;}
    const message=await responseJSON(response,id,method,responseLimit);
    if(!message||message.id!==id||message.jsonrpc!=='2.0')throw fail(502,'Réponse JSON-RPC MCP invalide.');
    if(message.error)throw fail(502,'Erreur MCP distante ('+String(message.error.code||'inconnue')+'). '+String(message.error.message||'').slice(0,400));
    if(!Object.hasOwn(message,'result'))throw fail(502,'Résultat MCP absent.');
    return message.result;
  }
  async function init(){
    if(initialized)return;
    if(google){await rpc('server/discover');initialized=true;return;}
    const response=await rpc('initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'PowerPilot AI',version}});
    if(typeof response.protocolVersion==='string')protocol=response.protocolVersion;
    initialized=true;await rpc('notifications/initialized',{},true);
  }
  async function list(){
    await init();const tools=[];let cursor,pages=0;
    do{
      const response=await rpc('tools/list',cursor?{cursor}:{});
      if(!Array.isArray(response.tools))throw fail(502,'Catalogue MCP invalide.');
      for(const t of response.tools){
        if(typeof t.name!=='string'||t.name.length>160||!t.inputSchema||typeof t.inputSchema!=='object')continue;
        tools.push({name:t.name,description:String(t.description||'').slice(0,1000),inputSchema:t.inputSchema,readOnly:t.annotations?.readOnlyHint===true,destructive:t.annotations?.destructiveHint===true});
        if(tools.length>=300)return tools;
      }
      const next=response.nextCursor;if(next===cursor)break;cursor=typeof next==='string'&&next?next:null;
    }while(cursor&&++pages<20);
    return tools;
  }
  async function call(name,args,approve){
    await init();let request={name,arguments:args},result=await rpc('tools/call',request);
    for(let i=0;result?.resultType==='input_required'||result?.resultType==='inputRequired'||result?.inputRequests;i++){
      if(!google||i>=5||!approve)throw fail(409,'Le serveur demande une interaction non prise en charge.');
      const entries=Object.entries(result.inputRequests||{});
      if(!entries.length||typeof result.requestState!=='string')throw fail(502,'Demande d’approbation Google invalide.');
      const inputResponses={};
      for(const [key,entry] of entries){
        const p=entry.params;
        if(entry.method!=='elicitation/create'||p?.mode!=='form'||!p.requestedSchema)throw fail(409,'Interaction Google non prise en charge.');
        inputResponses[key]=await approve({message:String(p.message||'Google demande ton autorisation.'),schema:p.requestedSchema});
      }
      // Preserve original tool arguments and server binding, never synthesize approval.
      request={name,arguments:args,requestState:result.requestState,inputResponses};
      result=await rpc('tools/call',request);
    }
    return result;
  }
  async function close(){if(!google&&session)await fetcher(url,{method:'DELETE',headers:headers(),redirect:'error',signal:AbortSignal.timeout(3000)}).then(r=>r.body?.cancel()).catch(()=>{});}
  return {list,call,close};
}
