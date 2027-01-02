/**
 * lib/engine.mjs —— 长期目标执行器的纯逻辑与持久化（不依赖宿主服务，可离线测）。
 *
 * 状态文件：<root>/goals.json（原子替换，保留 goals.json.bak）
 * 事件账本：<root>/events.jsonl（只追加）
 * 日志：    <root>/longgoal.log
 *
 * 目标生命周期：active → paused → active（人工 resume） / done / cancelled
 * 唤醒模式：daily（如 02:30）/ once（ISO 时间点）/ interval（每 N 分钟）
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

// 可移植：默认根目录 = 仓库根下 workspace/longgoal（lib/engine.mjs → 上三级）；DSH_LONGGOAL_DIR 可覆盖。
export const DEFAULT_ROOT = process.env.DSH_ROOT
  ? path.join(process.env.DSH_ROOT, 'workspace', 'longgoal')
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'workspace', 'longgoal')
export const WAKE_MARK = '[longgoal-wake:'
export const DEFAULT_WAKE_AT = '02:30'
export const DEFAULT_TIMEZONE = 'Asia/Shanghai'

export const DEFAULTS = {
  defaultResumeAt: DEFAULT_WAKE_AT,
  timeZone: DEFAULT_TIMEZONE,
  maxSteps: 60,
  maxConsecutiveFailures: 3,
  maxNoProgressWakes: 3,
  retryBaseMinutes: 5,
  retryMaxMinutes: 120,
  maxObjectiveChars: 4000,
  wakeStaleMs: 2 * 60 * 60 * 1000,
}

const TERMINAL = new Set(['done', 'cancelled'])

export function isTerminal(goal) {
  return !!goal && TERMINAL.has(goal.status)
}

export function nowIso(ms = Date.now()) {
  return new Date(ms).toISOString()
}

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.floor(n)
  if (i < min) return min
  if (i > max) return max
  return i
}

function cleanStrings(list, max = 20, eachMax = 500) {
  if (!Array.isArray(list)) return []
  return list
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .slice(0, max)
    .map((s) => s.slice(0, eachMax))
}

// ── 时区 / 唤醒时间算术 ──────────────────────────────────────────────

const dtfCache = new Map()
function dtf(tz) {
  let f = dtfCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    dtfCache.set(tz, f)
  }
  return f
}

export function normalizeClock(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (!m) return null
  const h = Number(m[1]), min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

export function partsInZone(ms, tz) {
  const out = {}
  for (const p of dtf(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value)
  }
  return out
}

function tzOffsetMs(ms, tz) {
  const p = partsInZone(ms, tz)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(ms / 1000) * 1000
}

export function zonedWallToEpoch(wall, tz) {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second || 0)
  const off1 = tzOffsetMs(guess, tz)
  let epoch = guess - off1
  const off2 = tzOffsetMs(epoch, tz)
  if (off2 !== off1) epoch = guess - off2
  return epoch
}

/** 下一个本地 HH:MM（严格在 nowMs 之后）。 */
export function nextDailyMs(clock, tz, nowMs) {
  const norm = normalizeClock(clock)
  if (!norm) throw new Error(`invalid clock time: ${clock}`)
  const [H, M] = norm.split(':').map(Number)
  const p = partsInZone(nowMs, tz)
  let candidate = zonedWallToEpoch({ year: p.year, month: p.month, day: p.day, hour: H, minute: M, second: 0 }, tz)
  if (candidate <= nowMs) {
    const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
    candidate = zonedWallToEpoch({
      year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(),
      hour: H, minute: M, second: 0,
    }, tz)
  }
  return candidate
}

export function formatLocal(iso, tz = DEFAULT_TIMEZONE) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return String(iso)
  try {
    const p = partsInZone(ms, tz)
    const pad = (n) => String(n).padStart(2, '0')
    return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} (${tz})`
  } catch {
    return iso
  }
}

/** 解析 create/edit 的唤醒配置。 */
export function resolveWakeConfig(args, config = {}, nowMs = Date.now()) {
  const cfg = { ...DEFAULTS, ...config }
  const tz = String(args.time_zone || args.timeZone || cfg.timeZone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE
  try { dtf(tz).format(new Date()) } catch { throw new Error(`unknown time_zone: ${tz}`) }
  const resumeAt = typeof (args.resume_at ?? args.resumeAt) === 'string' ? String(args.resume_at ?? args.resumeAt).trim() : ''
  const rawMode = String(args.wake_mode ?? args.wakeMode ?? '').trim()
  const intervalRaw = args.interval_minutes ?? args.intervalMinutes
  let mode = rawMode
  if (!mode) {
    if (intervalRaw !== undefined && intervalRaw !== null && intervalRaw !== '') mode = 'interval'
    else if (/^\d{1,2}:\d{2}$/.test(resumeAt)) mode = 'daily'
    else if (resumeAt) mode = 'once'
    else mode = 'daily'
  }
  if (mode === 'interval') {
    const minutes = clampInt(intervalRaw, NaN, 1, 7 * 24 * 60)
    if (!Number.isFinite(minutes)) throw new Error('wake_mode=interval requires interval_minutes >= 1')
    return { mode, intervalMinutes: minutes, timeZone: tz }
  }
  if (mode === 'daily') {
    const at = normalizeClock(resumeAt || cfg.defaultResumeAt || DEFAULT_WAKE_AT)
    if (!at) throw new Error('resume_at for daily wake must be HH:MM (24h)')
    return { mode, at, timeZone: tz }
  }
  if (mode === 'once') {
    if (!resumeAt) throw new Error('wake_mode=once requires resume_at as ISO datetime')
    const t = Date.parse(resumeAt)
    if (!Number.isFinite(t)) throw new Error('resume_at is not a valid datetime')
    if (t <= nowMs) throw new Error('resume_at must be in the future')
    return { mode, atIso: new Date(t).toISOString(), timeZone: tz }
  }
  throw new Error('wake_mode must be daily, once or interval')
}

/** 下一次唤醒（epoch ms）；没有则 null。 */
export function nextWakeMs(goal, nowMs = Date.now()) {
  const w = goal?.wake
  if (!w) return null
  if (w.mode === 'daily') return nextDailyMs(w.at, w.timeZone || DEFAULT_TIMEZONE, nowMs)
  if (w.mode === 'interval') return nowMs + Math.max(1, Number(w.intervalMinutes) || 1) * 60000
  if (w.mode === 'once') {
    const t = Date.parse(w.atIso)
    if (!Number.isFinite(t)) return null
    if (t > nowMs) return t
    if (!(goal.stats?.wakeDeliveries > 0)) return nowMs + 60000 // 错过的一次性唤醒：1 分钟后补一次
    return null
  }
  return null
}

// ── 目标构造与摘要 ────────────────────────────────────────────────────

export function makeGoalId(nowMs = Date.now()) {
  const d = new Date(nowMs)
  const p = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
  return `lg-${stamp}-${crypto.randomBytes(2).toString('hex')}`
}

export function makeGoal(args, { nowMs = Date.now(), config = {}, wake, sessionId, agentId = null } = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const title = String(args.title ?? '').trim()
  const objective = String(args.objective ?? '').trim()
  if (!title) throw new Error('title is required')
  if (!objective) throw new Error('objective is required')
  if (objective.length > cfg.maxObjectiveChars) throw new Error(`objective too long (max ${cfg.maxObjectiveChars})`)
  if (!sessionId) throw new Error('owner session is required (goal must be created by an agent in a session)')
  const deadlineRaw = args.deadline
  let deadlineAt = null
  if (deadlineRaw !== undefined && deadlineRaw !== null && String(deadlineRaw).trim() !== '') {
    const t = Date.parse(String(deadlineRaw))
    if (!Number.isFinite(t)) throw new Error('deadline is not a valid datetime')
    if (t <= nowMs) throw new Error('deadline must be in the future')
    deadlineAt = new Date(t).toISOString()
  }
  const ts = nowIso(nowMs)
  return {
    id: makeGoalId(nowMs),
    revision: 1,
    title: title.slice(0, 160),
    objective,
    successCriteria: cleanStrings(args.success_criteria ?? args.successCriteria, 12, 400),
    constraints: cleanStrings(args.constraints, 20, 400),
    status: 'active',
    pauseReason: null,
    createdAt: ts,
    updatedAt: ts,
    completedAt: null,
    cancelledAt: null,
    ownerSessionId: String(sessionId),
    createdBy: { sessionId: String(sessionId), agentId: agentId ? String(agentId) : null },
    wake: {
      ...wake,
      nextWakeAt: null,
      scheduleTaskId: null,
      lastTaskId: null,
      lastScheduledFor: null,
      lastDeliveredAt: null,
      lastWakeAt: null,
      inFlight: false,
      armed: false,
      armError: null,
      armedAt: null,
      nextWakeReason: null,
      wakeCount: 0,
      lastWakeResult: null,
    },
    progress: {
      percent: null,
      step: 0,
      lastSummary: '',
      nextStep: '',
      lastCheckpointAt: null,
      recentCheckpoints: [],
      completionEvidence: null,
    },
    stats: {
      wakeDeliveries: 0,
      wakeRuns: 0,
      totalWakeRuns: 0,
      wakeCompleted: 0,
      wakeFailed: 0,
      checkpoints: 0,
      consecutiveFailures: 0,
      noProgressWakes: 0,
      totalFailures: 0,
      lastFailureAt: null,
      lastError: null,
      lastWakeOutcome: null,
    },
    limits: {
      maxSteps: clampInt(args.max_steps ?? args.maxSteps, cfg.maxSteps, 1, 10000),
      maxConsecutiveFailures: clampInt(args.max_failures ?? args.maxFailures, cfg.maxConsecutiveFailures, 1, 100),
      maxNoProgressWakes: clampInt(args.max_no_progress ?? args.maxNoProgress, cfg.maxNoProgressWakes, 1, 100),
      deadlineAt,
      retryBaseMinutes: clampInt(cfg.retryBaseMinutes, 5, 1, 1440),
      retryMaxMinutes: clampInt(cfg.retryMaxMinutes, 120, 1, 7 * 24 * 60),
    },
    permissions: {
      allowedTools: cleanStrings(args.allowed_tools ?? args.allowedTools, 80, 80),
      denyTools: cleanStrings(args.deny_tools ?? args.denyTools, 80, 80),
    },
  }
}

export function summarizeGoal(goal, { detailed = false } = {}) {
  if (!goal) return null
  const base = {
    id: goal.id,
    revision: goal.revision,
    title: goal.title,
    objective: goal.objective,
    status: goal.status,
    pauseReason: goal.pauseReason,
    successCriteria: goal.successCriteria,
    constraints: goal.constraints,
    ownerSessionId: goal.ownerSessionId,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    progress: {
      percent: goal.progress.percent,
      step: goal.progress.step,
      summary: goal.progress.lastSummary,
      nextStep: goal.progress.nextStep,
      lastCheckpointAt: goal.progress.lastCheckpointAt,
    },
    wake: {
      mode: goal.wake.mode,
      at: goal.wake.at ?? null,
      atIso: goal.wake.atIso ?? null,
      intervalMinutes: goal.wake.intervalMinutes ?? null,
      timeZone: goal.wake.timeZone,
      nextWakeAt: goal.wake.nextWakeAt,
      nextWakeLocal: formatLocal(goal.wake.nextWakeAt, goal.wake.timeZone),
      scheduleTaskId: goal.wake.scheduleTaskId || null,
      wakeCount: goal.wake.wakeCount,
      lastDeliveredAt: goal.wake.lastDeliveredAt,
      lastWakeAt: goal.wake.lastWakeAt,
      inFlight: !!goal.wake.inFlight,
      armed: !!goal.wake.armed,
      armError: goal.wake.armError,
      nextWakeReason: goal.wake.nextWakeReason,
      lastWakeResult: goal.wake.lastWakeResult,
    },
    stats: goal.stats,
    limits: goal.limits,
    permissions: goal.permissions,
    completionEvidence: goal.progress.completionEvidence || null,
    cancelReason: goal.cancelReason || null,
  }
  if (detailed) {
    base.recentCheckpoints = goal.progress.recentCheckpoints
    base.completedAt = goal.completedAt
    base.cancelledAt = goal.cancelledAt
  }
  return base
}

export function stopCondition(goal, nowMs = Date.now(), config = {}) {
  const lim = goal.limits || {}
  if (lim.deadlineAt) {
    const t = Date.parse(lim.deadlineAt)
    if (Number.isFinite(t) && t <= nowMs) {
      return { code: 'deadline', message: `超过截止时间 ${lim.deadlineAt}` }
    }
  }
  if ((goal.stats?.wakeRuns || 0) >= (lim.maxSteps || 0)) {
    return { code: 'max_steps', message: `自动唤醒次数达到上限 ${lim.maxSteps}（人工 resume 会开启新一窗口）` }
  }
  if ((goal.stats?.consecutiveFailures || 0) >= (lim.maxConsecutiveFailures || 0)) {
    return { code: 'failure_limit', message: `连续失败 ${goal.stats.consecutiveFailures} 次（上限 ${lim.maxConsecutiveFailures}）` }
  }
  if ((goal.stats?.noProgressWakes || 0) >= (lim.maxNoProgressWakes || 0)) {
    return { code: 'no_progress', message: `连续 ${goal.stats.noProgressWakes} 次唤醒没有写入断点（上限 ${lim.maxNoProgressWakes}）` }
  }
  return null
}

export function retryDelayMinutes(goal, config = {}) {
  const lim = goal.limits || {}
  const base = Number(lim.retryBaseMinutes) > 0 ? Number(lim.retryBaseMinutes) : 5
  const max = Number(lim.retryMaxMinutes) > 0 ? Number(lim.retryMaxMinutes) : 120
  const fails = Math.max(1, Number(goal.stats?.consecutiveFailures) || 1)
  return Math.min(max, base * Math.pow(2, fails - 1))
}

// ── 宿主事件辅助 ──────────────────────────────────────────────────────

function snapshotEvents(agent) {
  try {
    const e = agent?.session?.snapshotEvents?.()
    return Array.isArray(e) ? e : []
  } catch { return [] }
}

function lastTurnStart(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn/start') return i
  }
  return 0
}

export function eventText(event) {
  const c = event?.data?.content ?? event?.content ?? event?.data?.message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n')
  const t = event?.data?.text ?? event?.text
  return typeof t === 'string' ? t : ''
}

export function hasDirectHumanInTurn(agent) {
  const events = snapshotEvents(agent)
  if (!events.length) return false
  const start = lastTurnStart(events)
  for (let i = start; i < events.length; i++) {
    const e = events[i]
    if (e?.type !== 'user/message') continue
    const kind = e?.data?.source?.kind ?? e?.source?.kind
    if (kind === 'user') return true
  }
  return false
}

export function currentWakeGoalId(agent) {
  const events = snapshotEvents(agent)
  if (!events.length) return null
  const start = lastTurnStart(events)
  for (let i = start; i < events.length; i++) {
    const e = events[i]
    if (e?.type !== 'user/message') continue
    const kind = e?.data?.source?.kind ?? e?.source?.kind
    if (kind !== 'schedule') continue
    const text = eventText(e)
    const m = /\[longgoal-wake:([A-Za-z0-9_-]+)\]/.exec(text)
    if (m) return m[1]
  }
  return null
}

/** 从一条定时投递的 user/message 里取 longgoal goalId。 */
export function wakeGoalIdFromEvent(event) {
  const kind = event?.data?.source?.kind ?? event?.source?.kind
  if (kind !== 'schedule') return null
  const m = /\[longgoal-wake:([A-Za-z0-9_-]+)\]/.exec(eventText(event))
  return m ? m[1] : null
}

// ── 注入文本 ──────────────────────────────────────────────────────────

export function renderGoalContext(state, maxChars = 1500) {
  const goals = Object.values(state?.goals || {}).filter((g) => g && g.status === 'active')
  if (!goals.length) return ''
  const lines = ['【长期目标 · 自动续跑中】调用 longgoal_status 可看完整断点与事件。']
  for (const g of goals.slice(0, 5)) {
    const p = g.progress || {}
    lines.push(`- ${g.id}｜${g.title}｜进度 step=${p.step || 0}${p.percent != null ? ` (${p.percent}%)` : ''}`)
    lines.push(`  目标：${String(g.objective).slice(0, 180)}`)
    if (p.lastSummary) lines.push(`  上一步：${String(p.lastSummary).slice(0, 180)}`)
    lines.push(`  下一步：${p.nextStep ? String(p.nextStep).slice(0, 180) : '（未记录）'}`)
    const nw = g.wake?.nextWakeAt ? formatLocal(g.wake.nextWakeAt, g.wake.timeZone) : (g.wake?.inFlight ? '本轮唤醒进行中' : '未排程')
    lines.push(`  下次唤醒：${nw}｜已唤醒 ${g.stats?.wakeDeliveries || 0} 次｜唤醒上限剩 ${Math.max(0, (g.limits?.maxSteps || 0) - (g.stats?.wakeRuns || 0))} 次`)
    if (g.pauseReason) lines.push(`  暂停原因：${g.pauseReason.code} ${g.pauseReason.message || ''}`)
    const crit = (g.successCriteria || []).slice(0, 3).join('；')
    if (crit) lines.push(`  验收：${crit.slice(0, 220)}`)
    if (p.criteriaProgress) lines.push(`  距验收：${String(p.criteriaProgress).slice(0, 180)}`)
  }
  let text = lines.join('\n')
  if (text.length > maxChars) text = text.slice(0, maxChars - 1) + '…'
  return text
}

export function wakePrompt(goal) {
  const lines = [
    `${WAKE_MARK}${goal.id}] 长期目标自动续跑`,
    `目标：${goal.title} —— ${String(goal.objective).slice(0, 400)}`,
    '',
  ]
  const crit = Array.isArray(goal.successCriteria) ? goal.successCriteria.slice(0, 6) : []
  if (crit.length) {
    lines.push('验收判据（只有它全部有外部证据才算完成；“本轮做完一小步”不算）：')
    crit.forEach((c, i) => lines.push(`  ${i + 1}. ${String(c).slice(0, 300)}`))
    lines.push('')
  }
  lines.push('这是宿主按计划投递的长期目标续跑，不是新任务。请：')
  lines.push('1) 先调用 longgoal_status(goal_id=...) 读取最新断点、下一步和限制；')
  lines.push('2) 从「下一步」继续推进；写回断点时：')
  lines.push('   · summary 第一句必须是「距验收还差：…」——逐条点名哪条未过、还差什么（已过要带证据）；')
  lines.push('   · 同时传 criteria_progress（如 "1:未过(差2次唤醒)；2:未过(无)"）；')
  lines.push('   · 没有轮次推进了任何一条判据的，本轮不算有进展（会记无进展）。');
  lines.push('3) 目标达成且证据充分 → longgoal_update(action="complete", goal_id=..., evidence="...")；');
  lines.push('4) 遇到自己解决不了的阻碍 → longgoal_update(action="pause", goal_id=..., reason="...")，等人工处理；');
  lines.push('5) 不要试图修改目标、上限、权限或下一次唤醒时间（这些需要人工授权）。未完成就写断点后结束本轮，下一班次会继续。');
  return lines.join('\n')
}

// ── 存储 ──────────────────────────────────────────────────────────────

export function storePaths(root = DEFAULT_ROOT) {
  return {
    root,
    file: path.join(root, 'goals.json'),
    bak: path.join(root, 'goals.json.bak'),
    events: path.join(root, 'events.jsonl'),
    log: path.join(root, 'longgoal.log'),
  }
}

export function emptyState() {
  return { version: 1, seq: 0, updatedAt: null, goals: {} }
}

function validState(obj) {
  return obj && typeof obj === 'object' && obj.goals && typeof obj.goals === 'object' && !Array.isArray(obj.goals)
}

export function loadState(root = DEFAULT_ROOT) {
  const p = storePaths(root)
  for (const file of [p.file, p.bak]) {
    try {
      if (!fs.existsSync(file)) continue
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (validState(obj)) return { ...emptyState(), ...obj, goals: obj.goals }
    } catch { /* 损坏就试下一个 */ }
  }
  return emptyState()
}

function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* ignore */ }
}

export function saveState(root, state) {
  const p = storePaths(root)
  fs.mkdirSync(p.root, { recursive: true })
  const next = { ...state, version: 1, updatedAt: new Date().toISOString() }
  const text = JSON.stringify(next, null, 2)
  const tmp = `${p.file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, text, 'utf8')
  try { if (fs.existsSync(p.file)) fs.copyFileSync(p.file, p.bak) } catch { /* 备份失败不挡主写 */ }
  let lastErr = null
  for (let i = 0; i < 8; i++) {
    try { fs.renameSync(tmp, p.file); return next } catch (e) {
      lastErr = e
      sleepMs(30 + i * 20)
    }
  }
  try { fs.unlinkSync(tmp) } catch { /* ignore */ }
  throw lastErr || new Error('saveState failed')
}

// ── R2 读-并-写：多写者安全合并（本轮仅新增，原 saveState 覆盖写保持不变）──
// 语义：先读盘上最新，goals 按 key 并集；同 key 冲突取 updatedAt 较新者（缺则调用方为准）；
//       seq 取两侧最大 +1。写盘仍走原子 tmp+rename+8 次退避+先 .bak，与原 saveState 同一路径。
function mergeGoals(diskGoals, callGoals) {
  const out = { ...(diskGoals || {}) }
  for (const [k, v] of Object.entries(callGoals || {})) {
    const d = out[k]
    if (!d) { out[k] = v; continue }
    const dU = String(d.updatedAt || d.at || '')
    const vU = String(v.updatedAt || v.at || '')
    if (vU >= dU) out[k] = v
  }
  return out
}

export function saveStateMerged(root, state) {
  const p = storePaths(root)
  const disk = loadState(root)
  const next = {
    ...state,
    goals: mergeGoals(disk.goals, state.goals),
    seq: Math.max(disk.seq || 0, state.seq || 0) + 1,
    version: 1,
    updatedAt: new Date().toISOString(),
  }
  fs.mkdirSync(p.root, { recursive: true })
  const text = JSON.stringify(next, null, 2)
  const tmp = `${p.file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, text, 'utf8')
  try { if (fs.existsSync(p.file)) fs.copyFileSync(p.file, p.bak) } catch { /* 备份失败不挡主写 */ }
  let lastErr = null
  for (let i = 0; i < 8; i++) {
    try { fs.renameSync(tmp, p.file); return next } catch (e) { lastErr = e; sleepMs(30 + i * 20) }
  }
  try { fs.unlinkSync(tmp) } catch { /* ignore */ }
  throw lastErr || new Error('saveStateMerged failed')
}

export function appendEvent(root, event) {
  const p = storePaths(root)
  try {
    fs.mkdirSync(p.root, { recursive: true })
    const line = JSON.stringify({ at: event.at || new Date().toISOString(), ...event })
    fs.appendFileSync(p.events, line + '\n', 'utf8')
    return true
  } catch { return false }
}

export function readEvents(root, { goalId = null, limit = 20 } = {}) {
  const p = storePaths(root)
  let lines = []
  try { lines = fs.readFileSync(p.events, 'utf8').split(/\r?\n/).filter(Boolean) } catch { return [] }
  const out = []
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const o = JSON.parse(lines[i])
      if (goalId && o.goalId !== goalId) continue
      out.push(o)
    } catch { /* 损坏行跳过 */ }
  }
  return out.reverse()
}
