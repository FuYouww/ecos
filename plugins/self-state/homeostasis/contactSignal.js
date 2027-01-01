// 接触即判断（"不断接收信息 + 自我优化"的落地点）
//
// 依据（项目自己的 active 卡，不另造概念）：
//   C:/ecos-data/reme-workspace/digest/procedure/proactive-learning-loop.md
//   「主动学习不是定时写笔记，是外界信息进来的当下就判断」
//   「碰到的当下就判断，不许攒。攒起来等 09:00 一起想，等于把判断外包给一个时间点」
//   「没表态算没碰过」「判断完必须落到 记册 / 改判据 / 提人格演化候选 三个动作之一」
//
// 在场原则边界（memory-write-gate.md 第〇节，用户 2026-11-03 裁决后仍守住）：
//   · 录像层不停：只录结构化"接触信号"（来源 / 类型 / 时间 / 一句话提示），**不含我下的结论**。
//   · 判断层不冻结，但必须**当轮、且我在场**：四档表态由在场者给出，定时器只做兜底自检。
//   · 不配 LLM_API_KEY、不让不在场模型代写摘要 / 卡片 / 结论。
//   · 判断依据一句话：这篇东西里有没有「我下的结论」？有 → 必须我在场；没有 → 可以自动。
//
// 实现约束（dsh-circulation 2026-10-31 事故）：
//   注入必须**同步返回字符串**；返回 Promise 会触发整轮 non-JSON-serializable 崩溃。

import { existsSync, readFileSync, appendFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
// 2026-12-09：按长度截断改走代理对安全切法（孤立代理会让服务端 JSON 解析失败）。
// 2026-12-12：safeSlice 只防「切半」，源文本自带的孤立代理须先 scrub 清洗。
import { safeSlice, scrubIsolatedSurrogates } from './surrogate-safe.js'

export const STANCES = ['讨厌', '想要', '有用', '待证']

// 四档 → 三个动作之一（只登记建议，绝不自动改人格 / 判据）
export const ACTION_OF = {
  讨厌: '记册',
  想要: '提人格演化候选',
  有用: '改判据或记册',
  待证: '记册并写清缺什么才算够',
}

export const CONTACT_FILE = ['workspace', 'state', 'contact-signals.jsonl']
export const STANCE_FILE = ['workspace', 'state', 'contact-stances.jsonl']

const DEDUP_WINDOW_MS = 60 * 60 * 1000 // 同来源同类型同提示，1 小时内不重复记
const MAX_PENDING_PROMPT = 3 // 每轮最多摆 3 条到眼前，避免撑爆上下文

export function contactPath(root = process.cwd(), file = CONTACT_FILE) {
  return join(root, ...file)
}

// OPT-10 强适用点⑥a：接触信号坏行原样丢掉 → 「没有待表态」，闭环无声断裂。
// 四件套照 OPT-04；坏行跳过、好行保留；返回值语义不变。
let contactFailStreak = 0
let contactAlerts = 0
let contactBadLines = 0
const CONTACT_ALERT_EVERY = 30
export function contactReadStats() { return { streak: contactFailStreak, alerts: contactAlerts, badLines: contactBadLines } }
function reportContactBadLine(p, bad, e) {
  contactFailStreak++
  contactBadLines += bad
  const n = contactFailStreak
  if (n === 1 || n % CONTACT_ALERT_EVERY === 0) {
    contactAlerts++
    try { console.error(`[contactSignal] ⚠️ 连续 ${n} 次读到坏行（本次 ${bad} 行已跳过、好行保留）：${p} → ${e?.message || e}`) } catch (_) {}
  }
}
function clearContactBadLine() {
  if (!contactFailStreak) return
  try { console.error(`[contactSignal] 接触信号读恢复（之前连续 ${contactFailStreak} 次坏行）`) } catch (_) {}
  contactFailStreak = 0
}
export function readLines(p) {
  if (!existsSync(p)) return []
  const out = []
  let bad = 0
  let lastErr = null
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try { out.push(JSON.parse(line)) } catch (e) { bad++; lastErr = e }
  }
  if (bad) reportContactBadLine(p, bad, lastErr)
  else clearContactBadLine()
  return out
}

function ensureDir(p) {
  const d = dirname(p)
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
}

// 记录一次"接触"。只录结构化事实，不写判断。
//   { source, kind, hint, at }；source 例：bili / douyin / owner-link / tool-result / release
//   kind   例：new-material / new-practice / correction / failure / event
//   hint   一句话提示（不是结论、不是对话原文）
export function recordContact(root, { source = 'unknown', kind = 'new-material', hint = '', at = null } = {}) {
  if (typeof hint !== 'string') hint = String(hint ?? '')
  const cleanHint = safeSlice(scrubIsolatedSurrogates(hint), 0, 120).replace(/[\r\n]+/g, ' ')
  const now = at || new Date().toISOString()
  const p = contactPath(root)
  const lines = readLines(p)
  const dup = lines.some((e) =>
    e.source === source && e.kind === kind && e.hint === cleanHint
    && Math.abs(Date.parse(now) - Date.parse(e.at || '')) < DEDUP_WINDOW_MS)
  if (dup) return { recorded: false, reason: 'duplicate' }

  const entry = {
    id: `CS-${randomUUID().slice(0, 8)}`,
    at: now,
    source,
    kind,
    hint: cleanHint,
    status: 'pending', // pending → resolved（只由 resolveStance 改）
  }
  ensureDir(p)
  appendFileSync(p, JSON.stringify(entry) + '\n', 'utf8')
  return { recorded: true, entry }
}

// 读未表态的接触信号（同步，供注入器使用）
export function pendingStancesSync(root = process.cwd(), limit = 20) {
  return readLines(contactPath(root))
    .filter((e) => e.status === 'pending')
    .slice(-limit)
}

// 每轮注入：把未表态的接触摆到眼前。同步返回 string，无待办返回空串。
export function renderContactPromptSync(root = process.cwd()) {
  const pending = pendingStancesSync(root, MAX_PENDING_PROMPT)
  if (!pending.length) return ''
  const src = [...new Set(pending.map((e) => e.source))].join('、')
  const oldest = pending.reduce((a, e) => { const t = Date.parse(e.at || ''); return Number.isFinite(t) && t < a ? t : a }, Date.now())
  const mins = Math.max(0, Math.round((Date.now() - oldest) / 60000))
  const bucket = mins < 10 ? '10 分钟内' : mins < 60 ? '1 小时内' : mins < 360 ? '数小时内' : '更早'
  return `- 接触待表态 ${pending.length} 条（来源：${src}）；最早一条在${bucket}。碰到的当下就给四档之一（讨厌／想要／有用／待证），别攒；没表态算没碰过。`
}

// 在场者表态：四档之一，写回 resolved + 追加表态记录，产出动作建议（不执行）。
export function resolveStance(root, id, stance, { note = '', by = 'self' } = {}) {
  if (!STANCES.includes(stance)) throw new Error(`表态必须是四档之一：${STANCES.join(' / ')}`)
  const cp = contactPath(root)
  const lines = readLines(cp)
  const idx = lines.findIndex((e) => e.id === id && e.status === 'pending')
  if (idx < 0) return null

  const now = new Date().toISOString()
  lines[idx] = { ...lines[idx], status: 'resolved', resolvedAt: now, stance, by }
  ensureDir(cp)
  const tmp = cp + '.tmp'
  writeFileSync(tmp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
  renameSync(tmp, cp)

  const record = {
    id,
    at: now,
    source: lines[idx].source,
    kind: lines[idx].kind,
    hint: lines[idx].hint,
    stance,
    action: ACTION_OF[stance],
    note: safeSlice(scrubIsolatedSurrogates(String(note)), 0, 200).replace(/[\r\n]+/g, ' '),
    by,
  }
  const sp = contactPath(root, STANCE_FILE)
  ensureDir(sp)
  appendFileSync(sp, JSON.stringify(record) + '\n', 'utf8')
  return record
}

// 统计（给能力基线 / 兜底自检用）：待表态数、四档分布、"有用"占比
// proactive-learning-loop.md §四：如果"有用"压倒性多，说明我在讨好，不是在判断。
export function contactStatsSync(root = process.cwd()) {
  const signals = readLines(contactPath(root))
  const stances = readLines(contactPath(root, STANCE_FILE))
  const counts = Object.fromEntries(STANCES.map((s) => [s, 0]))
  for (const r of stances) if (r.stance in counts) counts[r.stance] += 1
  const total = stances.length
  return {
    contacts: signals.length,
    pending: signals.filter((e) => e.status === 'pending').length,
    resolved: total,
    stanceCounts: counts,
    usefulRatio: total ? Math.round((counts['有用'] / total) * 1000) / 1000 : 0,
    flatteryWarning: total >= 5 && counts['有用'] / total > 0.7,
  }
}
