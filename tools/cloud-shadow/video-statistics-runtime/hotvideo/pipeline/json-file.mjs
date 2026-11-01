import fs from 'node:fs';
import { publishedFileCommitted } from './workbench-output.mjs';
import path from 'node:path';

export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );

  try {
    const fd=fs.openSync(tempPath,'wx',0o600);
    try {fs.writeFileSync(fd,JSON.stringify(data,null,2),'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(tempPath, filePath);
    // Called only AFTER the published meta is complete and atomically installed.
    publishedFileCommitted(filePath,data);
  } catch (err) {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    throw err;
  }
}
