#!/usr/bin/env node
// selfcheck.mjs —— ECOS 开源版 onboarding 只读自检（onboard → demo 后运行；exit 0 = 全部通过）
//
// 用法：node scripts/selfcheck.mjs [--verbose]
// 检查：文件/目录齐备 → .env 占位存在 → persona 人格 digest → circulation 状态/边界/此刻/唤醒池注入 →
//       本地记忆召回（samples 种子语料命中）→ 经验库 advice 注入 → demo-last.json 多轮唤醒池/经验/人格读数。
// 注意：不验宿主真实挂载/真实 UI 轮（属于换机后人工复测项，见 docs/ONBOARDING.md「局限声明」）。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(HERE, '..')
const STATE = path.join(ROOT, 'workspace', 'state')
const verbose = process.argv.includes('--verbose')
let pass = 0, fail = 0
const rows = []
function ok(cond, name, detail = '') {
  if (cond) { pass++; rows.push({ level: 'OK', name, detail }) }
  else { fail++; rows.push({ level: 'FAIL', name, detail }) }
  console.log(`${cond ? '✅' : '❌'}  ${name}${detail ? ` — ${detail}` : ''}`)
}
function warn(name, detail = '') { console.log(`⚠️   ${name}${detail ? ` — ${detail}` : ''}`) }

const exists = (p) => { try { return fs.existsSync(p); } catch { return false } }
const rel = (p) => p.replace(/\\/g, '/').replace(ROOT.replace(/\\/g, '/') + '/', '')

// 0) 基础组件
const required = [
  'scripts/onboard.mjs', 'scripts/demo.mjs', 'scripts/selfcheck.mjs',
  'tools/loops/evoke.mjs', 'tools/loops/skill-recall.mjs', 'scripts/reme-semantic.mjs', 'tools/ecos-lessons.mjs',
  'plugins/dsh-circulation/wake-pool.mjs', 'plugins/dsh-circulation/index.js', 'plugins/dsh-persona/index.js',
  'plugins/dsh-ecos-bridge/index.js', 'plugins/self-state/homeostasis/recall.mjs',
]
const missing = required.filter((r) => !exists(path.join(ROOT, r)))
ok(missing.length === 0, '关键组件文件齐备', missing.length ? `缺：${missing.join(', ')}` : `${required.length} 个文件`)
ok(exists(path.join(ROOT, '.env')), '.env 占位/配置存在（onboard 会从 .env.example 复制）', rel(path.join(ROOT, '.env')))
for (const f of ['workspace/persona/persona.json', 'workspace/state/today.md', 'workspace/state/boundary.json', 'workspace/state/feel.json']) {
  ok(exists(path.join(ROOT, f)), `初始化文件存在：${f}`, '')
}
ok(exists(path.join(ROOT, 'workspace', 'knowledge')) && fs.readdirSync(path.join(ROOT, 'workspace', 'knowledge'), { recursive: true }).some((n) => /\.(md|txt)$/i.test(String(n))), '记忆知识库有内容（samples 种子或 --notes 导入）', '')

// 1) 人格 digest
let persona = null
try {
  const pm = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-persona', 'index.js')).href)
  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'workspace', 'persona', 'persona.json'), 'utf8'))
  const d = pm.digest(doc)
  persona = { name: doc.name, chars: d.length }
  ok(!!d && d.includes(doc.name) && d.includes('边界') && d.includes('性格——'), '人格层：persona.json 可被 dsh-persona.digest 注入', `${doc.name || '?'} · ${d.length} 字`)
} catch (e) { ok(false, '人格层：persona.json 可被 dsh-persona.digest 注入', String(e?.message || e).slice(0, 160)) }

// 2) 状态/边界/此刻/唤醒池注入（mock ctx，不启动宿主、不 spawn attention）
let circInfo = null
try {
  const cm = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-circulation', 'index.js')).href)
  const blocks = []; const handlers = []
  const ctx = {
    systemPrompt: { section: (b) => { blocks.push(b); return () => {} }, context: (b) => { blocks.push(b); return () => {} } },
    on: (name, fn) => handlers.push({ name, fn }), effect: (fn) => fn(),
  }
  cm.apply(ctx, {})
  const by = (n) => blocks.find((b) => b.name === n)
  const status = by('circulation:status')?.text?.() || ''
  const recent = by('circulation:recent')?.text?.() || ''
  const names = blocks.map((b) => b.name)
  circInfo = { names, hasStatus: status.includes('【状态条】'), hasBoundary: status.includes('【边界】'), hasFeel: status.includes('【此刻】'), hasRecent: recent.startsWith('【刚才】'), hasWake: recent.includes('【唤醒池】') }
  ok(circInfo.hasStatus && circInfo.hasBoundary && circInfo.hasFeel, '状态层注入：status 含【状态条】【边界】【此刻】', `blocks=${names.join(',')}`)
  ok(circInfo.hasRecent && circInfo.hasWake, '状态层注入：recent 含【刚才】+【唤醒池】', recent.split('\n')[0].slice(0, 60))
  ok(handlers.some((h) => h.name === 'session/event'), 'dsh-circulation 注册了 session/event 钩子（唤醒池/注意力入口）', '')
} catch (e) { ok(false, '状态层注入', String(e?.message || e).slice(0, 180)) }

// 3) 经验库 advice + dsh-ecos-bridge 读取
let adviceInfo = null
try {
  const lf = path.join(STATE, 'lessons.jsonl')
  const af = path.join(STATE, 'ecos-advice.json')
  ok(exists(lf) && exists(af), '经验库文件存在（lessons.jsonl + ecos-advice.json）', '')
  const bm = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-ecos-bridge', 'index.js')).href)
  const adv = bm.readAdvice(af)
  adviceInfo = { chars: adv.text.length, id: adv.adviceId }
  ok(adv.text.includes('【ECOS 经验提示】') && adv.text.length > 10, '经验注入：dsh-ecos-bridge.readAdvice 读到【ECOS 经验提示】', `${adv.text.length} 字 id=${adv.adviceId}`)
} catch (e) { ok(false, '经验注入读取', String(e?.message || e).slice(0, 180)) }

// 4) 本地记忆召回（用隔离环境跑 recallHits，检查 onboard 建的快照/语料真的能命中）
let memInfo = null
try {
  const snap = path.join(STATE, 'recall-index.snapshot')
  ok(exists(snap), '本地记忆快照存在（recall-index.snapshot）', exists(snap) ? `${fs.statSync(snap).size} B` : '')
  const env = {
    ...process.env,
    DSH_ROOT: ROOT,
    DSH_HOME: path.join(ROOT, 'workspace', 'home'),
    DSH_SOUL_DB: path.join(ROOT, 'workspace', 'home', 'none.sqlite'),
    DSH_MEM_WS: path.join(ROOT, 'workspace', 'none-reme'),
    DSH_STATE_WS: STATE,
    DSH_SKILL_WS: path.join(ROOT, 'workspace', 'skills', 'learned'),
    DSH_KNOWLEDGE_WS: path.join(ROOT, 'workspace', 'knowledge'),
    DSH_DOCS_WS: path.join(ROOT, 'docs'),
    DSH_TOOLS_WS: path.join(ROOT, 'tools'),
    DSH_EVIDENCE_DB: path.join(ROOT, 'workspace', 'none-evidence.db'),
    DSH_KB_DIR: path.join(ROOT, 'workspace', 'none-kb'),
    DSH_INJECT_LEDGER: path.join(STATE, 'recall-injection.jsonl'),
    DSH_EVIDENCE_LEDGER: path.join(STATE, 'evidence-injection.jsonl'),
    DSH_USE_LEDGER: path.join(STATE, 'card-usage.jsonl'),
  }
  const code = `import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugins', 'self-state', 'homeostasis', 'recall.mjs')).href)}).then(m=>{const r=m.recallHits(process.argv[1],{top:3});process.stdout.write(JSON.stringify(r))})`
  const pr = spawnSync(process.execPath, ['--input-type=module', '-e', code, '岚星观测站的气象样本多久同步一次？'], { cwd: ROOT, env, encoding: 'utf8', timeout: 30000 })
  const out = JSON.parse(String(pr.stdout || '').trim().split(/\r?\n/).pop())
  memInfo = { chunks: out.stats?.chunks, hits: out.hits?.length, top: out.hits?.[0]?.text || '' }
  ok(pr.status === 0 && out.hits?.length >= 1, '记忆召回命中：samples 种子知识可被 recallHits 命中', `chunks=${out.stats?.chunks} hits=${out.hits?.length}`)
} catch (e) { ok(false, '记忆召回命中', String(e?.message || e).slice(0, 180)) }

// 5) demo-last.json 端到端读数
let demo = null
try {
  const last = path.join(STATE, 'demo-last.json')
  ok(exists(last), 'demo 结果存在（先跑 npm run demo）', exists(last) ? `${fs.statSync(last).size} B` : '')
  if (exists(last)) {
    demo = JSON.parse(fs.readFileSync(last, 'utf8'))
    const t = demo.wake?.turns || []
    const ups = demo.wake?.upgrades || []
    ok(demo.ok === true && demo.memory?.hits >= 1 && demo.memory?.chunks >= 1, 'demo 记忆命中读数', `chunks=${demo.memory?.chunks} hits=${demo.memory?.hits}`)
    ok(t.length === 4 && t[0]?.seen === 1 && t[0]?.tier === 1 && t[1]?.seen === 2 && t[1]?.tier === 2 && t[2]?.seen === 3 && t[2]?.tier === 3 && t[3]?.seen === 1 && t[3]?.tier === 1,
      'demo 唤醒池多轮：第1/2/3次同类 tier 1→2→3，不同问题回到 seen1/tier1', t.map((x) => `${x.seen}/${x.tier}`).join(' → '))
    ok(ups.some((u) => u.kind === 'recall' && u.status === 'done') && ups.some((u) => u.kind === 'skill' && u.status === 'done'),
      'demo 唤醒池升级：recall 与 skill 均 status=done', ups.map((u) => `${u.kind}:${u.status}`).join(', '))
    ok(demo.advice?.hasPrefix === true && demo.advice?.chars > 10, 'demo 经验注入读数', `${demo.advice?.chars} 字`)
    ok(demo.persona?.hasBoundary === true, 'demo 人格层读数', demo.persona?.name || '')
  }
} catch (e) { ok(false, 'demo-last.json 解析', String(e?.message || e).slice(0, 180)) }

// 6) 提示（不算失败）：宿主挂载与真实 UI 轮不在离线自检范围
warn('未验项（按事实）：宿主真实挂载 / 重启 / 真实 UI 轮的【唤醒池】注入与 ledger 新行 — 需在装好 DeepSeek Harness 的机器上按 docs/ONBOARDING.md 复测')
if (verbose) console.log(JSON.stringify({ persona, circInfo, adviceInfo, memInfo, demo: demo ? { ok: demo.ok, memory: demo.memory, upgrades: demo.wake?.upgrades } : null }, null, 2))

console.log(`\n[selfcheck] ${pass} passed / ${fail} failed${fail ? ' → FAIL' : ' → PASS（离线/自检范围）'}`)
process.exit(fail ? 1 : 0)
