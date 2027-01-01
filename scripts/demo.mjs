#!/usr/bin/env node
// demo.mjs —— 开源版一键端到端样例 demo（纯合成 samples/，零个人数据、零 npm 依赖）
//
// 做什么（隔离到临时目录，不读本机个人数据）：
//   1. 记忆命中：recallHits 在 samples/corpus 合成语料上召回；
//   2. 检索级评测冒烟：extbrain-eval --source old --bank samples/questions/extbrain-sample.jsonl；
//   3. 唤醒池多轮：第 1 次同类 → tier1 evoke；第 2 次 → tier2 + 异步 recall 升级；
//      第 3 次 → tier3 + 异步 skill-recall 升级（含 exit3=无候选正常）；不同问题 → seen1 tier1 不升级；
//   4. 经验注入：tools/ecos-lessons.mjs add+sync → dsh-ecos-bridge readAdvice() 读到【ECOS 经验提示】；
//   5. 人格/状态层：dsh-persona digest 读到合成 persona，dsh-circulation apply 读到状态/边界/此刻/唤醒池。
// 结果摘要写到 workspace/state/demo-last.json（供 npm run selfcheck 只读校验）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ecos-demo-'))
const EMPTY_TOOLS = path.join(TMP, 'empty-tools')
const TMP_STATE = path.join(TMP, 'state')
const EXP_STATE = path.join(TMP, 'exp-state')
fs.mkdirSync(EMPTY_TOOLS, { recursive: true })
fs.mkdirSync(TMP_STATE, { recursive: true })
fs.mkdirSync(EXP_STATE, { recursive: true })

const OUT_REL = 'workspace/state/extbrain/s8-eval-demo.json'
const OUT = path.join(ROOT, OUT_REL)
const LAST_REL = 'workspace/state/demo-last.json'
const LAST = path.join(ROOT, LAST_REL)

const env = {
  ...process.env,
  DSH_ROOT: ROOT,
  DSH_HOME: path.join(TMP, 'home'),
  DSH_SOUL_DB: path.join(TMP, 'home', 'none.sqlite'),
  DSH_MEM_WS: path.join(TMP, 'none-reme-workspace'),
  DSH_SKILL_WS: path.join(ROOT, 'samples', 'skills'),
  DSH_KNOWLEDGE_WS: path.join(TMP, 'none-knowledge'),
  DSH_TOOLS_WS: EMPTY_TOOLS,
  DSH_DOCS_WS: path.join(ROOT, 'samples', 'corpus'),
  DSH_STATE_WS: TMP_STATE,
  DSH_INJECT_LEDGER: path.join(TMP_STATE, 'recall-injection.jsonl'),
  DSH_EVIDENCE_LEDGER: path.join(TMP_STATE, 'evidence-injection.jsonl'),
  DSH_USE_LEDGER: path.join(TMP_STATE, 'card-usage.jsonl'),
  DSH_EVIDENCE_DB: path.join(TMP, 'none-evidence.db'),
  DSH_KB_DIR: path.join(TMP, 'none-kb'),
}
// 让本进程内动态 import 的插件与它们 spawn 的子进程共用同一隔离环境
Object.assign(process.env, env)

const cleanup = () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } }
const fail = (msg) => { console.error(`[demo] 失败：${msg}`); cleanup(); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitUntil = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(200) } return fn() }
const runNode = (args, extraEnv = {}) => spawnSync(process.execPath, args, { cwd: ROOT, env: { ...env, ...extraEnv }, encoding: 'utf8' })
const parseLastJson = (s) => { try { return JSON.parse(String(s || '').trim().split(/\r?\n/).pop()) } catch { return null } }

console.log(`[demo] root=${ROOT}`)
console.log(`[demo] corpus=${path.join(ROOT, 'samples', 'corpus')}（合成样例；已隔离 HOME/记忆/技能/状态）`)

// ── 1. 记忆命中（recallHits 真调用，走隔离的 samples/corpus）──
const MEM_Q = '岚星观测站的气象样本多久同步一次？'
const recallProbe = runNode(['--input-type=module', '-e',
  `import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugins', 'self-state', 'homeostasis', 'recall.mjs')).href)}).then(m=>{const r=m.recallHits(process.argv[1],{top:3});process.stdout.write(JSON.stringify(r))})`, MEM_Q])
const mem = parseLastJson(recallProbe.stdout)
if (!mem || !Array.isArray(mem.hits) || mem.stats?.chunks < 1) fail(`记忆召回探针失败 exit=${recallProbe.status} ${(recallProbe.stderr || recallProbe.stdout || '').slice(0, 300)}`)
console.log(`[demo] 记忆命中：chunks=${mem.stats.chunks} hits=${mem.hits.length} top=${mem.hits[0] ? `rel=${mem.hits[0].rel} ${String(mem.hits[0].text).slice(0, 28)}` : '无'}`)
if (mem.hits.length < 1) fail(`记忆召回 0 命中（query=${MEM_Q}）`)

// ── 2. 检索级评测冒烟（保留原有行为与输出）──
const args = [
  path.join('tools', 'loops', 'extbrain', 'eval', 'extbrain-eval.mjs'),
  '--source', 'old',
  '--bank', path.join('samples', 'questions', 'extbrain-sample.jsonl'),
  '--top', '10',
  '--out', OUT_REL,
]
const r = runNode(args)
if (r.stdout) process.stdout.write(r.stdout)
if (r.stderr) process.stderr.write(r.stderr)
if (r.status !== 0) fail(`eval exit=${r.status ?? 'null'}${r.error ? ` (${r.error.message})` : ''}`)

let evalSummary = null
try {
  const res = JSON.parse(fs.readFileSync(OUT, 'utf8'))
  evalSummary = res.summary
  console.log('[demo] ---- 样例复盘摘要 ----')
  console.log(`[demo] 题数=${evalSummary.n_total}（in_db ${evalSummary.n_in_db} + not_in_db ${evalSummary.n_not_in_db}）`)
  console.log(`[demo] hit@10=${evalSummary.hit_at10} (${evalSummary.hit_at10_n}/${evalSummary.n_in_db})  miss=${(evalSummary.miss_ids || []).join(',') || '无'}`)
  console.log(`[demo] fp_eval=${evalSummary.fp_eval}  false_positive_questions=${(evalSummary.false_positive_questions || []).length}`)
  console.log(`[demo] loc states=${JSON.stringify(evalSummary.loc.states)}  located_ratio=${evalSummary.loc.located_ratio}  file_or_line_ratio=${evalSummary.loc.file_or_line_ratio}`)
  console.log(`[demo] 结果文件=${OUT}`)
} catch (e) { fail(`结果解析失败：${e.message}`) }

// ── 3. 唤醒池多轮（同一 query 第 1/2/3 次 + 不同问题对照）──
const wp = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-circulation', 'wake-pool.mjs')).href)
const POOL = path.join(TMP_STATE, 'wake-pool.json')
const LEDGER = path.join(TMP_STATE, 'wake-use.jsonl')
const SHAPE = path.join(TMP_STATE, 'wake-shape-index.jsonl')
const opts = { pool: POOL, ledger: LEDGER, shapeIndex: SHAPE }
const ledgerRows = () => (fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [])
const QW = '岚星观测站气象样本多久同步一次？'
const QW2 = '松果号补给艇停靠东码头时先做什么检查？'
console.log('[demo] ---- 唤醒池多轮样例 ----')
const w1 = wp.produceWakePool(QW, { ...opts, nowMs: Date.now() })
console.log(`[demo] 第1次同类：seen=${w1.seen} tier=${w1.tier} hits=${w1.hits} line=${w1.line}`)
if (w1.seen !== 1 || w1.tier !== 1 || w1.hits < 1) fail('唤醒池第1次未得到 tier1 命中')

await sleep(30)
const w2 = wp.produceWakePool(QW, { ...opts, nowMs: Date.now() })
console.log(`[demo] 第2次同类：seen=${w2.seen} tier=${w2.tier} reused=${w2.reused} line=${w2.line}`)
if (w2.seen !== 2 || w2.tier !== 2) fail('唤醒池第2次未进入 tier2')
const shapeW = wp.shapeOf(QW)
await waitUntil(() => ledgerRows().some((x) => x.event === 'upgrade' && x.shape === shapeW && x.kind === 'recall' && (x.status === 'done' || x.status === 'failed')), 30000)
const upRecall = ledgerRows().find((x) => x.event === 'upgrade' && x.shape === shapeW && x.kind === 'recall')
if (!upRecall) fail('tier2 recall 升级未落账')
console.log(`[demo] recall 升级：status=${upRecall.status} hits=${upRecall.hits}`)
if (upRecall.status !== 'done') fail(`recall 升级失败：${upRecall.reason || ''}`)
console.log(`[demo] 升级后快照行：${wp.readWakeLine({ pool: POOL })}`)

await sleep(30)
const w3 = wp.produceWakePool(QW, { ...opts, nowMs: Date.now() })
console.log(`[demo] 第3次同类：seen=${w3.seen} tier=${w3.tier} line=${w3.line}`)
if (w3.seen !== 3 || w3.tier !== 3) fail('唤醒池第3次未进入 tier3')
await waitUntil(() => ledgerRows().some((x) => x.event === 'upgrade' && x.shape === shapeW && x.kind === 'skill' && (x.status === 'done' || x.status === 'failed')), 15000)
const upSkill = ledgerRows().find((x) => x.event === 'upgrade' && x.shape === shapeW && x.kind === 'skill')
if (!upSkill) fail('tier3 skill 升级未落账')
console.log(`[demo] skill 升级：status=${upSkill.status} hits=${upSkill.hits}${upSkill.reason ? ` reason=${upSkill.reason}` : ''}`)
if (upSkill.status !== 'done') fail(`skill 升级失败：${upSkill.reason || ''}`)
console.log(`[demo] 最终快照行：${wp.readWakeLine({ pool: POOL })}`)

const w4 = wp.produceWakePool(QW2, { ...opts, nowMs: Date.now() })
console.log(`[demo] 不同问题对照：seen=${w4.seen} tier=${w4.tier} hits=${w4.hits}（不升级）`)
if (w4.seen !== 1 || w4.tier !== 1) fail('不同问题被误计入同类')

// ── 4. 经验库 → ecos-advice.json → dsh-ecos-bridge 注入文本 ──
console.log('[demo] ---- 经验库与注入样例 ----')
const sampleLessons = path.join(ROOT, 'samples', 'lessons', 'lessons.example.jsonl')
fs.copyFileSync(sampleLessons, path.join(EXP_STATE, 'lessons.jsonl'))
const addExp = runNode([path.join('tools', 'ecos-lessons.mjs'), 'add', '--state-dir', EXP_STATE,
  '--summary', '合成示例：回答岚星观测站问题前，先核对样本编号与校验码。',
  '--evidence', path.join('samples', 'corpus', '01-aster-console.md'), '--tags', 'sample,aster'])
if (addExp.status !== 0) fail(`ecos-lessons add 失败：${(addExp.stderr || addExp.stdout || '').slice(0, 300)}`)
const adviceProbe = runNode(['--input-type=module', '-e',
  `import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-ecos-bridge', 'index.js')).href)}).then(m=>{const a=m.readAdvice();process.stdout.write(JSON.stringify(a))})`],
  { DSH_ECOS_STATE_DIR: EXP_STATE })
const advice = parseLastJson(adviceProbe.stdout)
if (!advice || !advice.text.includes('【ECOS 经验提示】')) fail(`经验注入读取失败 exit=${adviceProbe.status} ${(adviceProbe.stderr || adviceProbe.stdout || '').slice(0, 300)}`)
console.log(`[demo] ecos:advice 注入文本：adviceId=${advice.adviceId} chars=${advice.text.length} 含前缀=${advice.text.includes('【ECOS 经验提示】')}`)
console.log(advice.text.split('\n').slice(0, 4).map((l) => `[demo]   ${l}`).join('\n'))

// ── 5. 人格层 + 状态层注入样例 ──
console.log('[demo] ---- 人格/状态/唤醒池注入样例 ----')
const personaMod = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-persona', 'index.js')).href)
const personaDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'persona', 'persona.example.json'), 'utf8'))
const digest = personaMod.digest(personaDoc)
if (!digest || !digest.includes(personaDoc.name) || !digest.includes('边界')) fail('persona digest 未包含名字/边界')
console.log(`[demo] persona digest：${digest.length} 字，含名字=${digest.includes(personaDoc.name)}，含边界=${digest.includes('边界')}`)

const circ = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-circulation', 'index.js')).href)
const blocks = []
const fakeCtx = {
  systemPrompt: { section: (b) => { blocks.push(b); return () => {} }, context: (b) => { blocks.push(b); return () => {} } },
  on: () => {}, effect: (fn) => fn(),
}
circ.apply(fakeCtx, { file: path.join(ROOT, 'samples', 'corpus', '01-aster-console.md') })
const recentBlock = blocks.find((b) => b.name === 'circulation:recent')
const statusBlock = blocks.find((b) => b.name === 'circulation:status')
const recentText = recentBlock?.text?.() || ''
const statusText = statusBlock?.text?.() || ''
console.log(`[demo] circulation 注册：${blocks.map((b) => b.name).join(', ')}`)
console.log(`[demo] recent 段（含【刚才】+【唤醒池】）：${recentText.slice(0, 120)}`)
if (!recentText.startsWith('【刚才】') || !recentText.includes('【唤醒池】')) fail('circulation recent 注入缺少【刚才】/【唤醒池】')
if (!statusText.includes('【状态条】')) fail('circulation status 注入缺少【状态条】')

// ── 6. 汇总写 demo-last.json ──
const summaryOut = {
  at: new Date().toISOString(), root: ROOT, ok: true,
  memory: { query: MEM_Q, chunks: mem.stats.chunks, hits: mem.hits.length, topRel: mem.hits[0]?.rel ?? null, topLoc: mem.hits[0]?.loc ?? null },
  eval: { n_total: evalSummary.n_total, hit_at10: evalSummary.hit_at10, hit_at10_n: evalSummary.hit_at10_n, n_in_db: evalSummary.n_in_db, fp_eval: evalSummary.fp_eval, loc: evalSummary.loc },
  wake: {
    query: QW, different: QW2,
    turns: [
      { n: 1, seen: w1.seen, tier: w1.tier, hits: w1.hits, line: w1.line },
      { n: 2, seen: w2.seen, tier: w2.tier, reused: w2.reused, line: w2.line },
      { n: 3, seen: w3.seen, tier: w3.tier, line: w3.line },
      { n: 'different', seen: w4.seen, tier: w4.tier, hits: w4.hits, line: w4.line },
    ],
    upgrades: [
      { kind: 'recall', status: upRecall.status, hits: upRecall.hits },
      { kind: 'skill', status: upSkill.status, hits: upSkill.hits },
    ],
    finalLine: wp.readWakeLine({ pool: POOL }),
  },
  advice: { adviceId: advice.adviceId, chars: advice.text.length, hasPrefix: advice.text.includes('【ECOS 经验提示】'), lines: advice.text.split('\n').length },
  persona: { name: personaDoc.name, digestChars: digest.length, hasBoundary: digest.includes('边界') },
  circulation: { blocks: blocks.map((b) => b.name), recentHasWake: recentText.includes('【唤醒池】'), statusHasState: statusText.includes('【状态条】') },
}
fs.mkdirSync(path.dirname(LAST), { recursive: true })
fs.writeFileSync(LAST, JSON.stringify(summaryOut, null, 2) + '\n', 'utf8')
console.log(`[demo] 汇总写入=${LAST}`)
console.log('[demo] 说明：这是合成样例端到端冒烟（记忆命中/唤醒池多轮/经验注入/人格状态），不代表 README §4 的开发者本地数据读数。')
cleanup()
process.exit(0)
