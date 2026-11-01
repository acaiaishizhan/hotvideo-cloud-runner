import { fail } from '../errors.mjs';
export const SOURCES = Object.freeze(['info','douyin-hotspot','youtube-ai','bilibili-ai']);
/** Notification locators only: never content, filenames, URLs, commands or credentials. */
export function notification(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['source','stableId','observedAt'].includes(k)) ||
      !SOURCES.includes(value.source) || typeof value.stableId !== 'string' ||
      !/^[\p{L}\p{N}_-]{1,256}$/u.test(value.stableId) ||
      (value.source !== 'info' && !/^[A-Za-z0-9_-]{1,128}$/.test(value.stableId)) ||
      typeof value.observedAt !== 'number' || !Number.isFinite(value.observedAt) || value.observedAt < 0 || value.observedAt > 8640000000000000)
    fail('NOTIFICATION_INVALID','通知仅接受已知来源、稳定记录 ID 和原存储版本时刻。',400);
  return { source:value.source, stableId:value.stableId, observedAt:value.observedAt };
}
export const headKey = (source,id) => JSON.stringify([source,id]);
export function cursorNumber(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (!/^\d{1,16}$/.test(String(value)) || !Number.isSafeInteger(Number(value))) fail('CURSOR_INVALID','事件游标无效。',400);
  return Number(value);
}
