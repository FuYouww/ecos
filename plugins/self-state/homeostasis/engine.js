// 情感引擎 AffectEngine（事件驱动 + 低频 tick）
// 回路逻辑（共识 §5）：事件不直接产生语言，事件先改变状态；状态再产生表达。
//
// §7 A 方案（owner 2026-11-03 拍板，见 IMPLEMENTATION.md §7.5 → R6）：
//   social 为「衰减型」驱动——随时间流逝衰减、每段交互回升；
//   久未互动 → level 低于 setpoint → 偏离超阈值 → 需求事件 →「想你了」由时间本身生发。
//   其余 drives 仍为「回归型」——向 setpoint 回归（原 v1 语义不变）。
//   注意：衰减速率用代码常量，不读 state.decay。旧 State 文件里 social.decay=0.010
//   是「回归速率」，若直接拿来当衰减系数，一小时内就会衰减殆尽；必须向后兼容。
//
// §9 R7（owner 问「回声机制可以做吗」）：回升改为「只补真实缺口、不过冲」，并在 tick
//   衰减后释放递减余韵（echo.js）。不改 needs 的单入口回路，不改 T2 权限边界。

import { createHomeostaticState, getDrive, clamp, PULSE_WINDOW } from './state.js'
import { appraise } from './appraisal.js'
import { consumeEchoes, ECHO_MIN_GAP } from './echo.js'

const TICK_MS_DEFAULT = 60_000 // 低频周期默认 60s（共识 §7.3：30s–5min）
const NEEDS_THRESHOLD = 0.18 // drive 偏离 setpoint 触发"需求事件"的阈值
const DEFAULT_RATE_LIMIT = { windowMs: 86_400_000, max: 2 } // 主动消息每日上限（代码层硬限频，兜底防刷屏；真实触发由内核节律决定，远低于此）

// A 方案：衰减型驱动集合（只改 social，其余不动，最小侵入）
export const DECAY_DRIVES = new Set(['social'])
// 3 天半衰期：从一次交互后的充足态出发，安静约 1.5–4 天（视 level）触发想念。
// 用半衰期而非裸系数，便于体感调参（IMPLEMENTATION.md §2 预留「观察 1–2 周再调」）。
export const SOCIAL_HALFLIFE_MIN = 4320
// 一段有来有回的交互，social 的回升基线（再乘以质量系数 0.5±0.5）。
export const SOCIAL_RECOVERY = 0.40

export class AffectEngine {
  constructor(state = null, opts = {}) {
    this.state = state || createHomeostaticState()
    this.tickMs = opts.tickMs ?? TICK_MS_DEFAULT
    this.threshold = opts.needsThreshold ?? NEEDS_THRESHOLD
    this.rateLimit = opts.rateLimit ?? DEFAULT_RATE_LIMIT
    this._sent = [] // 主动消息时间戳（滑动窗口）
  }

  // —— 事件驱动：改变状态，不产出语言 ——
  processEvent(event) {
    const { moodDelta, driveDeltas } = appraise(event, this.state)
    this.state.mood.valence = clamp(this.state.mood.valence + moodDelta.valence, -1, 1)
    this.state.mood.arousal = clamp(this.state.mood.arousal + moodDelta.arousal, 0, 1)
    for (const { name, delta } of driveDeltas) {
      const d = getDrive(this.state, name)
      if (d) d.level = clamp(d.level + delta, 0, 1)
    }
    // 仅记录脉冲摘要（source + 情绪增量），不存原文
    this.state.pulses.push({ t: Date.now(), source: event?.source ?? 'unknown', v: moodDelta.valence })
    if (this.state.pulses.length > PULSE_WINDOW) this.state.pulses.shift()
    this.state.updatedAt = new Date().toISOString()
    return this.state
  }

  // —— 低频 tick：衰减 + 偏离 setpoint 生成需求事件 ——
  tick(now = Date.now()) {
    const dtSec = Math.max(0, (now - Date.parse(this.state.updatedAt || new Date(now))) / 1000)
    const minutes = dtSec / 60
    // mood 向中性衰减：valence→0，arousal→基线 0.4
    this.state.mood.valence *= Math.exp(-0.02 * minutes)
    this.state.mood.arousal += (0.4 - this.state.mood.arousal) * (1 - Math.exp(-0.05 * minutes))
    // 驱动分两类：
    //   衰减型（social）：随时间向 0 衰减 → 久未互动时偏离 setpoint 逐渐增大
    //   回归型（其余）：向 setpoint 回归 → 偏离归零，不产生需求
    const decayFactor = Math.exp((-Math.LN2 * minutes) / SOCIAL_HALFLIFE_MIN)
    for (const d of this.state.drives) {
      if (DECAY_DRIVES.has(d.name)) {
        d.level = clamp(d.level * decayFactor, 0, 1)
      } else {
        d.level += (d.setpoint - d.level) * (1 - Math.exp(-d.decay * 6 * minutes))
      }
    }
    // R7：先衰减（想念由时间生发），再释放到期余韵（满足后的回甘）。
    // 顺序不可反——余韵只轻微抬升，不能把想念反向抹平；幅度上限见 echo.js。
    const echo = consumeEchoes(this.state, now)
    const needs = this.state.drives
      .filter((d) => Math.abs(d.level - d.setpoint) > this.threshold)
      .map((d) => ({ name: d.name, deviation: d.level - d.setpoint }))
    this.state.updatedAt = new Date(now).toISOString()
    return { needs, echo }
  }

  // —— 主动行为决策：未满足 drive 触发，受代码层硬限频约束 ——
  decideProactive(now = Date.now()) {
    const { needs } = this.tick(now)
    if (!needs.length) return { speak: false, reason: 'no-need' }
    this._sent = this._sent.filter((t) => now - t < this.rateLimit.windowMs)
    if (this._sent.length >= this.rateLimit.max) {
      return { speak: false, reason: 'rate-limited', needs, dailyUsed: this._sent.length, dailyMax: this.rateLimit.max }
    }
    const top = [...needs].sort((a, b) => Math.abs(b.deviation) - Math.abs(a.deviation))[0]
    return { speak: true, reason: top.name, need: top, dailyUsed: this._sent.length + 1, dailyMax: this.rateLimit.max }
  }

  markSent(now = Date.now()) {
    this._sent.push(now)
  }

  loadState(state) {
    if (state) this.state = state
    return this.state
  }

  snapshot() {
    return this.state
  }
}

// A 方案闭环的「回升半环」：一段交互发生 → 衰减型驱动回升 + 衰减时钟重置。
// 与 tick() 的「随时间衰减」配对。由 afterInteraction → runReflection 唯一入口调用，
// 与 tick 循环共用同一次 saveState 落盘，避免并发覆盖 homeostasis.md。
// quality 取反思估计的趋势 [-1,1]：无脉冲信号时为 0（factor=0.5，回升 0.20），
// 正趋势拉满、负趋势压低——不愉快的互动不该完全缓解想念。
//
// R7 新增可选 gapBefore（由 runReflection 传入回升前的真实缺口）：
//   - 传了 → 只补到 setpoint、不过冲；缺口 < ECHO_MIN_GAP 时完全不回升
//     （R6 的锯齿缺陷：自洽时也会 +0.20，凭空制造「过度满足」）。
//   - 不传 → 行为与 R6 完全一致（CLI / 旧调用方 / 既有断言零破坏）。
export function applyInteractionRecovery(state, { quality = 0.5, gapBefore = null, now = Date.now() } = {}) {
  const q = clamp(quality, -1, 1)
  const factor = 0.5 + 0.5 * q
  for (const name of DECAY_DRIVES) {
    const d = getDrive(state, name)
    if (!d) continue
    let delta = SOCIAL_RECOVERY * factor
    if (gapBefore !== null && Number.isFinite(gapBefore)) {
      const gap = Math.max(0, gapBefore)
      delta = gap < ECHO_MIN_GAP ? 0 : Math.min(delta, gap)
    }
    d.level = clamp(d.level + delta, 0, 1)
  }
  state.updatedAt = new Date(now).toISOString()
  return state
}
