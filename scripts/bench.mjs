#!/usr/bin/env node
// bench.mjs —— 公开合成样例冒烟 benchmark（零个人数据、零 npm 依赖、无需宿主）。
// 口径：基于 samples/ 合成语料 + samples/questions/extbrain-sample.jsonl（4 题 in_db + 1 题 negative），
// 跑检索级 extbrain-eval（--source old --min-rel 0.20 --top 10），报告 hit@10 / 假阳 / 定位。
// 局限：这是「合成样例检索级冒烟」，**不代表开发者内部种子库上的命中率/延迟/成本数字**；
// 不能反映生成质量、宿主端到端注入效果或真实个人笔记分布。要跑公开真实基准（如 LoCoMo）需自备数据。
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const bankIdx = argv.indexOf('--bank')
const bank = bankIdx >= 0 ? path.resolve(argv[bankIdx + 1]) : path.join(ROOT, 'samples', 'questions', 'extbrain-sample.jsonl')
const topIdx = argv.indexOf('--top')
const top = topIdx >= 0 ? argv[topIdx + 1] : '10'
if (!fs.existsSync(bank)) { console.error(`[bench] 找不到题库：${bank}`); process.exit(2) }

// 隔离：绝不读本机个人记忆/知识/数据库（否则块数会混入宿主数据，冒烟就不纯了）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ecos-bench-'))
const TMP_STATE = path.join(TMP, 'state')
const EMPTY = path.join(TMP, 'empty')
fs.mkdirSync(TMP_STATE, { recursive: true })
fs.mkdirSync(EMPTY, { recursive: true })
const env = {
  ...process.env,
  DSH_ROOT: ROOT,
  DSH_HOME: path.join(TMP, 'home'),
  DSH_SOUL_DB: path.join(TMP, 'none.sqlite'),
  DSH_MEM_WS: path.join(TMP, 'none-reme'),
  DSH_SKILL_WS: path.join(ROOT, 'samples', 'skills'),
  DSH_KNOWLEDGE_WS: path.join(TMP, 'none-knowledge'),
  DSH_TOOLS_WS: EMPTY,
  DSH_DOCS_WS: path.join(ROOT, 'samples', 'corpus'),
  DSH_STATE_WS: TMP_STATE,
  DSH_INJECT_LEDGER: path.join(TMP_STATE, 'recall-injection.jsonl'),
  DSH_EVIDENCE_LEDGER: path.join(TMP_STATE, 'evidence-injection.jsonl'),
  DSH_USE_LEDGER: path.join(TMP_STATE, 'card-usage.jsonl'),
  DSH_EVIDENCE_DB: path.join(TMP, 'none-evidence.db'),
  DSH_KB_DIR: path.join(TMP, 'none-kb'),
}
const outFile = path.join(TMP_STATE, 'bench-last.json')
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })

console.log('[bench] 合成样例冒烟（不是开发者报告值；不代表真实个人库表现）')
console.log(`[bench] bank=${path.relative(ROOT, bank)} top=${top} min-rel=默认 0.20（隔离 HOME/记忆/技能/状态，仅读 samples/）`)
const r = spawnSync(process.execPath, [
  path.join(ROOT, 'tools', 'loops', 'extbrain', 'eval', 'extbrain-eval.mjs'),
  '--source', 'old', '--bank', bank, '--top', String(top), '--out', outFile,
], { cwd: ROOT, stdio: 'inherit', env })
if (r.status !== 0) { console.error(`[bench] eval exit=${r.status}`); process.exit(r.status || 1) }
console.log('[bench] 结果 JSON 只在本次临时隔离目录生成，随进程清理；stdout 即全部读数字段')
console.log('[bench] 复现：npm run bench；换题库：node scripts/bench.mjs --bank <你的 jsonl>')
