// 自驱力插件 0.1.0：把"待发队列 / 自留地 / 预算"从脚本搬进身体，并养一个心跳。
// 现在只做三件可验证的事：暴露状态接口、写心跳、在窗口内记录"该醒了"。
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'dafeiyu-agency'
export const inject = ['webServer', 'settings']

// OPT-10 强适用点④：一行坏 JSON 原样让整个队列返回 []，到期项永不促进。
// 四件套照 OPT-04；附带「坏行跳过、好行保留」，避免一行坏数据丢掉全部队列。
let agencyFailStreak = 0
let agencyAlerts = 0
let agencyBadLines = 0
const AGENCY_ALERT_EVERY = 30
export function agencyFailStats() { return { streak: agencyFailStreak, alerts: agencyAlerts, badLines: agencyBadLines } }
function reportAgencyFail(where, e, logPath = null) {
  agencyFailStreak++
  const n = agencyFailStreak
  if (n === 1 || n % AGENCY_ALERT_EVERY === 0) {
    agencyAlerts++
    const line = `${new Date().toISOString()}  ⚠️ 自驱力 ${where} 连续 ${n} 次失败：${e?.message || e}\n`
    try { if (logPath) appendFileSync(logPath, line, 'utf8') } catch (_) {}
    try { console.error('[dsh-agency] ' + line.trim()) } catch (_) {}
  }
}
function clearAgencyFail() {
  if (!agencyFailStreak) return
  try { console.error(`[dsh-agency] 自驱力读/写恢复（之前连续 ${agencyFailStreak} 次失败）`) } catch (_) {}
  agencyFailStreak = 0
}
export const readJsonl = (p, logPath = null) => {
  if (!existsSync(p)) return []
  const out = []
  let bad = 0
  let lastErr = null
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try { out.push(JSON.parse(line)) } catch (e) { bad++; lastErr = e }
  }
  if (bad) {
    agencyBadLines += bad
    reportAgencyFail(`readJsonl 坏行 ${bad}/${bad + out.length}`, lastErr, logPath)
  } else clearAgencyFail()
  return out
}

export function apply(ctx, config) {
  const root = config?.root || 'C:/ecos'
  const dir = join(root, 'workspace', 'mine')
  const stateFile = join(root, '.runtime', 'agency-heartbeat.json')
  const gapMin = Number(config?.heartbeatMinutes || 10)
  mkdirSync(dir, { recursive: true })

  const debugLog = join(root, 'workspace', 'state', 'agency-debug.log')
  const snapshot = () => {
    const outbox = readJsonl(join(dir, 'outbox.jsonl'), debugLog)
    const free = readJsonl(join(dir, 'freeplay.jsonl'), debugLog)
    const budget = readJsonl(join(dir, 'budget.jsonl'), debugLog)
    const hour = new Date().getHours()
    return {
      at: new Date().toISOString(),
      window: hour >= 6 && hour < 23 ? 'free-time' : 'quiet',
      outbox: { total: outbox.length, holding: outbox.filter((r) => r.status === 'holding').length, ready: outbox.filter((r) => r.status === 'ready').length },
      freeplay: { count: free.length, minutes: free.reduce((a, r) => a + (r.minutes || 0), 0) },
      budget: budget.length,
      next: outbox.filter((r) => r.status === 'holding').sort((a, b) => String(a.readyAt).localeCompare(String(b.readyAt)))[0] || null,
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/agency/state',
    handler: (req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(snapshot()))
    },
  }))

  // 心跳：每 N 分钟记一次"我在、窗口状态、队列多长"。它是自驱力的地基——
  // 下一版在这上面接 deliverToSession，就能自己醒来干活，不靠对话框。
  //
  // 2026-11-04 22:26 · **修一个真 bug：`readyAt` 过了没人把 holding 改成 ready。**
  // 那条 OUT-0001 的 `readyAt` 是 2026-11-01T14:03Z，过期 4 天，一直算 holding。
  // snapshot() 只读 `r.status`，没有任何代码去改它 —— **状态是死的。**
  //
  // 这个修复**只改状态字段，不发任何东西**（不碰 T2「不自动对外发」）。
  // 三方会审的话记在这里：「改代码前先改名字，病才能好」——
  // 所以这函数不叫 wakeUp / deliver / notify，就叫 promoteReady，它只做一件事：
  // **把到期的 holding 标成 ready。** 之后要不要发、怎么发，是另一件事，这次不碰。
  const promoteReady = () => {
    const outFile = join(dir, 'outbox.jsonl')
    if (!existsSync(outFile)) return 0
    const rows = readJsonl(outFile)
    const now = Date.now()
    let n = 0
    for (const r of rows) {
      if (r.status !== 'holding') continue
      const due = Date.parse(String(r.readyAt || r.at || ''))
      if (Number.isFinite(due) && due <= now) {
        r.status = 'ready'
        r.promotedAt = new Date().toISOString()
        n += 1
      }
    }
    if (n > 0) {
      writeFileSync(outFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    }
    return n
  }

  const beat = () => {
    let promoted = 0
    try { promoted = promoteReady() } catch (e) { reportAgencyFail('promoteReady', e, debugLog) }
    const s = snapshot()
    let hist = { beats: 0 }
    try { if (existsSync(stateFile)) hist = JSON.parse(readFileSync(stateFile, 'utf8')) }
    catch (e) { reportAgencyFail('心跳状态解析', e, debugLog); hist = { beats: 0 } }
    hist.beats = (hist.beats || 0) + 1
    hist.last = s
    if (promoted > 0) hist.promotedTotal = (hist.promotedTotal || 0) + promoted
    hist.promotedTotal = hist.promotedTotal || 0
    writeFileSync(stateFile, JSON.stringify(hist, null, 2), 'utf8')
  }
  ctx.effect(() => {
    beat()
    const t = setInterval(beat, gapMin * 60000)
    return () => clearInterval(t)
  })
}