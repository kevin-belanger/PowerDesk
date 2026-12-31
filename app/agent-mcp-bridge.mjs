// Pont MCP stdio installé en lecture seule dans les conteneurs de comptes.
import {createInterface} from 'node:readline';
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
for await(const line of lines){
  let message;
  try{
    message=JSON.parse(line);
    const response=await fetch(process.env.POWERPILOT_MCP_URL||'http://powerpilot:8080/internal/agent-mcp',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.POWERPILOT_MCP_TOKEN},body:line,signal:AbortSignal.timeout(600000)
    });
    if(!response.ok)throw Error('MCP indisponible ('+response.status+')');
    if(response.status!==204)process.stdout.write(JSON.stringify(await response.json())+'\n');
  }catch(e){
    if(message?.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,error:{code:-32000,message:e.message}})+'\n');
  }
}
