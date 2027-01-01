// clients/doubao.client.mjs —— 豆包桌面客户端（UIA 通道，操控 0 token）
import * as uia from '../lib/uia.mjs';

const PROC = 'Doubao';

export default {
  id: 'doubao-desktop',
  label: '豆包桌面客户端',
  order: 10,
  transport: 'uia',
  defaults: {},

  capabilities: {
    review: true,
    checkin: false,
    readReply: true,
    newChat: true,
    metered: false,
    note: 'UIA 键鼠 + 剪贴板，读回的是无障碍树文本',
  },

  async status(cfg) {
    if (!uia.ps1Exists()) return { ready: false, detail: 'UIA 桥脚本不存在', hint: '检查 C:/ecos\\tools\\desktop-ai-bridge.ps1' };
    const n = await uia.procRunning(PROC);
    if (!n) return { ready: false, detail: '豆包没在运行', hint: `启动 ${cfg.exe || '豆包'}` };
    return { ready: true, detail: `在运行（${n} 进程）`, transport: 'uia' };
  },

  async activate() {
    return { ok: false, detail: 'UIA 通道无需激活，启动豆包即可' };
  },

  async ask(cfg, prompt, { waitReply = 240, newChat = false } = {}) {
    const r = await uia.ask(PROC, prompt, {
      waitReply,
      newChat,
      match: cfg.match || '',
      stableSec: 4,
    });
    return {
      ok: r.ok,
      text: r.text || '',
      error: r.error,
      meta: { transport: 'uia', proc: PROC, seconds: r.seconds, chars: r.chars, strategy: r.strategy, usd: 0 },
    };
  },

  async checkin() {
    return { ok: false, detail: '豆包签到不在桌面端，走浏览器 plan（checkin/plans.mjs）' };
  },
};
