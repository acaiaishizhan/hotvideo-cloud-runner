import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli } from './video-statistics-shadow.mjs';

export function readScheduledWindow(file = fileURLToPath(new URL('./video-statistics-window.json', import.meta.url))) {
  const window = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (window.schemaVersion !== 1 || JSON.stringify(window.selectedSources) !== '["youtube-ai"]') throw new Error('SCHEDULED_SHADOW_MUST_SELECT_ONLY_YOUTUBE');
  return window;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath, outDir = 'tools/cloud-shadow/video-statistics-out/live', replayPath] = process.argv.slice(2);
  const window = readScheduledWindow();
  await runCli({ inputPath, outDir, replayPath, selectedSources: ['youtube-ai'], window });
}
