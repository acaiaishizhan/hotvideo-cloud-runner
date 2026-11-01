import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join, isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { fail } from './errors.mjs';
export const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const LEGACY_CONFIG = join(PROJECT_ROOT, 'workbench.config.json');
export const ADVISORY_ROOT = resolve(PROJECT_ROOT, '../../advisory/workbench');
export const ADVISORY_CONFIG = join(ADVISORY_ROOT, '.runtime', 'workbench.config.json');
export const DEFAULT_CONFIG = existsSync(ADVISORY_CONFIG) ? ADVISORY_CONFIG : LEGACY_CONFIG;
function keys(value, allowed, name) {
  if (!value || Array.isArray(value) || typeof value !== 'object') fail('CONFIG_INVALID', `${name} 必须为对象。`);
  for (const k of Object.keys(value)) if (!allowed.includes(k)) fail('CONFIG_INVALID', `${name} 出现未知配置字段 ${k}。`);
}
export function configPath(path) { return resolve(path || process.env.WORKBENCH_CONFIG || DEFAULT_CONFIG); }
export function loadConfig(path, visited = new Set()) {
  const file = configPath(path);
  if (visited.has(file) || visited.size >= 4) fail('CONFIG_POINTER_LOOP', '配置指针循环，未启动。');
  visited.add(file);
  if (!existsSync(file)) fail('NOT_INITIALIZED', '尚无配置。请先执行 init；日常启动不会自动建库。', 503);
  let c; try { c = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { fail('CONFIG_INVALID', '配置 JSON 无法读取。'); }
  if (c.format === 'workbench-config-pointer' && Object.keys(c).sort().join() === 'format,target' && typeof c.target === 'string' && isAbsolute(c.target)) return loadConfig(c.target, visited);
  keys(c, ['configVersion', 'host', 'port', 'dataDir', 'displayTimeZone', 'info', 'backup', 'hotvideo', 'creator', 'health'], 'config');
  if (c.configVersion !== 1 || c.host !== '127.0.0.1' || !Number.isInteger(c.port) || c.port < 1024 || c.port > 65535) fail('CONFIG_INVALID', '只支持 configVersion=1、127.0.0.1 与 1024–65535 的固定端口。');
  if (typeof c.dataDir !== 'string' || !c.dataDir) fail('CONFIG_INVALID', 'dataDir 必须指定本地目录。');
  if (/^(\\\\|\/\/)/.test(c.dataDir)) fail('CONFIG_INVALID', '记录库不得放在 UNC／网络共享路径。');
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: c.displayTimeZone }).format(); } catch { fail('CONFIG_INVALID', 'displayTimeZone 无效。'); }
  keys(c.info, ['enabled', 'scope', 'distro', 'databasePath', 'timeoutMs'], 'info');
  if (typeof c.info.enabled !== 'boolean' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(c.info.scope || '') || !/^[a-zA-Z0-9_.-]{1,80}$/.test(c.info.distro || '') || typeof c.info.databasePath !== 'string' || !c.info.databasePath.startsWith('/') || c.info.databasePath.includes('\0') || !Number.isInteger(c.info.timeoutMs) || c.info.timeoutMs < 1000 || c.info.timeoutMs > 60000) fail('CONFIG_INVALID', 'Info 配置无效；只接受固定 WSL 路径与发行版。');
  keys(c.backup, ['automatic', 'keepDaily'], 'backup');
  if (typeof c.backup.automatic !== 'boolean' || !Number.isInteger(c.backup.keepDaily) || c.backup.keepDaily < 1 || c.backup.keepDaily > 90) fail('CONFIG_INVALID', '备份保留范围应为 1–90 个有变更日。');
  // V1 source defaults are in-memory additions; the user's 0.1.1 config is never rewritten.
  const localRoot = (value, fallback) => {
    const v = value ?? fallback;
    if (typeof v !== 'string' || !v || /^(\\\\|\/\/)/.test(v) || /[\0\r\n]/.test(v)) fail('CONFIG_INVALID', '来源根目录必须为本机目录，不能是 UNC 或命令。');
    return resolve(PROJECT_ROOT, v);
  };
  const hotvideo = { enabled: true, root: '../../hotvideo', indexTtlMs: 60000, ...c.hotvideo };
  const creator = { enabled: true, root: '../creator-data', timeoutMs: 15000, ...c.creator };
  const health = { enabled: true, infoRunnerRoot: '../info-web-runner', taskProbe: true, logTimeZone: 'Asia/Shanghai', staleAfterMinutes: null, infoFreshnessWarningHours: 3, infoFreshnessErrorHours: 6, douyinFreshnessErrorHours: 12, youtubeFreshnessErrorHours: 14, ...c.health };
  if (c.hotvideo !== undefined) keys(c.hotvideo, ['enabled','root','indexTtlMs'], 'hotvideo');
  if (c.creator !== undefined) keys(c.creator, ['enabled','root','timeoutMs'], 'creator');
  if (c.health !== undefined) keys(c.health, ['enabled','infoRunnerRoot','taskProbe','logTimeZone','staleAfterMinutes','infoFreshnessWarningHours','infoFreshnessErrorHours','douyinFreshnessErrorHours','youtubeFreshnessErrorHours'], 'health');
  if (![hotvideo.enabled, creator.enabled, health.enabled, health.taskProbe].every(v => typeof v === 'boolean')) fail('CONFIG_INVALID', '来源开关必须是布尔值。');
  if (!Number.isInteger(hotvideo.indexTtlMs) || hotvideo.indexTtlMs < 1000 || hotvideo.indexTtlMs > 300000 || !Number.isInteger(creator.timeoutMs) || creator.timeoutMs < 1000 || creator.timeoutMs > 60000) fail('CONFIG_INVALID', '来源读取超时／缓存时间无效。');
  if (!(health.staleAfterMinutes === null || Number.isInteger(health.staleAfterMinutes) && health.staleAfterMinutes >= 1 && health.staleAfterMinutes <= 525600)) fail('CONFIG_INVALID', '健康资料龄期只能为空或正整数分钟；不改变任务 SLA。');
  if (![health.infoFreshnessWarningHours,health.infoFreshnessErrorHours,health.douyinFreshnessErrorHours,health.youtubeFreshnessErrorHours].every(v=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=8760) || health.infoFreshnessWarningHours>=health.infoFreshnessErrorHours) fail('CONFIG_INVALID','内容新鲜度阈值无效。');
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: health.logTimeZone }).format(); } catch { fail('CONFIG_INVALID', '日志时区无效。'); }
  hotvideo.root = localRoot(hotvideo.root, '../../hotvideo');
  creator.root = localRoot(creator.root, '../creator-data');
  health.infoRunnerRoot = localRoot(health.infoRunnerRoot, '../info-web-runner');
  health.browserLogFile = join(process.env.LOCALAPPDATA || join(os.homedir(),'AppData','Local'),'gpt-browser','state','agent-profile-logon.log');
  const dataDir = resolve(dirname(file), c.dataDir);
  const parentRelation = relative(dataDir, PROJECT_ROOT);
  if ((!parentRelation.startsWith('..') && !isAbsolute(parentRelation)) || dataDir === dirname(dataDir)) fail('CONFIG_INVALID', 'dataDir 必须使用独立目录，不得指向工程或磁盘根。');
  return { ...c, hotvideo, creator, health, file, dataDir, recordsDir: join(dataDir, 'records'), backupsDir: join(dataDir, 'backups'), dbPath: join(dataDir, 'records', 'workbench.sqlite'), tokenPath: join(dataDir, 'records', 'access-token'), markerPath: join(dataDir, 'records', 'initialized.json'), lockPath: join(dataDir, 'records', 'instance.lock'), baseUrl: `http://127.0.0.1:${c.port}`, projectRoot: PROJECT_ROOT };
}
