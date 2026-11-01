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

export function windowStatus(window, actualNow = new WallClock()) {
  if (!window) return { allowed: true, actualAt: new WallClock(actualNow).toISOString() };
  const start = WallClock.parse(window.start), end = WallClock.parse(window.end), actual = new WallClock(actualNow).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error('INVALID_SHADOW_WINDOW');
  return { allowed: actual >= start && actual < end, reason: actual < start ? 'BEFORE_SHADOW_WINDOW' : actual >= end ? 'SHADOW_WINDOW_EXPIRED' : 'WITHIN_SHADOW_WINDOW',
    actualAt: new WallClock(actual).toISOString(), start: window.start, end: window.end };
}

export function installGuards({ clock, audit, replay, transport = globalThis.fetch, window, wallClockNow = () => new WallClock(), allowedSources = sourceNames }) {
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
    const allowed = url.protocol === 'https:' && (allowedSources.includes('youtube-ai') && url.hostname === 'www.googleapis.com' && url.pathname === '/youtube/v3/videos'
      || allowedSources.includes('bilibili-ai') && url.hostname === 'api.bilibili.com' && url.pathname === '/x/web-interface/view');
    if (method !== 'GET' || !allowed || options.body) return deny(`fetch:${method}:${url.hostname}${url.pathname}`);
    // Check the real wall clock at every attempted live request, even after queue delays.
    const gate = windowStatus(window, wallClockNow());
    if (!replay && !gate.allowed) { audit.windowRejections ||= []; audit.windowRejections.push(gate); throw new Error(gate.reason); }
    const deadlineRemaining = window && !replay ? new WallClock(window.end).getTime() - new WallClock(wallClockNow()).getTime() : null;
    if (deadlineRemaining !== null && deadlineRemaining <= 0) {
      audit.windowRejections ||= []; audit.windowRejections.push(windowStatus(window, wallClockNow())); throw new Error('SHADOW_WINDOW_EXPIRED');
    }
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
        const deadlineSignal = deadlineRemaining !== null ? AbortSignal.timeout(Math.max(1, deadlineRemaining)) : null;
        const response = await transport(url.href, { ...options, redirect: 'error',
          ...(deadlineSignal ? { signal: options.signal ? AbortSignal.any([options.signal, deadlineSignal]) : deadlineSignal } : {}) });
        const body = await response.text();
        if (process.env.YOUTUBE_API_KEY && body.includes(process.env.YOUTUBE_API_KEY)) throw new Error('RESPONSE_CONTAINS_SECRET');
        capture = { request, fetchedAt: new OriginalDate().toISOString(), status: response.status, body };
      } catch (error) {
        // Generic transport diagnostics cannot include a credential-bearing URL.
        const cutoff = windowStatus(window, wallClockNow());
        if (!cutoff.allowed) { audit.windowRejections ||= []; audit.windowRejections.push(cutoff); }
        capture = { request, fetchedAt: new OriginalDate().toISOString(), error: !cutoff.allowed ? cutoff.reason : error?.cause?.code || error?.code || 'TRANSPORT_FAILED' };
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

export async function runShadow({ input, replay, transport, selectedSources = sourceNames, window, wallClockNow = () => new WallClock() }) {
  const clock = input.capturedAt || input.frozenAt;
  if (!Number.isFinite(Date.parse(clock))) throw new Error('input capturedAt/frozenAt must be ISO date');
  if (!Array.isArray(selectedSources) || !selectedSources.length || selectedSources.some(name => !sourceNames.includes(name)) || new Set(selectedSources).size !== selectedSources.length) throw new Error('INVALID_SELECTED_SOURCES');
  if (!input.pages || !selectedSources.every(name => input.pages[name])) throw new Error('input.pages must contain every selected source');
  const audit = { allowedMethods: ['GET'], allowedHosts: selectedSources.map(name => name === 'youtube-ai' ? 'www.googleapis.com' : 'api.bilibili.com'), requests: [], blocked: [],
    dryRun: true, feishuCredentialsLoaded: false, feishuReads: 0, feishuWrites: 0, fieldSchemaWrites: 0, observationsWritten: 0, workbenchNotifications: 0 };
  const gate = windowStatus(window, wallClockNow());
  const output = { schemaVersion: 1, semanticClock: clock,
    semanticClockPurpose: 'Frozen sample window and deterministic mapping/replay; not the real HTTP observation time',
    selectedSources: [...selectedSources], excludedSources: sourceNames.filter(name => !selectedSources.includes(name)).map(source => ({ source, reason: 'NOT_SELECTED_NOT_EXECUTED' })),
    ...(window ? { executionWindow: gate } : {}), sources: {}, wouldUpdate: [], audit };
  if (!gate.allowed) return { ...output, status: 'skipped', reason: gate.reason, failed: false, responses: [], fetchedItems: 0 };
  const guard = installGuards({ clock, audit, replay: replay?.responses, transport, window, wallClockNow, allowedSources: selectedSources });
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/refresh-interactions.mjs') && specifier === '../../pipeline/publish.mjs') {
      return { url: new URL('./video-statistics-publish-hook.mjs', import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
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
    for (const source of selectedSources) {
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
    output.status = output.failed ? 'failed' : 'completed';
    output.fetchedItems = output.wouldUpdate.filter(row => Object.keys(row.fields).length).length;
    if (audit.windowRejections?.length) {
      output.windowCutoff = audit.windowRejections.at(-1);
      output.reason = output.windowCutoff.reason;
      if (guard.captures.length === 0 && audit.requests.length === 0) {
        // The original runner reports its blocked request as failures. Preserve that
        // diagnostic separately: no selected source actually performed collection.
        output.originalResults = output.sources;
        output.originalResultsPurpose = 'Original runner diagnostics for the denied attempt; collection was not executed';
        output.sources = {};
        output.status = 'skipped';
        output.failed = false;
        output.fetchedItems = 0;
      } else output.status = 'partial';
    }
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
    else if (e.isFile() && (dir !== root || /^video-statistics.*\.mjs$/.test(e.name) || e.name === 'video-statistics-window.json')) files.push({ path: path.relative(root, full).replaceAll('\\', '/'), sha256: sha(fs.readFileSync(full)) });
  } }
  walk(root); files.sort((a,b) => a.path.localeCompare(b.path));
  return { sha256: sha(canonical(files)), files };
}

export async function runCli({ inputPath = path.join(root, 'video-statistics-input.json'), outDir = 'out/video-statistics-shadow', replayPath, selectedSources, window }) {
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const startedAt = new WallClock().toISOString();
    const inputBytes = fs.readFileSync(inputPath), input = JSON.parse(inputBytes.toString().replace(/^\uFEFF/, ''));
    const output = await runShadow({ input, replay: replayPath ? JSON.parse(fs.readFileSync(replayPath, 'utf8')) : undefined, selectedSources, window });
    output.provenance = { mode: replayPath ? 'replay' : 'live-http', startedAt, finishedAt: new WallClock().toISOString(),
      semanticClock: input.capturedAt || input.frozenAt, inputSha256: sha(inputBytes), code: codeFingerprint(),
      runtime: { node: process.version, platform: process.platform, arch: process.arch, osRelease: os.release(), runnerOs: process.env.RUNNER_OS || null, runnerImage: process.env.ImageOS || null },
      github: { repository: process.env.GITHUB_REPOSITORY || null, sha: process.env.GITHUB_SHA || null, runId: process.env.GITHUB_RUN_ID || null, runAttempt: process.env.GITHUB_RUN_ATTEMPT || null } };
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(output, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'would-update.json'), JSON.stringify(output.wouldUpdate, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'source-responses.json'), JSON.stringify({ responses: output.responses }, null, 2) + '\n');
    console.log(JSON.stringify({ status: output.status, reason: output.reason, selectedSources: output.selectedSources, executionWindow: output.executionWindow,
      failed: output.failed, sources: Object.fromEntries(Object.entries(output.sources).map(([k,v]) => [k,v.result])), comparisonSha256: output.comparisonSha256 }));
    if (output.failed) process.exitCode = 1;
  } catch (error) {
    fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error.message }, null, 2));
    console.error(error.message); process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath, outDir, replayPath] = process.argv.slice(2);
  await runCli({ inputPath, outDir, replayPath });
}
