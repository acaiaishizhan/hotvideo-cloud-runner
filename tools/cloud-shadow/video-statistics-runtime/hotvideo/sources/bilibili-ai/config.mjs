import fs from 'node:fs';
import path from 'node:path';

const HOTVIDEO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const WORKSPACE_ROOT = path.resolve(HOTVIDEO_ROOT, '..');
const bundledVideoInfra = path.join(HOTVIDEO_ROOT, 'video-infra');

export default {
  videosDir: path.join(HOTVIDEO_ROOT, 'videos', 'bilibili-ai'),
  videoInfraCmd: 'python',
  videoInfraArgs: ['-m', 'video_infra'],
  videoInfraCwd: fs.existsSync(bundledVideoInfra)
    ? bundledVideoInfra
    : path.join(WORKSPACE_ROOT, 'video-infra'),
  videoInfraTimeoutMs: 600000,
  // 只做分析用，480p 封顶（2026-10-06 AhChoi 定）；分 P 视频由 video-infra 的 noplaylist 只取第 1P。
  videoInfraFormatId: 'bestvideo[height<=480]+bestaudio/best[height<=480]',
  feishuAttachmentField: null,
  feishuCoverField: '封面',
  sourceType: '科技/科技科普',
  activeWindowDays: 7,
  transcribeBeforeAnalyze: true,
  transcribeLanguage: 'auto',
  maxAnalyzeDurationSec: 4 * 60 * 60,
  maxAnalysisFailures: 2,
  // 专用浏览器（agent-profile）免登录打开 B站搜索页；裸接口匿名会被风控（-352 / v_voucher）。
  proxyBase: 'http://localhost:' + (process.env.CDP_PROXY_PORT || '3456'),
  pageWaitMs: 7000,
  // 2026-10-06 AhChoi 定的标签；Cursor、AI视频生成、DeepSeek、AI工具 已试过不用。
  searchTags: ['OpenAI', 'AI编程', 'Agent', '智能体', '大模型', '具身智能', 'Codex', 'Claude', '人工智能', 'ChatGPT', 'AIGC', 'AI'],
  searchOrder: 'stow',
  windowHours: 24,
  dateWindowHours: 24,
  maxPending: 30,
  radarJudge: {
    model: 'gpt-6.1-sol',
    effort: 'medium',
    threshold: 5,
    timeoutMs: 15 * 60 * 1000,
  },
};
