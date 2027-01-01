// clients/kimi.client.mjs —— Kimi 桌面客户端（deskvision 通道：截图 + 键鼠）
//
// 为什么不是 UIA / CDP（都实测过，见 2026-11-04 与 2026-11-06 记录）：
//   · UIA：Probe -Proc Kimi 只回 14 个控件、0 个 Document 节点 —— Electron 没开渲染进程无障碍，全盲。
//   · CDP：带 --remote-debugging-port 启动进程直接 0（Kimi 校验 argv），封死。
//   · 剪贴板+快捷键本身没问题：11-06 实测输入框里能进字，桥却报「文本没进输入框」——是判定错，不是发送错。
// 现方案：截图定位 → 坐标点输入框 → 剪贴板粘贴 → 回车 → 截答案是图，由读图的人判读（不做 OCR 假成功）。
//
// 额度：Work（K3 进阶）本月额度用完后不可用；**极速/快速模式仍可对话**，所以本通道点的是 Chat 页签。
import * as dv from '../lib/deskvision.mjs';

const PROC = 'Kimi';

export default {
  id: 'kimi-desktop',
  label: 'Kimi 桌面客户端（视觉通道）',
  order: 20,
  transport: 'deskvision',
  defaults: {
    transport: 'deskvision',
    proc: PROC,
    exe: '__HOME__\\AppData\\Local\\Programs\\kimi-desktop\\Kimi.exe',
    // 全部是**窗口内相对比例**，2026-11-06 在 2626x1612 窗口上量的
    profile: {
      // 重启后 Kimi 会停在 Work 页签，所以必须先点回 Chat（这一步不能省）
      tab: { fx: 0.143, fy: 0.073 },
      composer: { fx: 0.60, fy: 0.858 },     // 有对话时的输入框（和 WorkBuddy 同一个结构位置）
      composerCandidates: [                 // 主用「有对话」布局；空会话（Ctrl+K 之后）输入框会浮到中间，做兜底
        { fx: 0.60, fy: 0.858, strip: { x: 0.30, y: 0.79, w: 0.58, h: 0.10 } },
        { fx: 0.588, fy: 0.552, strip: { x: 0.20, y: 0.44, w: 0.75, h: 0.22 } },
      ],
      sendBtn: { fx: 0.863, fy: 0.876 },    // 输入框右端的圆形发送键（与 WorkBuddy 同构：都在输入框右端）
      answerRegion: { x: 0.20, y: 0.06, w: 0.75, h: 0.70 }, // 消息区：整列对话（上方的 banner 无妨）
      newChatKey: '^k',                     // 需要新会话时才用；默认不开（见 ask 的 newChat=false）
    },
  },

  capabilities: {
    review: false,       // 答案以截图返回，进不了纯文本评审流水线（要视觉判读）
    checkin: false,
    readReply: 'vision', // 读回的是图，不是文字
    newChat: true,
    metered: false,
    note: 'Electron 不开无障碍 + 拒调试端口 → 走截图+键鼠；答案以 PNG 返回',
  },

  async status(cfg) {
    const win = await dv.focusWindow(cfg.proc || PROC);
    if (!win.ok) return { ready: false, detail: win.error, hint: '启动 Kimi 桌面客户端' };
    return {
      ready: true,
      detail: `窗口 ${win.width}x${win.height}${win.foreground ? ' · 已在前台' : ''}（视觉通道）`,
      transport: 'deskvision',
    };
  },

  async activate() {
    return { ok: false, detail: '视觉通道不需要调试端口，把 Kimi 窗口打开即可' };
  },

  async ask(cfg, prompt, { waitReply = 180, newChat = false } = {}) {
    // 默认**不**开新会话：有对话的布局和 WorkBuddy 同构（输入框在底部、发送键在右端），
    // 坐标只量一次就能用；空会话的输入框会浮到屏幕中间，反而多一种布局要照顾。
    const r = await dv.ask(cfg.proc || PROC, prompt, {
      profile: cfg.profile || {},
      waitReply,
      stableSec: 4,
      newChat,
    });
    return {
      ok: r.ok,
      text: '',              // 有意为空：这条通道只负责「看见」
      image: r.image,
      error: r.error,
      meta: r.meta,
    };
  },

  async checkin() {
    return { ok: false, detail: 'Kimi 桌面没有签到' };
  },
};
