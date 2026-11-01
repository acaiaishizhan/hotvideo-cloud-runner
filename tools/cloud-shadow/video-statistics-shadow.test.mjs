import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installGuards, runShadow } from './video-statistics-shadow.mjs';
import { readScheduledWindow } from './video-statistics-scheduled.mjs';

const clock = '2026-11-02T01:00:00.000Z';
const fields = ['标题','视频链接','发布时间','平台','创建时间','最近上榜时间','点赞数','评论数','播放量（真实）'];
function sample() { return { schemaVersion: 1, capturedAt: clock, days: 7, pages: {
  'youtube-ai': { ok:true, data: { fields, record_id_list:['shadow-youtube-1'], has_more:false,
    data:[['public sample','https://www.youtube.com/watch?v=sampleYT','2026-11-01T00:00:00Z','YouTube',clock,null,22,33,44]] } },
  'bilibili-ai': { ok:true, data: { fields, record_id_list:['shadow-bilibili-1'], has_more:false,
    data:[['public sample','https://www.bilibili.com/video/BVsample','2026-11-01T00:00:00Z','B站',clock,null,22,33,44]] } },
} }; }
function responses({ empty = false, denied = false } = {}) {
  return [
    { request:{method:'GET',url:'https://www.googleapis.com/youtube/v3/videos?part=snippet%2Cstatistics&id=sampleYT'},status:denied?403:200,
      body: JSON.stringify(denied?{error:{message:'quota denied'}}:{items:[{id:'sampleYT',snippet:{publishedAt:'2026-11-01T00:00:00Z'},statistics:empty?{}:{viewCount:'0',likeCount:'0'}}]}) },
    { request:{method:'GET',url:'https://api.bilibili.com/x/web-interface/view?bvid=BVsample'},status:200,
      body:JSON.stringify({code:0,data:{stat:empty?{}:{view:0,like:0,reply:0,favorite:0},pubdate:1793491200}}) },
  ];
}

test('guard blocks POST, non-source hosts and child processes without exposing key', async () => {
  const audit = {blocked:[],requests:[]};
  const guard = installGuards({clock,audit,transport:()=>{throw new Error('must not run');}});
  try {
    await assert.rejects(fetch('https://open.feishu.cn/open-apis/anything',{method:'POST',body:'x'}),/SHADOW_WRITE_BLOCKED/);
    assert.throws(()=>childProcess.execFileSync('lark-cli',['anything']),/SHADOW_WRITE_BLOCKED/);
    assert.equal(audit.requests.length,0); assert.equal(audit.blocked.length,2);
  } finally {guard.restore();}
});

test('original refresh + original mapping preserve zero and omit missing metrics; live capture equals replay', async () => {
  const oldKey = process.env.YOUTUBE_API_KEY; process.env.YOUTUBE_API_KEY = 'shadow-test-placeholder';
  try {
    const fixture = responses(); let i = 0;
    const live = await runShadow({input:sample(),transport:async()=>{const row=fixture[i++];return new Response(row.body,{status:row.status});}});
    const replay = await runShadow({input:sample(),replay:{responses:live.responses}});
    assert.equal(live.failed,false); assert.equal(live.wouldUpdate.length,2);
    assert.equal(live.comparisonSha256,replay.comparisonSha256);
    const yt = live.wouldUpdate.find(r=>r.source==='youtube-ai').fields;
    assert.equal(yt['播放量（真实）'],0);assert.equal(yt['点赞数'],0);assert.equal('评论数' in yt,false);
    const bili = live.wouldUpdate.find(r=>r.source==='bilibili-ai').fields;
    assert.equal(bili['评论数'],0);assert.equal('分享数' in bili,false);
    assert.equal(live.audit.feishuWrites,0);assert.equal(live.audit.fieldSchemaWrites,0);assert.deepEqual(live.audit.blocked,[]);
    assert.ok(!JSON.stringify(live).includes('shadow-test-placeholder'));
  } finally {if(oldKey===undefined)delete process.env.YOUTUBE_API_KEY;else process.env.YOUTUBE_API_KEY=oldKey;}
});

test('HTTP/auth and missing statistics remain failures; CLI returns nonzero and writes evidence', async () => {
  const result = await runShadow({input:sample(),replay:{responses:responses({empty:true})}});
  assert.equal(result.failed,true);assert.equal(result.wouldUpdate.every(row=>Object.keys(row.fields).length===0),true);
  assert.equal(result.sources['youtube-ai'].result.failed,1);assert.equal(result.sources['bilibili-ai'].result.failed,1);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../out');fs.mkdirSync(root,{recursive:true});
  const dir = fs.mkdtempSync(path.join(root,'video-statistics-test-'));
  const inputFile=path.join(dir,'input.json'),replayFile=path.join(dir,'responses.json');
  fs.writeFileSync(inputFile,JSON.stringify(sample()));fs.writeFileSync(replayFile,JSON.stringify({responses:responses({denied:true})}));
  const child = spawnSync(process.execPath,[fileURLToPath(new URL('./video-statistics-shadow.mjs',import.meta.url)),inputFile,path.join(dir,'evidence'),replayFile],{encoding:'utf8',env:{...process.env,TZ:'Asia/Shanghai'}});
  assert.equal(child.status,1,child.stderr);const evidence=JSON.parse(fs.readFileSync(path.join(dir,'evidence/result.json'),'utf8'));
  assert.equal(evidence.sources['youtube-ai'].result.failed,1);assert.match(evidence.sources['youtube-ai'].items[0].error,/HTTP 403/);
});

const scheduledWindow = { start:'2026-11-01T18:20:00Z', end:'2026-11-02T18:20:00Z' };
const withinWindow = () => new Date('2026-11-02T01:00:00Z');

test('scheduled selection is only YouTube; live/replay contain no Bilibili request or results', async () => {
  assert.deepEqual(readScheduledWindow().selectedSources,['youtube-ai']);
  const oldKey=process.env.YOUTUBE_API_KEY;process.env.YOUTUBE_API_KEY='shadow-test-placeholder';
  try {
    let calls=0;
    const live=await runShadow({input:sample(),selectedSources:['youtube-ai'],window:scheduledWindow,wallClockNow:withinWindow,
      transport:async url=>{calls++;assert.equal(new URL(url).hostname,'www.googleapis.com');return new Response(responses()[0].body,{status:200});}});
    assert.equal(calls,1);assert.deepEqual(live.selectedSources,['youtube-ai']);
    assert.deepEqual(Object.keys(live.sources),['youtube-ai']);assert.equal(live.wouldUpdate.length,1);
    assert.deepEqual(live.excludedSources,[{source:'bilibili-ai',reason:'NOT_SELECTED_NOT_EXECUTED'}]);
    const replay=await runShadow({input:sample(),selectedSources:['youtube-ai'],window:scheduledWindow,wallClockNow:withinWindow,replay:{responses:live.responses},transport:()=>{throw new Error('replay must not fetch');}});
    assert.equal(live.comparisonSha256,replay.comparisonSha256);assert.equal(replay.failed,false);
  } finally {if(oldKey===undefined)delete process.env.YOUTUBE_API_KEY;else process.env.YOUTUBE_API_KEY=oldKey;}
});

test('before start and at/after end explicitly skip with zero HTTP, no key or API work', async () => {
  for(const [actual,reason] of [['2026-11-01T18:19:59Z','BEFORE_SHADOW_WINDOW'],['2026-11-02T18:20:00Z','SHADOW_WINDOW_EXPIRED'],['2026-11-02T18:20:01Z','SHADOW_WINDOW_EXPIRED']]) {
    const result=await runShadow({input:sample(),selectedSources:['youtube-ai'],window:scheduledWindow,wallClockNow:()=>new Date(actual),transport:()=>{throw new Error('window must prevent HTTP');}});
    assert.equal(result.status,'skipped');assert.equal(result.reason,reason);assert.equal(result.fetchedItems,0);
    assert.equal(result.audit.requests.length,0);assert.deepEqual(result.sources,{});assert.deepEqual(result.responses,[]);
    assert.equal(result.executionWindow.actualAt,new Date(actual).toISOString());
  }
});

test('YouTube selection without key is an explicit failure and never falls back to Bilibili HTTP', async () => {
  const oldKey=process.env.YOUTUBE_API_KEY;delete process.env.YOUTUBE_API_KEY;
  try {
    const result=await runShadow({input:sample(),selectedSources:['youtube-ai'],window:scheduledWindow,wallClockNow:withinWindow,transport:()=>{throw new Error('no key must not fetch');}});
    assert.equal(result.failed,true);assert.equal(result.sources['youtube-ai'].result.failed,1);
    assert.match(result.sources['youtube-ai'].items[0].error,/MISSING_EXISTING_YOUTUBE_API_KEY_SECRET/);
    assert.equal(result.audit.requests.length,0);assert.equal('bilibili-ai' in result.sources,false);
  } finally {if(oldKey!==undefined)process.env.YOUTUBE_API_KEY=oldKey;}
});

test('deadline is rechecked immediately before live HTTP and YouTube guard rejects Bilibili', async () => {
  const oldKey=process.env.YOUTUBE_API_KEY;process.env.YOUTUBE_API_KEY='shadow-test-placeholder';
  let clockCalls=0;
  try {
    const result=await runShadow({input:sample(),selectedSources:['youtube-ai'],window:scheduledWindow,
      wallClockNow:()=>new Date(clockCalls++===0?'2026-11-02T18:19:59Z':'2026-11-02T18:20:00Z'),transport:()=>{throw new Error('expired before HTTP');}});
    assert.equal(result.status,'skipped');assert.equal(result.reason,'SHADOW_WINDOW_EXPIRED');
    assert.equal(result.failed,false);assert.equal(result.fetchedItems,0);assert.equal(result.audit.requests.length,0);
    assert.deepEqual(result.sources,{});assert.deepEqual(result.responses,[]);
    assert.equal(result.audit.windowRejections[0].reason,'SHADOW_WINDOW_EXPIRED');
    assert.match(result.originalResults['youtube-ai'].items[0].error,/SHADOW_WINDOW_EXPIRED/);
    const audit={blocked:[],requests:[]};const guard=installGuards({clock,audit,allowedSources:['youtube-ai']});
    try {await assert.rejects(fetch('https://api.bilibili.com/x/web-interface/view?bvid=BVsample'),/SHADOW_WRITE_BLOCKED/);assert.equal(audit.requests.length,0);} finally {guard.restore();}
  } finally {if(oldKey===undefined)delete process.env.YOUTUBE_API_KEY;else process.env.YOUTUBE_API_KEY=oldKey;}
});

test('deadline reached after transport starts remains explicit partial failure, never a skipped or successful fetch', async () => {
  const oldKey=process.env.YOUTUBE_API_KEY;process.env.YOUTUBE_API_KEY='shadow-test-placeholder';
  let expired=false,calls=0;
  try {
    const result=await runShadow({input:sample(),selectedSources:['youtube-ai'],window:scheduledWindow,
      wallClockNow:()=>new Date(expired?'2026-11-02T18:20:00Z':'2026-11-02T18:19:59Z'),
      transport:async()=>{calls++;expired=true;throw new Error('deadline abort');}});
    assert.equal(calls,1);assert.equal(result.status,'partial');assert.equal(result.failed,true);
    assert.equal(result.reason,'SHADOW_WINDOW_EXPIRED');assert.equal(result.fetchedItems,0);
    assert.equal(result.responses.length,1);assert.equal(result.responses[0].error,'SHADOW_WINDOW_EXPIRED');
    assert.equal(result.sources['youtube-ai'].result.failed,1);
  } finally {if(oldKey===undefined)delete process.env.YOUTUBE_API_KEY;else process.env.YOUTUBE_API_KEY=oldKey;}
});
