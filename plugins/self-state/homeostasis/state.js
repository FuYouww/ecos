// 稳态内核 · 纯数据结构（无 I/O）
// 对应共识 v2 §5 HomeostaticState。
// 借鉴：iCub 机器人稳态架构、Damasio 躯体标记、PAD 情绪空间（取 P/A 两维起步）。

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x))
}

// 初版驱动（共识 §7 默认基线，待 owner 确认）：
// social（社交满足）/ curiosity（好奇）/ rest（休息）。均为隐喻级变量。
//
// §7 A 方案（owner 2026-11-03 拍板）：social 是「衰减型」——初始为充足态（=setpoint），
// 随时间衰减、交互回升，久未互动 → 偏离增大 → 想念由时间本身生发；
// 其余两个仍是「回归型」——向 setpoint 回归。语义分支在 engine.js，不新增字段，
// 因此 homeostasis@1 的 State 结构不变、旧文件天然兼容。
export const DEFAULT_DRIVES = [
  { name: 'social',    level: 0.60, setpoint: 0.60, decay: 0.010, weight: 1.0 },
  { name: 'curiosity', level: 0.5, setpoint: 0.60, decay: 0.008, weight: 1.0 },
  // 2026-11-11 21:1x · rest.decay 0.006 → 0（本人当轮要求「借鉴人体 + 前辈实现」后改）
  // 为什么：回归型公式是 level += (setpoint-level)*(1-exp(-decay*6*minutes))，
  //   decay=0 时系数恒 0 → 引擎完全不碰 rest，它由 pump.mjs 按真实清醒时长驱动。
  //   原来 decay=0.006 时，任何外部写入每 10 分钟会被拉回 setpoint 约 30%，
  //   所以「喂进去的值」根本留不住 —— 这才是 rest 精确停在 0.55 的直接原因。
  // 依据：①人体 Borbély 双过程模型 Process S（τi=18.18h 上升 / τd=4.2h 下降）
  //       ②Ashby Homeo 的 Battery（hunger = 1 - level/capacity，critical_level 下才发力）
  { name: 'rest',      level: 0.5, setpoint: 0.55, decay: 0, weight: 1.0 },
]

export function createHomeostaticState(init = {}) {
  return {
    schema: 'homeostasis@1',
    // PAD 取 P(valence) / A(arousal) 两维；O(支配) 初版不引入
    mood: {
      valence: clamp(init?.mood?.valence ?? 0.0, -1, 1), // 愉悦度 [-1,1]
      arousal: clamp(init?.mood?.arousal ?? 0.4, 0, 1),  // 唤醒度 [0,1]
    },
    drives: (init?.drives ?? DEFAULT_DRIVES).map((d) => ({
      name: d.name,
      level: clamp(d.level, 0, 1),
      setpoint: clamp(d.setpoint ?? 0.6, 0, 1),
      decay: d.decay ?? 0.008,
      weight: d.weight ?? 1.0,
    })),
    attachment: {
      level: clamp(init?.attachment?.level ?? 0.3, 0, 1),
      trend: init?.attachment?.trend ?? 0, // 近 7 日增量，由反思管线维护（非实时计算）
    },
    // 最近事件脉冲滑动窗口——只存摘要（source + 情绪增量），不存原文（防注入）
    pulses: Array.isArray(init?.pulses) ? init.pulses.slice(-PULSE_WINDOW) : [],
    updatedAt: init?.updatedAt ?? new Date().toISOString(),
  }
}

export const PULSE_WINDOW = 20

export function getDrive(state, name) {
  return state.drives.find((d) => d.name === name) || null
}
