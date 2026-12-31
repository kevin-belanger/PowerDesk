import {requireDocker} from './infrastructure/host.mjs';
// One optional, isolated SearXNG container per managed provider. A private dynamic localhost port.
import {resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
const image='searxng/searxng:latest',label='io.powerpilot.service';
const name=id=>'powerpilot-searxng-'+id;
export function createServiceRuntime(docker,hostDir,{fetcher=fetch}={}){
  async function owned(id){
    const container=docker.getContainer(name(id));
    try{const info=await container.inspect();if(info.Config.Labels?.[label]!==id)throw Error('Conteneur SearXNG incompatible.');return {container,info};}
    catch(e){if(e.statusCode===404)return null;throw e;}
  }
  async function ensure(id,signal){
    requireDocker(docker);
    let current=await owned(id);
    if(!current){
      try{await docker.getImage(image).inspect();}catch(e){
        if(e.statusCode!==404)throw e;
        const stream=await docker.pull(image);
        await new Promise((ok,no)=>docker.modem.followProgress(stream,(err,events)=>err||events?.some(e=>e.error)?no(err||Error('Téléchargement SearXNG échoué.')):ok()));
      }
      signal?.throwIfAborted();
      const container=await docker.createContainer({name:name(id),Image:image,Labels:{[label]:id},ExposedPorts:{'8080/tcp':{}},
        Env:['SEARXNG_SETTINGS_PATH=/powerpilot/settings.yml','SEARXNG_SECRET='+randomBytes(32).toString('hex')],
        HostConfig:{NetworkMode:'bridge',PortBindings:{'8080/tcp':[{HostIp:'127.0.0.1',HostPort:''}]},RestartPolicy:{Name:'unless-stopped'},Memory:512*1024*1024,NanoCpus:1000000000,
          Mounts:[{Type:'bind',Source:resolve(hostDir,'runtime/searxng-settings.yml'),Target:'/powerpilot/settings.yml',ReadOnly:true}]}});
      current={container,info:{State:{Running:false}}};
    }
    if(!current.info.State.Running)await current.container.start();
    const info=await current.container.inspect();
    const port=info.NetworkSettings?.Ports?.['8080/tcp']?.[0]?.HostPort;
    if(!port)throw Error('Port local de SearXNG indisponible.');
    const url='http://127.0.0.1:'+port;
    for(let i=0;i<45;i++){
      signal?.throwIfAborted();
      try{const r=await fetcher(url+'/healthz',{signal:AbortSignal.timeout(1500)});await r.body?.cancel();if(r.ok)return url;}catch{}
      await delay(1000,undefined,{signal});
    }
    throw Error('SearXNG ne répond pas encore. Réessaie ou consulte les journaux Docker.');
  }
  async function remove(id){if(!docker)return;const current=await owned(id);if(current)await current.container.remove({force:true,v:true});}
  return {ensure,remove};
}
