/**
 * offline-test.mjs —— dsh-longgoal 离线自测
 *
 * 跑：node C:/ecos\plugins\dsh-longgoal\offline-test.mjs
 *
 * 不启动宿主、不碰生产目录：在临时目录里用假 ctx / 假 schedule 驱动真实插件代码，
 * 覆盖目标创建与授权、断点/进度、定时唤醒投递、成功重排、失败退避、无进展暂停、
 * 人工恢复/取消、工具权限瀑布、动态上下文、调度故障降级、存储/损坏回退。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as E from './lib/engine.mjs'
import { parameterSpecToJsonSchema, localDefineTool } from './lib/hostdeps.mjs'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'longgoal-offline-'))
process.env.DSH_LONGGOAL_DIR = ROOT
delete process.env.DSH_LONGGOAL

const mod = await import('./index.js')
const { apply } = mod

let pass = 0, fail = 0
function ok(cond, msg) {
  console.log(`${cond ? '✅' : '❌'}  ${msg}`)
  if (cond) pass++; else fail++
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg}${actual === expected ? '' : ` (got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)})`}`)
}
async function throws(fn, sub, msg) {
  let err = null
  try { await fn() } catch (e) { err = e }
  ok(!!err && (!sub || String(err.message).includes(sub)), `${msg}${err ? ` → ${String(err.message).slice(0, 90)}` : ' (did not throw)'}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond, timeout = 1500) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    try { if (await cond()) return true } catch { /* retry */ }
    await sleep(20)
  }
  try { return !!(await cond()) } catch { return false }
}
const readState = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'goals.json'), 'utf8'))
const readEvents = (n = 50) => E.readEvents(ROOT, { limit: n })

// ── 假 schedule 服务 ────────────────────────────────────────────────
function makeSchedule() {
  const tasks = new Map()
  const calls = []
  const ctl = { failCreate: false, failView: false }
  let n = 0
  return {
    ctl, tasks, calls,
    svc: {
      async create(req, actor) {
        calls.push({ op: 'create', req, actor })
        if (ctl.failCreate) throw new Error('fake schedule down')
        const id = `sched-${++n}`
        const task = { id, title: req.title, prompt: req.prompt, timing: req.timing, target: req.target, status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        tasks.set(id, task)
        return { ...task }
      },
      async view({ id }) {
        calls.push({ op: 'view', id })
        if (ctl.failView) throw new Error('fake view fail')
        const t = tasks.get(id)
        return t ? { ...t } : { id, code: 'schedule_not_found' }
      },
      async edit(req) {
        calls.push({ op: 'edit', req })
        if (req.action === 'delete') {
          const had = tasks.has(req.id)
          tasks.delete(req.id)
          return { id: req.id, deleted: had }
        }
        const t = tasks.get(req.id)
        if (!t) return { id: req.id, code: 'schedule_not_found' }
        Object.assign(t, req.patch || {}, { updatedAt: new Date().toISOString() })
        return { ...t }
      },
    },
  }
}

// ── 假 ctx ──────────────────────────────────────────────────────────
let disposers = []
function makeCtx(scheduleSvc) {
  const tools = new Map()
  const handlers = []
  let contextBlock = null
  const injectCallbacks = []
  const ctx = {
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name) } },
    systemPrompt: { context: (b) => { contextBlock = b; return () => {} } },
    on: (name, fn) => { handlers.push({ name, fn }); return () => {} },
    inject: (names, cb) => {
      if (Array.isArray(names) && names.includes('schedule') && scheduleSvc) {
        injectCallbacks.push(cb)
        try { cb({ schedule: scheduleSvc, get: (k) => (k === 'schedule' ? scheduleSvc : undefined) }) } catch { /* ignore */ }
      }
      return () => {}
    },
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return () => {}
    },
    // 故意不提供 agents：授权检查退回「当前轮次事件扫描」，与无 agents 的离线环境一致
  }
  const fire = (name, ...args) => {
    for (const h of handlers) if (h.name === name) h.fn(...args)
  }
  return { ctx, tools, handlers, fire, getContext: () => contextBlock, injectCallbacks }
}

function disposeAll() {
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
  disposers = []
}

function humanExec(sessionId = 'sess-1') {
  const agent = {
    id: 'agent-' + sessionId,
    session: {
      id: sessionId,
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请定义长期目标' }] } },
      ],
    },
  }
  return { agent }
}

function wakeExec(goalId, sessionId = 'sess-1') {
  const agent = {
    id: 'agent-' + sessionId,
    session: {
      id: sessionId,
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 2 } },
        { type: 'user/message', data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nreminder_prompt_json: "[longgoal-wake:${goalId}] 长期目标自动续跑"` }] } },
      ],
    },
  }
  return { agent }
}

function noContextExec(sessionId = 'sess-1') {
  const agent = {
    id: 'agent-' + sessionId,
    session: { id: sessionId, snapshotEvents: () => [{ type: 'turn/start', data: { turn: 3 } }] },
  }
  return { agent }
}

let current = null
async function fresh(config = {}, { withSchedule = true } = {}) {
  disposeAll()
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
  fs.mkdirSync(ROOT, { recursive: true })
  const sched = withSchedule ? makeSchedule() : null
  const f = makeCtx(sched?.svc || null)
  apply(f.ctx, { enabled: true, reconcileMs: 3600000, defaultResumeAt: '02:30', timeZone: 'Asia/Shanghai', ...config })
  await sleep(30)
  current = { ...f, sched }
  return current
}

const tool = (name) => current.tools.get(name)
const call = async (name, args, exec) => tool(name).execute(args, exec)
const activeTasksFor = (goalId) => [...(current.sched?.tasks.values() || [])].filter((t) => t.status === 'active' && t.prompt.includes(`[longgoal-wake:${goalId}]`))
const taskForGoal = (goalId) => activeTasksFor(goalId)[0] || null

async function deliverWake(goalId, sessionId = 'sess-1') {
  const task = taskForGoal(goalId)
  if (task) task.status = 'ended' // 模拟宿主投递后一次性任务结束
  const prompt = task?.prompt || `[longgoal-wake:${goalId}] 长期目标自动续跑`
  const evt = {
    type: 'user/message',
    data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(prompt)}` }] },
  }
  current.fire('session/event', { id: sessionId }, evt)
  await waitFor(() => {
    const s = readState()
    return s.goals[goalId]?.wake?.inFlight === true
  })
}
function endTurn(reason, sessionId = 'sess-1') {
  current.fire('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: typeof reason === 'string' ? { kind: reason } : reason } })
}

const FAR_FUTURE = () => new Date(Date.now() + 3 * 3600_000).toISOString()

// ── 1. 引擎纯函数：唤醒时间算术 ─────────────────────────────────────
{
  eq(E.normalizeClock('2:30'), '02:30', 'normalizeClock 2:30 → 02:30')
  eq(E.normalizeClock('24:00'), null, 'normalizeClock 24:00 invalid')
  const now = Date.parse('2026-12-20T12:00:00+08:00')
  const next = E.nextDailyMs('02:30', 'Asia/Shanghai', now)
  eq(new Date(next).toISOString(), '2026-12-20T18:30:00.000Z', '02:30 上海：中午之后 → 次日凌晨')
  const nowEarly = Date.parse('2026-12-20T01:00:00+08:00')
  eq(new Date(E.nextDailyMs('02:30', 'Asia/Shanghai', nowEarly)).toISOString(), '2026-12-19T18:30:00.000Z', '02:30 上海：凌晨 1 点 → 当天凌晨')
  eq(new Date(E.nextDailyMs('02:30', 'UTC', Date.parse('2026-12-20T01:00:00Z'))).toISOString(), '2026-12-20T02:30:00.000Z', '02:30 UTC：当天')
  eq(E.formatLocal('2026-12-20T18:30:00.000Z', 'Asia/Shanghai'), '2026-12-21 02:30 (Asia/Shanghai)', 'formatLocal 上海时间')

  const w1 = E.resolveWakeConfig({ resume_at: '2:30' }, {}, now)
  eq(w1.mode, 'daily', 'resume_at HH:MM → daily')
  eq(w1.at, '02:30', 'daily 时间补零')
  const w2 = E.resolveWakeConfig({ resume_at: FAR_FUTURE() }, {}, now)
  eq(w2.mode, 'once', 'resume_at ISO → once')
  const w3 = E.resolveWakeConfig({ interval_minutes: 90 }, {}, now)
  eq(w3.mode, 'interval', 'interval_minutes → interval')
  eq(w3.intervalMinutes, 90, 'interval 分钟保留')
  let bad = false
  try { E.resolveWakeConfig({ resume_at: '2020-01-01T00:00:00Z' }, {}, now) } catch { bad = true }
  ok(bad, 'once 过去时间被拒绝')
  bad = false
  try { E.resolveWakeConfig({ time_zone: 'Mars/Olympus' }, {}, now) } catch { bad = true }
  ok(bad, '未知时区被拒绝')

  const g = E.makeGoal({ title: 'T', objective: 'O', max_steps: 3 }, { nowMs: now, wake: w1, sessionId: 's1' })
  eq(E.nextWakeMs(g, now), E.nextDailyMs('02:30', 'Asia/Shanghai', now), 'nextWakeMs daily')
  eq(E.stopCondition({ ...g, limits: { ...g.limits, maxSteps: 3 }, stats: { ...g.stats, wakeRuns: 3 } }, now).code, 'max_steps', 'stopCondition max_steps')
  eq(E.stopCondition({ ...g, limits: { ...g.limits, deadlineAt: '2020-01-01T00:00:00Z' } }, now).code, 'deadline', 'stopCondition deadline')
  eq(E.stopCondition({ ...g, stats: { ...g.stats, consecutiveFailures: 3 } }, now).code, 'failure_limit', 'stopCondition failure_limit')
  eq(E.stopCondition({ ...g, stats: { ...g.stats, noProgressWakes: 3 } }, now).code, 'no_progress', 'stopCondition no_progress')
  eq(E.retryDelayMinutes({ limits: { retryBaseMinutes: 5, retryMaxMinutes: 120 }, stats: { consecutiveFailures: 1 } }), 5, 'retry 第 1 次 5 分钟')
  eq(E.retryDelayMinutes({ limits: { retryBaseMinutes: 5, retryMaxMinutes: 120 }, stats: { consecutiveFailures: 3 } }), 20, 'retry 第 3 次 20 分钟')
  eq(E.retryDelayMinutes({ limits: { retryBaseMinutes: 5, retryMaxMinutes: 12 }, stats: { consecutiveFailures: 9 } }), 12, 'retry 封顶 12 分钟')
  ok(E.wakePrompt(g).includes(`[longgoal-wake:${g.id}]`), 'wakePrompt 带唤醒标记')
}

// ── 2. 注册与空状态 ────────────────────────────────────────────────
{
  await fresh()
  eq(current.tools.size, 3, '注册 3 个 longgoal 工具')
  ok(['longgoal_create', 'longgoal_status', 'longgoal_update'].every((n) => current.tools.has(n)), '工具名齐全')
  const block = current.getContext()
  ok(!!block && block.name === 'longgoal:goals' && block.order === 540 && block.interpolate === false, '动态上下文 longgoal:goals 注册参数正确')
  eq(block.text(), '', '无目标时动态上下文为空串')
  const st = await call('longgoal_status', {}, humanExec())
  eq(st.counts.active, 0, '初始 active 目标为 0')
  ok(st.scheduleAvailable === true, 'status 报告 schedule 可用')
  const log = fs.readFileSync(path.join(ROOT, 'longgoal.log'), 'utf8')
  ok(log.includes('apply() v=longgoal-20261221.1'), 'apply 日志写入（版本 longgoal-20261221.1）')
}

// ── 2b. hostdeps：rc.3 parameters 映射编译为标准 JSON Schema ──────────
{
  // 实机 2026-12-20 18:00 自醒 400：桌面宿主无 dsh-tools 时走本地 localDefineTool，
  // 旧实现把 `{title:{type:'string',required:true}}` 原样交给模型 API。这里锁死修复形状。
  const s = parameterSpecToJsonSchema({
    title: { type: 'string', required: true, description: '短标题' },
    objective: { type: 'string', required: true },
    success_criteria: { type: 'array', items: { type: 'string' } },
    max_steps: { type: 'number' },
  })
  eq(s.type, 'object', 'schema 编译：顶层 type=object')
  ok(Array.isArray(s.required) && s.required.length === 2 && s.required.includes('title') && s.required.includes('objective'), 'schema 编译：required 提升为数组')
  eq(s.properties.title.type, 'string', 'schema 编译：title 保持 {type:string}')
  ok(!('required' in s.properties.title), 'schema 编译：字段级 required 已剥离')
  ok(s.properties.success_criteria.type === 'array' && s.properties.success_criteria.items.type === 'string', 'schema 编译：数组 items 保留')
  ok(!('required' in s.properties.max_steps), 'schema 编译：可选字段不进 required')
  const already = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true }
  ok(parameterSpecToJsonSchema(already) === already, '已是整块 JSON Schema 原样返回')
  const out = localDefineTool({ name: 'probe', parameters: { a: { type: 'string', required: true } }, output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: () => '' } })
  ok(out.parameters.type === 'object' && out.parameters.required.join(',') === 'a', 'localDefineTool 兜底编译 parameters')
  await throws(() => localDefineTool({ name: 'bad', parameters: { a: { type: 'string' } }, output: { schema: { type: 'object' } } }), 'additionalProperties', 'localDefineTool 兜底校验 output.schema 缺 additionalProperties')
  ok(tool('longgoal_create').parameters.type === 'object', '已注册的 longgoal_create parameters 是标准 JSON Schema')
  ok(Array.isArray(tool('longgoal_create').parameters.required) && tool('longgoal_create').parameters.required.includes('title') && tool('longgoal_create').parameters.required.includes('objective'), 'longgoal_create 的 title/objective 提升到 required 数组')
  ok(!Object.values(tool('longgoal_create').parameters.properties).some((v) => v && v.required !== undefined), 'longgoal_create 参数 properties 不残留 required:true')
  ok(tool('longgoal_update').parameters.properties.action?.enum?.includes('checkpoint'), 'longgoal_update action 枚举保留')
}

// ── 3. 创建：需真实用户 + 落盘 + 排程 ──────────────────────────────
let goalA = null
{
  await fresh()
  await throws(() => call('longgoal_create', { title: 'x', objective: 'y' }, noContextExec()), 'direct human', '无用户消息的轮次不能创建')
  await throws(() => call('longgoal_create', { title: 'x', objective: 'y' }, wakeExec('lg-fake')), 'direct human', '定时唤醒轮不能创建')
  await throws(() => call('longgoal_create', { title: '', objective: 'y' }, humanExec()), 'title', '空标题被拒')
  await throws(() => call('longgoal_create', { title: 'x', objective: '' }, humanExec()), 'objective', '空目标被拒')
  await throws(() => call('longgoal_create', { title: 'x', objective: 'y', deadline: '2020-01-01T00:00:00Z' }, humanExec()), 'deadline', '过去截止时间被拒')

  const at = FAR_FUTURE()
  const r = await call('longgoal_create', {
    title: '修复全部红项', objective: '把体检红项清零并留证据',
    success_criteria: ['体检红项为 0', '测试通过'], constraints: ['不动生产账本'],
    resume_at: at, allowed_tools: ['read', 'edit', 'longgoal_status', 'longgoal_update'],
    deny_tools: ['pwsh'], max_steps: 2, max_failures: 2, max_no_progress: 2,
    deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
  }, humanExec())
  ok(r.ok === true, '创建返回 ok')
  goalA = r.goal
  eq(goalA.status, 'active', '新目标 active')
  eq(goalA.successCriteria.length, 2, '验收标准保存')
  eq(goalA.constraints[0], '不动生产账本', '约束保存')
  eq(goalA.limits.maxSteps, 2, 'max_steps 保存')
  eq(goalA.permissions.allowedTools.length, 4, 'allowed_tools 保存')
  eq(goalA.permissions.denyTools[0], 'pwsh', 'deny_tools 保存')
  eq(goalA.wake.nextWakeAt, at, 'nextWakeAt 为指定 ISO')
  ok(goalA.wake.armed === true && goalA.wake.scheduleTaskId, '已排程并记录 task id')
  const task = taskForGoal(goalA.id)
  ok(!!task, 'fake schedule 里有活跃任务')
  eq(task?.timing?.kind, 'at', '定时类型为 at')
  eq(task?.timing?.at, at, '定时时间等于 nextWakeAt')
  eq(task?.target?.kind, 'session', '投递目标是会话')
  eq(task?.target?.sessionId, 'sess-1', '投递目标为创建会话')
  ok(task?.prompt?.includes(`[longgoal-wake:${goalA.id}]`), '定时提示带唤醒标记')
  ok(task?.title?.includes(goalA.id), '定时任务名带目标 id')
  const disk = readState()
  eq(disk.goals[goalA.id].title, '修复全部红项', '状态已落盘')
  ok(fs.existsSync(path.join(ROOT, 'goals.json.bak')), '备份文件存在')
  ok(readEvents().some((e) => e.type === 'created' && e.goalId === goalA.id), '事件账本记录 created')
  ok(readEvents().some((e) => e.type === 'wake_armed' && e.goalId === goalA.id), '事件账本记录 wake_armed')
  const ctxText = current.getContext().text()
  ok(ctxText.includes(goalA.id) && ctxText.includes('修复全部红项'), '动态上下文出现 active 目标')

  const daily = await call('longgoal_create', { title: '每日巡检', objective: '每天推进一点', resume_at: '2:30' }, humanExec())
  eq(daily.goal.wake.mode, 'daily', '省略模式时 HH:MM → daily')
  eq(daily.goal.wake.at, '02:30', 'daily 时间规范为 02:30')
  ok(daily.goal.wake.nextWakeAt && daily.goal.wake.nextWakeAt.endsWith('Z'), 'daily 已计算下次唤醒')
  ok(daily.wake.nextWakeLocal.includes('02:30'), '状态含本地唤醒时间')
}

// ── 4. 断点/进度/状态查询/revision ──────────────────────────────────
{
  await fresh()
  const created = await call('longgoal_create', { title: '写报告', objective: '产出报告', resume_at: FAR_FUTURE(), max_steps: 5 }, humanExec())
  const id = created.goal.id
  await throws(() => call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: 'x' }, noContextExec()), 'requires', '无用户/无唤醒上下文不能写断点')
  await throws(() => call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: '' }, humanExec()), 'summary', '空 summary 被拒')
  await throws(() => call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: 'x', expected_revision: 99 }, humanExec()), 'revision mismatch', 'revision 不匹配被拒')

  const c1 = await call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: '读完输入', next_step: '写初稿', artifacts: ['notes.md'], percent: 40 }, wakeExec(id))
  ok(c1.ok === true, '唤醒轮可写断点')
  eq(c1.goal.progress.step, 1, 'step 递增到 1')
  eq(c1.goal.progress.percent, 40, 'percent 保存')
  eq(c1.goal.progress.nextStep, '写初稿', 'nextStep 保存')
  eq(c1.goal.revision, 2, 'revision 递增')
  const ctxText = current.getContext().text()
  ok(ctxText.includes('读完输入') && ctxText.includes('写初稿'), '动态上下文包含上一步/下一步')
  ok(readEvents().some((e) => e.type === 'checkpoint' && e.goalId === id && e.actor === 'wake'), '事件账本记录 wake checkpoint')

  const c2 = await call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: '初稿完成', next_step: '补证据', percent: 80 }, humanExec())
  eq(c2.goal.progress.step, 2, '人工轮也可写断点')
  ok(c2.goal.progress.nextStep === '补证据', 'nextStep 更新')

  const st = await call('longgoal_status', { goal_id: id, recent_events: 5 }, humanExec())
  ok(st.ok && st.goal.id === id, 'status 单目标查询')
  eq(st.goal.recentCheckpoints.length, 2, 'status 返回最近断点')
  ok(st.events.length >= 3 && st.events.some((e) => e.type === 'checkpoint'), 'status 附带最近事件')
  const list = await call('longgoal_status', {}, humanExec())
  ok(list.goals.some((g) => g.id === id && g.status === 'active'), 'status 列表包含目标')
  eq(list.counts.active, 1, 'status 计数正确')
}

// ── 5. 唤醒投递 → 完成轮 → 顺延下一班 ──────────────────────────────
{
  await fresh()
  const created = await call('longgoal_create', { title: '每日 2:30', objective: '持续推进', resume_at: '02:30', max_steps: 10 }, humanExec())
  const id = created.goal.id
  const firstWake = created.goal.wake.nextWakeAt
  await deliverWake(id)
  let s = readState().goals[id]
  eq(s.stats.wakeDeliveries, 1, '投递后计数 +1')
  eq(s.wake.inFlight, true, '投递后标记 inFlight')
  eq(s.wake.nextWakeAt, null, '投递后旧排程清空')
  ok(readEvents().some((e) => e.type === 'wake_delivered' && e.goalId === id), '事件记录 wake_delivered')
  ok(await call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: '做完第一步', next_step: '做第二步' }, wakeExec(id)).then(() => true), '唤醒轮写断点成功')
  endTurn({ kind: 'completed' })
  ok(await waitFor(() => readState().goals[id].wake.inFlight === false), '轮次结束完成结算')
  s = readState().goals[id]
  eq(s.stats.wakeRuns, 1, 'wakeRuns +1')
  eq(s.stats.wakeCompleted, 1, 'wakeCompleted +1')
  eq(s.stats.noProgressWakes, 0, '有进展 → 无进展计数归零')
  eq(s.stats.consecutiveFailures, 0, '有进展 → 连续失败归零')
  eq(s.wake.lastWakeResult.progressMade, true, '结算记录 progressMade=true')
  ok(s.wake.nextWakeAt && Date.parse(s.wake.nextWakeAt) > Date.now(), '已排下一次唤醒')
  ok(s.wake.nextWakeReason === 'schedule', '下次原因为 schedule')
  ok(s.wake.armed === true && s.wake.scheduleTaskId, '新排程已建立')
  const nt = taskForGoal(id)
  ok(!!nt && nt.id === s.wake.scheduleTaskId, '新任务在 schedule 中活跃')
  ok(nt.timing.at === s.wake.nextWakeAt, '新任务时间等于 nextWakeAt')
  ok(readEvents().some((e) => e.type === 'wake_run' && e.goalId === id && e.outcome === 'completed'), '事件记录 wake_run')
  eq(s.wake.nextWakeAt, firstWake, '同一天内重排：下一次仍是下一个 02:30')
  eq(s.wake.scheduleTaskId !== created.goal.wake.scheduleTaskId, true, '重排后换了新任务 id')
}

// ── 6. 连续无进展 → 自动暂停；人工恢复才继续 ──────────────────────
{
  await fresh()
  const created = await call('longgoal_create', { title: '无进展测试', objective: '空转', resume_at: '02:30', max_no_progress: 2, max_steps: 10 }, humanExec())
  const id = created.goal.id
  await deliverWake(id)
  endTurn({ kind: 'completed' })
  ok(await waitFor(() => readState().goals[id].stats.noProgressWakes === 1), '第 1 次空转计数 1')
  let s = readState().goals[id]
  eq(s.status, 'active', '1 次空转仍 active')
  ok(!!taskForGoal(id), '1 次空转后仍排了下一班')

  await deliverWake(id)
  endTurn({ kind: 'completed' })
  ok(await waitFor(() => readState().goals[id].status === 'paused'), '第 2 次空转触发暂停')
  s = readState().goals[id]
  eq(s.pauseReason.code, 'no_progress', '暂停原因 no_progress')
  eq(taskForGoal(id), null, '暂停后无活跃排程')
  eq(s.wake.nextWakeAt, null, '暂停后 nextWakeAt 空')
  ok(readEvents().some((e) => e.type === 'paused' && e.goalId === id && e.code === 'no_progress'), '事件记录 paused/no_progress')

  await throws(() => call('longgoal_update', { goal_id: id, action: 'resume' }, wakeExec(id)), 'direct human', '唤醒上下文中不能自行 resume')
  await throws(() => call('longgoal_update', { goal_id: id, action: 'resume' }, noContextExec()), 'direct human', '无用户消息不能 resume')
  const resumed = await call('longgoal_update', { goal_id: id, action: 'resume' }, humanExec())
  eq(resumed.goal.status, 'active', '人工 resume 后 active')
  eq(resumed.goal.stats.noProgressWakes, 0, 'resume 重置无进展计数')
  eq(resumed.goal.stats.wakeRuns, 0, 'resume 开启新窗口')
  ok(resumed.wake.armed && !!taskForGoal(id), 'resume 后重新排程')
}

// ── 7. 失败重试退避与失败上限 ──────────────────────────────────────
{
  await fresh()
  const created = await call('longgoal_create', { title: '失败重试', objective: '测退避', resume_at: '02:30', max_failures: 3, max_steps: 10 }, humanExec())
  const id = created.goal.id
  const t0 = Date.now()

  await deliverWake(id)
  endTurn({ kind: 'error', error: { message: 'boom-1', code: 'E_TEST' } })
  ok(await waitFor(() => readState().goals[id].stats.consecutiveFailures === 1), '第 1 次失败结算')
  let s = readState().goals[id]
  eq(s.status, 'active', '失败 1 次仍 active')
  eq(s.stats.wakeFailed, 1, 'wakeFailed=1')
  eq(s.stats.lastError, 'boom-1', 'lastError 记录')
  ok(s.wake.nextWakeAt && Math.abs(Date.parse(s.wake.nextWakeAt) - (t0 + 5 * 60000)) < 120000, '第 1 次失败约 5 分钟后重试')
  eq(s.wake.nextWakeReason, 'retry', '下次原因为 retry')
  ok(readEvents().some((e) => e.type === 'wake_retry_scheduled' && e.goalId === id && e.delayMinutes === 5), '事件记录 5 分钟退避')
  ok(!!taskForGoal(id), '重试任务已排程')

  await deliverWake(id)
  endTurn({ kind: 'error', error: { message: 'boom-2' } })
  ok(await waitFor(() => readState().goals[id].stats.consecutiveFailures === 2), '第 2 次失败结算')
  s = readState().goals[id]
  eq(s.status, 'active', '失败 2 次仍 active')
  const ev2 = readEvents().filter((e) => e.type === 'wake_retry_scheduled' && e.goalId === id).pop()
  eq(ev2?.delayMinutes, 10, '第 2 次失败退避 10 分钟')

  await deliverWake(id)
  endTurn('interrupted')
  ok(await waitFor(() => readState().goals[id].status === 'paused'), '第 3 次失败触发暂停')
  s = readState().goals[id]
  eq(s.pauseReason.code, 'failure_limit', '暂停原因 failure_limit')
  eq(taskForGoal(id), null, '失败上限后无活跃排程')
  eq(s.stats.consecutiveFailures, 3, '连续失败=3')

  const resumed = await call('longgoal_update', { goal_id: id, action: 'resume' }, humanExec())
  eq(resumed.goal.status, 'active', '失败暂停后人工 resume 生效')
  eq(resumed.goal.stats.consecutiveFailures, 0, 'resume 清零连续失败')
  ok(resumed.wake.armed && !!taskForGoal(id), 'resume 后重新排程')
}

// ── 8. 完成 / 暂停 / 取消 / edit ───────────────────────────────────
{
  await fresh()
  const c1 = await call('longgoal_create', { title: '完成测试', objective: '做完', resume_at: FAR_FUTURE() }, humanExec())
  const id1 = c1.goal.id
  await deliverWake(id1)
  await throws(() => call('longgoal_update', { goal_id: id1, action: 'complete' }, wakeExec(id1)), 'evidence', '唤醒轮无证据不能 complete')
  const done = await call('longgoal_update', { goal_id: id1, action: 'complete', evidence: '测试全绿 + 报告已写' }, wakeExec(id1))
  eq(done.goal.status, 'done', '唤醒轮带证据可 complete')
  eq(done.goal.progress.percent, 100, 'complete 置 100%')
  eq(done.goal.completionEvidence, '测试全绿 + 报告已写', '完成证据落盘')
  eq(taskForGoal(id1), null, '完成后无活跃排程')
  eq(current.getContext().text(), '', '完成后动态上下文清空')
  // 迟到 turn/end 不应改写终态
  current.fire('session/event', { id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await sleep(60)
  eq(readState().goals[id1].status, 'done', '完成后迟到 turn/end 不改状态')
  ensureTaskCleanup: ok(true, '完成测试结束')

  // 暂停（唤醒轮自请暂停）与人工 resume
  const c2 = await call('longgoal_create', { title: '暂停测试', objective: '测暂停', resume_at: '02:30' }, humanExec())
  const id2 = c2.goal.id
  const paused = await call('longgoal_update', { goal_id: id2, action: 'pause', reason: '需要用户决定方向' }, wakeExec(id2))
  eq(paused.goal.status, 'paused', '唤醒轮可自请暂停')
  eq(paused.goal.pauseReason.code, 'self_pause', '自请暂停原因')
  eq(taskForGoal(id2), null, '暂停后无活跃排程')

  // 取消：唤醒轮禁止，人工可
  await throws(() => call('longgoal_update', { goal_id: id2, action: 'cancel', reason: 'x' }, wakeExec(id2)), 'direct human', '唤醒轮不能 cancel')
  const cancelled = await call('longgoal_update', { goal_id: id2, action: 'cancel', reason: '不要了' }, humanExec())
  eq(cancelled.goal.status, 'cancelled', '人工 cancel 生效')
  eq(cancelled.goal.cancelReason, '不要了', '取消原因记录')
  await throws(() => call('longgoal_update', { goal_id: id2, action: 'resume' }, humanExec()), 'paused', 'cancelled 不能再 resume')

  // edit：人工改唤醒时间与目标，自动重排
  const c3 = await call('longgoal_create', { title: '编辑测试', objective: '原目标', resume_at: '02:30', max_steps: 10 }, humanExec())
  const id3 = c3.goal.id
  const oldTask = taskForGoal(id3).id
  const newAt = FAR_FUTURE()
  const edited = await call('longgoal_update', { goal_id: id3, action: 'edit', objective: '新目标', resume_at: newAt, max_steps: 5, allowed_tools: ['read'] }, humanExec())
  eq(edited.goal.objective, '新目标', 'edit 修改目标')
  eq(edited.goal.limits.maxSteps, 5, 'edit 修改上限')
  eq(edited.goal.wake.nextWakeAt, newAt, 'edit 修改唤醒时间')
  ok(edited.wake.armed && edited.wake.scheduleTaskId !== oldTask, 'edit 重排为新任务')
  eq(current.sched.tasks.has(oldTask), false, '旧任务已删除')
  await throws(() => call('longgoal_update', { goal_id: id3, action: 'edit', objective: 'x' }, wakeExec(id3)), 'direct human', '唤醒轮不能 edit')

  // 人工直接 complete 不需要 evidence
  const done2 = await call('longgoal_update', { goal_id: id3, action: 'complete' }, humanExec())
  eq(done2.goal.status, 'done', '人工可直接 complete')
}

// ── 9. 权限瀑布：唤醒轮工具白/黑名单 ──────────────────────────────
{
  await fresh()
  const created = await call('longgoal_create', {
    title: '权限测试', objective: '测权限', resume_at: FAR_FUTURE(),
    allowed_tools: ['read', 'edit'], deny_tools: ['edit', 'pwsh'],
  }, humanExec())
  const id = created.goal.id
  const handler = current.handlers.find((h) => h.name === 'tools/execute')

  const runTool = async (toolName, exec) => {
    let nextCalled = false
    const res = await handler.fn({ name: toolName, agent: exec.agent }, async () => { nextCalled = true; return { content: [{ type: 'text', text: 'RAN' }] } })
    return { res, nextCalled }
  }

  // 唤醒轮：白名单未包含 write → 拦
  let r = await runTool('write', wakeExec(id))
  ok(r.res?.isError === true && !r.nextCalled && /白名单/.test(r.res.error?.message || r.res.content?.[0]?.text || ''), '唤醒轮白名单外工具被拦且未执行')
  // 唤醒轮：黑名单命中 edit → 拦
  r = await runTool('edit', wakeExec(id))
  ok(r.res?.isError === true && !r.nextCalled && /黑名单/.test(r.res.error?.message || r.res.content?.[0]?.text || ''), '唤醒轮黑名单工具被拦且未执行')
  // 唤醒轮：白名单内 read → 放行
  r = await runTool('read', wakeExec(id))
  ok(r.res?.content?.[0]?.text === 'RAN' && r.nextCalled, '唤醒轮白名单内工具放行')
  // 唤醒轮：longgoal_* 始终放行
  r = await runTool('longgoal_update', wakeExec(id))
  ok(r.res?.content?.[0]?.text === 'RAN' && r.nextCalled, 'longgoal_* 在唤醒轮始终放行')
  // 人类轮：不受目标唤醒权限限制
  r = await runTool('pwsh', humanExec())
  ok(r.res?.content?.[0]?.text === 'RAN' && r.nextCalled, '非唤醒轮不受 longgoal 权限限制')
  // 无关会话：放行
  r = await runTool('write', noContextExec('sess-other'))
  ok(r.res?.content?.[0]?.text === 'RAN' && r.nextCalled, '无唤醒上下文放行')
  ok(readEvents().some((e) => e.type === 'tool_denied' && e.goalId === id), '事件账本记录 tool_denied')

  // 只有 deny_tools、白名单为空：不是黑名单里的工具放行
  const created2 = await call('longgoal_create', { title: '仅黑名单', objective: 'x', resume_at: FAR_FUTURE(), deny_tools: ['pwsh'] }, humanExec())
  const id2 = created2.goal.id
  r = await runTool('write', wakeExec(id2))
  ok(r.res?.content?.[0]?.text === 'RAN' && r.nextCalled, '仅黑名单时未命中工具放行')
  r = await runTool('pwsh', wakeExec(id2))
  ok(r.res?.isError === true && !r.nextCalled, '仅黑名单命中工具被拦')
}

// ── 10. 调度故障降级与恢复后重排 ──────────────────────────────────
{
  await fresh()
  current.sched.ctl.failCreate = true
  const created = await call('longgoal_create', { title: '调度故障', objective: '降级测试', resume_at: FAR_FUTURE() }, humanExec())
  const id = created.goal.id
  eq(created.ok, true, '排程失败时创建仍成功')
  eq(created.wake.armed, false, '排程失败 → armed=false')
  ok(String(created.wake.armError).includes('fake schedule down'), '记录 armError')
  eq(taskForGoal(id), null, '没有活跃定时任务')
  ok(readEvents().some((e) => e.type === 'wake_arm_failed' && e.goalId === id), '事件记录 wake_arm_failed')
  const st = await call('longgoal_status', { goal_id: id }, humanExec())
  ok(st.ok && st.goal.wake.armError.includes('fake schedule down'), '状态查询暴露排程错误')

  current.sched.ctl.failCreate = false
  const at2 = FAR_FUTURE()
  const fixed = await call('longgoal_update', { goal_id: id, action: 'edit', resume_at: at2 }, humanExec())
  eq(fixed.wake.armed, true, '故障恢复后 edit 重新排程成功')
  ok(!!taskForGoal(id), '新任务已排入 schedule')

  // 没有 schedule 服务时也能用（只是不排程）
  await fresh({}, { withSchedule: false })
  const c2 = await call('longgoal_create', { title: '无调度', objective: '无调度服务', resume_at: FAR_FUTURE() }, humanExec())
  eq(c2.ok, true, '无 schedule 服务时可创建')
  eq(c2.wake.armed, false, '无 schedule 服务时 armed=false')
  ok(String(c2.wake.armError).includes('unavailable'), 'armError 报告 unavailable')
  const st2 = await call('longgoal_status', {}, humanExec())
  eq(st2.scheduleAvailable, false, 'status 报告 schedule 不可用')
  const ck = await call('longgoal_update', { goal_id: c2.goal.id, action: 'checkpoint', summary: '仍可记断点', next_step: '等调度' }, humanExec())
  eq(ck.goal.progress.step, 1, '无调度服务仍可写断点')
}

// ── 11. 存储：原子写 / 损坏回退 / 事件读取 ─────────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'longgoal-store-'))
  const s1 = E.emptyState(); s1.goals.g1 = { id: 'g1', title: '第一版' }
  E.saveState(dir, s1)
  const s2 = E.emptyState(); s2.goals.g1 = { id: 'g1', title: '第二版' }
  E.saveState(dir, s2)
  eq(E.loadState(dir).goals.g1.title, '第二版', '正常读取最新状态')
  fs.writeFileSync(path.join(dir, 'goals.json'), '{broken json', 'utf8')
  eq(E.loadState(dir).goals.g1.title, '第一版', '主文件损坏时回退备份')
  fs.rmSync(path.join(dir, 'goals.json.bak'))
  eq(Object.keys(E.loadState(dir).goals).length, 0, '主/备都损坏返回空状态')
  E.appendEvent(dir, { type: 'a', goalId: 'g1' })
  E.appendEvent(dir, { type: 'b', goalId: 'g2' })
  E.appendEvent(dir, { type: 'c', goalId: 'g1' })
  eq(E.readEvents(dir, { goalId: 'g1', limit: 10 }).map((e) => e.type).join(','), 'a,c', '事件按目标过滤并按时间正序')
  eq(E.readEvents(dir, { limit: 2 }).map((e) => e.type).join(','), 'b,c', '事件 limit 取最近 N 条')
  fs.rmSync(dir, { recursive: true, force: true })

  // 插件面对损坏主文件也能启动（回退空状态），之后可正常创建
  await fresh()
  fs.writeFileSync(path.join(ROOT, 'goals.json'), 'not json', 'utf8')
  const f2 = makeCtx(makeSchedule().svc)
  apply(f2.ctx, { enabled: true, reconcileMs: 3600000 })
  await sleep(20)
  current = { ...f2, sched: null }
  const c = await call('longgoal_create', { title: '损坏后重建', objective: 'ok', resume_at: FAR_FUTURE() }, humanExec())
  eq(c.ok, true, '状态文件损坏后插件仍可启动并创建目标')
}

// ── 宿主外入口自测：tools/longgoal/create.mjs 与 tools/longgoal/status.py ──
{
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const createScript = path.join(repo, 'tools', 'longgoal', 'create.mjs')
  const statusScript = path.join(repo, 'tools', 'longgoal', 'status.py')
  if (!fs.existsSync(createScript) || !fs.existsSync(statusScript)) {
    console.log('⏭  跳过宿主外入口自测：tools/longgoal/create.mjs 或 status.py 未随开源仓库发布（外部工具依赖，见 docs/PLUGINS.md）')
  } else {
  const python = process.env.DSH_LONGGOAL_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const cliRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'longgoal-cli-'))
  const dataRoot = path.join(cliRoot, 'data')
  const scheduleFixture = path.join(cliRoot, 'schedule.json')
  const argsFile = path.join(cliRoot, 'args.json')
  fs.writeFileSync(argsFile, JSON.stringify({
    title: 'CLI 入口测试',
    objective: '验证 create.mjs 与 status.py 的宿主外入口',
    owner_session: 'session-cli-test',
    resume_at: '02:30',
    max_steps: 7,
    allowed_tools: ['read', 'pwsh'],
    constraints: ['只读'],
  }), 'utf8')

  const create = spawnSync(process.execPath, [createScript, argsFile, '--root', dataRoot, '--actor', 'offline-cli'], { cwd: repo, encoding: 'utf8' })
  eq(create.status, 0, 'create.mjs 退出码 0')
  let created = null
  try { created = JSON.parse(create.stdout) } catch { /* 输出不是 JSON 时下面断言会失败 */ }
  ok(created?.ok === true && created?.via === 'offline-cli', 'create.mjs 输出 ok/via')
  const goalId = created?.goal?.id || ''
  ok(/^lg-\d{8}-\d{6}-[0-9a-f]{4}$/.test(goalId), `create.mjs 生成合法 goal id (${goalId})`)
  const savedGoals = JSON.parse(fs.readFileSync(path.join(dataRoot, 'goals.json'), 'utf8'))
  const saved = savedGoals.goals?.[goalId]
  ok(!!saved, 'create.mjs 写入 goals.json')
  eq(saved?.status, 'active', 'create.mjs 目标 active')
  eq(saved?.ownerSessionId, 'session-cli-test', 'create.mjs 保留 owner_session')
  eq(saved?.wake?.mode, 'daily', 'create.mjs 每日唤醒')
  eq(saved?.wake?.at, '02:30', 'create.mjs 唤醒时间 02:30')
  eq(saved?.wake?.timeZone, 'Asia/Shanghai', 'create.mjs 时区 Asia/Shanghai')
  eq(saved?.wake?.scheduleTaskId, null, 'create.mjs 不直接排宿主任务（等 reconcile）')
  eq(saved?.limits?.maxSteps, 7, 'create.mjs 写 max_steps')
  eq((saved?.permissions?.allowedTools || []).join(','), 'read,pwsh', 'create.mjs 写 allowed_tools')
  const savedEvents = fs.readFileSync(path.join(dataRoot, 'events.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
  ok(savedEvents.some((e) => e.type === 'created' && e.goalId === goalId && e.via === 'offline-cli'), 'create.mjs 追加 created 事件（via=offline-cli）')

  const missingOwner = path.join(cliRoot, 'no-owner.json')
  fs.writeFileSync(missingOwner, JSON.stringify({ title: 'x', objective: 'y' }), 'utf8')
  const badCreate = spawnSync(process.execPath, [createScript, missingOwner, '--root', dataRoot], { cwd: repo, encoding: 'utf8' })
  eq(badCreate.status, 2, 'create.mjs 缺 owner_session 退出码 2')
  ok(String(badCreate.stderr).includes('owner_session'), 'create.mjs 缺 owner_session 有明确提示')
  const help = spawnSync(process.execPath, [createScript, '--help'], { cwd: repo, encoding: 'utf8' })
  eq(help.status, 2, 'create.mjs --help 退出码 2')

  const statusEnv = {
    ...process.env,
    DSH_LONGGOAL_DIR: dataRoot,
    DSH_SCHEDULE_JSON: scheduleFixture,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }
  delete statusEnv.DSH_LONGGOAL
  const py = (argv, env = statusEnv) => spawnSync(python, [statusScript, ...argv], { cwd: repo, env, encoding: 'utf8' })
  const list = py(['list'])
  eq(list.status, 0, 'status.py list 退出码 0')
  ok(list.stdout.includes(goalId) && list.stdout.includes('active=1'), 'status.py list 显示目标与计数')
  const show = py(['show', goalId])
  eq(show.status, 0, 'status.py show 退出码 0')
  ok(show.stdout.includes('ownerSession=session-cli-test') && show.stdout.includes('最近事件'), 'status.py show 显示 owner 与事件')
  const missing = py(['show', 'lg-not-exist'])
  eq(missing.status, 1, 'status.py show 不存在目标退出码 1')
  const events = py(['events', goalId, '--limit', '5'])
  eq(events.status, 0, 'status.py events 退出码 0')
  ok(events.stdout.includes('created'), 'status.py events 列出 created')
  const doctorNoTask = py(['doctor'])
  eq(doctorNoTask.status, 1, 'status.py doctor 未排程时退出码 1')
  ok(doctorNoTask.stdout.includes('没有 scheduleTaskId'), 'status.py doctor 指出缺 scheduleTaskId')

  // 排程对齐 fixture：只写临时目录里的 goals.json / schedule.json，验证 doctor 的判定
  const scheduledGoal = { ...saved, wake: { ...saved.wake, nextWakeAt: '2026-12-21T18:30:00.000Z', scheduleTaskId: 'task-cli-1', armed: true } }
  const fixtureGoals = { ...savedGoals, goals: { ...savedGoals.goals, [goalId]: scheduledGoal } }
  fs.writeFileSync(scheduleFixture, JSON.stringify({
    tables: { tasks: { 'task-cli-1': { status: 'active', record: { scheduledAt: '2026-12-21T18:30:00.000Z' }, target: { kind: 'session', sessionId: 'session-cli-test' } } } },
  }), 'utf8')
  fs.writeFileSync(path.join(dataRoot, 'goals.json'), JSON.stringify(fixtureGoals), 'utf8')
  const doctorOk = py(['doctor'])
  eq(doctorOk.status, 0, 'status.py doctor 排程对齐时退出码 0')
  ok(doctorOk.stdout.includes('OK'), 'status.py doctor 对齐输出 OK')
  fs.writeFileSync(scheduleFixture, JSON.stringify({
    tables: { tasks: { 'task-cli-1': { status: 'active', record: { scheduledAt: '2026-12-22T18:30:00.000Z' }, target: { kind: 'session', sessionId: 'session-cli-test' } } } },
  }), 'utf8')
  const doctorMis = py(['doctor'])
  eq(doctorMis.status, 1, 'status.py doctor 时间不对齐时退出码 1')
  const emptyList = py(['list'], { ...statusEnv, DSH_LONGGOAL_DIR: path.join(cliRoot, 'empty') })
  eq(emptyList.status, 0, 'status.py 空目录 list 退出码 0')
  ok(emptyList.stdout.includes('没有长期目标'), 'status.py 空目录提示没有长期目标')
  const def = py([], { ...statusEnv, DSH_LONGGOAL_DIR: dataRoot })
  eq(def.status, 0, 'status.py 无子命令默认 list 退出码 0')
  try { fs.rmSync(cliRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

// ── 验收判据硬闸：有 success_criteria 时，断点必须带 criteria_progress 才算有进展 ──
{
  await fresh()
  const created = await call('longgoal_create', { title: '判据硬闸', objective: '验证验收判据', resume_at: '02:30', max_steps: 10, max_no_progress: 2, success_criteria: ['判据一', '判据二'] }, humanExec())
  const id = created.goal.id
  const prompt = E.wakePrompt(readState().goals[id])
  ok(prompt.includes('判据一') && prompt.includes('判据二'), 'wakePrompt 带上验收判据')
  ok(prompt.includes('距验收还差') && prompt.includes('criteria_progress'), 'wakePrompt 要求汇报距验收还差与 criteria_progress')
  await deliverWake(id)
  await call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: '做了一步', next_step: '再做一步' }, wakeExec(id))
  endTurn({ kind: 'completed' })
  ok(await waitFor(() => readState().goals[id].wake.inFlight === false), '第 1 次结算完成')
  let s = readState().goals[id]
  eq(s.wake.lastWakeResult.progressMade, false, '缺 criteria_progress → 本轮不算有进展')
  eq(s.stats.noProgressWakes, 1, '缺 criteria_progress → 无进展计数 +1')
  await deliverWake(id)
  await call('longgoal_update', { goal_id: id, action: 'checkpoint', summary: '距验收还差：判据一未过；判据二未过', next_step: '再做一步', criteria_progress: '1:未过(差1次)；2:未过(无)' }, wakeExec(id))
  endTurn({ kind: 'completed' })
  ok(await waitFor(() => readState().goals[id].wake.inFlight === false), '第 2 次结算完成')
  s = readState().goals[id]
  eq(s.wake.lastWakeResult.progressMade, true, '带 criteria_progress → 本轮算有进展')
  eq(s.stats.noProgressWakes, 0, '有进展 → 无进展计数归零')
  eq(s.progress.criteriaProgress, '1:未过(差1次)；2:未过(无)', 'criteriaProgress 落盘')
  ok(readEvents().some((e) => e.type === 'checkpoint' && e.criteriaProgress), '事件账本记录 criteriaProgress')
}

disposeAll()
try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
