import fs from 'node:fs';
import path from 'node:path';

export function snapshotKey(snapshot) {
  if (!snapshot?.video_id || !snapshot?.refresh_run_id) {
    throw new Error('快照缺少 video_id 或 refresh_run_id');
  }
  return `${snapshot.video_id}\u0000${snapshot.refresh_run_id}`;
}

export function localDatePartition(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`无效 captured_at: ${value}`);
  const pad = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function snapshotPartitionPath(snapshotsDir, capturedAt) {
  return path.join(snapshotsDir, `${localDatePartition(capturedAt)}.jsonl`);
}

export function readSnapshotKeys(filePath) {
  if (!fs.existsSync(filePath)) return new Set();
  const keys = new Set();
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      keys.add(snapshotKey(JSON.parse(line)));
    } catch (err) {
      throw new Error(`快照分区 ${filePath} 第 ${index + 1} 行损坏: ${err.message}`);
    }
  }
  return keys;
}

export function appendInteractionSnapshot(snapshotsDir, snapshot) {
  const filePath = snapshotPartitionPath(snapshotsDir, snapshot.captured_at);
  const key = snapshotKey(snapshot);
  if (readSnapshotKeys(filePath).has(key)) {
    return { appended: false, duplicate: true, filePath, key };
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd=fs.openSync(filePath,'a',0o600);
  try {fs.writeFileSync(fd, `${JSON.stringify(snapshot)}\n`, 'utf8');fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  return { appended: true, duplicate: false, filePath, key };
}

export function interactionSnapshot({
  videoId,
  refreshRunId,
  capturedAt = new Date().toISOString(),
  values = {},
  source,
}) {
  return {
    video_id: String(videoId),
    refresh_run_id: refreshRunId,
    captured_at: capturedAt,
    '播放量': values['播放量'] ?? null,
    '点赞数': values['点赞数'] ?? null,
    '评论数': values['评论数'] ?? null,
    '收藏数': values['收藏数'] ?? null,
    '分享数': values['分享数'] ?? null,
    '涨粉数': values['涨粉数'] ?? null,
    source,
  };
}
