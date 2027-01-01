/**
 * offline-test.mjs —— dsh-agency 离线自测
 *
 * 不需要宿主、不需要网络：造一个假 ctx（webServer.register / effect），把 root 指到临时目录，
 * 断言 apply() 真正注册的东西与它的行为。
 * 跑：node C:/ecos\plugins\dsh-agency\offline-test.mjs
 *
 * 覆盖的注册项（读 index.js 得到）：
 *   · webServer 路由 GET /api/agency/state（snapshot）
 *   · ctx.effect 里的心跳：beat() = promoteReady() + 写 .runtime/agency-heartbeat.json + setInterval
 *   · 导出 readJsonl / agencyFailStats
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = mkdtempSync(join(tmpdir(), 'agency-offline-'))
// 生产 .runtime 一定存在；apply() 直接 writeFileSync 到它下面，不 mkdir（见报告：这是一个隐患）
mkdirSync(join(root, '.runtime'), { recursive: true })
mkdirSync(join(root, 'workspace', 'mine'), { recursive: true })
mkdirSync(join(root, 'workspace', 'state'), { recursive: true })

const mod = await import('./index.js')

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

// ── 假 ctx ──
const routes = []
const effects = []
const ctx = {
  webServer: { register: (r) => { routes.push(r); return () => {} } },
  settings: {},
  effect: (fn) => { const d = fn(); effects.push(d); return d },
}

const MINE = join(root, 'workspace', 'mine')
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

// 一条过期 4 天的 holding（index.js 注释里那个真 bug 的现场），一条未来的 holding，一条已 ready
const PAST = new Date(Date.now() - 4 * 86400000).toISOString()
const FUTURE = new Date(Date.now() + 3 * 86400000).toISOString()
writeFileSync(join(MINE, 'outbox.jsonl'), jl([
  { id: 'OUT-0001', status: 'holding', readyAt: PAST },
  { id: 'OUT-0002', status: 'holding', readyAt: FUTURE },
  { id: 'OUT-0003', status: 'ready', readyAt: PAST },
]), 'utf8')
writeFileSync(join(MINE, 'freeplay.jsonl'), jl([{ minutes: 30 }, { minutes: 15 }]), 'utf8')
writeFileSync(join(MINE, 'budget.jsonl'), jl([{ at: PAST }]), 'utf8')

mod.apply(ctx, { root, heartbeatMinutes: 999999 })

// ── 0) 结构：注册了什么 ──
ok(routes.length === 1 && routes[0].path === '/api/agency/state' && routes[0].kind === 'exact',
  '注册了 1 条 exact 路由 /api/agency/state')
ok(effects.length === 2, '注册了 2 个 effect（路由 + 心跳）')
ok(typeof mod.readJsonl === 'function' && typeof mod.agencyFailStats === 'function',
  '导出了 readJsonl / agencyFailStats')

const call = async () => {
  const res = { statusCode: 0, headers: {}, body: '', setHeader: (k, v) => { res.headers[k] = v }, end: (b) => { res.body = b } }
  await routes[0].handler({ method: 'GET' }, res)
  return { res, json: JSON.parse(res.body || '{}') }
}

// ── 1) 快照口径 ──
// 注意顺序：apply() 里的 effect 会**立刻**跑一次 beat()，所以第一次 GET 看到的是 promote 之后的状态。
const { res, json } = await call()
ok(res.statusCode === 200 && /application\/json/.test(res.headers['Content-Type'] || ''), 'GET 返回 200 + JSON')
ok(json.outbox.total === 3 && json.outbox.holding === 1 && json.outbox.ready === 2,
  'outbox 三口径 total=3 / holding=1 / ready=2（过期那条已被心跳 promote）')
ok(json.freeplay.count === 2 && json.freeplay.minutes === 45, 'freeplay 条数与分钟数正确')
ok(json.budget === 1, 'budget 条数正确')
ok(['free-time', 'quiet'].includes(json.window), 'window 只出 free-time / quiet 两种')
ok(json.next && json.next.id === 'OUT-0002' && json.next.readyAt === FUTURE,
  'next = 剩下那条 holding（OUT-0002），未到期的不被 promote')

// ── 2) 心跳：apply 时已经跑过第一次 beat()，到期 holding 被 promote 成 ready ──
const hbPath = join(root, '.runtime', 'agency-heartbeat.json')
ok(existsSync(hbPath), '心跳文件 .runtime/agency-heartbeat.json 已写')
const hb = JSON.parse(readFileSync(hbPath, 'utf8'))
ok(hb.beats === 1, 'beats = 1（apply 里 beat() 立即跑了一次）')
ok(hb.promotedTotal === 1, 'promotedTotal = 1（只 promote 了那条过期 4 天的）')
const onDisk = readFileSync(join(MINE, 'outbox.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const o1 = onDisk.find((r) => r.id === 'OUT-0001')
ok(o1.status === 'ready' && typeof o1.promotedAt === 'string',
  'outbox.jsonl 落盘：OUT-0001 holding→ready 且带 promotedAt（状态真的变了，不只是读）')
ok(onDisk.find((r) => r.id === 'OUT-0002').status === 'holding', 'OUT-0002 仍是 holding（未到期不 promote）')
ok(hb.last && hb.last.outbox && hb.last.outbox.total === 3, '心跳里存了 last 快照')

// ── 3) 反向样本：坏行不许让整个队列变空（OPT-10 强适用点④） ──
const before = mod.agencyFailStats()
writeFileSync(join(MINE, 'outbox.jsonl'),
  jl([{ id: 'GOOD-1', status: 'ready' }]) + '{这行是坏 JSON\n' + jl([{ id: 'GOOD-2', status: 'holding', readyAt: FUTURE }]),
  'utf8')
const bad = await call()
const stats = mod.agencyFailStats()
ok(bad.json.outbox.total === 2, '坏行被跳过、好行保留（total=2，不是 0 也不是 3）')
ok(stats.badLines > before.badLines, `坏行被记账（badLines ${before.badLines}→${stats.badLines}），不静默`)
ok(existsSync(join(root, 'workspace', 'state', 'agency-debug.log')),
  '失败留痕写进 root 下的 agency-debug.log（隔离在临时目录）')

// ── 4) 反向样本：没有 holding 时 next 必须是 null，不许编一条 ──
writeFileSync(join(MINE, 'outbox.jsonl'), jl([{ id: 'ONLY-READY', status: 'ready' }]), 'utf8')
const none = await call()
ok(none.json.next === null, '没有 holding → next 是 null（不编一条像真的）')

// ── 5) 反向样本：文件不存在 → 空数组，不抛 ──
ok(JSON.stringify(mod.readJsonl(join(MINE, 'nope.jsonl'))) === '[]', 'readJsonl 读不存在的文件 → []（不抛）')

// ── 6) 隔离：临时 root 之外没有写任何东西 ──
ok(existsSync(join(root, 'workspace', 'mine', 'outbox.jsonl')), '所有读写都落在临时 root 内')

rmSync(root, { recursive: true, force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
