#!/usr/bin/env node

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { appendInteractionSnapshot, interactionSnapshot } from '../../pipeline/interaction-snapshots.mjs';
import { interactionCommitted } from '../../pipeline/workbench-output.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeJsonAtomic } from '../../pipeline/json-file.mjs';
import { parseRefreshPage } from '../../pipeline/refresh-policy.mjs';
import {
  buildStatisticsRefreshRecord,
  ensureInteractionFields,
  loadRefreshRecordPage,
  updateFeishuRecordFields,
} from '../../pipeline/publish.mjs';
import config from './config.mjs';
import { YouTubeApi } from './youtube-api.mjs';

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const DEFAULT_REFRESH_DAYS = 7;
const FAILED_LIST_FILE = 'interaction-refresh-failed.json';

function log(message) {
  const ts = new Date().toLocaleString('zh-CN', { hour12: false });
  console.log(`[${ts}] ${message}`);
}

function readEnvValue(name) {
  if (process.env[name]) return process.env[name];
  const envPath = path.join(WORKSPACE_ROOT, '.env');
  if (!fs.existsSync(envPath)) return '';
  const line = fs.readFileSync(envPath, 'utf-8')
    .split(/\r?\n/)
    .find(item => item.trimStart().startsWith(`${name}=`));
  return line?.split('=', 2)[1]?.trim().replace(/^['"]|['"]$/g, '') || '';
}

export function refreshOptions(env = process.env) {
  const days = Number.parseInt(env.HOTVIDEO_INTERACTION_REFRESH_DAYS || '', 10);
  const limit = Number.parseInt(env.HOTVIDEO_INTERACTION_REFRESH_LIMIT || '', 10);
  return {
    days: Number.isFinite(days) && days >= 0 ? days : DEFAULT_REFRESH_DAYS,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 0,
  };
}

export function normalizeYoutubeStatistics(statistics = {}) {
  const metrics = {};
  for (const key of ['viewCount', 'likeCount', 'commentCount']) {
    if (statistics[key] === undefined || statistics[key] === null || typeof statistics[key] === 'boolean') continue;
    if (typeof statistics[key] === 'string' && !statistics[key].trim()) continue;
    const value = Number(statistics[key]);
    if (Number.isFinite(value) && value >= 0) metrics[key] = value;
  }
  return metrics;
}

function isBusinessMetricField(name) {
  return !/时间|日期|点赞率|last.?seen|refreshed/i.test(String(name));
}

function sameBusinessMetrics(record, previousMetrics = {}) {
  const metricEntries = Object.entries(record || {}).filter(([name, value]) => isBusinessMetricField(name) && value !== undefined);
  return metricEntries.length > 0 && metricEntries.every(([name, value]) => {
    const previous = previousMetrics[name];
    return previous !== null
      && previous !== undefined
      && !(typeof previous === 'string' && !previous.trim())
      && Number.isFinite(Number(previous))
      && Number(previous) === Number(value);
  });
}

export function uniqueRefreshItems(items) {
  const byId = new Map();
  for (const item of items || []) {
    if (!item?.id || !item?.recordId || byId.has(item.id)) continue;
    byId.set(item.id, item);
  }
  return [...byId.values()];
}

function syncFailureManifest(filePath, items, now) {
  if (items.length > 0) {
    writeJsonAtomic(filePath, {
      generatedAt: now.toISOString(),
      source: 'youtube-ai',
      items,
    });
  } else if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

async function loadCurrentItems({ loadPage, parsePage, days, now, limit }) {
  const items = [];
  let offset = 0;
  const pageLimit = 200;
  let candidateCount = 0;
  let platformRecordCount = 0;
  let missingTrackingDateCount = 0;
  while (true) {
    const response = await loadPage({ offset, limit: pageLimit });
    const page = parsePage(response, { platform: 'YouTube', days, now });
    items.push(...(page.items || []));
    candidateCount += Number(page.stats?.eligible ?? page.stats?.candidates ?? page.items?.length ?? 0);
    platformRecordCount += Number(page.stats?.total ?? page.stats?.platformRecords ?? 0);
    missingTrackingDateCount += Number(page.stats?.missingTrackingDate || 0);
    if (!page.hasMore) break;
    offset += pageLimit;
  }
  const unique = uniqueRefreshItems(items);
  return {
    allItems: unique,
    items: limit ? unique.slice(0, limit) : unique,
    candidateCount,
    platformRecordCount,
    missingTrackingDateCount,
  };
}

function addFailed(failedItems, item, error, now) {
  failedItems.push({
    id: item.id,
    url: item.url,
    recordId: item.recordId,
    title: item.title || '',
    error: String(error?.message || error || ''),
    failedAt: now.toISOString(),
  });
}

export async function runRefreshInteractions({ dryRun = false, hooks = {} } = {}) {
  log('====== YouTube 互动刷新开始 ======');
  const now = hooks.now ? new Date(await hooks.now()) : new Date();
  const { days, limit } = hooks.options || refreshOptions();
  const failedPath = hooks.failedPath || path.join(config.videosDir, FAILED_LIST_FILE);
  const result = { refreshed: 0, unchanged: 0, failed: 0, skipped: 0, previewed: 0, stopped: false, fatal: false };
  const failedItems = [];
  const refreshRunId = randomUUID();
  let loadedCurrentItems = false;

  try {
    if (!dryRun) await (hooks.ensureInteractionFields || ensureInteractionFields)();
    const parsed = await loadCurrentItems({
      loadPage: hooks.loadRefreshRecordPage || loadRefreshRecordPage,
      parsePage: hooks.parseRefreshPage || parseRefreshPage,
      days,
      now,
      limit,
    });
    loadedCurrentItems = true;
    result.candidates = parsed.allItems.length;
    result.platformRecords = parsed.platformRecordCount;
    result.trackingDays = days;
    log(`飞书当前窗口候选 ${parsed.allItems.length} 条${limit ? `，本次处理 ${parsed.items.length} 条` : ''}`);
    if (parsed.items.length === 0) {
      if (parsed.platformRecordCount === 0) {
        result.reason = `最近 ${days} 天跟踪范围内未获取到 YouTube 平台记录，按数据源异常处理`;
        throw new Error(result.reason);
      }
      if (parsed.candidateCount === 0
        && parsed.missingTrackingDateCount >= parsed.platformRecordCount) {
        result.reason = `最近 ${days} 天跟踪范围内有 ${parsed.platformRecordCount} 条 YouTube 记录，但全部缺少可追踪日期`;
        throw new Error(result.reason);
      }
      result.reason = `最近 ${days} 天跟踪范围内没有可刷新记录（YouTube 平台记录 ${parsed.platformRecordCount} 条）`;
      log(result.reason);
      return result;
    }

    const api = hooks.api || new YouTubeApi({ apiKey: readEnvValue('YOUTUBE_API_KEY') });
    const updateRecord = hooks.updateFeishuRecordFields || updateFeishuRecordFields;
    const buildRecord = hooks.buildStatisticsRefreshRecord || buildStatisticsRefreshRecord;

    for (let start = 0; start < parsed.items.length; start += 50) {
      const batch = parsed.items.slice(start, start + 50);
      let response;
      try {
        response = await api.request('videos', { part: 'snippet,statistics', id: batch.map(item => item.id).join(',') });
      } catch (error) {
        for (const item of batch) addFailed(failedItems, item, error, now);
        continue;
      }

      const capturedAt = new Date().toISOString();
      const videos = new Map((response?.items || []).map(video => [String(video?.id || ''), video]));
      for (const item of batch) {
        const video = videos.get(item.id);
        const metrics = normalizeYoutubeStatistics(video?.statistics);
        if (!video) {
          addFailed(failedItems, item, 'YouTube videos API 未返回该视频', now);
          continue;
        }
        if (Object.keys(metrics).length === 0) {
          addFailed(failedItems, item, 'YouTube videos API 未返回合法统计数据', now);
          continue;
        }

        const record = buildRecord({
          platform: 'youtube',
          metrics,
          publishedAt: video?.snippet?.publishedAt || item.publishedAt,
          refreshedAt: capturedAt,
          lastSeenAt: item.lastSeenAt,
        });
        const unchanged = sameBusinessMetrics(record, item.previousMetrics);
        if (Object.keys(record).length === 0) {
          addFailed(failedItems, item, '统计记录未生成可写入字段', now);
          continue;
        }
        if (dryRun) {
          result.previewed++;
          if (unchanged) result.unchanged++;
          continue;
        }
        try {
          const writeResponse = await updateRecord(item.recordId, record);
          if (!writeResponse?.ok) throw new Error(`飞书更新失败: ${JSON.stringify(writeResponse).slice(0, 300)}`);
          result.refreshed++;
          if (unchanged) result.unchanged++;
          // Keep a same-batch public observation beside the original source, NOT in advisory.
          // Persistence/notification failures are warnings after business success, never another Feishu write.
          try {
            const snapshot=interactionSnapshot({videoId:item.id,refreshRunId,capturedAt,source:'youtube-refresh',values:{
              '播放量':metrics.viewCount??null,'点赞数':metrics.likeCount??null,'评论数':metrics.commentCount??null}});
            await (hooks.persistObservation || ((row)=>appendInteractionSnapshot(path.join(config.videosDir,'snapshots'),row)))(snapshot);
            await (hooks.notifyWorkbench || interactionCommitted)('youtube-ai',item.id,capturedAt);
          } catch {
            result.localObservationWarnings=(result.localObservationWarnings||0)+1;
            log(`  本地互动观测未完成: ${item.id}；飞书已成功，不重投。原 API 响应未落盘时只能由下次正常刷新重新观测。`);
          }
        } catch (error) {
          addFailed(failedItems, item, error, now);
        }
      }
    }
  } catch (error) {
    result.stopped = true;
    result.fatal = true;
    log(`YouTube 互动刷新停止: ${error.message}`);
  } finally {
    result.failed = failedItems.length;
    if (result.failed > 0) result.fatal = true;
    if (!dryRun && loadedCurrentItems) syncFailureManifest(failedPath, failedItems, now);
    log(`YouTube 互动刷新完成: 跟踪=${result.trackingDays || days}天 平台记录=${result.platformRecords ?? 0} 候选=${result.candidates || 0} 刷新=${result.refreshed} 不变=${result.unchanged} 失败=${result.failed} 跳过=${result.skipped} 预览=${result.previewed}${result.reason ? ` 原因=${result.reason}` : ''}${result.stopped ? '（已停止）' : ''}`);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRefreshInteractions().then(result => {
    if (result.fatal || result.stopped) process.exitCode = 1;
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
