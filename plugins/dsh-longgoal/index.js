/**
 * dsh-longgoal —— 长期目标执行器（显式目标 + 持久断点 + 定时自动续跑）。
 *
 * 目标不是「一次长回复」：每条目标写进 <root>/goals.json，带明确目标/验收/约束、
 * 断点（上一步/下一步/产物）、预算与停止条件、权限白名单；由宿主 ctx.schedule
 * 在指定时间（默认每天 02:30，也可一次性 ISO 或每 N 分钟）把续跑提示投回目标
 * 所属会话。每轮结束由本插件判定成败、计进度、算下一次唤醒，并原子重排定时任务。
 *
 * 关键边界（安全）：
 *   · 只有当前轮次里存在真实用户消息（source.kind === 'user'）的顶层会话才能
 *     create / resume / cancel / edit / 人工 complete；定时唤醒轮（source.kind
 *     === 'schedule'）只能写 checkpoint、自请 pause、在给出 evidence 时 complete。
 *   · 唤醒轮按 permissions.allowedTools / denyTools 在 tools/execute 瀑布里硬拦
 *     （longgoal_* 自身永远放行；异常一律放行，绝不卡死主流程）。
 *   · 停止条件：deadline、max_steps（自动唤醒次数）、连续失败上限、连续无进展上限；
 *     命中即 pause 并删除下一次唤醒，必须人工 resume 才继续。
 *   · 失败重试：唤醒轮 turn/end 为 error/interrupted → 指数退避（5m 起，翻倍，封顶 120m），
 *     连续失败到上限转 pause。
 *   · 总开关：DSH_LONGGOAL=off 或 config.enabled === false。
 *
 * 配置（cordis.patch.yml 或默认）：
 *   defaultResumeAt: "02:30"  timeZone: "Asia/Shanghai"  maxSteps: 60
 *   maxConsecutiveFailures: 3  maxNoProgressWakes: 3
 *   retryBaseMinutes: 5  retryMaxMinutes: 120  reconcileMs: 60000
 * 根目录：DSH_LONGGOAL_DIR（默认 C:/ecos/workspace/longgoal）
 */
import path from 'node:path'
import * as fsNS from 'node:fs'
import { loadHostDeps } from './lib/hostdeps.mjs'
import * as E from './lib/engine.mjs'

const hostDeps = await loadHostDeps()
const defineTool = hostDeps.defineTool

export const name = 'longgoal'
export const VERSION = 'longgoal-20261221.1'
export const inject = ['tools', 'systemPrompt']
export const ROOT = process.env.DSH_LONGGOAL_DIR || E.DEFAULT_ROOT
export const LOG_FILE = path.join(ROOT, 'longgoal.log')

const CONFIG_DEFAULTS = {
  enabled: true,
  defaultResumeAt: E.DEFAULT_WAKE_AT,
  timeZone: E.DEFAULT_TIMEZONE,
  maxSteps: 60,
  maxConsecutiveFailures: 3,
  maxNoProgressWakes: 3,
  retryBaseMinutes: 5,
  retryMaxMinutes: 120,
  reconcileMs: 60000,
  wakeStaleMs: 2 * 60 * 60 * 1000,
}

function debug(line, file = LOG_FILE) {
  try {
    fsNS.mkdirSync(path.dirname(file), { recursive: true })
    fsNS.appendFileSync(file, `${new Date().toISOString()}  ${line}\n`, 'utf8')
  } catch { /* 日志写不了不影响主流程 */ }
}

function trimStr(v, max = 2000) {
  return String(v ?? '').trim().slice(0, max)
}

function parseExecutor(exec) {
  const agent = exec?.agent || null
  const sessionId = agent?.session?.id ?? exec?.sessionId ?? null
  return { agent, sessionId }
}

function isDirectHuman(exec, ctx) {
  const { agent } = parseExecutor(exec)
  if (!agent) return false
  try {
    const roots = ctx?.agents?.roots?.()
    if (Array.isArray(roots) && roots.length > 0 && !roots.includes(agent)) return false
    if (Array.isArray(roots) && roots.length === 0) return false
  } catch { /* 宿主没暴露 agents 就退回事件扫描 */ }
  return E.hasDirectHumanInTurn(agent)
}

function currentWakeId(exec, pendingBySession) {
  const { agent, sessionId } = parseExecutor(exec)
  const scanned = E.currentWakeGoalId(agent)
  if (scanned) return scanned
  if (sessionId && pendingBySession.has(sessionId)) return pendingBySession.get(sessionId).goalId
  return null
}

function outputSpec() {
  return {
    schema: { type: 'object', additionalProperties: true, properties: {} },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  }
}

export function apply(ctx, config = {}) {
  const cfg = { ...CONFIG_DEFAULTS, ...(config || {}) }
  const off = String(process.env.DSH_LONGGOAL || '').toLowerCase() === 'off' || cfg.enabled === false
  debug(`apply() v=${VERSION} off=${off} root=${ROOT}`)
  if (off) return

  let state = E.loadState(ROOT)
  let scheduleSvc = null
  try { scheduleSvc = (typeof ctx.get === 'function' ? ctx.get('schedule') : null) || ctx.schedule || null } catch { scheduleSvc = null }
  const pendingBySession = new Map()
  let queue = Promise.resolve()
  let reconcileTimer = null
  let applying = false

  function serialize(task) {
    const run = queue.then(() => task())
    queue = run.catch((e) => { debug(`serialize error: ${e?.message || e}`) })
    return run
  }

  function persist() {
    // 判据⑥ 接线：合并写（读盘并集 + seq=max+1），避免多实例/并发写覆盖丢目标。
    E.saveStateMerged(ROOT, state)
  }

  function append(evt) {
    if (!E.appendEvent(ROOT, evt)) debug(`event append failed: ${evt?.type}`)
  }

  function wakeInfo(goal) {
    return {
      armed: !!goal.wake.armed,
      nextWakeAt: goal.wake.nextWakeAt,
      nextWakeLocal: E.formatLocal(goal.wake.nextWakeAt, goal.wake.timeZone),
      scheduleTaskId: goal.wake.scheduleTaskId,
      armError: goal.wake.armError,
    }
  }

  async function cleanupTaskId(taskId, ownerSessionId) {
    if (!taskId || !scheduleSvc) return
    try { await scheduleSvc.edit({ id: taskId, action: 'delete' }, ownerSessionId) } catch (e) { debug(`delete schedule ${taskId} failed: ${e?.message || e}`) }
  }

  async function cancelTasksLocked(goal) {
    const ids = new Set([goal.wake.scheduleTaskId, goal.wake.lastTaskId].filter(Boolean))
    goal.wake.scheduleTaskId = null
    goal.wake.lastTaskId = null
    goal.wake.armed = false
    for (const id of ids) await cleanupTaskId(id, goal.ownerSessionId)
  }

  async function pauseGoalLocked(goal, reason, actor = 'system') {
    if (!goal || E.isTerminal(goal)) return goal
    const now = Date.now()
    goal.status = 'paused'
    goal.pauseReason = {
      code: String(reason?.code || 'paused'),
      message: String(reason?.message || ''),
      by: actor,
      at: E.nowIso(now),
    }
    goal.wake.nextWakeAt = null
    goal.wake.inFlight = false
    goal.updatedAt = E.nowIso(now)
    goal.revision += 1
    await cancelTasksLocked(goal)
    append({ type: 'paused', goalId: goal.id, code: goal.pauseReason.code, message: goal.pauseReason.message, actor })
    persist()
    debug(`paused ${goal.id} code=${goal.pauseReason.code} by=${actor} msg=${goal.pauseReason.message}`)
    return goal
  }

  async function armGoalLocked(goalId, { force = false, nextMsOverride = null, reason = 'schedule' } = {}) {
    const goal = state.goals[goalId]
    if (!goal || goal.status !== 'active') return null
    const now = Date.now()
    if (goal.wake.inFlight) return goal
    const stop = E.stopCondition(goal, now, cfg)
    if (stop) { await pauseGoalLocked(goal, stop, 'system'); return goal }

    if (!scheduleSvc) {
      goal.wake.armed = false
      goal.wake.armError = 'schedule service unavailable'
      persist()
      return goal
    }

    if (!force && goal.wake.scheduleTaskId) {
      let view = null
      try { view = await scheduleSvc.view({ id: goal.wake.scheduleTaskId }) } catch { view = null }
      if (view && view.status === 'active') {
        goal.wake.armed = true
        goal.wake.armError = null
        persist()
        return goal
      }
      await cancelTasksLocked(goal)
    } else if (force) {
      await cancelTasksLocked(goal)
    }

    let nextMs = nextMsOverride
    if (nextMs == null) nextMs = E.nextWakeMs(goal, now)
    if (nextMs == null) {
      await pauseGoalLocked(goal, { code: 'wake_exhausted', message: '没有下一次唤醒时间（一次性唤醒已完成）' }, 'system')
      return goal
    }
    goal.wake.nextWakeAt = E.nowIso(nextMs)
    goal.wake.nextWakeReason = reason
    goal.wake.armError = null

    const title = `长期目标 ${goal.id} · ${goal.title}`.slice(0, 120)
    try {
      const entry = await scheduleSvc.create({
        title,
        prompt: E.wakePrompt(goal),
        timing: { kind: 'at', at: goal.wake.nextWakeAt },
        target: { kind: 'session', sessionId: goal.ownerSessionId },
      }, goal.ownerSessionId)
      const taskId = entry?.id ?? entry?.record?.id ?? null
      goal.wake.scheduleTaskId = taskId
      goal.wake.armed = true
      goal.wake.armedAt = E.nowIso()
      goal.wake.armError = null
      append({ type: 'wake_armed', goalId, nextWakeAt: goal.wake.nextWakeAt, taskId, reason })
      debug(`armed ${goalId} next=${goal.wake.nextWakeAt} task=${taskId} reason=${reason}`)
    } catch (e) {
      const errText = String(e?.message || e).slice(0, 400)
      const changed = goal.wake.armError !== errText
      goal.wake.armed = false
      goal.wake.scheduleTaskId = null
      goal.wake.armError = errText
      if (changed) append({ type: 'wake_arm_failed', goalId, nextWakeAt: goal.wake.nextWakeAt, error: errText })
      debug(`arm failed ${goalId}: ${errText}`)
    }
    goal.updatedAt = E.nowIso()
    persist()
    return goal
  }

  async function finalizeWakeLocked(pending, reason) {
    const goal = state.goals[pending?.goalId]
    if (!goal) return
    if (!goal.wake.inFlight) {
      debug(`finalize ignored (not inFlight) ${pending.goalId}`)
      return
    }
    goal.wake.inFlight = false
    const now = Date.now()
    const ts = E.nowIso(now)
    const reasonKind = typeof reason === 'string' ? reason : String(reason?.kind || 'unknown')
    const errMsg = reason?.error?.message || reason?.message || ''
    await cancelTasksLocked(goal) // 清理已结束的上一班任务（含 lastTaskId）

    if (goal.status !== 'active') {
      goal.wake.lastWakeAt = ts
      goal.wake.lastWakeResult = { kind: reasonKind, error: errMsg || null }
      goal.updatedAt = ts
      persist()
      return
    }

    // 有验收判据的目标：本轮写了断点还不够，断点里必须写明 criteria_progress（推进了哪条判据）才算有进展；
    // 没有验收判据的旧目标沿用原行为（写断点即算进展）。
    const freshCheckpoint = !!(goal.progress.lastCheckpointAt &&
      Date.parse(goal.progress.lastCheckpointAt) >= (pending.deliveredAt - 500))
    const ckpts = Array.isArray(goal.progress.recentCheckpoints) ? goal.progress.recentCheckpoints : []
    const lastCkpt = ckpts.length ? ckpts[ckpts.length - 1] : null
    const ckptFresh = !!(lastCkpt && lastCkpt.at && Date.parse(lastCkpt.at) >= (pending.deliveredAt - 500))
    const hasCriteria = Array.isArray(goal.successCriteria) && goal.successCriteria.length > 0
    const progressMade = hasCriteria
      ? !!(freshCheckpoint && ckptFresh && lastCkpt.criteriaProgress)
      : freshCheckpoint
    goal.stats.wakeRuns = (goal.stats.wakeRuns || 0) + 1
    goal.stats.totalWakeRuns = (goal.stats.totalWakeRuns || 0) + 1
    goal.wake.lastWakeAt = ts
    goal.wake.lastWakeResult = { kind: reasonKind, error: errMsg || null, progressMade }
    goal.stats.lastWakeOutcome = reasonKind

    if (reasonKind === 'error') {
      goal.stats.wakeFailed = (goal.stats.wakeFailed || 0) + 1
      goal.stats.consecutiveFailures = (goal.stats.consecutiveFailures || 0) + 1
      goal.stats.totalFailures = (goal.stats.totalFailures || 0) + 1
      goal.stats.lastFailureAt = ts
      goal.stats.lastError = errMsg || 'turn error'
    } else if (reasonKind === 'completed') {
      goal.stats.wakeCompleted = (goal.stats.wakeCompleted || 0) + 1
      if (progressMade) {
        goal.stats.consecutiveFailures = 0
        goal.stats.noProgressWakes = 0
      } else {
        goal.stats.noProgressWakes = (goal.stats.noProgressWakes || 0) + 1
      }
    } else {
      // interrupted / unknown：按可重试失败处理，避免宿主崩溃或人工中断后状态卡死
      goal.stats.wakeFailed = (goal.stats.wakeFailed || 0) + 1
      goal.stats.consecutiveFailures = (goal.stats.consecutiveFailures || 0) + 1
      goal.stats.totalFailures = (goal.stats.totalFailures || 0) + 1
      goal.stats.lastFailureAt = ts
      goal.stats.lastError = errMsg || `turn ${reasonKind}`
    }
    append({
      type: 'wake_run', goalId: goal.id, outcome: reasonKind, progressMade,
      error: errMsg || null, wakeRuns: goal.stats.wakeRuns,
      consecutiveFailures: goal.stats.consecutiveFailures, noProgressWakes: goal.stats.noProgressWakes,
    })

    const stop = E.stopCondition(goal, now, cfg)
    if (stop) {
      goal.updatedAt = ts
      await pauseGoalLocked(goal, stop, 'limit')
      return
    }

    if (reasonKind !== 'completed') {
      const delay = E.retryDelayMinutes(goal, cfg)
      const nextMs = now + delay * 60000
      append({ type: 'wake_retry_scheduled', goalId: goal.id, delayMinutes: delay, nextWakeAt: E.nowIso(nextMs) })
      await armGoalLocked(goal.id, { force: true, nextMsOverride: nextMs, reason: 'retry' })
      return
    }

    const nextMs = E.nextWakeMs(goal, now)
    if (nextMs == null) {
      await pauseGoalLocked(goal, { code: 'wake_once_done', message: '一次性唤醒已执行，目标尚未标记完成' }, 'system')
      return
    }
    await armGoalLocked(goal.id, { force: true, nextMsOverride: nextMs, reason: 'schedule' })
  }

  async function reconcileLocked(reason = 'timer') {
    if (applying) return
    applying = true
    try {
      const now = Date.now()
      for (const goal of Object.values(state.goals)) {
        if (!goal || goal.status !== 'active') continue
        if (goal.wake.inFlight) {
          const delivered = Date.parse(goal.wake.lastDeliveredAt || '')
          const stale = Number(cfg.wakeStaleMs) > 0 ? Number(cfg.wakeStaleMs) : 7200000
          if (Number.isFinite(delivered) && now - delivered > stale) {
            debug(`stale inFlight ${goal.id} delivered=${goal.wake.lastDeliveredAt}; recovering`)
            await finalizeWakeLocked({ goalId: goal.id, deliveredAt: delivered }, { kind: 'interrupted', message: 'stale wake recovered' })
          }
          continue
        }
        const stop = E.stopCondition(goal, now, cfg)
        if (stop) { await pauseGoalLocked(goal, stop, 'system'); continue }
        if (!scheduleSvc) continue
        await armGoalLocked(goal.id, { force: false })
      }
      const activeCount = Object.values(state.goals).filter((g) => g && g.status === 'active').length
      if (reason !== 'timer' || activeCount > 0) debug(`reconcile done (${reason}) goals=${Object.keys(state.goals).length} active=${activeCount}`)
    } finally {
      applying = false
    }
  }

  async function onWakeDeliveredLocked(goalId, sessionId) {
    const goal = state.goals[goalId]
    if (!goal) return
    if (goal.status !== 'active') {
      append({ type: 'wake_ignored', goalId, reason: `status=${goal.status}`, sessionId })
      return
    }
    const now = Date.now()
    const ts = E.nowIso(now)
    goal.stats.wakeDeliveries = (goal.stats.wakeDeliveries || 0) + 1
    goal.wake.wakeCount = goal.stats.wakeDeliveries
    goal.wake.lastScheduledFor = goal.wake.nextWakeAt
    goal.wake.lastDeliveredAt = ts
    goal.wake.nextWakeAt = null
    goal.wake.inFlight = true
    if (goal.wake.scheduleTaskId) {
      goal.wake.lastTaskId = goal.wake.scheduleTaskId
      goal.wake.scheduleTaskId = null
    }
    goal.updatedAt = ts
    append({ type: 'wake_delivered', goalId, sessionId, wakeCount: goal.wake.wakeCount, scheduledFor: goal.wake.lastScheduledFor })
    persist()
    debug(`wake delivered ${goalId} session=${sessionId} count=${goal.wake.wakeCount}`)
  }

  function normalizeUpdateFields(goal, args, nowMs) {
    const changed = []
    if (args.title !== undefined) {
      const t = trimStr(args.title, 160)
      if (!t) throw new Error('title cannot be empty')
      if (t !== goal.title) { goal.title = t; changed.push('title') }
    }
    if (args.objective !== undefined) {
      const o = trimStr(args.objective, cfg.maxObjectiveChars || 4000)
      if (!o) throw new Error('objective cannot be empty')
      if (o !== goal.objective) { goal.objective = o; changed.push('objective') }
    }
    if (args.success_criteria !== undefined) {
      goal.successCriteria = (Array.isArray(args.success_criteria) ? args.success_criteria : []).map((s) => trimStr(s, 400)).filter(Boolean).slice(0, 12)
      changed.push('success_criteria')
    }
    if (args.constraints !== undefined) {
      goal.constraints = (Array.isArray(args.constraints) ? args.constraints : []).map((s) => trimStr(s, 400)).filter(Boolean).slice(0, 20)
      changed.push('constraints')
    }
    if (args.allowed_tools !== undefined || args.deny_tools !== undefined) {
      if (args.allowed_tools !== undefined) goal.permissions.allowedTools = (Array.isArray(args.allowed_tools) ? args.allowed_tools : []).map((s) => trimStr(s, 80)).filter(Boolean).slice(0, 80)
      if (args.deny_tools !== undefined) goal.permissions.denyTools = (Array.isArray(args.deny_tools) ? args.deny_tools : []).map((s) => trimStr(s, 80)).filter(Boolean).slice(0, 80)
      changed.push('permissions')
    }
    if (args.max_steps !== undefined) {
      const n = Math.floor(Number(args.max_steps))
      if (!(n >= 1)) throw new Error('max_steps must be >= 1')
      goal.limits.maxSteps = n; changed.push('max_steps')
    }
    if (args.max_failures !== undefined) {
      const n = Math.floor(Number(args.max_failures))
      if (!(n >= 1)) throw new Error('max_failures must be >= 1')
      goal.limits.maxConsecutiveFailures = n; changed.push('max_failures')
    }
    if (args.max_no_progress !== undefined) {
      const n = Math.floor(Number(args.max_no_progress))
      if (!(n >= 1)) throw new Error('max_no_progress must be >= 1')
      goal.limits.maxNoProgressWakes = n; changed.push('max_no_progress')
    }
    if (args.deadline !== undefined) {
      if (args.deadline === null || String(args.deadline).trim() === '') {
        goal.limits.deadlineAt = null; changed.push('deadline')
      } else {
        const t = Date.parse(String(args.deadline))
        if (!Number.isFinite(t)) throw new Error('deadline is not a valid datetime')
        if (t <= nowMs) throw new Error('deadline must be in the future')
        goal.limits.deadlineAt = new Date(t).toISOString(); changed.push('deadline')
      }
    }
    const wakeTouched = args.resume_at !== undefined || args.wake_mode !== undefined || args.interval_minutes !== undefined || args.time_zone !== undefined
    if (wakeTouched) {
      const wake = E.resolveWakeConfig({ ...args, resume_at: args.resume_at ?? null }, cfg, nowMs)
      if (wake.mode === 'daily') {
        goal.wake.mode = 'daily'; goal.wake.at = wake.at; delete goal.wake.atIso; delete goal.wake.intervalMinutes
      } else if (wake.mode === 'once') {
        goal.wake.mode = 'once'; goal.wake.atIso = wake.atIso; delete goal.wake.at; delete goal.wake.intervalMinutes
      } else {
        goal.wake.mode = 'interval'; goal.wake.intervalMinutes = wake.intervalMinutes; delete goal.wake.at; delete goal.wake.atIso
      }
      goal.wake.timeZone = wake.timeZone
      changed.push('wake')
    }
    return { changed, wakeTouched }
  }

  // ── 工具 ────────────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: 'longgoal_create',
    description: '创建一个跨天/跨会话的长期目标，并把它排进宿主定时唤醒（默认每天 02:30，也可指定一次性时间或间隔）。'
      + '目标、验收标准、约束、断点、限制与权限会被持久保存；每次定时唤醒后继续推进，直到完成/人工取消/触发停止条件。'
      + '只能在当前轮次有真实用户直接请求时调用；必须由用户明确提出长期目标（如“每天 2:30 自动做 X 直到完成”）。',
    parameters: {
      title: { type: 'string', required: true, description: '简短标题（<=160 字）' },
      objective: { type: 'string', required: true, description: '明确、可验收的目标描述' },
      success_criteria: { type: 'array', items: { type: 'string' }, description: '完成标准列表（可验证的条目）' },
      constraints: { type: 'array', items: { type: 'string' }, description: '约束/禁止事项' },
      resume_at: { type: 'string', description: '唤醒时间：HH:MM（每天，如 02:30）或 ISO 时间（一次性）；省略则用默认 02:30' },
      wake_mode: { type: 'string', enum: ['daily', 'once', 'interval'], description: '唤醒模式，可从 resume_at / interval_minutes 推断，通常省略' },
      interval_minutes: { type: 'number', description: 'wake_mode=interval 时的间隔分钟数（>=1）' },
      time_zone: { type: 'string', description: '时区，默认 Asia/Shanghai' },
      max_steps: { type: 'number', description: '自动唤醒轮次上限，默认 60；达到后暂停等人工 resume' },
      deadline: { type: 'string', description: '截止 ISO 时间；过期自动暂停' },
      allowed_tools: { type: 'array', items: { type: 'string' }, description: '自动唤醒轮允许使用的工具白名单（空=不限制）；longgoal_* 始终允许' },
      deny_tools: { type: 'array', items: { type: 'string' }, description: '自动唤醒轮禁止使用的工具黑名单' },
      max_failures: { type: 'number', description: '连续失败上限，默认 3' },
      max_no_progress: { type: 'number', description: '连续无进展唤醒上限，默认 3' },
    },
    output: outputSpec(),
    async execute(args, exec) {
      if (!isDirectHuman(exec, ctx)) throw new Error('longgoal_create requires a direct human message in the current top-level turn')
      const { agent, sessionId } = parseExecutor(exec)
      if (!sessionId) throw new Error('longgoal_create requires a live agent session')
      return await serialize(async () => {
        const nowMs = Date.now()
        const wake = E.resolveWakeConfig(args, cfg, nowMs)
        const goal = E.makeGoal(args, { nowMs, config: cfg, wake, sessionId, agentId: agent?.id })
        state.goals[goal.id] = goal
        state.seq = (state.seq || 0) + 1
        append({ type: 'created', goalId: goal.id, title: goal.title, actor: 'human', sessionId, wake })
        persist()
        await armGoalLocked(goal.id, { force: false, reason: 'created' })
        return { ok: true, goal: E.summarizeGoal(state.goals[goal.id]), wake: wakeInfo(state.goals[goal.id]) }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'longgoal_status',
    description: '查看长期目标状态：列出全部目标，或传 goal_id 查看某一目标的断点、进度、统计、限制、下一次唤醒和最近事件。只读操作。',
    parameters: {
      goal_id: { type: 'string', description: '目标 id；省略则列出全部目标' },
      recent_events: { type: 'number', description: '附带最近 N 条事件（1-50，默认 0）' },
    },
    output: outputSpec(),
    execute(args) {
      const limit = Math.max(0, Math.min(50, Math.floor(Number(args.recent_events) || 0)))
      if (args.goal_id) {
        const goal = state.goals[String(args.goal_id)]
        if (!goal) return { ok: false, error: `goal not found: ${args.goal_id}` }
        return {
          ok: true,
          now: E.nowIso(),
          scheduleAvailable: !!scheduleSvc,
          goal: E.summarizeGoal(goal, { detailed: true }),
          events: limit ? E.readEvents(ROOT, { goalId: goal.id, limit }) : undefined,
        }
      }
      const all = Object.values(state.goals)
      const rank = { active: 0, paused: 1, done: 2, cancelled: 3 }
      all.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || String(b.updatedAt).localeCompare(String(a.updatedAt)))
      const brief = (g) => ({
        id: g.id, title: g.title, status: g.status, revision: g.revision,
        percent: g.progress.percent, step: g.progress.step,
        nextStep: g.progress.nextStep || null,
        nextWakeAt: g.wake.nextWakeAt, nextWakeLocal: E.formatLocal(g.wake.nextWakeAt, g.wake.timeZone),
        armed: !!g.wake.armed, armError: g.wake.armError || null,
        pauseReason: g.pauseReason || null,
        wakeCount: g.stats.wakeDeliveries, wakeRuns: g.stats.wakeRuns, maxSteps: g.limits.maxSteps,
        lastCheckpointAt: g.progress.lastCheckpointAt,
      })
      return {
        ok: true,
        now: E.nowIso(),
        scheduleAvailable: !!scheduleSvc,
        counts: {
          active: all.filter((g) => g.status === 'active').length,
          paused: all.filter((g) => g.status === 'paused').length,
          done: all.filter((g) => g.status === 'done').length,
          cancelled: all.filter((g) => g.status === 'cancelled').length,
        },
        goals: all.map(brief),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'longgoal_update',
    description: '更新长期目标。action=checkpoint：写断点（summary/next_step/artifacts/percent），人工回合或自动唤醒轮都可；'
      + 'action=pause：暂停（自动唤醒轮也可自请暂停）；action=resume：人工恢复并开启新一窗口；'
      + 'action=complete：标记完成（自动唤醒轮必须给 evidence，人工可直接标）；action=cancel：人工终止；'
      + 'action=edit：人工修改目标/验收/权限/限制/唤醒时间（会重排下一次唤醒）。'
      + 'resume/cancel/edit 只能由真实用户直接请求触发；自动唤醒轮不得越权。',
    parameters: {
      goal_id: { type: 'string', required: true, description: '目标 id（来自 longgoal_status）' },
      action: { type: 'string', required: true, enum: ['checkpoint', 'pause', 'resume', 'complete', 'cancel', 'edit'], description: '操作类型' },
      expected_revision: { type: 'number', description: '可选：必须匹配当前 revision，防止并发覆盖' },
      summary: { type: 'string', description: 'checkpoint：这一步做了什么/结论' },
      next_step: { type: 'string', description: 'checkpoint：下一步做什么' },
      artifacts: { type: 'array', items: { type: 'string' }, description: 'checkpoint：产物路径/链接/记录' },
      percent: { type: 'number', description: 'checkpoint：0-100 进度（可选）' },
      criteria_progress: { type: 'string', description: 'checkpoint：逐条对照验收判据的进展（如 "1:未过(差2次唤醒)；2:未过(无)"）。目标有验收判据时必填，缺了本轮不算有进展' },
      reason: { type: 'string', description: 'pause/cancel：原因说明' },
      evidence: { type: 'string', description: 'complete：完成证据（自动唤醒轮必填）' },
      title: { type: 'string', description: 'edit：新标题' },
      objective: { type: 'string', description: 'edit：新目标描述' },
      success_criteria: { type: 'array', items: { type: 'string' }, description: 'edit：新验收标准' },
      constraints: { type: 'array', items: { type: 'string' }, description: 'edit：新约束' },
      resume_at: { type: 'string', description: 'edit：新唤醒时间 HH:MM 或 ISO' },
      wake_mode: { type: 'string', enum: ['daily', 'once', 'interval'], description: 'edit：唤醒模式' },
      interval_minutes: { type: 'number', description: 'edit：间隔分钟' },
      time_zone: { type: 'string', description: 'edit：时区' },
      max_steps: { type: 'number', description: 'edit：唤醒轮次上限' },
      deadline: { type: 'string', description: 'edit：截止 ISO 时间（传空串清除）' },
      allowed_tools: { type: 'array', items: { type: 'string' }, description: 'edit：唤醒轮工具白名单' },
      deny_tools: { type: 'array', items: { type: 'string' }, description: 'edit：唤醒轮工具黑名单' },
      max_failures: { type: 'number', description: 'edit：连续失败上限' },
      max_no_progress: { type: 'number', description: 'edit：连续无进展上限' },
    },
    output: outputSpec(),
    async execute(args, exec) {
      const goalId = trimStr(args.goal_id, 120)
      const action = trimStr(args.action, 20)
      const { sessionId } = parseExecutor(exec)
      return await serialize(async () => {
        const goal = state.goals[goalId]
        if (!goal) throw new Error(`goal not found: ${goalId}`)
        if (args.expected_revision !== undefined && args.expected_revision !== null &&
            Number(args.expected_revision) !== goal.revision) {
          throw new Error(`revision mismatch: expected ${args.expected_revision}, current ${goal.revision}`)
        }
        const human = isDirectHuman(exec, ctx)
        const inWake = currentWakeId(exec, pendingBySession) === goalId
        const actor = human ? 'human' : (inWake ? 'wake' : 'unknown')
        if (!human && !inWake) throw new Error('longgoal_update requires a direct human turn or the matching goal wake turn')
        const nowMs = Date.now()
        const ts = E.nowIso(nowMs)

        if (action === 'checkpoint') {
          if (goal.status !== 'active') throw new Error(`checkpoint requires an active goal (current: ${goal.status})`)
          const summary = trimStr(args.summary, 1200)
          const nextStep = trimStr(args.next_step, 1200)
          const criteriaProgress = trimStr(args.criteria_progress, 1200)
          if (!summary) throw new Error('checkpoint requires non-empty summary')
          goal.progress.step = (goal.progress.step || 0) + 1
          goal.progress.lastSummary = summary
          if (nextStep) goal.progress.nextStep = nextStep
          if (criteriaProgress) goal.progress.criteriaProgress = criteriaProgress
          goal.progress.lastCheckpointAt = ts
          const artifacts = (Array.isArray(args.artifacts) ? args.artifacts : []).map((x) => trimStr(x, 300)).filter(Boolean).slice(0, 20)
          if (args.percent !== undefined && args.percent !== null) {
            const p = Number(args.percent)
            if (Number.isFinite(p)) goal.progress.percent = Math.max(0, Math.min(100, Math.round(p)))
          }
          goal.progress.recentCheckpoints.push({
            at: ts, step: goal.progress.step, summary, nextStep: nextStep || null,
            artifacts, percent: goal.progress.percent, criteriaProgress: criteriaProgress || null,
          })
          if (goal.progress.recentCheckpoints.length > 12) goal.progress.recentCheckpoints.shift()
          goal.stats.checkpoints = (goal.stats.checkpoints || 0) + 1
          goal.updatedAt = ts
          goal.revision += 1
          append({ type: 'checkpoint', goalId, actor, step: goal.progress.step, summary, nextStep: nextStep || null, artifacts, percent: goal.progress.percent, criteriaProgress: criteriaProgress || null, sessionId })
          persist()
          return { ok: true, goal: E.summarizeGoal(goal), wake: wakeInfo(goal) }
        }

        if (action === 'pause') {
          if (E.isTerminal(goal)) throw new Error(`cannot pause a ${goal.status} goal`)
          if (goal.status === 'paused') return { ok: true, goal: E.summarizeGoal(goal), wake: wakeInfo(goal), alreadyPaused: true }
          await pauseGoalLocked(goal, { code: human ? 'human_pause' : 'self_pause', message: trimStr(args.reason, 600) || (human ? '人工暂停' : '自动唤醒自请暂停') }, actor)
          return { ok: true, goal: E.summarizeGoal(goal), wake: wakeInfo(goal) }
        }

        if (action === 'resume') {
          if (!human) throw new Error('resume requires a direct human request')
          if (goal.status !== 'paused') throw new Error(`resume requires a paused goal (current: ${goal.status})`)
          if (goal.limits.deadlineAt && Date.parse(goal.limits.deadlineAt) <= nowMs) {
            throw new Error('deadline has passed; edit deadline before resuming')
          }
          goal.status = 'active'
          goal.pauseReason = null
          goal.stats.wakeRuns = 0
          goal.stats.consecutiveFailures = 0
          goal.stats.noProgressWakes = 0
          goal.stats.lastError = null
          goal.updatedAt = ts
          goal.revision += 1
          append({ type: 'resumed', goalId, actor: 'human', sessionId })
          persist()
          await armGoalLocked(goalId, { force: true, reason: 'resume' })
          return { ok: true, goal: E.summarizeGoal(state.goals[goalId]), wake: wakeInfo(state.goals[goalId]) }
        }

        if (action === 'complete') {
          if (E.isTerminal(goal)) {
            if (goal.status === 'done') return { ok: true, goal: E.summarizeGoal(goal), wake: wakeInfo(goal), alreadyDone: true }
            throw new Error(`goal is ${goal.status}`)
          }
          const evidence = trimStr(args.evidence, 2000)
          if (!human && !evidence) throw new Error('autonomous complete requires non-empty evidence')
          goal.status = 'done'
          goal.pauseReason = null
          goal.completedAt = ts
          goal.progress.percent = 100
          if (evidence) goal.progress.completionEvidence = evidence
          goal.wake.nextWakeAt = null
          goal.wake.inFlight = false
          goal.updatedAt = ts
          goal.revision += 1
          await cancelTasksLocked(goal)
          append({ type: 'completed', goalId, actor, evidence: evidence || null, sessionId })
          persist()
          return { ok: true, goal: E.summarizeGoal(goal), wake: wakeInfo(goal) }
        }

        if (action === 'cancel') {
          if (!human) throw new Error('cancel requires a direct human request')
          if (E.isTerminal(goal)) return { ok: true, goal: E.summarizeGoal(goal), wake: wakeInfo(goal), alreadyTerminal: true }
          goal.status = 'cancelled'
          goal.cancelledAt = ts
          goal.pauseReason = null
          goal.cancelReason = trimStr(args.reason, 600) || null
          goal.wake.nextWakeAt = null
          goal.wake.inFlight = false
          goal.updatedAt = ts
          goal.revision += 1
          await cancelTasksLocked(goal)
          append({ type: 'cancelled', goalId, actor: 'human', reason: goal.cancelReason, sessionId })
          persist()
          return { ok: true, goal: E.summarizeGoal(goal), wake: wakeInfo(goal) }
        }

        if (action === 'edit') {
          if (!human) throw new Error('edit requires a direct human request')
          if (E.isTerminal(goal)) throw new Error(`cannot edit a ${goal.status} goal`)
          const { changed, wakeTouched } = normalizeUpdateFields(goal, args, nowMs)
          goal.updatedAt = ts
          goal.revision += 1
          append({ type: 'edited', goalId, actor: 'human', changed, sessionId })
          persist()
          if (goal.status === 'active' && wakeTouched) {
            await armGoalLocked(goalId, { force: true, reason: 'edit' })
          }
          return { ok: true, goal: E.summarizeGoal(state.goals[goalId]), wake: wakeInfo(state.goals[goalId]), changed }
        }

        throw new Error(`unknown action: ${action}`)
      })
    },
  }))

  // ── 动态上下文：任意会话都能看到进行中的长期目标断点 ───────────────
  try {
    if (typeof ctx.systemPrompt?.context === 'function') {
      const register = () => ctx.systemPrompt.context({
        name: 'longgoal:goals',
        text: () => E.renderGoalContext(state),
        interpolate: false,
        order: 540,
      })
      if (typeof ctx.effect === 'function') ctx.effect(register)
      else register()
    }
  } catch (e) { debug(`context register failed: ${e?.message || e}`) }

  // ── 会话事件：识别定时唤醒投递 + 轮次结束结算 ──────────────────────
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const type = event?.type || event?.kind || ''
        if (!type) return
        const sid = String(session?.id ?? session ?? '')
        if (type === 'user/message') {
          const goalId = E.wakeGoalIdFromEvent(event)
          if (!goalId) return
          pendingBySession.set(sid, { goalId, deliveredAt: Date.now() })
          serialize(() => onWakeDeliveredLocked(goalId, sid)).catch((e) => debug(`onWakeDelivered error: ${e?.message || e}`))
          return
        }
        if (type === 'turn/end') {
          const pending = pendingBySession.get(sid)
          if (!pending) return
          pendingBySession.delete(sid)
          const reason = event?.data?.reason ?? event?.reason ?? { kind: 'unknown' }
          serialize(() => finalizeWakeLocked(pending, reason)).catch((e) => debug(`finalizeWake error: ${e?.message || e}`))
        }
      } catch (e) { debug(`session event handler failed: ${e?.message || e}`) }
    })
  } catch (e) { debug(`ctx.on(session/event) failed: ${e?.message || e}`) }

  // ── 工具权限闸：自动唤醒轮按目标白/黑名单硬拦（瀑布） ─────────────
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('tools/execute', async (exec, next) => {
        let calledNext = false
        const runNext = async () => { calledNext = true; return await next() }
        try {
          const { agent, sessionId } = parseExecutor(exec)
          const toolName = String((exec && (exec.name || exec.toolName)) || '')
          if (!toolName) return await runNext()
          if (toolName.startsWith('longgoal_')) return await runNext()
          let goalId = E.currentWakeGoalId(agent)
          if (!goalId && sessionId && pendingBySession.has(sessionId)) goalId = pendingBySession.get(sessionId).goalId
          if (!goalId) return await runNext()
          const goal = state.goals[goalId]
          if (!goal || goal.status !== 'active') return await runNext()
          const allowed = goal.permissions?.allowedTools || []
          const denied = goal.permissions?.denyTools || []
          let violation = null
          if (denied.includes(toolName)) violation = `黑名单禁止工具 ${toolName}`
          else if (allowed.length > 0 && !allowed.includes(toolName)) violation = `白名单未允许工具 ${toolName}（允许：${allowed.join(', ')}）`
          if (!violation) return await runNext()
          const msg = `⛔ 【长期目标权限】当前是 ${goal.id} 的自动唤醒轮，${violation}。请改用允许的工具，或调用 longgoal_update(action="pause", reason="需要额外权限: ${toolName}") 等人工授权。`
          append({ type: 'tool_denied', goalId, tool: toolName, reason: violation, sessionId })
          debug(`tool denied ${toolName} on ${goalId}: ${violation}`)
          return { content: [{ type: 'text', text: msg }], isError: true, error: { message: msg } }
        } catch (e) {
          debug(`tools/execute guard error: ${e?.message || e}`)
          if (calledNext) throw e
          return await runNext()
        }
      })
    }
  } catch (e) { debug(`ctx.on(tools/execute) failed: ${e?.message || e}`) }

  // ── 调度服务就绪后接管唤醒排程 ────────────────────────────────────
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['schedule'], (scoped) => {
        try {
          scheduleSvc = scoped?.schedule || scoped?.get?.('schedule') || scheduleSvc
          debug(`schedule service ready (${!!scheduleSvc})`)
          serialize(() => reconcileLocked('schedule-ready')).catch((e) => debug(`reconcile error: ${e?.message || e}`))
        } catch (e) { debug(`schedule inject callback failed: ${e?.message || e}`) }
      })
    }
  } catch (e) { debug(`ctx.inject(schedule) failed: ${e?.message || e}`) }

  // ── 周期对账：补漏排程、执行 deadline / 停滞恢复 ─────────────────
  const intervalMs = Math.max(5000, Number(cfg.reconcileMs) || 60000)
  reconcileTimer = setInterval(() => {
    serialize(() => reconcileLocked('timer')).catch((e) => debug(`reconcile timer error: ${e?.message || e}`))
  }, intervalMs)
  if (typeof reconcileTimer.unref === 'function') reconcileTimer.unref()
  if (typeof ctx.effect === 'function') {
    try { ctx.effect(() => () => { if (reconcileTimer) clearInterval(reconcileTimer) }) } catch { /* ignore */ }
  }
  // 启动时若 schedule 已可用先对一次账
  if (scheduleSvc) serialize(() => reconcileLocked('apply')).catch((e) => debug(`reconcile apply error: ${e?.message || e}`))
}
