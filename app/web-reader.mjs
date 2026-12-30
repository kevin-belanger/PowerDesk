// Public HTML/text fetch. Pin the validated DNS result for every redirect, so a
// public URL cannot turn into a request to the host, Docker or a metadata service.
import {lookup} from 'node:dns/promises';
import {BlockList,isIP} from 'node:net';
import http from 'node:http';
import https from 'node:https';

const fail=(status,message)=>Object.assign(Error(message),{status});
const blocked=new BlockList();
for(const [address,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['192.88.99.0',24],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])blocked.addSubnet(address,bits,'ipv4');
const global6=new BlockList();global6.addSubnet('2000::',3,'ipv6');
for(const [address,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])blocked.addSubnet(address,bits,'ipv6');
export function publicAddress(address){
  const family=isIP(address);
  return family===4?!blocked.check(address,'ipv4'):family===6&&global6.check(address,'ipv6')&&!blocked.check(address,'ipv6');
}
function urlFor(raw){
  let url;try{url=new URL(raw);}catch{throw fail(400,'URL web invalide.');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.port)throw fail(400,'Utilise une URL publique HTTP(S), sans identifiants ni port personnalisé.');
  url.hash='';return url;
}
const entities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
function decode(value){return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,(all,code)=>{
  if(code[0]!=='#')return entities[code.toLowerCase()]??all;
  const n=code[1].toLowerCase()==='x'?parseInt(code.slice(2),16):Number(code.slice(1));
  return n>0&&n<=0x10ffff?String.fromCodePoint(n):all;
});}
export function htmlText(html){
  const title=decode((html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]||'').replace(/<[^>]*>/g,'')).trim().slice(0,300);
  const body=html.replace(/<!--[\s\S]*?-->/g,'').replace(/<(script|style|noscript|svg|head|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ').replace(/<\/?(?:p|div|li|h[1-6]|br|tr|section|article|main|blockquote)\b[^>]*>/gi,'\n').replace(/<[^>]*>/g,' ');
  return {title,text:decode(body).replace(/[^\S\n]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim()};
}
async function request(url,{signal,resolve=lookup}){
  const hostname=url.hostname.replace(/^\[|\]$/g,'');
  const addresses=isIP(hostname)?[{address:hostname,family:isIP(hostname)}]:await resolve(hostname,{all:true});
  if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw fail(403,'La lecture Web est limitée aux adresses publiques.');
  signal.throwIfAborted();
  const chosen=addresses.find(a=>a.family===4)||addresses[0];
  return new Promise((ok,no)=>{
    const req=(url.protocol==='https:'?https:http).get(url,{
      agent:false,signal,lookup:(_host,options,cb)=>options.all?cb(null,[chosen]):cb(null,chosen.address,chosen.family),
      headers:{'User-Agent':'PowerPilot-AI/1.0','Accept':'text/html, text/plain, application/xhtml+xml','Accept-Encoding':'identity'}
    },res=>{
      const status=res.statusCode,redirect=res.headers.location;
      if([301,302,303,307,308].includes(status)&&redirect){res.destroy();return ok({redirect});}
      if(status<200||status>=300){res.destroy();return no(fail(502,'Page Web : HTTP '+status));}
      const type=String(res.headers['content-type']||'').split(';')[0].toLowerCase();
      if(!['text/html','text/plain','application/xhtml+xml'].includes(type)){res.destroy();return no(fail(415,'Seules les pages HTML et texte sont prises en charge.'));}
      const chunks=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>1024*1024){res.destroy();no(fail(413,'Page supérieure à 1 Mio.'));}else chunks.push(chunk);});
      res.on('error',no);res.on('aborted',()=>no(fail(502,'Lecture Web interrompue.')));
      res.on('end',()=>ok({type,body:Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error',no);
  });
}
export async function readPublicPage(raw,{signal,resolve=lookup,requester=request}={}){
  signal=AbortSignal.any([AbortSignal.timeout(20000),...(signal?[signal]:[])]);
  let url=urlFor(raw);
  for(let i=0;i<5;i++){
    const response=await requester(url,{signal,resolve});
    if(response.redirect){url=urlFor(new URL(response.redirect,url).href);continue;}
    const result=response.type==='text/plain'?{title:'',text:response.body}:htmlText(response.body);
    return {url:url.href,title:result.title,text:result.text.slice(0,40000),truncated:result.text.length>40000,retrievedAt:new Date().toISOString()};
  }
  throw fail(502,'Trop de redirections.');
}
