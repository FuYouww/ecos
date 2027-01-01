#!/usr/bin/env node
// capability-router.mjs — 能力约束路由器（真·消费矩阵版，2026-11-18 v2）
//
// 与 v1 的本质区别（ECOS 2026-11-18 指正）：
//   v1 嘴上说"用能力矩阵事实"，实际把规则硬编码成正则，矩阵文件根本没被读 —— 拿答案出卷。
//   v2 只保留「condition kind 解释器」，规则内容(哪个工具/什么条件/什么效果/怎么修)全部从
//      tool-capability-matrix.json 现读。改矩阵一条 → 路由结果必须跟着变（变异测试证明）。
//
// 纪律：纯离线；只读问题文本 + 能力矩阵 + 工具表；不消费 ground truth 的 used/veto；
//       不接运行时、不改注入面。测试在末尾，仅对矩阵的内存副本做变异，不写盘。
//
// 用法：
//   node tools/loops/capability-router.mjs --selftest    自测（含变异测试）
//   node tools/loops/capability-router.mjs --eval        三法对照（读多样本 ground truth）
//   node tools/loops/capability-router.mjs "问题文本"     单次路由

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sift } from './tool-sift.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TABLE = path.join(ROOT, 'workspace', 'eval', 'tool-table-proxy.json')
const MATRIX = path.join(ROOT, 'workspace', 'eval', 'tool-capability-matrix.json')
const GT = path.join(ROOT, 'workspace', 'eval', 'tool-sift-groundtruth.json')
const GT2 = path.join(ROOT, 'workspace', 'eval', 'exec-labels.json')

// ---- condition kind 解释器：只负责"从问题文本判断某个 condition 是否成立" ----
// 不含任何"哪个工具因它失效"的知识 —— 那在矩阵里。detect_from=runtime 的 kind 一律返回 null（不覆盖）。
const INTERPRETERS = {
  ext: (q, value) => {
    const vals = Array.isArray(value) ? value : [value]
    return vals.some(v => v === 'bak-dash' ? /\.bak-[\w.-]*/.test(q) : new RegExp('\\.' + v + '\\b', 'i').test(q))
  },
  format: (q, value) => {
    if (value === 'singleline-json') return /\.(json|jsonl)\b/i.test(q) && /(末行|字段|解析|取值|键数|读取|看)/i.test(q)
    return false
  },
  encoding: (q, value) => {
    // 长中文写：写动作 + (长/中文/说明/文档) 同现即可，不限词序
    if (value === 'cjk-long-write') {
      const writeAct = /(写|新建|落盘|生成|保存)/.test(q)
      const longCjk = /(长中文|中文.{0,6}(说明|文档|契约|文|行)|(说明|文档|契约|长文).{0,6}中文|中文)/.test(q)
      return writeAct && longCjk
    }
    if (value === 'utf8-cjk-no-bom') return /(中文|编码|BOM|乱码).*(读|看|读不了)|(读|看).*(中文|乱码)/.test(q)
    return false
  },
  path: (q, value) => value === 'cjk-path' && /[\u4e00-\u9fa5].*(路径|目录|文件)|(路径|目录).*[\u4e00-\u9fa5]/.test(q),
  shell: (q, value) => value === 'inline-quote' && /node\s+-e|-e\s+["']/.test(q),
  scope: (q, value) => value === 'recursive' && /(递归|全目录|整个|所有子目录|recursive|-r\b)/.test(q),
}

function condHolds(check, q) {
  if (check.detect_from === 'runtime') return null  // 诚实：文本路由器不覆盖
  const fn = INTERPRETERS[check.kind]
  return fn ? !!fn(q, check.value) : null
}

// ---- 路由：规则全部来自传入的矩阵对象 ----
export function routeWithMatrix(question, matrix) {
  const q = String(question || '')
  const all = JSON.parse(fs.readFileSync(TABLE, 'utf8')).tools.map(t => t.name)
  const fired = []
  const skipped = []
  for (const r of matrix.rules) {
    const checks = r.checks || []
    if (!checks.length) { skipped.push({ tool: r.if.tool, why: '规则无 checks' }); continue }
    const results = checks.map(c => ({ c, holds: condHolds(c, q) }))
    if (results.some(x => x.holds === null)) {
      skipped.push({ tool: r.if.tool, why: 'condition 需运行时探测(' + results.filter(x => x.holds === null).map(x => x.c.kind).join('/') + ')' })
      continue
    }
    if (results.some(x => x.holds === true)) {
      fired.push({ tool: r.if.tool, effect: r.effect, fix: r.fix, cond: r.if.conditions.join(';'), from_matrix: true })
    }
  }
  // 矩阵的 if.tool 可能是复合值（"write/edit"、"grep/read"），按 / 拆开再对齐工具表
  const blocked = [...new Set(fired.flatMap(f => String(f.tool).split('/').map(s => s.trim())))].filter(t => all.includes(t))
  let candidates = all.filter(t => !blocked.includes(t))
  const fallback = candidates.length === 0
  if (fallback) candidates = ['pwsh']
  return { question: q, fired, skipped, blocked, candidates, fallback, rule_count: matrix.rules.length }
}

export function route(question) {
  return routeWithMatrix(question, JSON.parse(fs.readFileSync(MATRIX, 'utf8')))
}

// ---- 变异测试：改矩阵内存副本一条规则，路由结果必须变 ----
function mutationTest(matrix) {
  // 选一条在测试问题上必然命中的规则，把它的 if.tool 换掉；若路由输出随之变化，
  // 证明 blocked 列表真的来自矩阵内容，而非代码里另写了一份。
  const q = '把这段长中文说明写到文件里'
  const beforeRun = routeWithMatrix(q, matrix)
  const before = beforeRun.blocked.slice().sort()
  if (!beforeRun.fired.length) return { pass: false, why: '测试问题没命中任何规则，无法做变异' }
  const idx = matrix.rules.indexOf(matrix.rules.find(r =>
    r.if.tool === beforeRun.fired[0].tool && (r.checks || []).some(c => c.detect_from === 'text')))
  const mutated = JSON.parse(JSON.stringify(matrix))
  const newTool = 'glob'
  mutated.rules[idx].if.tool = newTool
  const after = routeWithMatrix(q, mutated).blocked.slice().sort()
  const changed = JSON.stringify(before) !== JSON.stringify(after)
  return {
    pass: changed, before, after, mutated_rule: idx, new_tool: newTool,
    why: changed ? '改矩阵第' + idx + '条 if.tool 后路由输出随之变化 → 证明规则真从矩阵读' : '改矩阵后输出没变 → 仍是硬编码，变异测试失败',
  }
}

function selftest() {
  let pass = 0, fail = 0
  const ok = (c, l) => { if (c) { pass++; console.log('  ✓', l) } else { fail++; console.log('  ✗', l) } }
  const matrix = JSON.parse(fs.readFileSync(MATRIX, 'utf8'))
  const r1 = route('把这段长中文说明写到文件里')
  ok(r1.fired.some(f => f.from_matrix && String(f.tool).includes('write')) && r1.blocked.includes('write'), '长中文写→从矩阵命中write否决(非硬编码)')
  ok(r1.fired.length > 0 && r1.rule_count === 13, '规则全部来自13条矩阵')
  const r2 = route('读一下 README.md 的内容')
  ok(!r2.blocked.includes('read'), 'ASCII读取→不误否决read')
  const r3 = route('')
  ok(Array.isArray(r3.candidates) && r3.candidates.length > 0, '空问题不崩')
  ok(r3.skipped.some(s => s.why.includes('运行时')), 'runtime类condition被诚实跳过')
  const mut = mutationTest(matrix)
  ok(mut.pass, '变异测试：' + mut.why)
  console.log('\n  capability-router selftest: ' + pass + '/' + (pass + fail))
  if (!mut.pass) console.log('  变异前', mut.before, '→ 变异后', mut.after)
  return fail ? 1 : 0
}

function score(picksFn, gt) {
  const table = JSON.parse(fs.readFileSync(TABLE, 'utf8'))
  const all = table.tools.map(t => t.name)
  const full = JSON.stringify(table.tools).length
  let hit = 0, miss = 0, vetoHit = 0, vetoTotal = 0, chars = 0
  for (const s of gt.samples) {
    const picks = picksFn(s.q, table, all)
    const need = [...new Set([...(s.used || []), ...(s.missed || [])])].filter(n => all.includes(n))
    const veto = new Set((s.veto || []).map(v => String(v).split(':')[0].trim()))
    for (const n of need) (picks.includes(n) ? hit++ : miss++)
    vetoTotal += veto.size
    vetoHit += picks.filter(n => veto.has(n)).length
    chars += JSON.stringify(table.tools.filter(t => picks.includes(t.name))).length
  }
  return { recall: +(hit / (hit + miss || 1)).toFixed(3), veto_false_recall: +(vetoHit / (vetoTotal || 1)).toFixed(3), saving: +(1 - chars / (full * gt.samples.length)).toFixed(3) }
}

function eval_() {
  const gt1 = JSON.parse(fs.readFileSync(GT, 'utf8'))
  console.log('=== 原数据集对照·先犯错率后省字（n=20 标签全塌缩）===')
  for (const [name, picks] of [
    ['文本预筛 sift', (q) => sift(q, TABLE, 3).candidates],
    ['能力约束(读矩阵)', (q) => route(q).candidates],
    ['常数基线 永远pwsh', () => ['pwsh']],
  ]) {
    const r = score(picks, gt1)
    console.log('  ' + name.padEnd(20) + ' recall ' + (r.recall * 100).toFixed(1) + '% | 误召 ' + (r.veto_false_recall * 100).toFixed(1) + '% | 省字 ' + (r.saving * 100).toFixed(1) + '%')
  }
  let regressPass = null
  if (fs.existsSync(GT2)) {
    const gt2 = JSON.parse(fs.readFileSync(GT2, 'utf8'))
    console.log('\n=== 多样本(执行即标签)·B口径：该否决的否决了 + 该给fix的给了 ===')
    let bPass = 0
    for (const s of gt2.samples) {
      const r = route(s.q)
      // B口径1：被执行证伪(should_block)的工具，必须不在候选里
      const needBlock = s.should_block || []
      const blockedOk = needBlock.every(t => r.blocked.includes(t))
      // B口径2：needs_fix 的样本，命中规则必须带 fix（防退化成"全都别用"）
      const fixOk = s.fix_required ? r.fired.some(f => f.effect === 'needs_fix' && f.fix && String(f.fix).includes(s.fix_required.replace('补', '').slice(0, 2))) : true
      const ok = blockedOk && fixOk
      if (ok) bPass++
      console.log('  ' + s.id.padEnd(13) + (ok ? '✓' : '✗') +
        ' 应否决[' + (needBlock.join(',') || '无') + '] 实否决[' + (r.blocked.join(',') || '无') + ']' +
        ' | fix:' + (s.fix_required ? (fixOk ? '已给' : '缺失') : '不需') +
        ' | 规则:' + (r.fired.map(f => f.tool + '(' + f.effect + ')').join(',') || '无'))
    }
    console.log('  B口径得分: ' + bPass + '/' + gt2.samples.length + '（ECOS裁决：路由器本职是否决已知出错通道，非猜最佳工具）')
    regressPass = bPass === gt2.samples.length
  }
  // 误召73.3%适用条件：仅标签塌缩样本上有意义；非塌缩样本上"否决已知出错通道"才是本职。
  console.log('\n指标适用条件：原20条标签100%塌缩 → 误召率73.3%不作数(否决工具在单标签集无意义)；')
  console.log('  召回/误召这类指标只在非塌缩样本上有判别力。多样本n=5仅定性回归集，不做统计推断、不接线。')
  return regressPass
}

function regress() {
  // 回归集：每次改矩阵后跑一遍，B口径5条必须全过，否则非零退出（可接CI/钩子）
  const ok = eval_()
  console.log('\n回归判定: ' + (ok ? 'PASS (5/5)' : 'FAIL'))
  return ok ? 0 : 1
}

// ---- 旁路记录点（2026-12-25 主线4 靶子3）：只落账，不改路由结果与判定 ----
// 仅在显式传 --ledger <path> 时触发；候选/分数/排序全部来自既有 route()/sift()，
// 本函数不新增任何规则、权重、阈值、top；落账失败只写 stderr，stdout 路由结果原样输出。
async function recordBypass(res, q, argv) {
  const li = argv.indexOf('--ledger')
  const ledgerPath = argv[li + 1]
  const flagVal = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null }
  const extraArg = flagVal('--ledger-extra')
  const extra = extraArg ? JSON.parse(extraArg) : {}
  if (flagVal('--run-id')) extra.run_id = flagVal('--run-id')
  if (flagVal('--task-id')) extra.task_id = flagVal('--task-id')
  const siftRes = sift(q, TABLE, 3)
  const siftNames = (siftRes.detail || []).map(d => d.name)
  const candidates = [
    ...(siftRes.detail || []).map(d => ({
      id: d.name, source: 'sift', score: d.score,
      reason: '关键词命中: ' + (d.hits || []).join(','),
    })),
    ...res.candidates.filter(c => !siftNames.includes(c)).map(c => ({
      id: c, source: 'router', score: null, reason: '矩阵未否决；sift 关键词无命中',
    })),
  ]
  const topSift = siftNames.find(n => res.candidates.includes(n))
  const chosen = topSift
    ? { id: topSift, source: 'sift' }
    : { id: res.candidates[0], source: 'router' }
  const firedText = res.fired.map(f => f.tool + '(' + f.effect + ')').join(',') || '无'
  const { recordObservation } = await import('./extbrain/route-ledger.mjs')
  recordObservation({
    run_id: extra.run_id || ('obs_' + Date.now()),
    task_id: extra.task_id || null,
    question: q,
    candidates,
    chosen,
    why: {
      rule: '既有矩阵否决 + sift 关键词排序（记录层未改规则）',
      evidence: 'fired: ' + firedText + '; blocked: ' + res.blocked.join(',') + '; skipped: ' + res.skipped.length,
      text: chosen.source === 'sift'
        ? chosen.id + ' 在候选集内，按既有 sift 关键词排序取 top1；router 本身不执行工具'
        : 'sift 关键词无命中，' + chosen.id + ' 为矩阵未否决候选首位；router 本身不执行工具',
    },
    params: { question: q, argv },
    result: {
      ok: null,
      outcome: '旁路观察：router 不执行工具，结果未回填',
      fallback: !!res.fallback,
      note: 'observation: 完整决策结果由执行环节（route-record run）补登',
    },
    note: extra.note || null,
  }, { ledger: ledgerPath })
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  if (argv.includes('--selftest')) process.exit(selftest())
  if (argv.includes('--regress')) process.exit(regress())
  if (argv.includes('--eval')) { eval_(); process.exit(0) }
  // 取值型旁路参数（--ledger/--ledger-extra/--run-id/--task-id）：剥掉标志位与其值，避免值泄漏进问题文本
  const valueFlags = ['--ledger', '--ledger-extra', '--run-id', '--task-id']
  const qTokens = []
  for (let i = 0; i < argv.length; i++) {
    if (valueFlags.includes(argv[i])) { i++; continue }
    if (!argv[i].startsWith('--')) qTokens.push(argv[i])
  }
  const q = qTokens.join(' ')
  const res = route(q)
  if (argv.includes('--ledger')) {
    try { await recordBypass(res, q, argv) }
    catch (e) { console.error('[route-ledger bypass] 落账失败（不影响路由结果）: ' + e.message) }
  }
  console.log(JSON.stringify(res, null, 2))
}
