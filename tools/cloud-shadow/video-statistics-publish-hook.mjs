import * as original from './video-statistics-runtime/hotvideo/pipeline/publish.mjs';
export const ensureInteractionFields = (...args) => globalThis.__videoStatisticsShadow.deny('ensureInteractionFields', args);
export const loadRefreshRecordPage = (...args) => globalThis.__videoStatisticsShadow.deny('loadRefreshRecordPage', args);
export const updateFeishuRecordFields = (...args) => globalThis.__videoStatisticsShadow.deny('updateFeishuRecordFields', args);
export function buildStatisticsRefreshRecord(args) {
  const fields = original.buildStatisticsRefreshRecord(args);
  globalThis.__videoStatisticsShadow.capture(args, fields);
  return fields;
}
