// 好奇探寻回路（P1）：把 L0 的 curiosity drive 接成执行动作
//
// 依据：docs/proactivity-system-v0.1-gap-analysis.md §4-B / §4-C
//   「我把『缺口』换成了『相关度』，把『想知道』换成了『用得上』；真正的缺口信号一条都没采」
//   「输出允许是『我不知道，而且这暂时没用』——这句话必须能说出口」
//   「每周固定 20% 的队列配额，relevance 因子强制置 0」
// 理论：Loewenstein 1994 信息缺口理论（倒 U 型：太易没意思、太难放弃）；Berlyne diversive / specific curiosity。
//
// 边界（在场原则 / 防注入）：
//   · 只读 confusion-log 原文，**不改原文**、不编造结论、不把对话原文写进队列。
//   · 产出的是「待探寻项」（动作计划），真正检索由在场者执行；不在场时只排队不判断。
//   · 与「接触即判断」不冲突：那条管「接触当下的表态」，这条管「动机→探寻动作」。

import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { loadState } from './statefile.js'
import { getDrive } from './state.js'
// 2026-12-09：按长度截断改走代理对安全切法（孤立代理会让服务端 JSON 解析失败）。
// 2026-12-12：safeSlice 只防「切半」，源文本自带的孤立代理须先 scrub 清洗。
import { safeSlice, scrubIsolatedSurrogates } from './surrogate-safe.js'

export const GAP_FILE = ['workspace', 'curiosity', 'confusion-log.jsonl']
export const QUEUE_FILE = ['workspace', 'curiosity', 'queue.jsonl']

export const DEFAULT_USELESS_QUOTA = 0.2 // 20% 无用探索配额（relevance 强制 0）

// 倒 U 型：太易（cost low）没意思、太难（cost high）放弃，中间区间最高
const COST_U = { low: 0.5, mid: 1, high: 0.35 }
const IMPACT_W = { low: 0.4, mid: 0.8, high: 1 }
const KIND_RELEVANCE = {
  answered_wrong: 0.9,
  self_contradiction: 1,
  corrected: 0.95,
  self_deferral: 0.5,
  unknown: 0.5,
}

export function gapPath(root = process.cwd(), file = GAP_FILE) {
  return join(root, ...file)
}

// OPT-10 强适用点⑥b：好奇缺口坏行原样丢掉 → 「没有开放缺口」，探寻回路无声停摆。
// 四件套照 OPT-04；坏行跳过、好行保留；返回值语义不变。
let curiosityFailStreak = 0
let curiosityAlerts = 0
let curiosityBadLines = 0
const CURIOSITY_ALERT_EVERY = 30
export function curiosityReadStats() { return { streak: curiosityFailStreak, alerts: curiosityAlerts, badLines: curiosityBadLines } }
function reportCuriosityBadLine(p, bad, e) {
  curiosityFailStreak++
  curiosityBadLines += bad
  const n = curiosityFailStreak
  if (n === 1 || n % CURIOSITY_ALERT_EVERY === 0) {
    curiosityAlerts++
    try { console.error(`[curiosityLoop] ⚠️ 连续 ${n} 次读到坏行（本次 ${bad} 行已跳过、好行保留）：${p} → ${e?.message || e}`) } catch (_) {}
  }
}
function clearCuriosityBadLine() {
  if (!curiosityFailStreak) return
  try { console.error(`[curiosityLoop] 缺口读恢复（之前连续 ${curiosityFailStreak} 次坏行）`) } catch (_) {}
  curiosityFailStreak = 0
}
export function readJsonl(p) {
  if (!existsSync(p)) return []
  const out = []
  let bad = 0
  let lastErr = null
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try { out.push(JSON.parse(line)) } catch (e) { bad++; lastErr = e }
  }
  if (bad) reportCuriosityBadLine(p, bad, lastErr)
  else clearCuriosityBadLine()
  return out
}

function ensure(p) {
  const d = dirname(p)
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
}

const round3 = (x) => Math.round(x * 1000) / 1000

// 给一条缺口打分：倒 U 型 × 影响 × 相关度；useless 时相关度强制 0，只按新颖度×缺口
export function scoreGap(gap, { useless = false } = {}) {
  const cost = COST_U[gap.closure_cost] ?? 0.6
  const impact = IMPACT_W[gap.impact] ?? 0.6
  const rel = useless ? 0 : (KIND_RELEVANCE[gap.kind] ?? 0.5)
  const novelty = gap.kind === 'unknown' ? 0.7 : 0.5
  const core = round3(cost * impact)
  return {
    gapScore: core,
    relevance: rel,
    useless,
    score: round3(useless ? core * novelty : core * (0.4 + 0.6 * rel)),
  }
}

// 跑一步探寻：读 L0 curiosity 偏离 + open 缺口，生成待探寻项写 queue.jsonl
export async function runCuriosityStep(root = process.cwd(), { now = Date.now(), uselessQuota = DEFAULT_USELESS_QUOTA, maxItems = 5 } = {}) {
  const state = await loadState(root)
  const drive = state ? getDrive(state, 'curiosity') : null
  const deviation = drive ? round3((drive.setpoint ?? 0.6) - (drive.level ?? 0.5)) : 0

  const gaps = readJsonl(gapPath(root)).filter((g) => g.status === 'open' || g.status === 'probing')
  const queue = readJsonl(gapPath(root, QUEUE_FILE))
  const queuedGapIds = new Set(queue.filter((q) => q.status === 'queued').map((q) => q.gapId))

  if (!gaps.length && deviation <= 0) {
    return { acted: false, reason: 'no-open-gap-and-no-drive', deviation, queued: 0, items: [] }
  }

  const candidates = gaps.filter((g) => !queuedGapIds.has(g.id))
  const uselessSlots = Math.max(1, Math.round(candidates.length * uselessQuota))
  const scored = candidates.map((g, i) => {
    const useless = i < uselessSlots
    return { gap: g, ...scoreGap(g, { useless }) }
  }).sort((a, b) => b.score - a.score).slice(0, maxItems)

  const items = []
  const qp = gapPath(root, QUEUE_FILE)
  ensure(qp)
  for (const s of scored) {
    const item = {
      id: `CQ-${randomUUID().slice(0, 8)}`,
      created: new Date(now).toISOString(),
      source: 'curiosity-loop',
      drive: 'curiosity',
      deviation,
      gapId: s.gap.id,
      topic: safeSlice(scrubIsolatedSurrogates(String(s.gap.what || s.gap.gap || '未命名缺口')), 0, 100),
      gapScore: s.gapScore,
      relevance: s.relevance,
      useless: s.useless,
      action: 'probe', // 待在场者执行检索；不自动判断
      status: 'queued',
      hint: s.useless
        ? '允许「我不知道，而且这暂时没用」；只按缺口本身推进，不追相关度'
        : '针对已记录的缺口做一次检索 / 读源码，结论必须带出处',
    }
    appendFileSync(qp, JSON.stringify(item) + '\n', 'utf8')
    items.push(item)
  }

  return {
    acted: items.length > 0,
    reason: items.length ? 'queued' : 'all-gaps-already-queued',
    deviation,
    openGaps: gaps.length,
    uselessSlots,
    queued: items.length,
    items,
  }
}

// 只读状态（给 CLI / 能力基线用）
export function curiosityStatusSync(root = process.cwd()) {
  const queue = readJsonl(gapPath(root, QUEUE_FILE))
  return {
    queued: queue.filter((q) => q.status === 'queued').length,
    useless: queue.filter((q) => q.useless).length,
    total: queue.length,
    lastAt: queue.length ? queue[queue.length - 1].created : null,
  }
}
