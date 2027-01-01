// 回声机制（R7，2026-11-03）
// 解决 R6 遗留的「锯齿」问题：单向衰减 → 交互回升之后，"被回应过"这件事被一次性清零，
// 状态里不留任何痕迹。回声 = 需求被满足后留下的递减余响：
//   1) 数值余韵：几声按 1/2 递减的脉冲，在后续数小时内轻微回补 social（不抹平想念）；
//   2) 叙事回声：把「缺口被补上」写成结构化反思证据，进入自传体自述（由 reflection.js 完成）；
//   3) 条件门控：只有真的存在缺口（gap >= ECHO_MIN_GAP）才响；自洽时的寒暄不凭空制造满足。
//
// 设计约束：
//   - echoes 是 **可选增量字段**，不是 homeostasis@1 的必填结构。旧 homeostasis.md 无此字段，
//     全部读取都走 `Array.isArray(state?.echoes) ? ... : []`，余韵散尽后 delete 回原形态。
//   - 只依赖 state.js（clamp / getDrive），不 import engine.js / contextInjector.js，避免 ESM 循环依赖。
//   - 纯数据变换，无 I/O、无对外动作；T2 权限边界不变。
//   - 单个回声组总幅度 <= ECHO_GROUP_CAP；所有活跃组待释放总量 <= ECHO_ACTIVE_CAP，
//     防止连续多轮交互把 social 顶到 1 或制造刷屏。

import { clamp, getDrive } from './state.js'

// —— 可调参数（体感调参，改后重跑 homeostasis.test.mjs）——
export const ECHO_MIN_GAP = 0.02          // 缺口小于此：不算「需求被满足」，不回升、不回声
export const ECHO_MAX_PULSES = 3          // 一次满足最多 3 声
export const ECHO_HALFLIFE_MIN = 480      // 余韵整体半衰期（8h，远短于想念的 3 天）
export const ECHO_BASE_AMPLITUDE = 0.06  // 首声幅度，后续按 1/2 递减：0.06 / 0.03 / 0.015
export const ECHO_GROUP_CAP = 0.12       // 单组总幅度上限
export const ECHO_ACTIVE_CAP = 0.18      // 所有活跃组待释放总量上限
export const ECHO_MAX_GROUPS = 3         // 最多保留 3 组未散尽的余韵
// 释放时刻由半衰期派生：30min / 120min / 360min（即 1/16、1/4、3/4 个半衰期）
export const ECHO_RELEASE_MIN = [0.0625, 0.25, 0.75].map((f) => Math.round(f * ECHO_HALFLIFE_MIN))

const r3 = (n) => Math.round(n * 1000) / 1000
const r4 = (n) => Math.round(n * 10000) / 10000

function groupsOf(state) {
  return Array.isArray(state?.echoes) ? state.echoes : []
}

function pendingAmount(groups) {
  let sum = 0
  for (const g of groups) {
    for (const p of g?.pulses ?? []) {
      if (!p.done) sum += Number(p.amp) || 0
    }
  }
  return sum
}

/**
 * 一次「需求被满足」后登记余韵。纯数据变换，返回新回声组或 null（未满足 / 被限流）。
 * @param {object} state 稳态状态（会被原地修改 echoes 字段）
 * @param {{gapBefore?:number, quality?:number, now?:number, source?:string}} opts
 *   gapBefore = 回升前的 setpoint - level（真实缺口，>=0）
 *   quality   = 反思估计的趋势 [-1,1]，负向互动余响弱，=-1 时不回声
 */
export function emitEcho(state, { gapBefore = 0, quality = 0, now = Date.now(), source = 'interaction' } = {}) {
  if (!state || typeof state !== 'object') return null
  const gap = Math.max(0, Number(gapBefore) || 0)
  const q = clamp(Number(quality) || 0, -1, 1)
  if (gap < ECHO_MIN_GAP) return null // 门控 1：没缺口就不响

  const qFactor = 0.5 + 0.5 * q
  if (qFactor <= 0) return null // 门控 2：极负向互动不留余响

  const groups = groupsOf(state)
  if (groups.length >= ECHO_MAX_GROUPS) return null // 门控 3：余韵未散尽，不叠加新组
  if (pendingAmount(groups) >= ECHO_ACTIVE_CAP) return null // 门控 4：总量限流

  const createdAt = new Date(now).toISOString()
  const pulses = []
  let total = 0
  for (let i = 0; i < ECHO_MAX_PULSES; i += 1) {
    const amp = r4(ECHO_BASE_AMPLITUDE * Math.pow(0.5, i) * qFactor)
    if (total + amp > ECHO_GROUP_CAP) break
    total = r4(total + amp)
    pulses.push({
      index: i,
      dueAt: new Date(now + ECHO_RELEASE_MIN[i] * 60_000).toISOString(),
      amp,
      done: false,
    })
  }
  if (!pulses.length) return null

  const echo = {
    id: `echo-${now}-${groups.length}`,
    createdAt,
    source,
    gapBefore: r3(gap),
    quality: r3(q),
    pulses,
    released: 0,
    delivered: 0,
  }
  state.echoes = [...groups, echo]
  return echo
}

/**
 * tick 时释放到期脉冲。先由 engine.tick() 衰减 social，再调用本函数回补，
 * 顺序保证「余韵」只轻微抬升、不会把想念反向抹平。
 * @returns {{released:number, amount:number, active:number}}
 */
export function consumeEchoes(state, now = Date.now()) {
  const groups = groupsOf(state)
  if (!groups.length) return { released: 0, amount: 0, active: 0 }

  const social = getDrive(state, 'social')
  let released = 0
  let amount = 0
  for (const g of groups) {
    if (!Array.isArray(g.pulses)) continue
    for (const p of g.pulses) {
      if (p.done || Date.parse(p.dueAt) > now) continue
      p.done = true
      released += 1
      g.released = (g.released || 0) + 1
      g.delivered = r4((g.delivered || 0) + (Number(p.amp) || 0))
      if (social) {
        const before = social.level
        social.level = clamp(before + (Number(p.amp) || 0), 0, 1)
        amount = r4(amount + (social.level - before))
      }
    }
  }
  const left = groups.filter((g) => (g.released || 0) < (g.pulses?.length || 0))
  if (left.length) state.echoes = left
  else delete state.echoes // 散尽即回到无此字段的形态，旧文件零迁移
  return { released, amount, active: left.length }
}

/** 只读摘要，供注入器 / CLI / 报告使用；无 echoes 时安全返回全 0。 */
export function echoSummary(state, now = Date.now()) {
  const groups = groupsOf(state)
  if (!groups.length) {
    return { active: 0, pending: 0, amountPending: 0, hoursLeft: 0, lastFulfilledAt: null, totalDelivered: 0 }
  }
  let pending = 0
  let amountPending = 0
  let lastDue = 0
  let totalDelivered = 0
  for (const g of groups) {
    totalDelivered = r4(totalDelivered + (Number(g.delivered) || 0))
    for (const p of g?.pulses ?? []) {
      const t = Date.parse(p.dueAt)
      if (t > lastDue) lastDue = t
      if (!p.done) {
        pending += 1
        amountPending = r4(amountPending + (Number(p.amp) || 0))
      }
    }
  }
  return {
    active: groups.length,
    pending,
    amountPending: r3(amountPending),
    hoursLeft: lastDue > now ? Math.round(((lastDue - now) / 3_600_000) * 10) / 10 : 0,
    lastFulfilledAt: groups[groups.length - 1]?.createdAt ?? null,
    totalDelivered: r3(totalDelivered),
  }
}
