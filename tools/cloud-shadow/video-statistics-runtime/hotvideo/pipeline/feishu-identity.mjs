// 定时管线使用应用身份；用户身份只接受显式调试配置。
export function resolveFeishuIdentity(env = process.env) {
  const identity = env.HOTVIDEO_FEISHU_IDENTITY || 'bot';
  if (!['bot', 'user'].includes(identity)) throw new Error(`不支持的 HOTVIDEO_FEISHU_IDENTITY: ${identity}`);
  return identity;
}

export const FEISHU_IDENTITY = resolveFeishuIdentity();
