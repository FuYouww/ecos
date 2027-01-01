// clients/workbuddy.client.mjs —— WorkBuddy 桌面客户端（deskvision 视觉通道）
//
// 为什么也是视觉通道（和 kimi 同一套经验）：
//   · UIA：Probe -Proc WorkBuddy 只回 3 个 Pane、0 个 Document 节点 —— Electron 没开无障碍，全盲。
//   · CDP：要带 --remote-debugging-port 重启（会关掉现有窗口、Electron 单实例锁），而且它积分常年低于 5%。
// 所以走「截图 + 键鼠」：点输入框 → 粘贴 → 回车 → 截答案是图，由读图的人判读。
//
// 2026-11-06 量坐标时的窗口：2404x1800 @ (180,0)。
// ⚠️ WorkBuddy 是 **agent 型**客户端：每轮先「准备运行环境」再「等待模型响应」，一轮常常 60~180 秒，
//    所以 waitReply 默认给到 180。它还有右侧文档面板，截图只取中间那列对话区。
import * as dv from '../lib/deskvision.mjs';

const PROC = 'WorkBuddy';

export default {
  id: 'workbuddy-desktop',
  label: 'WorkBuddy 桌面客户端（视觉通道）',
  order: 30,
  transport: 'deskvision',
  defaults: {
    transport: 'deskvision',
    proc: PROC,
    exe: 'E:\\workbudy\\WorkBuddy\\WorkBuddy.exe',
    profile: {
      // 输入框在中间那列底部（窗口比例；右侧是文档面板，别理它）
      composer: { fx: 0.43, fy: 0.874 },
      composerCandidates: [
        { fx: 0.43, fy: 0.874, strip: { x: 0.25, y: 0.795, w: 0.37, h: 0.105 } },
      ],
      sendBtn: { fx: 0.577, fy: 0.924 },
      // 只截中间那列对话区
      // 2026-11-26：0.245/0.38 把答案左半边裁掉了（实测只读到暗号尾巴）→ 放宽到 0.14 + 0.58
      answerRegion: { x: 0.14, y: 0.05, w: 0.58, h: 0.72 },
      // 不点「新建任务」：它开的是任务流而不是空白对话，容易点到别的面板
      newChatKey: null,
      newChatBtn: null,
    },
  },

  capabilities: {
    // 2026-11-26：从「只能看图」升成评审通道 —— 它不是聊天窗口而是 agent，能往工作区写文件，
    // 所以文字回读走「让它把答案原文写到约定路径，我们读文件」，不用 OCR（deskvision 明确不做 OCR）。
    review: true,
    checkin: false,
    readReply: 'file',
    newChat: false,
    metered: false,
    note: 'agent 型客户端，一轮 10~180 秒；回答靠写文件回读（readMode=file），图只作旁证',
  },

  async status(cfg) {
    const win = await dv.focusWindow(cfg.proc || PROC);
    if (!win.ok) return { ready: false, detail: win.error, hint: '启动 WorkBuddy' };
    return {
      ready: true,
      detail: `窗口 ${win.width}x${win.height}${win.foreground ? ' · 已在前台' : ''}（视觉通道）`,
      transport: 'deskvision',
    };
  },

  async activate() {
    return { ok: false, detail: '视觉通道不需要调试端口，把窗口打开即可' };
  },

  async ask(cfg, prompt, { waitReply = 180, newChat = false, replyFile = null } = {}) {
    // 文字回读协议（2026-11-26 加）：我们没法 OCR，但它是 agent —— 让它在回答的同时把原文写进约定路径，
    // 我们再读文件。路径由调用方给（review.mjs 会给），没给就落 workspace/tmp/ai-bridge/。
    const fs = await import('node:fs');
    const path = await import('node:path');
    const ROOT = 'C:/ecos';
    const outDir = path.join(ROOT, 'workspace', 'tmp', 'ai-bridge');
    fs.mkdirSync(outDir, { recursive: true });
    const target = replyFile || path.join(outDir, 'wb-reply-' + Date.now() + '.txt');
    // 上一轮残留会让「文件存在」变成假绿 —— 先清，并记住起点 mtime
    try { fs.unlinkSync(target); } catch {}
    const before = fs.existsSync(target) ? fs.statSync(target).mtimeMs : 0;

    const withRule = prompt +
      '\n\n【落盘（必须执行）】把你这轮回答的**完整原文**（Markdown 原样，不要改写、不要加"已写入"之外的任何说明）' +
      '写进这个文件（覆盖写、UTF-8）：' + target +
      '\n写完后，对话里只回一行：已写入';

    const r = await dv.ask(cfg.proc || PROC, withRule, {
      profile: cfg.profile || {},
      waitReply,
      stableSec: 6, // agent 型客户端中间会停顿，稳定要等久一点
      newChat,
    });

    // 等文件出现并写稳（agent 写盘常常晚于界面上那句"已完成"）
    let text = '';
    let readMode = 'none';
    const t0 = Date.now();
    let lastSize = -1;
    while (Date.now() - t0 < Math.min(waitReply * 1000, 150000)) {
      try {
        if (fs.existsSync(target)) {
          const st = fs.statSync(target);
          if (st.size > 0 && st.mtimeMs >= before && st.size === lastSize) {
            text = fs.readFileSync(target, 'utf8').trim();
            readMode = 'file';
            break;
          }
          lastSize = st.size;
        }
      } catch {}
      await new Promise(res => setTimeout(res, 1500));
    }

    return {
      ok: r.ok && (text.length > 0 || !!r.image),
      text,
      image: r.image,
      error: r.error || (text ? undefined : '没等到落盘文件'),
      meta: { ...(r.meta || {}), readMode, replyFile: target, chars: text.length },
    };
  },

  async checkin() {
    return { ok: false, detail: 'WorkBuddy 没有签到' };
  },
};
