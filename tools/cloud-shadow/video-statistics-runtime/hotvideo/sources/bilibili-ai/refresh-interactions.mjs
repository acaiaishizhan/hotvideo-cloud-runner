#!/usr/bin/env node
// B站互动刷新：读飞书最近 7 天 B站记录 → 逐条查 B站视频详情（免登录接口，间隔 0.5s）→ 写回播放/点赞/评论/收藏/分享。
// 视频被删、不可见、审核中算跳过；其他失败记入失败清单并让本轮返回非零；连续失败达到上限（多半是风控）立即停止。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { appendInteractionSnapshot, interactionSnapshot } from '../../pipeline/interaction-snapshots.mjs';
import { writeJsonAtomic } from '../../pipeline/json-file.mjs';
import { parseRefreshPage } from '../../pipeline/refresh-policy.mjs';
import {
  buildStatisticsRefreshRecord,
  ensureInteractionFields,
  loadRefreshRecordPage,
  updateFeishuRecordFields,
} from '../../pipeline/publish.mjs';
import config from './config.mjs';

const DEFAULT_REFRESH_DAYS = 7;
const FAILED_LIST_FILE = 'interaction-refresh-failed.json';
const REQUEST_GAP_MS = 500;
const MAX_CONSECUTIVE_FAILURES = 10;
// -404 稿件不存在，62002 稿件不可见，62004 稿件审核中：作品本身不可用，跳过而不是失败。
const UNAVAILABLE_CODES = new Set([-404, 62002, 62004]);
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
};

function log(message) {
  const ts = new Date().toLocaleString('zh-CN', { hour12: false });
  console.log(`[${ts}] ${message}`);
}

export function refreshOptions(env = process.env) {
  const days = Number.parseInt(env.HOTVIDEO_INTERACTION_REFRESH_DAYS || '', 10);
  const limit = Number.parseInt(env.HOTVIDEO_INTERACTION_REFRESH_LIMIT || '', 10);
  return {
    days: Number.isFinite(days) && days >= 0 ? days : DEFAULT_REFRESH_DAYS,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 0,
  };
}

export async function fetchBilibiliStat(bvid, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`B站视频详情 HTTP ${response.status}`);
  const body = await response.json();
  if (UNAVAILABLE_CODES.has(body?.code)) return { unavailable: true, code: body.code, message: body.message };
  if (body?.code !== 0 || !body?.data?.stat) throw new Error(`B站视频详情返回 code=${body?.code} ${body?.message || ''}`.trim());
  return { stat: body.data.stat, pubdate: body.data.pubdate };
}

export function normalizeBilibiliStat(stat = {}) {
  const metrics = {};
  for (const [from, to] of [['view', 'viewCount'], ['like', 'likeCount'], ['reply', 'commentCount'], ['favorite', 'favoriteCount'], ['share', 'shareCount']]) {
    const value = Number(stat[from]);
    if (stat[from] != null && Number.isFinite(value) && value >= 0) metrics[to] = value;
  }
  return metrics;
}

function uniqueRefreshItems(items) {
  const byId = new Map();
  for (const item of items || []) {
    if (!item?.id || !item?.recordId || byId.has(item.id)) continue;
    byId.set(item.id, item);
  }
  return [...byId.values()];
}

async function loadCurrentItems({ loadPage, parsePage, days, now, limit }) {
  const items = [];
  let offset = 0;
  const pageLimit = 200;
  let platformRecordCount = 0;
  while (true) {
    const response = await loadPage({ offset, limit: pageLimit });
    const page = parsePage(response, { platform: 'B站', days, now });
    items.push(...(page.items || []));
    platformRecordCount += Number(page.stats?.total ?? 0);
    if (!page.hasMore) break;
    offset += pageLimit;
  }
  const unique = uniqueRefreshItems(items);
  return { allItems: unique, items: limit ? unique.slice(0, limit) : unique, platformRecordCount };
}

function addFailed(failedItems, item, error, now) {
  failedItems.push({
    id: item.id, url: item.url, recordId: item.recordId, title: item.title || '',
    error: String(error?.message || error || ''), failedAt: now.toISOString(),
  });
}

function syncFailureManifest(filePath, items, now) {
  if (items.length > 0) writeJsonAtomic(filePath, { generatedAt: now.toISOString(), source: 'bilibili-ai', items });
  else if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

export async function runRefreshInteractions({ dryRun = false, hooks = {} } = {}) {
  log('====== B站互动刷新开始 ======');
  const now = hooks.now ? new Date(await hooks.now()) : new Date();
  const { days, limit } = hooks.options || refreshOptions();
  const failedPath = hooks.failedPath || path.join(config.videosDir, FAILED_LIST_FILE);
  const fetchStat = hooks.fetchStat || fetchBilibiliStat;
  const sleep = hooks.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const result = { refreshed: 0, failed: 0, skipped: 0, previewed: 0, stopped: false, fatal: false };
  const failedItems = [];
  const refreshRunId = randomUUID();
  let loaded = false;

  try {
    if (!dryRun) await (hooks.ensureInteractionFields || ensureInteractionFields)();
    const parsed = await loadCurrentItems({
      loadPage: hooks.loadRefreshRecordPage || loadRefreshRecordPage,
      parsePage: hooks.parseRefreshPage || parseRefreshPage,
      days, now, limit,
    });
    loaded = true;
    result.candidates = parsed.allItems.length;
    result.platformRecords = parsed.platformRecordCount;
    log(`飞书当前窗口候选 ${parsed.allItems.length} 条（B站平台记录 ${parsed.platformRecordCount} 条）${limit ? `，本次处理 ${parsed.items.length} 条` : ''}`);
    if (parsed.items.length === 0) {
      result.reason = `最近 ${days} 天跟踪范围内没有可刷新的 B站记录`;
      log(result.reason);
      return result;
    }

    const updateRecord = hooks.updateFeishuRecordFields || updateFeishuRecordFields;
    let consecutiveFailures = 0;
    for (const [index, item] of parsed.items.entries()) {
      if (index > 0) await sleep(REQUEST_GAP_MS);
      let fetched;
      try {
        fetched = await fetchStat(item.id);
        consecutiveFailures = 0;
      } catch (error) {
        addFailed(failedItems, item, error, now);
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          const remaining = parsed.items.slice(index + 1);
          for (const rest of remaining) addFailed(failedItems, rest, `连续 ${consecutiveFailures} 次请求失败后停止（疑似风控）`, now);
          result.stopped = true;
          result.reason = `连续 ${consecutiveFailures} 次请求失败，停止本轮，剩余 ${remaining.length} 条未执行`;
          break;
        }
        continue;
      }
      if (fetched.unavailable) {
        result.skipped++;
        log(`  跳过不可用作品 ${item.id}: code=${fetched.code} ${fetched.message || ''}`);
        continue;
      }
      const capturedAt = new Date().toISOString();
      const metrics = normalizeBilibiliStat(fetched.stat);
      const record = buildStatisticsRefreshRecord({
        platform: 'bilibili',
        metrics,
        publishedAt: fetched.pubdate ? new Date(fetched.pubdate * 1000).toISOString() : item.publishedAt,
        refreshedAt: capturedAt,
        lastSeenAt: item.lastSeenAt,
      });
      if (Object.keys(record).length === 0) {
        addFailed(failedItems, item, '统计记录未生成可写入字段', now);
        continue;
      }
      if (dryRun) {
        result.previewed++;
        continue;
      }
      try {
        const writeResponse = await updateRecord(item.recordId, record);
        if (!writeResponse?.ok) throw new Error(`飞书更新失败: ${JSON.stringify(writeResponse).slice(0, 300)}`);
        result.refreshed++;
        try {
          const snapshot = interactionSnapshot({ videoId: item.id, refreshRunId, capturedAt, source: 'bilibili-refresh', values: {
            '播放量': metrics.viewCount ?? null, '点赞数': metrics.likeCount ?? null, '评论数': metrics.commentCount ?? null,
            '收藏数': metrics.favoriteCount ?? null, '分享数': metrics.shareCount ?? null } });
          await (hooks.persistObservation || (row => appendInteractionSnapshot(path.join(config.videosDir, 'snapshots'), row)))(snapshot);
        } catch {
          result.localObservationWarnings = (result.localObservationWarnings || 0) + 1;
          log(`  本地互动观测未完成: ${item.id}；飞书已成功，不重投。`);
        }
      } catch (error) {
        addFailed(failedItems, item, error, now);
      }
    }
  } catch (error) {
    result.stopped = true;
    result.fatal = true;
    result.reason = result.reason || error.message;
    log(`B站互动刷新停止: ${error.message}`);
  } finally {
    result.failed = failedItems.length;
    if (result.failed > 0 || result.stopped) result.fatal = true;
    if (!dryRun && loaded) syncFailureManifest(failedPath, failedItems, now);
    log(`B站互动刷新完成: 平台记录=${result.platformRecords ?? 0} 候选=${result.candidates || 0} 刷新=${result.refreshed} 跳过=${result.skipped} 失败=${result.failed} 预览=${result.previewed}${result.reason ? ` 原因=${result.reason}` : ''}${result.stopped ? '（已停止）' : ''}`);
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
