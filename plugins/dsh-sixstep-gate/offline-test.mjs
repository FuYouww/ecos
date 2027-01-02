#!/usr/bin/env node
import fs0 from 'node:fs'
import os0 from 'node:os'
import path0 from 'node:path'
// 隔离：把账本指向一个空文件，否则「有没有一轮在进行中」跟着我真在不在跑而变
const TMP_RUNS = path0.join(os0.tmpdir(), 'sixstep-offline-' + Date.now() + '.jsonl')
fs0.writeFileSync(TMP_RUNS, '', 'utf8')
process.env.SIXSTEP_RUNS = TMP_RUNS
// 同理：闸读的前提账本指向 SIXSTEP_PREMISE，不隔离就会拿真实账本判测试
const TMP_PREMISE = path0.join(os0.tmpdir(), 'sixstep-premise-' + Date.now() + '.jsonl')
fs0.writeFileSync(TMP_PREMISE, '', 'utf8')
process.env.SIXSTEP_PREMISE = TMP_PREMISE
// 配额文件同样隔离；并把阈值压到 3，好在小样本里就能验「超了就拒」
const TMP_QUOTA = path0.join(os0.tmpdir(), 'sixstep-quota-' + Date.now() + '.json')
process.env.SIXSTEP_QUOTA = TMP_QUOTA
process.env.SIXSTEP_PWSH_QUOTA = '3'
// 拦截账本 / 一次性票同样隔离：不隔离就会拿真实账本算 nth，测试结果随我今天撞过几次而变
const TMP_LEDGER = path0.join(os0.tmpdir(), 'sixstep-ledger-' + Date.now() + '.jsonl')
const TMP_TICKETS = path0.join(os0.tmpdir(), 'sixstep-tickets-' + Date.now() + '.jsonl')
process.env.SIXSTEP_GATE_LEDGER = TMP_LEDGER
process.env.SIXSTEP_GATE_TICKETS = TMP_TICKETS
// 轻闸票（task-6 P2）同样隔离：不隔离就会拿真实 gate-light.json 里的票放过测试用例，
// 而真实票是「一次性」的——测试会把它们烧掉。
const TMP_LIGHT = path0.join(os0.tmpdir(), 'sixstep-light-' + Date.now() + '.json')
process.env.SIXSTEP_GATE_LIGHT = TMP_LIGHT

/**
 * 六步闸离线测试 —— 不装宿主也能证明「拦得对」
 *
 * 为什么需要它（2026-11-08 13:0x）：
 *   这个插件 2026-11-05 07:07 就写完了，但**从来没装进 profile**（_archived 是空的，
 *   dependencies 里两种装法都没有）。也就是说它写了三年没跑过一天。
 *   同一个失败模式在别处也见过：写了不验、造了不用。
 *   所以这次先离线把逻辑跑通，再谈装。
 *
 * 跑法：node plugins/dsh-sixstep-gate/offline-test.mjs
 * 退出码 0 = 全过；1 = 有用例失败。
 */
// 动态导入：静态 import 会被提升到 prelude 之前，SIXSTEP_RUNS 就白设了
const SIX_DEMO_ROOT = path0.join(os0.tmpdir(), 'ecos-sixstep-demo')
fs0.mkdirSync(path0.join(SIX_DEMO_ROOT, 'workspace', 'tmp'), { recursive: true })
fs0.mkdirSync(path0.join(SIX_DEMO_ROOT, 'tmp'), { recursive: true })
const { apply, name } = await import('./index.js')

let pass = 0
let fail = 0
const lines = []

function check(label, cond, detail) {
  if (cond) { pass++; lines.push(`  PASS  ${label}`) }
  else { fail++; lines.push(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`) }
}

// ── 造一个假 ctx，把 tools/execute 钩子抓出来 ──
let handler = null
const ctx = {
  on(event, fn) {
    if (event === 'tools/execute') handler = fn
  },
}
apply(ctx)

const nextHit = { n: 0 }
const next = async () => { nextHit.n++; return { ok: true, passedThrough: true } }

const run = async (execObj) => handler(execObj, next)

const main = async () => {
  lines.push(`六步闸离线测试 · 模块名 ${name}`)
  lines.push('')

  check('tools/execute 钩子已注册', typeof handler === 'function')

  // 1. 六步没开时拦 write
  nextHit.n = 0
  let r = await run({ name: 'write', arguments: { file_path: path0.join(SIX_DEMO_ROOT, 'tmp', 'x.mjs') } })
  check('write + 六步没开 → 被拒', r && r.isError === true)
  check('  拒绝时没有放行 next()', nextHit.n === 0)
  check('  提示里给了先例检索命令', String(r?.content?.[0]?.text || '').includes('find-precedent'))
  check('  提示里带心跳读数', /分钟前|还没查过|读不到/.test(String(r?.content?.[0]?.text || '')))
  check('  返回了 content 数组（不是一个裸 error）', Array.isArray(r.content) && r.content[0]?.type === 'text')
  // 2026-11-29 修：原断言写反了。宿主 pipeline.js:742-750 会无条件写 error: result.error，
  // 缺 error 键 → undefined → snapshotJsonValue 判死 → 报 tool result must be losslessly JSON-serializable。
  // 多余键（ok/output）反而会被 normalizeDispatchResult 静默丢弃，不致命。
  check('  形状 = content+isError+error.message（缺 error 会被宿主判死）',
    r && !('ok' in r) && !('output' in r) && Array.isArray(r.content) && r.isError === true
      && !!r.error && typeof r.error.message === 'string' && r.error.message.length > 0)

  // 2. edit 也拦
  nextHit.n = 0
  r = await run({ name: 'edit', arguments: { file_path: 'a.md' } })
  check('edit → 被拒', r && r.isError === true)

  // 3. 非 GATED 工具必须放行（否则会话会被卡死）
  for (const nm of ['read', 'pwsh', 'bili_search', 'compress']) {
    nextHit.n = 0
    r = await run({ name: nm, arguments: {} })
    check(`${nm} → 放行`, r && r.ok === true && nextHit.n === 1)
  }

  // 4. 闸自己坏了必须放行（拿不到账本时 lastRun 返回 null → inProgress false → 拦）
  //    所以这里测另一条路：exec 为 null 时不能抛
  nextHit.n = 0
  r = await run(null)
  check('exec 为 null 时不抛错', r !== undefined)

  // 5. 已收尾（--close 写 done6、不写 s6）→ 不许再当"进行中"放行（2026-11-27 修）
  fs0.writeFileSync(TMP_RUNS, JSON.stringify({ at: '2026-11-26T09:25:45', s1: true, s6: false, done6: true }) + '\n', 'utf8')
  nextHit.n = 0
  r = await run({ name: 'write', arguments: { file_path: 'x.mjs' } })
  check('已收尾(done6=true, s6 缺) → 被拒', r && r.isError === true && nextHit.n === 0)

  // 6. ── 年龄判据的三条夹具（2026-11-29 重写）──
  //    旧夹具把 at 写死成 2026-11-27T10:08:27；那条记录到今天已经 52.6 小时，
  //    按「24h 判死」的新判据它本来就该被拦——所以夹具必须改成**相对时间**，
  //    否则测的不是判据，是"今天几号"。
  //    at 的格式照抄 step.py：datetime.now().isoformat(timespec='seconds')，本地时间、无时区。
  //    这也顺带证明 Date.parse 对 naive-local 的解析与 step.py 口径一致。
  const HOUR = 3600 * 1000
  const localISO = (ms) => {
    const d = new Date(ms)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const openRound = (atMs, done6 = false) => JSON.stringify({
    at: localISO(atMs), problem: 'offline-fixture', round: 1, done6, s1: '夹具：调研结论占位',
  }) + '\n'

  // 6a 新鲜未收口（1 分钟前开题）→ 放行（六步正在走，这是正常路径）
  fs0.writeFileSync(TMP_RUNS, openRound(Date.now() - 60 * 1000), 'utf8')
  nextHit.n = 0
  r = await run({ name: 'write', arguments: { file_path: 'x.mjs' } })
  check('新鲜未收口（1 分钟前）→ 放行', r && r.ok === true && nextHit.n === 1)

  // 6b 陈旧未收口（25 小时前开题，其余字段与 6a 完全一样）→ 拦
  //    这就是本次修的洞：不加年龄判据时，这条会让闸永远放行。
  fs0.writeFileSync(TMP_RUNS, openRound(Date.now() - 25 * HOUR), 'utf8')
  nextHit.n = 0
  r = await run({ name: 'write', arguments: { file_path: 'x.mjs' } })
  check('陈旧未收口（25 小时前）→ 被拒', r && r.isError === true && nextHit.n === 0)

  // 6c 已收口（done6=true、1 分钟前）→ 拦
  fs0.writeFileSync(TMP_RUNS, openRound(Date.now() - 60 * 1000, true), 'utf8')
  nextHit.n = 0
  r = await run({ name: 'write', arguments: { file_path: 'x.mjs' } })
  check('已收口（done6=true，1 分钟前）→ 被拒', r && r.isError === true && nextHit.n === 0)

  // 7. 六步走完（s6=true）→ 同样不在进行中 → 拦
  fs0.writeFileSync(TMP_RUNS, JSON.stringify({ at: '2026-11-25T17:12:54', s1: true, s6: true, done6: true }) + '\n', 'utf8')
  nextHit.n = 0
  r = await run({ name: 'write', arguments: { file_path: 'x.mjs' } })
  check('六步走完(s6)后 write → 被拒', r && r.isError === true)

  // 8. 恢复空账本，后面的用例不受影响
  fs0.writeFileSync(TMP_RUNS, '', 'utf8')

  // 9. 已知漏洞：pwsh 可以写文件却不受闸约束（今天就绕了 4 次）
  //    这条不是 PASS/FAIL，是记录事实——等以后决定要不要收紧。
  lines.push('  NOTE  pwsh 不在 GATED 里：用 pwsh + Set-Content 仍可绕过本闸（已知，未修）')

  // ── 10. subagent 例外派单：三条判据（2026-11-29 新增）──────────────────────
  //    判据 ① category ∈ {readonly, sampling, disposable}
  //        ② premise: 那条命令在前提账本里 60 分钟内 exit=0 有记录
  //        ③ 不得出现 by: heartbeat / loop / cron
  //    隔离：账本指向 TMP_PREMISE，正例那条「真跑过的记录」是夹具造的（不是真实账本）。
  const REAL_CMD = `cd ${SIX_DEMO_ROOT}; python tmp\\rep_dispatch.py`
  const seedPremise = (rows) => fs0.writeFileSync(
    TMP_PREMISE, rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  const isoAgo = (min) => localISO(Date.now() - min * 60 * 1000)
  seedPremise([{ at: isoAgo(1), cmd: REAL_CMD, exit: 0, ms: 1234, cwd: SIX_DEMO_ROOT }])

  const sub = (prompt) => ({ name: 'subagent', arguments: { prompt, description: '夹具', context: 'fresh' } })
  const textOf = (x) => String(x?.content?.[0]?.text || '')

  // 反例 1：没有 category
  nextHit.n = 0
  r = await run(sub('帮我查一份文档，结论写回来。'))
  check('subagent 无 category → 被拒', r && r.isError === true && nextHit.n === 0)
  check('  文案点了 category', textOf(r).includes('category'))

  // 反例 2：category 写错（不在三类里）
  nextHit.n = 0
  r = await run(sub('category: write\npremise: ' + REAL_CMD))
  check('subagent category 写错(write) → 被拒', r && r.isError === true && nextHit.n === 0)
  check('  文案说明不在三类里', textOf(r).includes('不在这三类里'))

  // 反例 3：有 category、没有 premise
  nextHit.n = 0
  r = await run(sub('category: readonly\n帮我看一下这个文件。'))
  check('subagent 有 category 无 premise → 被拒', r && r.isError === true && nextHit.n === 0)
  check('  文案点了 premise', textOf(r).includes('premise'))

  // 反例 4：category + premise，但那条命令账本里查不到（没跑过）
  nextHit.n = 0
  r = await run(sub('category: readonly\npremise: python never-ran-this.py'))
  check('subagent premise 查不到 → 被拒', r && r.isError === true && nextHit.n === 0)
  check('  文案说明查不到 60 分钟内 exit=0 的记录', textOf(r).includes('查不到'))

  // 反例 5：带了 by: heartbeat（自动派单不许走例外）
  nextHit.n = 0
  r = await run(sub('category: readonly\npremise: ' + REAL_CMD + '\nby: heartbeat'))
  check('subagent 带 by:heartbeat → 被拒', r && r.isError === true && nextHit.n === 0)
  check('  文案点了 by', textOf(r).includes('自动派单'))

  // 正例：category + 真跑过的 premise → **必须放行**（这条是「派单不被卡死」的证明）
  nextHit.n = 0
  r = await run(sub('category: readonly\npremise: ' + REAL_CMD + '\n任务：只读核对一下账本。'))
  check('subagent 三样齐全 → 放行', r && r.ok === true && nextHit.n === 1)

  // 正例 2：三类里另外两类也应放行（避免只认死一个词）
  for (const cat of ['sampling', 'disposable']) {
    nextHit.n = 0
    r = await run(sub('category: ' + cat + '\npremise: ' + REAL_CMD))
    check(`subagent category=${cat} → 放行`, r && r.ok === true && nextHit.n === 1)
  }

  // 反例 6：前提记录太老（61 分钟前）→ 不认
  seedPremise([{ at: isoAgo(61), cmd: REAL_CMD, exit: 0, ms: 1 }])
  nextHit.n = 0
  r = await run(sub('category: readonly\npremise: ' + REAL_CMD))
  check('subagent premise 记录过期(61分钟) → 被拒', r && r.isError === true && nextHit.n === 0)
  seedPremise([{ at: isoAgo(1), cmd: REAL_CMD, exit: 0, ms: 1 }])

  // 反例 7：前提跑过但 exit≠0 → 不认
  seedPremise([{ at: isoAgo(1), cmd: REAL_CMD, exit: 1, ms: 1 }])
  nextHit.n = 0
  r = await run(sub('category: readonly\npremise: ' + REAL_CMD))
  check('subagent premise exit≠0 → 被拒', r && r.isError === true && nextHit.n === 0)
  seedPremise([{ at: isoAgo(1), cmd: REAL_CMD, exit: 0, ms: 1 }])

  // GATED 收紧不该波及别的工具：spawn_teammate / workflow 必须照旧放行
  for (const nm of ['spawn_teammate', 'workflow', 'ralph']) {
    nextHit.n = 0
    r = await run({ name: nm, arguments: { prompt: '无任何标记' } })
    check(`${nm} → 不受 subagent 判据影响`, r && r.ok === true && nextHit.n === 1)
  }

  // ── 11. pwsh 每小时配额（2026-11-29 新增）──────────────────────────────────
  //    夹具把阈值压到 3（SIXSTEP_PWSH_QUOTA=3），配额文件指向 TMP_QUOTA。
  const readQ = () => { try { return JSON.parse(fs0.readFileSync(TMP_QUOTA, 'utf8')) } catch { return null } }
  const resetQ = () => { try { fs0.rmSync(TMP_QUOTA) } catch {} }
  const pwsh = (agent) => ({ name: 'pwsh', arguments: { command: 'echo hi' }, ...(agent ? { agent } : {}) })

  // 11a 连跑 3 次（= 上限）→ 全部放行，且**放行也计数**（硬要求 1）
  resetQ()
  for (let i = 1; i <= 3; i++) {
    nextHit.n = 0
    r = await run(pwsh())
    check(`pwsh 第 ${i} 次（上限 3）→ 放行`, r && r.ok === true && nextHit.n === 1)
  }
  check('  放行也计数：count == 3', readQ()?.count === 3, JSON.stringify(readQ()))

  // 11b 第 4 次 → 被拒，且计数**不因被拒而增加**
  nextHit.n = 0
  r = await run(pwsh())
  check('pwsh 第 4 次 → 被拒', r && r.isError === true && nextHit.n === 0)
  check('  拒绝文案写了「已经跑了 3 条」', textOf(r).includes('跑了 3 条'))
  check('  拒绝文案给出 spawn_teammate 出口', textOf(r).includes('spawn_teammate'))
  check('  拒绝文案给出「等到整点」出口', textOf(r).includes('整点'))
  check('  被拒不算数：count 仍是 3', readQ()?.count === 3, JSON.stringify(readQ()))

  // 11c 换一个小时桶（把 hour 改掉）→ 立刻又放行，计数重置为 1
  const q0 = readQ()
  fs0.writeFileSync(TMP_QUOTA, JSON.stringify({ ...q0, hour: '2000-01-01T00', count: 3 }), 'utf8')
  nextHit.n = 0
  r = await run(pwsh())
  check('换小时桶后 → 放行', r && r.ok === true && nextHit.n === 1)
  check('  新桶计数 = 1', readQ()?.count === 1, JSON.stringify(readQ()))

  // 11d 子代理（delegationDepth > 0）→ **不计、不限**（专门验，这条最容易漏）
  resetQ()
  for (let i = 1; i <= 9; i++) {
    nextHit.n = 0
    r = await run(pwsh({ id: 'session-child-x', delegationDepth: 1 }))
    if (!(r && r.ok === true && nextHit.n === 1)) { check(`子代理第 ${i} 次 → 放行`, false); break }
  }
  check('子代理连跑 9 次（远超上限 3）→ 全部放行', nextHit.n === 1)
  check('  子代理的调用**没有**写进配额（文件都没建）', readQ() === null, JSON.stringify(readQ()))

  // 11e 读不到 depth（无 agent 字段）→ 计入主线（不拿「不知道」当后门），并记 unknown_depth
  resetQ()
  nextHit.n = 0
  r = await run(pwsh())
  check('无 agent 字段的 pwsh → 放行且计数 1', r && r.ok === true && readQ()?.count === 1)
  check('  并记下 unknown_depth = 1', readQ()?.unknown_depth === 1, JSON.stringify(readQ()))

  // 11f delegationDepth 读得到但不是 0（比如 2）→ 同样不计
  resetQ()
  nextHit.n = 0
  r = await run(pwsh({ id: 'session-grandchild', delegationDepth: 2 }))
  check('depth=2 → 放行且不计数', r && r.ok === true && readQ() === null)

  // 11g 闸自己坏了（配额文件是坏 JSON）→ 静默放行，不许卡死会话
  fs0.writeFileSync(TMP_QUOTA, '{坏掉的 JSON', 'utf8')
  nextHit.n = 0
  r = await run(pwsh())
  check('配额文件坏了 → 放行（闸故障不卡会话）', r && r.ok === true && nextHit.n === 1)
  resetQ()

  // 11h pwsh 不在 GATED 里（不是全拦）—— 证明它只受配额约束
  lines.push('  NOTE  pwsh 仍在 GATED 之外：它只受每小时配额约束，不做内容判据')
  // ── 12. dispatchers 兜底（2026-11-29 21:5x，用户批准）────────────────────────
  //    场景：宿主读不到 delegationDepth（depthOf 三个探测点全落空）。
  //    规则：只有「派过单的 agent」才被当主线计配额；从没派过单的 → 放行 + unattributed。
  const LEAD = 'session-lead-fixture'
  const EXEC = 'session-exec-fixture'
  resetQ()

  // 12a 先让 LEAD 派一次单 → 它应被记进 dispatchers（放行照旧）
  nextHit.n = 0
  r = await run({ name: 'spawn_teammate', arguments: { prompt: 'x' }, agent: { id: LEAD } })
  check('spawn_teammate → 放行', r && r.ok === true && nextHit.n === 1)
  check('  LEAD 被记进 dispatchers', (readQ()?.dispatchers || []).includes(LEAD), JSON.stringify(readQ()?.dispatchers))

  // 12b depth 未知 + 在 dispatchers → **被计数且能被限**（上限 3）
  for (let i = 1; i <= 3; i++) {
    nextHit.n = 0
    r = await run(pwsh({ id: LEAD }))
    if (r?.isError) { check(`LEAD 第 ${i} 次应放行`, false); break }
  }
  check('LEAD 跑满 3 次 → count == 3（兜底也在计数）', readQ()?.count === 3, JSON.stringify(readQ()))
  nextHit.n = 0
  r = await run(pwsh({ id: LEAD }))
  check('LEAD 第 4 次 → 被拒（兜底也能限住）', r && r.isError === true && nextHit.n === 0)
  check('  拒绝文案解释「被当成主线在计配额」', textOf(r).includes('被当成主线') || textOf(r).includes('按「主线」计你'))
  check('  并给出免计办法', textOf(r).includes('让派你的人'))
  check('  记了 unknown_depth >= 3（证明宿主没给 depth 这件事被记下来了）', (readQ()?.unknown_depth || 0) >= 3, JSON.stringify(readQ()?.unknown_depth))

  // 12c depth 未知 + 不在 dispatchers → 放行，count 不动，unattributed +1
  const beforeCount = readQ().count
  const beforeUn = readQ().unattributed || 0
  nextHit.n = 0
  r = await run(pwsh({ id: EXEC }))
  check('执行者（从没派过单）→ 放行', r && r.ok === true && nextHit.n === 1)
  check('  不计入 count（桶没被吃）', readQ().count === beforeCount, `${readQ().count} vs ${beforeCount}`)
  check('  unattributed +1（不静默）', (readQ().unattributed || 0) === beforeUn + 1, JSON.stringify(readQ()))

  // 12d 执行者连跑很多次也不影响主线桶
  for (let i = 1; i <= 10; i++) await run(pwsh({ id: EXEC }))
  check('执行者再跑 10 次 → count 仍不动', readQ().count === beforeCount, `${readQ().count}`)
  check('  但 unattributed 记到 11', (readQ().unattributed || 0) === beforeUn + 11, JSON.stringify(readQ().unattributed))

  // 12e dispatchers 跨小时保留（换桶不清空名单）
  const qq = readQ()
  fs0.writeFileSync(TMP_QUOTA, JSON.stringify({ ...qq, hour: '2000-01-01T00', count: 0 }), 'utf8')
  nextHit.n = 0
  r = await run(pwsh({ id: LEAD }))
  check('换桶后 LEAD 仍被认作派单者 → 计数', readQ()?.count === 1, JSON.stringify(readQ()))
  check('  dispatchers 仍在', (readQ()?.dispatchers || []).includes(LEAD))

  // 12f 没有 agent id 的调用 → 无从归因，按主线计（不放行给「没身份」）
  resetQ()
  nextHit.n = 0
  r = await run(pwsh())
  check('无 agent id → 放行且计数 1（无从归因按主线）', r && r.ok === true && readQ()?.count === 1)
  resetQ()

  // ── 13. 拦截账本 · 重复拒绝置顶 · 一次性票（2026-12-04，task-5 P1）────────
  //    为什么要这三条：2026-12-04 一天在这个闸上连撞 5 次，每次只被揭示一项，
  //    第 3 次的提示还是第 1 次的语气。账本要把「第几次」变成提示的一部分。
  const readLedger = () => {
    try {
      return fs0.readFileSync(TMP_LEDGER, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x))
    } catch { return [] }
  }
  fs0.writeFileSync(TMP_RUNS, '', 'utf8')   // 没开六步 → write 必被拒
  try { fs0.rmSync(TMP_LEDGER) } catch {}

  const W = { file_path: path0.join(SIX_DEMO_ROOT, 'tmp', 'same-file.mjs'), content: 'v1' }
  nextHit.n = 0
  const w1 = await run({ name: 'write', arguments: W })
  nextHit.n = 0
  const w2 = await run({ name: 'write', arguments: { ...W, content: 'v2（改了措辞也算同一处）' } })
  nextHit.n = 0
  const w3 = await run({ name: 'write', arguments: W })

  check('同一 file_path 第 1 次 → 拒，且没有「先停手」', w1.isError === true && !textOf(w1).includes('先停手'))
  check('同一 file_path 第 2 次 → 拒，且没有「先停手」', w2.isError === true && !textOf(w2).includes('先停手'))
  check('同一 file_path 第 3 次 → 拒，且带「先停手」', w3.isError === true && textOf(w3).includes('先停手'))
  check('  第 3 次第一行就是「先停手」', String(textOf(w3).split('\n')[0]).includes('先停手'))
  check('  改了 content 仍算同一指纹（nth 依次 1/2/3）',
    JSON.stringify(readLedger().map((x) => x.nth)) === '[1,2,3]',
    JSON.stringify(readLedger().map((x) => x.nth)))
  check('账本每行字段齐（at/tool/arg_fp/missing/nth/emergency）',
    readLedger().length === 3 && readLedger().every((x) =>
      x.at && x.tool === 'write' && x.arg_fp && Array.isArray(x.missing) && x.missing.length > 0 &&
      typeof x.nth === 'number' && x.emergency === false))

  // ── 13. break-glass 票（2026-12-06 修法二：按 target 认领，标记彻底退场）────────
  //    真票由 `step.py --emergency "<理由>" --target "<文件>"` 发，票上记 target；
  //    闸拿 args.file_path 去票账里比。**参数里不许出现任何标记**。
  //    为什么要这几条断言：旧法把 `sixstep-emergency:<token>` 写进 content/new_string，
  //    2026-12-06 17:15 就是这么把 body.json 写坏的（line 715 column 3）；
  //    而旧夹具正好把标记塞在 content 里、且只验「放行/拒」——一条都没验「内容干净」。
  const TOK = 'a'.repeat(31) + 'b'
  const TOK2 = 'c'.repeat(32)
  const TOK3 = 'e'.repeat(32)
  const iso = (ms) => new Date(ms).toISOString()
  const EMG_STAMP = String(Date.now())
  const EMG_FILE = path0.join(os0.tmpdir(), 'sixstep-emg-' + EMG_STAMP + '.json')
  const EMG_OTHER = path0.join(os0.tmpdir(), 'sixstep-emg-other-' + EMG_STAMP + '.json')
  const BODY = '{\n  "a": 1\n}\n'
  try { fs0.rmSync(EMG_FILE) } catch {}
  const seatTicket = (token, target, atMs) => fs0.writeFileSync(TMP_TICKETS, JSON.stringify({
    token, at: iso(atMs), expires_at: iso(atMs + 10 * 60 * 1000), used: false,
    target, reason: '夹具：修法二（票绑 target，内容里没有标记）',
  }) + '\n', 'utf8')

  // 13a 票绑的就是这个文件 + 内容里一个标记都没有 → 放行，且落盘内容干净
  seatTicket(TOK, EMG_FILE, Date.now())
  const emgArgs = { file_path: EMG_FILE, content: BODY }
  const emgArgsBefore = JSON.stringify(emgArgs)
  nextHit.n = 0
  const t1 = await run({ name: 'write', arguments: emgArgs })
  check('票的 target 命中 + 内容干净 → 放行（next 被调用）',
    t1 && t1.ok === true && nextHit.n === 1)
  if (t1 && t1.ok === true) fs0.writeFileSync(EMG_FILE, emgArgs.content, 'utf8')  // 模拟工具真的落盘
  const landed = fs0.existsSync(EMG_FILE) ? fs0.readFileSync(EMG_FILE, 'utf8') : '（没落盘）'
  check('  **放行后目标内容不含 sixstep-emergency**（防回归关键断言）',
    !String(landed).includes('sixstep-emergency'), landed)
  check('  落盘内容 = 原样（闸没往里塞东西）', landed === BODY)
  check('  闸没改写参数（args 逐字节不变）', JSON.stringify(emgArgs) === emgArgsBefore)
  check('  账本记了 emergency=true 且带 target',
    readLedger().some((x) => x.emergency === true && x.token === TOK && x.target === EMG_FILE))
  check('  票文件里 used 已置 true', JSON.parse(fs0.readFileSync(TMP_TICKETS, 'utf8').trim()).used === true)

  // 13b 同一张票第二次（内容仍然干净）→ 拒；理由必须说「用过了」
  nextHit.n = 0
  const t2 = await run({ name: 'write', arguments: { file_path: EMG_FILE, content: BODY } })
  check('同一张票第二次 → 拒（即便内容里一个标记都没有）',
    t2 && t2.isError === true && nextHit.n === 0)
  check('  文案说「用过了」', textOf(t2).includes('用过了'))

  // 13c 过期票 → 拒
  seatTicket(TOK2, EMG_FILE, Date.now() - 11 * 60 * 1000)
  nextHit.n = 0
  const t3 = await run({ name: 'write', arguments: { file_path: EMG_FILE, content: BODY } })
  check('过期票 → 拒', t3 && t3.isError === true && nextHit.n === 0)
  check('  文案说「过期了」', textOf(t3).includes('过期'))

  // 13d 反例：票的 target 是**别的文件** → 必须拒，且那张票不许被烧掉
  seatTicket(TOK3, EMG_OTHER, Date.now())
  nextHit.n = 0
  const t4 = await run({ name: 'write', arguments: { file_path: EMG_FILE, content: BODY } })
  check('票的 target 与目标文件不匹配 → 拒', t4 && t4.isError === true && nextHit.n === 0)
  check('  提示点出「票绑的是别的文件」', textOf(t4).includes('不是这次要改的文件'))
  check('  不匹配时票没被烧掉（used 仍 false）',
    JSON.parse(fs0.readFileSync(TMP_TICKETS, 'utf8').trim()).used === false)

  // 13e 旧法残留：内容里写一行 `sixstep-emergency:<32hex>` **不再是通行证**
  //    （那个坑正是「票与内容同体」；现在它只是一行普通文本，照常按六步拦）
  nextHit.n = 0
  const legacyArgs = {
    file_path: path0.join(os0.tmpdir(), 'sixstep-legacy-' + EMG_STAMP + '.json'),
    content: '// sixstep-emergency:' + 'f'.repeat(32) + '\n',
  }
  const t5 = await run({ name: 'write', arguments: legacyArgs })
  check('内容里带 sixstep-emergency:xxx 不再当票（照常按「没开六步」拒）',
    t5 && t5.isError === true && nextHit.n === 0 && textOf(t5).includes('六步闸'))

  // 13f 反向：裸 32 位 hex（比如某个 sha256 的前 32 位）**不许**被当成票。
  //    少了这条，普通 write 只要内容里带哈希就会随机被拦死 —— 比不装票还糟。
  const FAKE = 'd'.repeat(32)
  nextHit.n = 0
  const t6 = await run({ name: 'write', arguments: { file_path: path0.join(SIX_DEMO_ROOT, 'tmp', 'hash.mjs'), content: 'sha: ' + FAKE } })
  check('裸 32 位 hex 不当票 → 仍按「没开六步」拒（不是票据错）',
    t6 && t6.isError === true && !textOf(t6).includes('break-glass') && nextHit.n === 0)

  // ── 14. 轻闸（2026-12-04，task-6 P2）────────────────────────────────────────
  //    只改值 → 凭「票」放行；改代码 → 即便有票也拒；票一次性、10 分钟。
  //    票文件用隔离的 TMP_LIGHT：真实票是一次性的，测试不能烧真账。
  const LP = path0.join(SIX_DEMO_ROOT, 'workspace', 'tmp', 'light-probe.json')
  const seatLight = (atMs, id = 'fix0', used = false) => fs0.writeFileSync(
    TMP_LIGHT,
    JSON.stringify({ items: [{ id, at: localISO(atMs), what: '夹具', verify: 'node -e 1', rollback: 'x', used }] }),
    'utf8')
  const readL = () => JSON.parse(fs0.readFileSync(TMP_LIGHT, 'utf8')).items
  const valueEdit = { file_path: LP, old_string: '{"a":1}', new_string: '{"a":2}' }

  // 14a 没票 → 拦，且提示点明「轻闸为什么没放行」（不让使用者猜）
  fs0.writeFileSync(TMP_RUNS, '', 'utf8')
  seatLight(Date.now(), 'fix0', true)
  nextHit.n = 0
  r = await run({ name: 'edit', arguments: valueEdit })
  check('轻闸：1 行改值 + 没票 → 被拒', r && r.isError === true && nextHit.n === 0)
  check('  提示里有「轻闸：」且说没有可用的票', textOf(r).includes('轻闸：') && textOf(r).includes('没有可用的票'))

  // 14b 有票 → 放行；票标 used；账本记 light:true + id
  seatLight(Date.now() - 1000)
  try { fs0.rmSync(TMP_LEDGER) } catch {}
  nextHit.n = 0
  r = await run({ name: 'edit', arguments: valueEdit })
  check('轻闸：1 行改值 + 有票 → 放行', r && r.ok === true && nextHit.n === 1)
  check('  票已标 used', readL()[0]?.used === true)
  check('  账本记了 light:true 且带 id',
    readLedger().some((x) => x.light === true && x.id === 'fix0'), JSON.stringify(readLedger().slice(-1)))

  // 14c 同一张票第二次 → 拒（一次性）；**理由必须说「用过了」**，不许含糊成「没有票」
  nextHit.n = 0
  r = await run({ name: 'edit', arguments: valueEdit })
  check('轻闸：同一张票第二次 → 拒', r && r.isError === true && nextHit.n === 0)
  check('  理由说「已经用过了」（不是「没有开过的票」）', textOf(r).includes('已经用过了'))

  // 14d 票过期（11 分钟前开的）→ 拒
  seatLight(Date.now() - 11 * 60 * 1000, 'old')
  nextHit.n = 0
  r = await run({ name: 'edit', arguments: valueEdit })
  check('轻闸：票过期(11 分钟) → 拒', r && r.isError === true)
  check('  提示说票过了期', textOf(r).includes('过了期'))

  // 14e 有票但片段含 if ( → 拒，且**票不被烧掉**
  seatLight(Date.now() - 1000, 'fix1')
  nextHit.n = 0
  r = await run({ name: 'edit', arguments: { file_path: LP, old_string: 'a = 1', new_string: 'if (a) { b = 2 }' } })
  check('轻闸：片段含 if ( → 拒', r && r.isError === true && nextHit.n === 0)
  check('  提示说「不算只改值」并点名关键词', textOf(r).includes('不算「只改值」') && textOf(r).includes('if ('))
  check('  票没被烧掉（used 仍 false）', readL()[0]?.used === false)

  // 14f 3 行改动 + 有票 → 拒
  nextHit.n = 0
  r = await run({ name: 'edit', arguments: { file_path: LP, old_string: 'a=1\nb=2\nc=3', new_string: 'a=9\nb=9\nc=9' } })
  check('轻闸：3 行改动 → 拒', r && r.isError === true)
  check('  提示写了「超过 2 行」', textOf(r).includes('超过 2 行'))

  // 14g write 路径：盘上是 l1/l2/l3，写回 l1/l2x/l3 → 裁剪后 1 行 → 用掉这张票放行
  const WP = path0.join(SIX_DEMO_ROOT, 'workspace', 'tmp', 'light-write-probe.json')
  fs0.writeFileSync(WP, 'l1\nl2\nl3\n', 'utf8')
  nextHit.n = 0
  r = await run({ name: 'write', arguments: { file_path: WP, content: 'l1\nl2x\nl3\n' } })
  check('轻闸：write 改中间一行 → 放行', r && r.ok === true && nextHit.n === 1)
  check('  这张票被用掉（used 变 true）', readL()[0]?.used === true)

  // 14h write 新建 3 行文件 → 全文都算改动 → 拒
  seatLight(Date.now() - 1000, 'fix2')
  nextHit.n = 0
  r = await run({ name: 'write', arguments: { file_path: path0.join(SIX_DEMO_ROOT, 'workspace', 'tmp', 'light-new-probe.json'), content: 'l1\nl2\nl3\n' } })
  check('轻闸：write 新建 3 行文件 → 拒', r && r.isError === true)

  lines.push('')
  lines.push(`结果：${pass} 过 / ${fail} 失败`)
  console.log(lines.join('\n'))
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('测试自身崩了：', e)
  process.exit(1)
})
