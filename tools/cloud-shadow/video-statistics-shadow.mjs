import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
const sourceNames = ['youtube-ai', 'bilibili-ai'];
const WallClock = globalThis.Date;

export function installGuards({ clock, audit, replay, transport = globalThis.fetch }) {
  const OriginalDate = globalThis.Date;
  const originalFetch = globalThis.fetch;
  const originalProcesses = {};
  const deny = operation => { audit.blocked.push(operation); throw new Error(`SHADOW_WRITE_BLOCKED: ${operation}`); };
  for (const key of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) {
    originalProcesses[key] = childProcess[key]; childProcess[key] = () => deny(`child_process.${key}`);
  }
  syncBuiltinESMExports();
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return new OriginalDate(clock).getTime(); }
  };
  const captures = [];
  let replayIndex = 0;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url || String(input));
    const method = (options.method || 'GET').toUpperCase();
    const allowed = url.protocol === 'https:' && (url.hostname === 'www.googleapis.com' && url.pathname === '/youtube/v3/videos'
      || url.hostname === 'api.bilibili.com' && url.pathname === '/x/web-interface/view');
    if (method !== 'GET' || !allowed || options.body) return deny(`fetch:${method}:${url.hostname}${url.pathname}`);
    // Keys never enter audit, exception text, response artifacts or command arguments.
    const publicUrl = new URL(url); publicUrl.searchParams.delete('key');
    const request = { method, url: publicUrl.href };
    audit.requests.push(request);
    let capture;
    if (replay) {
      capture = replay[replayIndex++];
      if (!capture || canonical(capture.request) !== canonical(request)) throw new Error('REPLAY_REQUEST_MISMATCH');
    } else {
      try {
        const response = await transport(url.href, { ...options, redirect: 'error' });
        const body = await response.text();
        if (process.env.YOUTUBE_API_KEY && body.includes(process.env.YOUTUBE_API_KEY)) throw new Error('RESPONSE_CONTAINS_SECRET');
        capture = { request, fetchedAt: new OriginalDate().toISOString(), status: response.status, body };
      } catch (error) {
        // Generic transport diagnostics cannot include a credential-bearing URL.
        capture = { request, fetchedAt: new OriginalDate().toISOString(), error: error?.cause?.code || error?.code || 'TRANSPORT_FAILED' };
      }
    }
    captures.push(capture);
    if (capture.error) throw new Error(capture.error);
    return new Response(capture.body, { status: capture.status });
  };
  return { captures, deny, restore() {
    globalThis.fetch = originalFetch; globalThis.Date = OriginalDate;
    Object.assign(childProcess, originalProcesses); syncBuiltinESMExports();
  }, assertReplayConsumed() { if (replay && replayIndex !== replay.length) throw new Error('REPLAY_UNUSED_RESPONSES'); } };
}

export async function runShadow({ input, replay, transport }) {
  const clock = input.capturedAt || input.frozenAt;
  if (!Number.isFinite(Date.parse(clock))) throw new Error('input capturedAt/frozenAt must be ISO date');
  if (!input.pages || !sourceNames.every(name => input.pages[name])) throw new Error('input.pages must contain youtube-ai and bilibili-ai');
  const audit = { allowedMethods: ['GET'], allowedHosts: ['www.googleapis.com', 'api.bilibili.com'], requests: [], blocked: [],
    dryRun: true, feishuCredentialsLoaded: false, feishuReads: 0, feishuWrites: 0, fieldSchemaWrites: 0, observationsWritten: 0, workbenchNotifications: 0 };
  const guard = installGuards({ clock, audit, replay: replay?.responses, transport });
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/refresh-interactions.mjs') && specifier === '../../pipeline/publish.mjs') {
      return { url: new URL('./video-statistics-publish-hook.mjs', import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  const output = { schemaVersion: 1, semanticClock: clock,
    semanticClockPurpose: 'Frozen sample window and deterministic mapping/replay; not the real HTTP observation time',
    sources: {}, wouldUpdate: [], audit };
  let current;
  globalThis.__videoStatisticsShadow = {
    deny: guard.deny,
    capture(args, fields) {
      if (!current) throw new Error('SHADOW_CAPTURE_MISSING_ITEM');
      output.wouldUpdate.push({ source: current.source, id: current.item.id, recordId: current.item.recordId,
        metrics: args.metrics, fields, previousFields: current.item.previousMetrics,
        changes: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { before: current.item.previousMetrics?.[key] ?? null, after: value }])) });
    },
  };
  try {
    const runtime = './video-statistics-runtime/hotvideo/';
    const { parseRefreshPage } = await import(runtime + 'pipeline/refresh-policy.mjs');
    const { buildStatisticsRefreshRecord } = await import('./video-statistics-publish-hook.mjs');
    const { YouTubeApi } = await import(runtime + 'sources/youtube-ai/youtube-api.mjs');
    for (const source of sourceNames) {
      const module = await import(runtime + `sources/${source}/refresh-interactions.mjs`);
      const page = input.pages[source];
      if (page.data?.has_more) throw new Error('Frozen sample pages must have has_more=false');
      const parsed = parseRefreshPage(page, { platform: source === 'youtube-ai' ? 'YouTube' : 'B站', days: input.days ?? 7, now: new Date(clock) });
      const statuses = new Map(parsed.items.map(item => [item.id, { id: item.id, recordId: item.recordId, status: 'pending' }]));
      const hooks = { now: () => clock, options: { days: input.days ?? 7, limit: 0 },
        loadRefreshRecordPage: async () => page, updateFeishuRecordFields: () => guard.deny('updateFeishuRecordFields'),
        ensureInteractionFields: () => guard.deny('ensureInteractionFields'),
        persistObservation: () => guard.deny('persistObservation'), notifyWorkbench: () => guard.deny('notifyWorkbench') };
      if (source === 'youtube-ai') {
        const api = process.env.YOUTUBE_API_KEY || replay ? new YouTubeApi({ apiKey: process.env.YOUTUBE_API_KEY || 'replay-placeholder' }) : null;
        const queue = [];
        hooks.api = { async request(resource, params) {
          try {
            if (!api) throw new Error('MISSING_EXISTING_YOUTUBE_API_KEY_SECRET');
            const response = await api.request(resource, params);
            const videos = new Map((response?.items || []).map(video => [video.id, video]));
            for (const item of parsed.items) {
              const video = videos.get(item.id);
              const valid = video && Object.keys(module.normalizeYoutubeStatistics(video.statistics)).length > 0;
              if (valid) queue.push(item);
              else Object.assign(statuses.get(item.id), { status: 'failed', error: video ? 'NO_VALID_STATISTICS' : 'VIDEO_NOT_RETURNED' });
            }
            return response;
          } catch (error) {
            for (const row of statuses.values()) Object.assign(row, { status: 'failed', error: error.message });
            throw error;
          }
        } };
        hooks.buildStatisticsRefreshRecord = args => { const item = queue.shift(); current = { source, item }; return buildStatisticsRefreshRecord(args); };
      } else {
        hooks.fetchStat = async id => {
          current = { source, item: parsed.items.find(item => item.id === id) };
          try {
            const value = await module.fetchBilibiliStat(id);
            if (value.unavailable) Object.assign(statuses.get(id), { status: 'skipped', code: value.code, error: value.message });
            return value;
          } catch (error) { Object.assign(statuses.get(id), { status: 'failed', error: error.message }); throw error; }
        };
      }
      const result = await module.runRefreshInteractions({ dryRun: true, hooks });
      for (const row of output.wouldUpdate.filter(row => row.source === source)) {
        Object.assign(statuses.get(row.id), { status: Object.keys(row.fields).length ? 'would-update' : 'failed',
          ...(Object.keys(row.fields).length ? {} : { error: 'NO_VALID_FIELDS' }) });
      }
      for (const row of statuses.values()) if (row.status === 'pending') Object.assign(row, { status: 'failed', error: result.reason || 'NOT_COMPLETED' });
      output.sources[source] = { result, window: parsed.stats, items: [...statuses.values()] };
    }
    guard.assertReplayConsumed();
    output.responses = guard.captures;
    output.failed = Object.values(output.sources).some(source => source.result.fatal || source.result.stopped || source.items.some(row => row.status === 'failed'));
    output.comparisonSha256 = sha(canonical({ sources: output.sources, wouldUpdate: output.wouldUpdate }));
    return output;
  } finally { hook.deregister(); guard.restore(); delete globalThis.__videoStatisticsShadow; }
}

export function codeFingerprint() {
  const files = [];
  function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && e.name.startsWith('video-statistics-runtime')) walk(full);
    else if (e.isDirectory() && dir !== root) walk(full);
    else if (e.isFile() && (dir !== root || /^video-statistics.*\.mjs$/.test(e.name))) files.push({ path: path.relative(root, full).replaceAll('\\', '/'), sha256: sha(fs.readFileSync(full)) });
  } }
  walk(root); files.sort((a,b) => a.path.localeCompare(b.path));
  return { sha256: sha(canonical(files)), files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath = path.join(root, 'video-statistics-input.json'), outDir = 'out/video-statistics-shadow', replayPath] = process.argv.slice(2);
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const startedAt = new WallClock().toISOString();
    const inputBytes = fs.readFileSync(inputPath), input = JSON.parse(inputBytes.toString().replace(/^\uFEFF/, ''));
    const output = await runShadow({ input, replay: replayPath ? JSON.parse(fs.readFileSync(replayPath, 'utf8')) : undefined });
    output.provenance = { mode: replayPath ? 'replay' : 'live-http', startedAt, finishedAt: new WallClock().toISOString(),
      semanticClock: input.capturedAt || input.frozenAt, inputSha256: sha(inputBytes), code: codeFingerprint(),
      runtime: { node: process.version, platform: process.platform, arch: process.arch, osRelease: os.release(), runnerOs: process.env.RUNNER_OS || null, runnerImage: process.env.ImageOS || null },
      github: { repository: process.env.GITHUB_REPOSITORY || null, sha: process.env.GITHUB_SHA || null, runId: process.env.GITHUB_RUN_ID || null, runAttempt: process.env.GITHUB_RUN_ATTEMPT || null } };
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(output, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'would-update.json'), JSON.stringify(output.wouldUpdate, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'source-responses.json'), JSON.stringify({ responses: output.responses }, null, 2) + '\n');
    console.log(JSON.stringify({ failed: output.failed, sources: Object.fromEntries(Object.entries(output.sources).map(([k,v]) => [k,v.result])), comparisonSha256: output.comparisonSha256 }));
    if (output.failed) process.exitCode = 1;
  } catch (error) {
    fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error.message }, null, 2));
    console.error(error.message); process.exitCode = 1;
  }
}
