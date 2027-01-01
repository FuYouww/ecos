#!/usr/bin/env node
// demo.mjs —— 开源版一键样例 demo（纯合成 samples/，零个人数据、零 npm 依赖）
//
// 做什么：
//   1. 用临时目录隔离 DSH_HOME / soul DB / ReMe / 技能 / 知识 / 状态，避免读到本机个人数据；
//   2. 把 DSH_DOCS_WS 指向 samples/corpus/（4 篇合成语料）；
//   3. 调用 tools/loops/extbrain/eval/extbrain-eval.mjs --source old --bank samples/questions/extbrain-sample.jsonl；
//   4. 打印 hit@10 / fp_eval / loc 摘要；退出码与 eval 一致（干净 clone 应 exit 0）。
//
// 说明：这是「管线可跑通」的样例冒烟，不是 README §4 的开发者本地数据读数，不能用来复现 77.8% / 0.98。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ecos-demo-'))
const EMPTY_TOOLS = path.join(TMP, 'empty-tools')
fs.mkdirSync(EMPTY_TOOLS, { recursive: true })

const OUT_REL = 'workspace/state/extbrain/s8-eval-demo.json'
const OUT = path.join(ROOT, OUT_REL)
const env = {
  ...process.env,
  DSH_ROOT: ROOT,
  DSH_HOME: path.join(TMP, 'home'),
  DSH_SOUL_DB: path.join(TMP, 'home', 'none.sqlite'),
  DSH_MEM_WS: path.join(TMP, 'none-reme-workspace'),
  DSH_SKILL_WS: path.join(TMP, 'none-skills'),
  DSH_KNOWLEDGE_WS: path.join(TMP, 'none-knowledge'),
  DSH_TOOLS_WS: EMPTY_TOOLS,
  DSH_DOCS_WS: path.join(ROOT, 'samples', 'corpus'),
  DSH_STATE_WS: path.join(TMP, 'state'),
  DSH_INJECT_LEDGER: path.join(TMP, 'state', 'recall-injection.jsonl'),
  DSH_EVIDENCE_LEDGER: path.join(TMP, 'state', 'evidence-injection.jsonl'),
  DSH_USE_LEDGER: path.join(TMP, 'state', 'card-usage.jsonl'),
}

const cleanup = () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } }

const args = [
  path.join('tools', 'loops', 'extbrain', 'eval', 'extbrain-eval.mjs'),
  '--source', 'old',
  '--bank', path.join('samples', 'questions', 'extbrain-sample.jsonl'),
  '--top', '10',
  '--out', OUT_REL,
]

console.log(`[demo] root=${ROOT}`)
console.log(`[demo] corpus=${path.join(ROOT, 'samples', 'corpus')}（合成样例；已隔离 HOME/记忆/技能/状态）`)
const r = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8' })
if (r.stdout) process.stdout.write(r.stdout)
if (r.stderr) process.stderr.write(r.stderr)

if (r.status !== 0) {
  cleanup()
  console.error(`[demo] 失败：eval exit=${r.status ?? 'null'}${r.error ? ` (${r.error.message})` : ''}`)
  process.exit(typeof r.status === 'number' && r.status !== 0 ? r.status : 1)
}

try {
  const res = JSON.parse(fs.readFileSync(OUT, 'utf8'))
  const s = res.summary
  console.log('[demo] ---- 样例复盘摘要 ----')
  console.log(`[demo] 题数=${s.n_total}（in_db ${s.n_in_db} + not_in_db ${s.n_not_in_db}）`)
  console.log(`[demo] hit@10=${s.hit_at10} (${s.hit_at10_n}/${s.n_in_db})  miss=${(s.miss_ids || []).join(',') || '无'}`)
  console.log(`[demo] fp_eval=${s.fp_eval}  false_positive_questions=${(s.false_positive_questions || []).length}`)
  console.log(`[demo] loc states=${JSON.stringify(s.loc.states)}  located_ratio=${s.loc.located_ratio}  file_or_line_ratio=${s.loc.file_or_line_ratio}`)
  console.log(`[demo] 结果文件=${OUT}`)
  console.log('[demo] 说明：这是合成样例的检索级冒烟，不代表 README §4 的开发者本地数据读数。')
  cleanup()
  process.exit(0)
} catch (e) {
  cleanup()
  console.error(`[demo] 结果解析失败：${e.message}`)
  process.exit(1)
}
