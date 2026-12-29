const fail=(status,message)=>Object.assign(new Error(message),{status});
const path='export PATH="$HOME/.local/bin:$PATH"; ';
const statusCommand=path+'if ! command -v claude >/dev/null 2>&1; then printf \'{"installed":false}\\n\'; else claude auth status || [ "$?" = 1 ]; fi';
const testCommand=path+'if [ -n "$ANTHROPIC_API_KEY" ] || [ -n "$ANTHROPIC_AUTH_TOKEN" ] || [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] || [ "$CLAUDE_CODE_USE_BEDROCK" = 1 ] || [ "$CLAUDE_CODE_USE_VERTEX" = 1 ] || [ "$CLAUDE_CODE_USE_FOUNDRY" = 1 ]; then exit 42; fi; claude --safe-mode -p "Réponds uniquement : POWERPILOT_OK" --tools "" --strict-mcp-config --mcp-config \'{"mcpServers":{}}\' --no-session-persistence --output-format json';
function parse(raw){try{return JSON.parse(raw);}catch{throw fail(502,'Réponse Claude Code illisible. Vérifie depuis son terminal.');}}
function str(value){return typeof value==='string'?value.slice(0,200):'';}
export function createClaudeAccounts(environments,ssh){
  function command(id,script,timeout){
    if(/^ssh-[a-f0-9]{32}$/.test(id))return ssh.command(id,script,'',{timeout});
    if(/^[a-f0-9]{64}$/.test(id))return environments.command(id,script,{timeout});
    throw fail(404,'Environnement introuvable');
  }
  async function status(id){
    const value=parse(await command(id,statusCommand,30000));
    return {installed:value.installed!==false,connected:value.loggedIn===true,method:str(value.authMethod),email:str(value.email),subscription:str(value.subscriptionType)};
  }
  return {
    status,
    async test(id){
      const account=await status(id);
      if(!account.installed||!account.connected||account.method!=='claude.ai')throw fail(409,'Connecte Claude Code à ton abonnement Claude avant le test.');
      let raw;
      try{raw=await command(id,testCommand,120000);}catch{throw fail(422,'Test Claude interrompu ou configuration API externe détectée. Vérifie Claude Code dans le terminal.');}
      const result=parse(raw);
      if(result.is_error||typeof result.result!=='string')throw fail(502,'Claude Code n’a pas terminé le test. Vérifie ton quota dans le terminal.');
      return {text:result.result.slice(0,8000)};
    },
    async logout(id){await command(id,path+'claude auth logout',30000);return {ok:true};}
  };
}
