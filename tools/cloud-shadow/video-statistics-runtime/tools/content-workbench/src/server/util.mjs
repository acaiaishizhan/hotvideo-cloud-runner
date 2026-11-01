import { createHash, randomUUID } from 'node:crypto';
import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
export const now = () => new Date().toISOString();
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
export const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonical(value)).digest('hex');
export function atomicWrite(path, data) {
  const tmp = `${path}.${randomUUID()}.partial`;
  let fd;
  try { fd = openSync(tmp, 'wx', 0o600); writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = undefined; renameSync(tmp, path); syncDirectory(dirname(path)); }
  catch (e) { if (fd !== undefined) closeSync(fd); try { unlinkSync(tmp); } catch {} throw e; }
}
export function syncDirectory(path) {
  // Windows does not permit opening directories this way; file fsync still applies.
  if (process.platform === 'win32') return;
  let fd;
  try { fd = openSync(path, 'r'); fsyncSync(fd); } finally { if (fd !== undefined) closeSync(fd); }
}
