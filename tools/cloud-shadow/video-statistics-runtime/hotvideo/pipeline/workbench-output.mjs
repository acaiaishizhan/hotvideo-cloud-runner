/** Optional downstream output. A workbench outage must never reclassify a Feishu success. */
import fs from 'node:fs';
import path from 'node:path';
import { notifyWorkbench } from '../../tools/content-workbench/src/server/live/notifier.mjs';
const videosRoot=path.resolve(import.meta.dirname,'..','videos');
const active=new Set(['douyin-hotspot','youtube-ai']);
export function publishedLocator(file,meta,{root=videosRoot}={}) {
  const rel=path.relative(root,path.resolve(file)),parts=rel.split(path.sep);
  if(parts.length!==3||!active.has(parts[0])||!/^[-\w]{1,128}$/.test(parts[1])||parts[2]!=='meta.json'||
     meta?.status!=='published'||meta.analysis?.relevant===false ||
     parts[0]==='douyin-hotspot'&&(meta.scraped?.categoryProfile??meta.categoryProfile)&&
     (meta.scraped?.categoryProfile??meta.categoryProfile)!=='tech-kepu')return null;
  return {source:parts[0],stableId:parts[1],observedAt:fs.statSync(file).mtimeMs};
}
export function publishedFileCommitted(file,meta) {
  try {const event=publishedLocator(file,meta);if(event)void notifyWorkbench(event);}
  catch {console.warn('[workbench-notify] publication locator unavailable; original published state retained; source reconciliation required');}
}
export async function interactionCommitted(source,id,capturedAt,options) {
  return notifyWorkbench({source,stableId:String(id),observedAt:Date.parse(capturedAt)},options);
}
