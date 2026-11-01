import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../config.mjs';
import { notification } from './contract.mjs';
import { atomicWrite, hash } from '../util.mjs';
/** Callable from the existing Windows producers. Never throws into the business delivery path. */
export async function notifyWorkbench(input,{configFile,send=fetch,warn=console.warn}={}) {
  let n, file;
  try {
    n=notification(input);
    const config=loadConfig(configFile),dir=join(config.dataDir,'events','pending');
    if(!existsSync(config.dbPath)||existsSync(config.lockPath)&&JSON.parse(readFileSync(config.lockPath,'utf8')).purpose==='relocate') throw Object.assign(new Error(),{code:'WORKBENCH_RELOCATING'});
    mkdirSync(dir,{recursive:true,mode:0o700});
    file=join(dir,hash(n)+'.json');
    if (!existsSync(file)) atomicWrite(file,JSON.stringify(n)+'\n');
    const token=readFileSync(config.tokenPath,'utf8').trim();
    const response=await send(config.baseUrl+'/api/v1/live/notify',{method:'POST',redirect:'error',signal:AbortSignal.timeout(2500),
      headers:{'Content-Type':'application/json','X-Workbench-Token':token},body:JSON.stringify(n)});
    if(!response.ok) throw Object.assign(new Error(),{code:'NOTIFY_HTTP_'+response.status});
    const result=await response.json();
    if(result.ok!==true)throw Object.assign(new Error(),{code:'NOTIFY_REJECTED'});
    // The same durable hint is consumed by the server. Never delete another/newer event by record ID.
    if(existsSync(file))unlinkSync(file);
    return {ok:true,queued:false,source:n.source,stableId:n.stableId};
  } catch(e) {
    const code=/^[A-Z0-9_]+$/.test(e.code||'')?e.code:'WORKBENCH_NOTIFY_UNAVAILABLE';
    const queued=!!file&&existsSync(file);
    warn(`[workbench-notify] ${code}; original delivery unchanged; ${queued?'durable locator retained':'producer receipt/source reconciliation required'}`);
    return {ok:false,queued,code,source:n?.source,stableId:n?.stableId};
  }
}
