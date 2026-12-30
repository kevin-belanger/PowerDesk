// Render Markdown using DOM nodes, not executable HTML.
function chatNode(tag,cls,text){const node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined)node.textContent=text;return node;}
function chatButton(label,fn,cls='chat-button'){const b=chatNode('button',cls,label);b.type='button';b.addEventListener('click',fn);return b;}
async function chatCopy(value){if(navigator.clipboard?.writeText)try{await navigator.clipboard.writeText(value);return;}catch{}const field=chatNode('textarea');field.value=value;field.style.position='fixed';field.style.opacity='0';document.body.append(field);field.select();try{if(!document.execCommand('copy'))throw Error('Copie indisponible.');}finally{field.remove();}}
function chatCode(value,language){
  const block=chatNode('div','chat-code'),header=chatNode('div','chat-code-header'),pre=chatNode('pre'),code=chatNode('code');
  header.append(chatNode('span','',language||'Code'),chatButton('Copier',async()=>{try{await chatCopy(value);}catch(e){alert(e.message);}}));
  // Lightweight lexical colouring for common languages; literal text is always preserved.
  const pattern=/(\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|var|function|return|if|else|for|while|class|new|import|export|async|await|def|from|print|true|false|null|None|SELECT|FROM|WHERE|sudo|echo|cd)\b|\b\d+(?:\.\d+)?\b)/g;
  let last=0;for(const m of value.matchAll(pattern)){code.append(document.createTextNode(value.slice(last,m.index)));const t=m[0];code.append(chatNode('span',t.startsWith('//')||t.startsWith('#')?'syntax-comment':/^["']/.test(t)?'syntax-string':/^\d/.test(t)?'syntax-number':'syntax-keyword',t));last=m.index+t.length;}code.append(document.createTextNode(value.slice(last)));pre.append(code);block.append(header,pre);return block;
}
function chatSafeUrl(value){try{const url=new URL(value);return ['http:','https:','mailto:'].includes(url.protocol)?url.href:null;}catch{return null;}}
function chatImage(token,conversationId){
  const wrap=chatNode('span','chat-image'),label=token.text||'Image',href=chatSafeUrl(token.href||'');
  if(href){const a=chatNode('a','',label+' ↗');a.href=href;a.target='_blank';a.rel='noopener noreferrer';wrap.append(a);return wrap;}
  const path=String(token.href||'').replace(/^\.\//,'');
  const ext=path.split('.').at(-1).toLowerCase();
  if(!conversationId||path.startsWith('/')||path.split('/').some(s=>!s||s==='..'||s==='.')||!['png','jpg','jpeg','gif','webp'].includes(ext)){wrap.textContent=label;return wrap;}
  const button=chatButton('Afficher : '+label,async()=>{
    try{
      const result=await fetch('/api/agents/conversations/'+conversationId+'/download?path='+encodeURIComponent(path));if(!result.ok)throw Error('Image indisponible');
      const type=ext==='jpg'?'jpeg':ext,blob=new Blob([await result.arrayBuffer()],{type:'image/'+type}),url=URL.createObjectURL(blob),image=chatNode('img','chat-file-preview');
      image.alt=label;image.onload=image.onerror=()=>URL.revokeObjectURL(url);image.src=url;wrap.replaceChildren(image);
    }catch(e){wrap.append(chatNode('span','small-copy',e.message));}
  });wrap.append(button);return wrap;
}
function renderMarkdownTokens(parent,tokens,conversationId){
  const child=(tag,token)=>{const n=chatNode(tag);renderMarkdownTokens(n,token.tokens||[{type:'text',text:token.text||''}],conversationId);return n;};
  for(const token of tokens||[]){
    switch(token.type){
      case 'space':break;
      case 'heading':parent.append(child('h'+Math.min(6,token.depth+1),token));break;
      case 'paragraph':parent.append(child('p',token));break;
      case 'text':if(token.tokens)renderMarkdownTokens(parent,token.tokens,conversationId);else parent.append(document.createTextNode(token.text||''));break;
      case 'escape':case 'html':parent.append(document.createTextNode(token.text||token.raw||''));break;
      case 'strong':parent.append(child('strong',token));break;
      case 'em':parent.append(child('em',token));break;
      case 'del':parent.append(child('del',token));break;
      case 'codespan':parent.append(chatNode('code','',token.text));break;
      case 'code':parent.append(chatCode(token.text||'',token.lang||''));break;
      case 'hr':parent.append(chatNode('hr'));break;
      case 'br':parent.append(chatNode('br'));break;
      case 'blockquote':parent.append(child('blockquote',token));break;
      case 'link':{const a=child('a',token),href=chatSafeUrl(token.href);if(href){a.href=href;a.target='_blank';a.rel='noopener noreferrer';parent.append(a);}else parent.append(child('span',token));break;}
      case 'image':parent.append(chatImage(token,conversationId));break;
      case 'list':{
        const list=chatNode(token.ordered?'ol':'ul');if(token.ordered&&Number.isInteger(token.start))list.start=token.start;
        for(const item of token.items){const li=chatNode('li');if(item.task){const check=chatNode('input');check.type='checkbox';check.checked=!!item.checked;check.disabled=true;li.append(check);}renderMarkdownTokens(li,item.tokens,conversationId);list.append(li);}parent.append(list);break;
      }
      case 'table':{
        const wrap=chatNode('div','chat-table-wrap'),table=chatNode('table'),thead=chatNode('thead'),tr=chatNode('tr'),tbody=chatNode('tbody');
        for(const cell of token.header)tr.append(child('th',cell));thead.append(tr);table.append(thead);
        for(const cells of token.rows){const row=chatNode('tr');for(const cell of cells)row.append(child('td',cell));tbody.append(row);}table.append(tbody);wrap.append(table);parent.append(wrap);break;
      }
      default:parent.append(document.createTextNode(token.text||token.raw||''));
    }
  }
}
function renderChatMarkdown(text,conversationId){
  const body=chatNode('div','chat-markdown');
  try{renderMarkdownTokens(body,globalThis.marked.lexer(String(text||''),{gfm:true,breaks:true}),conversationId);}
  catch{body.replaceChildren(chatNode('p','',String(text||'')));}
  return body;
}
