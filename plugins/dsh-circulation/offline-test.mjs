/**
 * offline-test.mjs —— dsh-circulation 离线自测
 *
 * 跑：node C:/ecos\plugins\dsh-circulation\offline-test.mjs
 *
 * 覆盖的注册项（读 index.js 得到）：
 *   · systemPrompt.section  circulation:how-to-read (order 640)
 *   · systemPrompt.context  circulation:status (500) / circulation:recent (505)
 *   · systemPrompt.context  circulation:core-memory (560，仅 readCoreMemory() 非空才注册，默认不注册)
 *   · ctx.on('session/event', createAttentionWirer().onEvent)  —— 注意力租约生产端
 *   · 导出 CAPS / EXPECTED_SUM / createAttentionWirer / userQueryOfEvent
 * 另测 wake-pool.mjs 的 produceWakePool / readWakeLine / shapeOf / tierFor（全参数可注入）。
 *
 * ⚠️ 隔离：
 *   · 状态文件（boundary/feel/attention）是硬编码的只读路径，本自测**只读不写**；
 *   · attention 钩子用 createAttentionWirer 的 run/log/timer 注入口，**绝不 spawn 真 python**；
 *   · 唤醒池的 pool/ledger/shapeIndex 全部指到临时目录，runSync/spawnAsync 注入假执行器。
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HAS_FULL_LOOP_TOOLS = existsSync(join(REPO, 'tools', 'loops', 'evoke.mjs')) && existsSync(join(REPO, 'tools', 'loops', 'skill-recall.mjs'))

const TMP = mkdtempSync(join(tmpdir(), 'circ-offline-'))
const TODAY = join(TMP, 'today.md')
writeFileSync(TODAY, '# 状态条\n今天在修离线自测。', 'utf8')

const mod = await import('./index.js')
const wp = await import('./wake-pool.mjs')

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

// ══ A. 加载期自检与导出 ══
ok(Object.values(mod.CAPS).reduce((a, b) => a + b, 0) === mod.EXPECTED_SUM,
  `CAPS 之和 = EXPECTED_SUM（${mod.EXPECTED_SUM}），加载期自检没炸`)
ok(mod.CAPS.status === 1200 && mod.CAPS.boundary === 400 && mod.CAPS.feel === 200 && mod.CAPS.recent === 240,
  'CAPS 四段上限 = 1200/400/200/240（段①人格 900 已删）')
ok(typeof mod.createAttentionWirer === 'function' && typeof mod.userQueryOfEvent === 'function',
  '导出了 createAttentionWirer / userQueryOfEvent（可离线注入）')

// ── 假 ctx ──
const makeApply = async (cfg, query = '') => {
  const sections = [], blocks = [], handlers = []
  const ctx = {
    systemPrompt: {
      section: (s) => { sections.push(s); return () => {} },
      context: (b) => { blocks.push(b); return () => {} },
    },
    on: (name, fn) => handlers.push({ name, fn }),
    effect: (fn) => fn(),
  }
  const m = query ? await import(query) : mod
  m.apply(ctx, cfg)
  return { sections, blocks, handlers, byName: (n) => blocks.find((b) => b.name === n) }
}

// ══ B. 注册结构（默认 C 版） ══
const A = await makeApply({ file: TODAY })
ok(A.sections.length === 1 && A.sections[0].name === 'circulation:how-to-read' && A.sections[0].order === 640,
  '注册了 section circulation:how-to-read（order 640）')
ok(A.byName('circulation:status')?.order === 500, '注册了 context circulation:status（order 500）')
ok(A.byName('circulation:recent')?.order === 505, '注册了 context circulation:recent（order 505，独立块）')
// core-memory 是「三道门」：文件存在 → enabled===true → 字段校验。生产 core-memory.json 开着，
// 所以它**现在是注册着的**（index.js 注释里「生产注入文件默认不存在」已过时，见报告）。
// 这里只断言不变量，不绑死生产文件内容 —— 用户哪天把它关掉，这条也该继续绿。
const cm = A.byName('circulation:core-memory')
if (cm) {
  const t = cm.text()
  ok(cm.order === 560 && t.startsWith('【核心记忆】') && t.length <= 300,
    `circulation:core-memory 已注册（order 560，${t.length} ≤ 300 字，带【核心记忆】前缀）`)
} else {
  ok(true, 'circulation:core-memory 未注册（三道门任一不过 → 现有注入零变化）')
}
ok(A.handlers.length === 1 && A.handlers[0].name === 'session/event', '注册了 1 个 session/event 钩子')

// ══ C. 注入内容 ══
const statusText = A.byName('circulation:status').text()
ok(typeof statusText === 'string', 'status.text() 同步返回字符串（不是 Promise —— 返回 Promise 会崩整轮）')
ok(statusText.includes('【状态条】') && statusText.includes('今天在修离线自测'), 'status 段带【状态条】前缀 + today.md 正文')
ok(statusText.length <= mod.CAPS.status, `status 段 ${statusText.length} ≤ CAPS.status ${mod.CAPS.status}`)
ok(A.sections[0].text.includes('【人格】不在这三段里'), 'how-to-read 段写明人格由 dsh-persona 单独注入')

const recentText = A.byName('circulation:recent').text()
ok(typeof recentText === 'string' && recentText.startsWith('【刚才】'),
  'recent 段一定以【刚才】开头（没有记录也必须显示，不许省略）')
ok(recentText.length <= mod.CAPS.recent, `recent 段 ${recentText.length} ≤ CAPS.recent ${mod.CAPS.recent}`)
ok(recentText.includes('【唤醒池】'), 'recent 段第二行是【唤醒池】')

// ══ D. 反向样本：today.md 读不到 → 状态条整段消失，不许编内容 ══
// 注意：status 块 = 状态条 + 边界 + 此刻 三段拼接，后两段读的是生产只读文件，
// 所以「读不到 today.md」的判据是**没有【状态条】**，不是整块为空。
const B = await makeApply({ file: join(TMP, '不存在的文件.md') })
const bStatus = B.byName('circulation:status').text()
ok(!bStatus.includes('【状态条】') && !bStatus.includes('今天在修离线自测'),
  'today.md 不存在 → 状态条整段消失（不编一条像真的状态条）')
ok(B.byName('circulation:recent').text().startsWith('【刚才】'), '状态条消失时 recent 段照常给（两段互不牵连）')

// ══ E. D 版对照开关 CIRC_RECENT_INLINE ══
process.env.CIRC_RECENT_INLINE = 'true'
const D = await makeApply({ file: TODAY }, './index.js?inline=1')
delete process.env.CIRC_RECENT_INLINE
ok(D.byName('circulation:recent') === undefined, 'CIRC_RECENT_INLINE=true → 不注册独立 recent 块（走 D 版）')
ok(D.byName('circulation:status').text().includes('【刚才】'), 'D 版：【刚才】被塞进 status 段')
ok(D.byName('circulation:status').text().length <= mod.CAPS.status, 'D 版 status 段仍不超 CAPS.status')

// ══ F. 注意力钩子：全注入，验证 acquire / park / 不许编 note ══
const makeWirer = () => {
  const runs = [], logs = [], timers = []
  const w = mod.createAttentionWirer({
    run: (args) => { runs.push(args); return { ok: true, out: 'ok', err: '' } },
    log: (action, sid, r) => logs.push({ action, sid, r }),
    delayMs: 1500,
    setTimer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h },
    clearTimer: (h) => { h.fn = null },
  })
  return { w, runs, logs, timers, fire: () => timers.filter((t) => t.fn).forEach((t) => { const f = t.fn; t.fn = null; f() }) }
}
const asst = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const usr = (text, kind = 'user') => ({ type: 'user/message', data: { source: { kind }, message: { content: [{ type: 'text', text }] } } })

{
  const { w, runs, logs, fire } = makeWirer()
  w.onEvent({ id: 's1' }, usr('注意力 唤醒池 钩子'))
  ok(runs.length === 1 && runs[0][0] === '--acquire' && runs[0][1] === 'web' && runs[0].includes('--type'),
    'user/message → 调 --acquire web --type dialogue（消息到达即拿租约）')
  ok(logs.some((l) => l.action === 'acquire') && logs.some((l) => l.action === 'wake'), 'acquire 与 wake 都留了审计日志')
  w.onEvent({ id: 's1' }, asst('做完了。\n下一步：把离线自测跑完'))
  fire()
  const park = runs.find((r) => r[0] === '--park')
  ok(park && park.includes('下一步：把离线自测跑完') && park.includes('--by'),
    'assistant/message 带「下一步」→ 去抖后 park，note 取那一句（原话，不改写）')
  ok(logs.some((l) => l.action === 'park' && l.r.ok), 'park 成功留审计')
}
{
  const { w, runs, logs, fire } = makeWirer()
  w.onEvent({ id: 's2' }, asst('   '))            // 没有文本
  fire()
  ok(runs.length === 0, '反向：assistant 没有任何文本 → 不调 park（不许编一个像真的 note）')
  ok(logs.some((l) => l.action === 'park-skip'), '反向：留一条 park-skip / no-note，能与「钩子没跑」区分')
}
{
  const { w, runs, fire } = makeWirer()
  w.onEvent({ id: 's3' }, asst('下一步：先写报告'))
  w.onEvent({ id: 's3' }, usr('新的一轮'))          // 上一轮 note 还没落盘就来新消息
  const park = runs.find((r) => r[0] === '--park')
  ok(park && park.includes('下一步：先写报告'), '反向：上轮没落盘的 note 在新消息到来时先落，不许吞掉')
  ok(runs.some((r) => r[0] === '--acquire'), '新消息同时拿到新租约')
}
{
  const { w, logs } = makeWirer()
  w.onEvent({ id: 's4' }, { type: 'session/other' })
  w.onEvent(null, null)
  ok(logs.length === 0, '无关事件 / 脏事件不产生任何动作（只监听，不拦）')
}

// ══ G. userQueryOfEvent：系统注入不许当提问 ══
ok(mod.userQueryOfEvent(usr('Current runtime context...', 'system')) === '',
  '反向：source.kind≠user（系统注入）→ 空串，不许拿它去检索')
ok(mod.userQueryOfEvent(usr('注意力 唤醒池 钩子')) === '注意力 唤醒池 钩子', 'source.kind=user → 取原话')
ok(mod.userQueryOfEvent({ type: 'user/message', data: { content: [{ type: 'text', text: '老宿主形状' }] } }) === '老宿主形状',
  '无 source（旧宿主/离线）→ 退回文本抽取，保持兼容')
ok(mod.userQueryOfEvent({ type: 'user/message', data: {} }) === '', '反向：没有 content → 空串')

// ══ H. 唤醒池：全注入，验证 tier 推进 / 直取 / 旧快照重检 ══
const POOL = join(TMP, 'wake-pool.json')
const LEDGER = join(TMP, 'wake-use.jsonl')
const SHAPE = join(TMP, 'wake-shape-index.jsonl')
const EVOKE_OUT = JSON.stringify({ nodes: 123, workspace: [{ node: 'C:/ecos/tools/loops/evoke.mjs', pr: 0.42 }] })
let runCalls = 0
const mk = (nowMs) => ({
  pool: POOL, ledger: LEDGER, shapeIndex: SHAPE, nowMs,
  runSync: () => { runCalls++; return { ok: true, out: EVOKE_OUT, err: '' } },
  spawnAsync: () => ({ fake: true }),
})
const ledgerRows = () => (existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const T0 = Date.parse('2026-12-07T10:00:00Z')

const short = wp.produceWakePool('ab', mk(T0))
ok(short.skipped === 'query-too-short' && short.tier === 0 && !existsSync(POOL) && !existsSync(LEDGER),
  '反向：查询太短 → 跳过，不检索、不写快照、不记账（不污染台账）')

const r1 = wp.produceWakePool('注意力 唤醒池 钩子怎么接', mk(T0))
ok(r1.seen === 1 && r1.tier === 1 && r1.hits === 1 && r1.reused === false, '第 1 次同类 → tier1，真跑了一次检索')
ok(existsSync(POOL) && ledgerRows().filter((r) => r.event === 'query').length === 1, '快照与台账各落一条 query')
ok(ledgerRows()[0].index_size === 123 && ledgerRows()[0].top_score === 0.42, '诊断字段 index_size / top_score 记账正确')
// 2026-12-09：检索器从 1 路（evoke）变 2 路（evoke + reme_search），绝对计数假设失效。
// 改成差值断言：语义不变且更严 —— 直取时 runSync 增量必须为 0，过期重检时必须 > 0。
const callsAfterR1 = runCalls

const r2 = wp.produceWakePool('注意力 唤醒池 钩子怎么接', mk(T0 + 60000))
ok(r2.seen === 2 && r2.tier === 2, '第 2 次同类 → tier2（升级层该启动了）')
ok(r2.reused === true && runCalls === callsAfterR1, '快照新鲜且同形 → tier0 直取，本轮 runSync 增量为 0（成本降为 0）')
ok(ledgerRows().some((r) => r.event === 'query' && r.reused === true), '直取轮在台账里标 reused:true，不冒充本轮新算')

const r3 = wp.produceWakePool('注意力 唤醒池 钩子怎么接', mk(T0 + 31 * 60000))
ok(r3.reused === false && runCalls > callsAfterR1, '反向：快照超过 30 分钟 → 不许当现状，强制重检（runSync 又被调了）')
ok(ledgerRows().some((r) => r.event === 'stale-forced-recheck'), '旧快照重检单独留痕（stale-forced-recheck）')

ok(wp.readWakeLine({ pool: join(TMP, '没有这个快照.json') }) === '【唤醒池】（未生成）',
  '反向：缺快照 → 明说「未生成」，不许编一行命中')
ok(wp.shapeOf('') === '' && wp.tierFor(1) === 1 && wp.tierFor(2) === 2 && wp.tierFor(3) === 3,
  'shapeOf 空串返回空 / tierFor 1→1 2→2 3→3')
ok(wp.buildLine({ hits: [], tier: 1, seen: 1 }).includes('本批检索没找到（不是没记）'),
  '反向：0 命中写「没找到（不是没记）」，不写成「没有记录」')

// ══ J. 默认升级执行器：不注入 spawnAsync，宿主真实路径必须真的跑升级 ══
// 2027-01-04：该段依赖完整工具链 tools/loops/{evoke,skill-recall}.mjs；开源仓库未随附这两个脚本时显式跳过，
// 不再让全新 clone 因缺文件假红（wake-pool 默认执行器会在缺文件时返回 null，记为 upgrade-unavailable）。
if (!HAS_FULL_LOOP_TOOLS) {
  console.log('⏭  跳过 J 段默认升级执行器自测：tools/loops/evoke.mjs 或 skill-recall.mjs 未随开源仓库发布（需完整宿主工具链，见 docs/PLUGINS.md）')
} else {
// 回归背景（2026-12-08）：produceWakePool 曾把未注入的 spawnAsync 兜成 `() => null`，
// 于是宿主单参调用（index.js produceWakePool(userQueryOfEvent(event))）永远拿不到升级层，
// tier>=3 的查询全部落空、只在台账留 upgrade-unavailable。
// 这里**故意不传 spawnAsync**（保持宿主真实调用形状），要求默认执行器真的把升级跑起来。
// runSync 仍然注入假执行器：这一节只验「升级层」，不让 1.5s 的 evoke 混进来。
const POOL2 = join(TMP, 'wake-pool-default.json')
const LEDGER2 = join(TMP, 'wake-use-default.jsonl')
const SHAPE2 = join(TMP, 'wake-shape-default.jsonl')
const mkDefault = (nowMs) => ({ pool: POOL2, ledger: LEDGER2, shapeIndex: SHAPE2, nowMs,
  runSync: () => ({ ok: true, out: EVOKE_OUT, err: '' }) })   // ← 注意：没有 spawnAsync 键
const ledgerRows2 = () => (existsSync(LEDGER2) ? readFileSync(LEDGER2, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const Q_UP = '默认升级执行器 tier3 真实 spawn 回归验证'

// 2027-01-04：默认执行器会真 spawn recall / skill 子进程；子进程继承 env，必须先把数据源隔离到 TMP，
// 否则会读开发机 ~/.dsh/dsh-soul 的真实库/真实记忆目录（慢且可能把个人数据带进测试）。
const J_ENV = {
  DSH_SOUL_DB: join(TMP, 'j-no-soul.sqlite'),
  DSH_MEM_WS: join(TMP, 'j-no-mem'),
  DSH_STATE_WS: join(TMP, 'j-state'),
  DSH_DOCS_WS: join(REPO, 'samples', 'corpus'),
  DSH_SKILL_WS: join(REPO, 'samples', 'skills'),
  DSH_KNOWLEDGE_WS: join(TMP, 'j-knowledge'),
  DSH_TOOLS_WS: join(TMP, 'j-tools'),
  DSH_HOME: join(TMP, 'j-home'),
}
mkdirSync(J_ENV.DSH_KNOWLEDGE_WS, { recursive: true }); mkdirSync(J_ENV.DSH_TOOLS_WS, { recursive: true }); mkdirSync(J_ENV.DSH_HOME, { recursive: true })
const savedEnv = {}; for (const k of Object.keys(J_ENV)) { savedEnv[k] = process.env[k]; process.env[k] = J_ENV[k] }
const kindsLanded = () => new Set(ledgerRows2().filter((r) => r.event === 'upgrade').map((r) => r.kind))
try {
const d1 = wp.produceWakePool(Q_UP, mkDefault(T0))
const d2 = wp.produceWakePool(Q_UP, mkDefault(T0 + 60000))
const d3 = wp.produceWakePool(Q_UP, mkDefault(T0 + 120000))
ok(d1.tier === 1 && d2.tier === 2 && d3.tier === 3, `不注入 spawnAsync 时 tier 仍按台账推进（${d1.tier}/${d2.tier}/${d3.tier}）`)

// 升级是异步的（下一轮显现）：轮询等落账，最多 40s（skill 硬超时 20s；recall 硬超时 90s，隔离小语料应秒级）。
// 必须等**两路都落账**（tier>=3 时 need = recall + skill）：只等第一条会被先回来的那路骗绿。
const waitFor = async (fn, ms) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 250)) }
  return fn()
}
await waitFor(() => kindsLanded().has('recall') && kindsLanded().has('skill'), 40000)
} finally {
  for (const k of Object.keys(J_ENV)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
}
const upRows = ledgerRows2().filter((r) => r.event === 'upgrade')
const unavailRows = ledgerRows2().filter((r) => r.event === 'upgrade-unavailable')
console.log(`    ↳ 台账实测：upgrade=${upRows.length}，upgrade-unavailable=${unavailRows.length}` +
  (upRows.length ? `（${upRows.map((r) => `${r.kind}:${r.status}/${r.hits}`).join(', ')}）` : ''))
ok(upRows.length >= 1, '默认执行器（未注入 spawnAsync）真的把升级层跑起来了 → 台账出现 event:upgrade')
ok(kindsLanded().has('recall') && kindsLanded().has('skill'), 'tier>=3 两路升级（recall + skill）都真的各跑了一次并落账')
ok(unavailRows.length === 0, '默认执行器可用时不再误记 upgrade-unavailable（不假装环境不支持）')
}

// ══ I. 隔离 ══
ok(existsSync(POOL) && existsSync(LEDGER) && existsSync(SHAPE), '唤醒池三份文件都落在临时目录')
ok(!existsSync('C:/ecos/workspace/state/wake-pool.json.bak-offline-test'), '没有往生产目录写任何东西')

// ══ K. 升级来源归属与展示一致（2027-01-02 live 缺陷回归）══
{
  const POOL_S = join(TMP, 'wake-pool-sources.json')
  const LEDGER_S = join(TMP, 'wake-use-sources.jsonl')
  const SHAPE_S = join(TMP, 'wake-shape-sources.jsonl')
  const Q_SRC = '升级召回来源归属回归样本查询'
  const emptyOut = JSON.stringify({ nodes: 10, workspace: [] })
  const cbs = []
  const mkS = (nowMs) => ({ pool: POOL_S, ledger: LEDGER_S, shapeIndex: SHAPE_S, nowMs,
    runSync: () => ({ ok: true, out: emptyOut, err: '' }),
    spawnAsync: (kind, q, cb) => { cbs.push({ kind, cb }); return { fake: true } } })
  const s1 = wp.produceWakePool(Q_SRC, mkS(T0))
  ok(s1.tier === 1 && s1.hits === 0, '来源归属前置：第 1 次无命中 tier1')
  const s2 = wp.produceWakePool(Q_SRC, mkS(T0 + 60000))
  ok(s2.tier === 2 && cbs.some((x) => x.kind === 'recall'), '来源归属前置：第 2 次启动 recall 升级')
  cbs.find((x) => x.kind === 'recall').cb({ ok: true, out: JSON.stringify({ hits: [
    { seq: 'src-r1', eff: 0.51, text: '升级召回甲' },
    { seq: 'src-r2', eff: 0.42, text: '升级召回乙' },
  ] }), err: '' })
  const poolS = JSON.parse(readFileSync(POOL_S, 'utf8'))
  const srcRecall = poolS.sources.find((x) => x.name === 'recall')
  const srcEvoke = poolS.sources.find((x) => x.name === 'evoke')
  ok(poolS.upgraded.some((u) => u.kind === 'recall' && u.status === 'done' && u.hits === 2) &&
    srcRecall && srcRecall.ok === true && srcRecall.hits === 2 && srcEvoke && srcEvoke.hits === 0,
    'recall 升级 done 后 sources 归属正确：recall:hits=2，不再把命中记到 evoke')
  ok(poolS.line.includes('来源 recall:2') && !poolS.line.includes('来源 无命中') && poolS.line.includes('recall·src-r1(0.51)'),
    '升级后 buildLine 正文与来源一致：正文 recall 命中、来源 recall:2，不再写来源 无命中')
  const s3 = wp.produceWakePool(Q_SRC, mkS(Date.now() + 1000))
  const pools3 = JSON.parse(readFileSync(POOL_S, 'utf8'))
  const lastQuery = readFileSync(LEDGER_S, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'query').slice(-1)[0]
  const lqRecall = lastQuery.sources.find((x) => x.name === 'recall')
  const lqEvoke = lastQuery.sources.find((x) => x.name === 'evoke')
  ok(s3.reused === true && s3.line.includes('recall:2') && !s3.line.includes('来源 无命中') &&
    lqRecall && lqRecall.hits === 2 && lqEvoke && lqEvoke.hits === 0,
    '第 3 次直取沿用快照命中时：注入行与台账 sources 都归 recall:2，不再误记 evoke:2/recall:0')
  const legacyLine = wp.buildLine({ tier: 3, seen: 3, hits: [{ source: 'recall', id: 'legacy-r1', score: 0.4 }],
    sources: [{ name: 'evoke', ok: true, hits: 1 }, { name: 'recall', ok: true, hits: 0 }],
    upgraded: [{ kind: 'recall', status: 'done', hits: 1 }] })
  ok(legacyLine.includes('来源 recall:1') && !legacyLine.includes('来源 evoke:1') && !legacyLine.includes('来源 无命中'),
    '旧快照兼容：sources 误标/recall:0 时 buildLine 按真实 hits 归属显示 recall:1')
  const POOL_F = join(TMP, 'wake-pool-sources-fail.json')
  const LEDGER_F = join(TMP, 'wake-use-sources-fail.jsonl')
  const SHAPE_F = join(TMP, 'wake-shape-sources-fail.jsonl')
  const cbsF = []
  const mkF = (nowMs) => ({ pool: POOL_F, ledger: LEDGER_F, shapeIndex: SHAPE_F, nowMs,
    runSync: () => ({ ok: true, out: emptyOut, err: '' }),
    spawnAsync: (kind, q, cb) => { cbsF.push({ kind, cb }); return { fake: true } } })
  wp.produceWakePool('升级失败来源回归样本查询', mkF(T0))
  wp.produceWakePool('升级失败来源回归样本查询', mkF(T0 + 60000))
  cbsF.find((x) => x.kind === 'recall').cb({ ok: false, out: '', reason: 'timeout' })
  const poolF = JSON.parse(readFileSync(POOL_F, 'utf8'))
  const srcRecallF = poolF.sources.find((x) => x.name === 'recall')
  const upF = poolF.upgraded.find((u) => u.kind === 'recall')
  ok(upF && upF.status === 'failed' && upF.reason === 'timeout' && srcRecallF && srcRecallF.ok === false && srcRecallF.hits === 0 &&
    !poolF.line.includes('已升级 recall'),
    '反向：升级 timeout/failed 时 sources.recall.ok=false、hits=0，注入行不写「已升级 recall」')
}

rmSync(TMP, { recursive: true, force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
