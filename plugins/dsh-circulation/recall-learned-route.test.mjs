/**
 * recall-learned-route.test.mjs —— 「recall 升级路能不能返回 learned 技能卡的命中」
 *
 * 跑：node C:/ecos\plugins\dsh-circulation\recall-learned-route.test.mjs
 *
 * 覆盖两条根因（#211 取证）：
 *   根因 2（主）：recall.mjs 的 5 个检索源都没有 workspace/skills/learned
 *                 → A/B/C 三节断言「learned 卡必须进索引并能被检索命中」。
 *   根因 1（辅）：wake-pool.mjs defaultSpawnAsync 对 recall 只给 9000ms。
 *                 本自测在**隔离索引**下跑（毫秒级），不覆盖超时；
 *                 超时取值的实测依据见报告（冷 6.1s / 热 0.6s）。
 *
 * ⚠️ 隔离（recall.mjs 的路径是**模块加载期**读 env，所以一律用子进程 + env 注入）：
 *   DSH_STATE_WS → 临时目录（SNAP_PATH = STATE_WS + '\recall-index.snapshot'，
 *                  不隔离就会往生产写 117MB 快照 —— 本自测**绝不**写生产）
 *   DSH_SOUL_DB / DSH_MEM_WS → 临时目录（不读生产 span / ReMe 卡，索引只含 learned）
 *   DSH_SKILL_WS → A 节指临时夹具目录；B/C 节指**生产 learned 目录（只读）**
 *   生产 learned 目录只被 readdir/readFile 读，不写、不删、不动。
 *
 * 不做的事：不跑 tools/loops/recall-audit.mjs、不跑 dsh-sixstep-gate/verify-light.mjs、
 *           不跑 criteria_freeze.py、不做任何 git 写操作。
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const TMP = mkdtempSync(join(tmpdir(), 'recall-learned-'))
const NODE = '__HOME__\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
const RECALL = 'C:/ecos\\plugins\\self-state\\homeostasis\\recall.mjs'
const PROD_LEARNED = 'C:/ecos\\workspace\\skills\\learned'
const SRC = 'learned-skill'          // 期望的 src 标记（与 recall.mjs 源 6 一致）

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

// 隔离基线：开工前先记下生产快照的 mtime，结束时比对（D1）。
const PROD_SNAP = 'C:/ecos\\workspace\\state\\recall-index.snapshot'
const PROD_SNAP_MTIME_AT_START = existsSync(PROD_SNAP) ? statSync(PROD_SNAP).mtimeMs : null

// ── 子进程跑 recallHits（与 wake-pool.mjs:151 同一形状：node -e import + argv[1] 当 query）──
const RECALL_URL = 'file:///' + RECALL.replace(/\\/g, '/')
const SCRIPT = `import(${JSON.stringify(RECALL_URL)}).then(m=>process.stdout.write(JSON.stringify(m.recallHits(process.argv[1],{top:8}))))`

function recallHitsIsolated(query, skillWs) {
  const env = {
    ...process.env,
    DSH_SOUL_DB: join(TMP, 'none-soul.sqlite'),
    DSH_MEM_WS: join(TMP, 'none-mem'),
    DSH_STATE_WS: join(TMP, 'state'),
    DSH_EVIDENCE_DB: join(TMP, 'none-evidence.db'),
    DSH_KB_DIR: join(TMP, 'none-kb'),
  }
  if (skillWs) env.DSH_SKILL_WS = skillWs
  const r = spawnSync(NODE, ['-e', SCRIPT, query], { encoding: 'utf8', env, timeout: 60000, windowsHide: true })
  if (r.error) return { error: String(r.error.message || r.error), hits: [], stats: {} }
  try { return JSON.parse(String(r.stdout || '')) } catch (e) { return { error: 'unparseable: ' + String(r.stdout || '').slice(0, 200) + ' | stderr=' + String(r.stderr || '').slice(0, 200), hits: [], stats: {} } }
}

// ══ A. 夹具卡（完全隔离，不依赖生产 learned 目录的内容）══
const FIX = join(TMP, 'fixture-learned')
mkdirSync(FIX, { recursive: true })
const FIXTURE = {
  schema: 'learned-skill/1',
  id: 'skill-夹具卡-递归删除前先比备份-0001',
  title: '夹具卡：递归删除前先比备份与源的文件数',
  category: 'procedure',
  trigger: '下次要递归删除任何含链接的目录时',
  steps: ['先比备份与源的文件数和总字节', '再枚举链接指向哪里', '只删链接本身不递归'],
  acceptance: ['链接目标目录的文件数与基线一致'],
  fallback: '一旦发现目标目录文件数下降立即停止后续删除',
  keywords: ['夹具卡', '递归删除', '链接', '备份核验'],
  status: 'active', revision: 1, at: '2026-12-08T00:00:00',
}
writeFileSync(join(FIX, FIXTURE.id + '.json'), JSON.stringify(FIXTURE, null, 2), 'utf8')
const Q_FIX = '递归删除含链接的目录之前要怎么核验备份'

const a = recallHitsIsolated(Q_FIX, FIX)
const aBy = a.stats?.by_src || {}
console.log(`    ↳ A 实测 by_src=${JSON.stringify(aBy)} hits=${(a.hits || []).length} ${a.error ? 'error=' + a.error : ''}`)
ok((aBy[SRC] || 0) >= 1, `A1 夹具 learned 卡进了 recall 索引（by_src.${SRC} = ${aBy[SRC] || 0}，应 ≥1）`)
ok((a.hits || []).some(h => String(h.seq || '').includes(FIXTURE.id)),
  `A2 对 learned 卡相关 query 返回了 learned 命中（seq 含 ${FIXTURE.id}）`)

// ══ B. 生产 learned 目录（只读）：真卡必须可检索 ══
const prodFiles = existsSync(PROD_LEARNED) ? readdirSync(PROD_LEARNED).filter(f => f.endsWith('.json')).sort() : []
let card = null
for (const f of prodFiles) {
  try { const d = JSON.parse(readFileSync(join(PROD_LEARNED, f), 'utf8')); if (d && d.id && d.title) { card = d; break } } catch { /* 坏卡跳过 */ }
}
ok(!!card, `B0 生产 learned 目录读得到卡（${prodFiles.length} 个 .json）`)
if (card) {
  const q = `${card.title} ${card.trigger || ''}`.trim()
  const b = recallHitsIsolated(q, PROD_LEARNED)
  const bBy = b.stats?.by_src || {}
  console.log(`    ↳ B 实测 by_src=${JSON.stringify(bBy)} hits=${(b.hits || []).length} query="${q.slice(0, 40)}" ${b.error ? 'error=' + b.error : ''}`)
  ok((bBy[SRC] || 0) >= 1, `B1 生产 learned 卡进了 recall 索引（by_src.${SRC} = ${bBy[SRC] || 0}，应 ≥1）`)
  ok((b.hits || []).some(h => String(h.seq || '').includes(card.id)),
    `B2 生产 learned 卡被检索命中（seq 含 ${card.id}）`)
}

// ══ C. 端到端：wake-pool 默认升级路（不注入 spawnAsync）══
// 宿主真实调用形状：produceWakePool(query) 只给 pool/ledger/shapeIndex + 假 runSync，
// 升级执行器走 defaultSpawnAsync → node -e import recall.mjs → recallHits → parseRecall。
// 子进程继承本进程 env，所以这里把隔离 env 设进 process.env（只影响子进程与本进程后续读）。
const wp = await import('./wake-pool.mjs')
process.env.DSH_SOUL_DB = join(TMP, 'none-soul.sqlite')
process.env.DSH_MEM_WS = join(TMP, 'none-mem')
process.env.DSH_STATE_WS = join(TMP, 'state')
process.env.DSH_EVIDENCE_DB = join(TMP, 'none-evidence.db')
process.env.DSH_KB_DIR = join(TMP, 'none-kb')
process.env.DSH_SKILL_WS = PROD_LEARNED          // 只读

const POOL = join(TMP, 'wake-pool.json')
const LEDGER = join(TMP, 'wake-use.jsonl')
const SHAPE = join(TMP, 'wake-shape-index.jsonl')
const EVOKE_OUT = JSON.stringify({ nodes: 7, workspace: [{ node: 'C:/ecos/tools/loops/evoke.mjs', pr: 0.42 }] })
const mk = (nowMs) => ({ pool: POOL, ledger: LEDGER, shapeIndex: SHAPE, nowMs,
  runSync: () => ({ ok: true, out: EVOKE_OUT, err: '' }) })      // ← 故意不传 spawnAsync
const rows = () => (existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
const Q_UP = card ? `${card.title} ${card.trigger || ''}`.trim() : '递归删除含链接的目录之前要怎么核验备份'
const T0 = Date.parse('2026-12-08T00:00:00Z')

const c1 = wp.produceWakePool(Q_UP, mk(T0))
const c2 = wp.produceWakePool(Q_UP, mk(T0 + 60000))
ok(c1.tier === 1 && c2.tier === 2, `C1 不注入 spawnAsync 时 tier 仍按台账推进（${c1.tier}/${c2.tier}）`)

const waitFor = async (fn, ms) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, 250)) }
  return fn()
}
await waitFor(() => rows().some(r => r.event === 'upgrade' && r.kind === 'recall'), 60000)
const up = rows().filter(r => r.event === 'upgrade' && r.kind === 'recall')
const unavail = rows().filter(r => r.event === 'upgrade-unavailable')
console.log(`    ↳ C 实测 upgrade=${JSON.stringify(up.map(r => ({ kind: r.kind, status: r.status, hits: r.hits })))} unavailable=${unavail.length}`)
ok(up.length >= 1 && up[0].status === 'done', `C2 recall 升级真的跑完并落账（status=${up[0]?.status}，reason 见台账）`)
ok((up[0]?.hits || 0) >= 1, `C3 recall 升级带回了命中（hits=${up[0]?.hits || 0}，应 ≥1）`)
const pool = existsSync(POOL) ? JSON.parse(readFileSync(POOL, 'utf8')) : {}
const recallHitsInPool = (pool.hits || []).filter(h => h.source === 'recall')
console.log(`    ↳ C 快照 recall 命中：${JSON.stringify(recallHitsInPool.map(h => ({ id: h.id, score: h.score })))}`)
ok(recallHitsInPool.some(h => card && String(h.id || '').includes(card.id)),
  `C4 快照里出现 learned 卡的 recall 命中（id 含 ${card?.id}）`)

// ══ D. 隔离自证：没有往生产写快照 ══
const prodMtimeNow = existsSync(PROD_SNAP) ? statSync(PROD_SNAP).mtimeMs : null
ok(prodMtimeNow === PROD_SNAP_MTIME_AT_START,
  `D1 生产快照 mtime 全程未变（${prodMtimeNow === null ? '生产无快照' : new Date(prodMtimeNow).toISOString()}）——本自测没写生产`)
console.log(`    ↳ 隔离写盘：${existsSync(join(TMP, 'state', 'recall-index.snapshot')) ? 'TMP/state/recall-index.snapshot 已写入（写盘落在隔离目录）' : '本次未写盘'}`)

rmSync(TMP, { recursive: true, force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
