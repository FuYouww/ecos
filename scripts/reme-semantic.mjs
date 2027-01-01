#!/usr/bin/env node
// reme-semantic.mjs —— 开源版词法近似语义检索（wake-pool 第 1 层旁路；纯 Node，无模型依赖、无个人数据）
//
// 用法：node scripts/reme-semantic.mjs "<query>" [--k 3]
// 输出（文本行，wake-pool 以「缩进 ≥2 且含 .md/.jsonl/.json 路径」的行计数）：
//   rrf 0.512 | 词法近似 | <标题>
//       <相对路径>
// 说明：公开版不随附向量模型与个人卡片库；这里用与 evoke.mjs 同源的词法重叠给出 top-K 文件级近邻，
//       只作为「有没有相关文档」的旁路计数，不冒充向量语义分数。要接真向量检索可替换本脚本实现。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const kIdx = args.indexOf('--k')
const K = kIdx >= 0 ? Math.max(1, Number(args[kIdx + 1]) || 3) : 3
const skipIdx = kIdx >= 0 ? kIdx + 1 : -1
const q = args.filter((a, i) => !a.startsWith('--') && i !== skipIdx).join(' ').trim()

const ALLOW = new Set(['.md', '.txt', '.jsonl', '.json'])
const EXCLUDE = new Set(['node_modules', '.git', '.runtime', 'logs', 'audit', 'backups'])
const DIRS = [
  process.env.DSH_DOCS_WS || path.join(ROOT, 'docs'),
  process.env.DSH_KNOWLEDGE_WS || path.join(ROOT, 'workspace', 'knowledge'),
  path.join(ROOT, 'workspace', 'notes'),
]
function walk(dir, out = []) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    if (EXCLUDE.has(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile() && ALLOW.has(path.extname(e.name).toLowerCase())) out.push(p)
  }
  return out
}
function terms(text) {
  const s = String(text || '').toLowerCase()
  const set = new Set()
  for (const m of s.match(/[a-z0-9]{2,}/g) || []) set.add(m)
  for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
    if (run.length === 1) set.add(run)
    for (let i = 0; i + 1 < run.length; i++) set.add(run.slice(i, i + 2))
  }
  return set
}
const files = [...new Set(DIRS.map((p) => path.resolve(p)).flatMap((d) => walk(d)))]
const qt = terms(q)
const hits = []
if (qt.size) {
  for (const f of files) {
    let txt = ''
    try { if (fs.statSync(f).size > 1_000_000) continue; txt = fs.readFileSync(f, 'utf8') } catch { continue }
    const dt = terms(txt)
    let matched = 0
    for (const t of qt) if (dt.has(t)) matched++
    const score = matched / qt.size
    if (score > 0) hits.push({ f, txt, score })
  }
}
hits.sort((a, b) => b.score - a.score || a.f.localeCompare(b.f))
for (const h of hits.slice(0, K)) {
  const title = ((h.txt.split(/\r?\n/).find((l) => /^#\s+/.test(l)) || '').replace(/^#\s+/, '').trim()) || path.basename(h.f)
  console.log(`  rrf ${h.score.toFixed(3)} | 词法近似 | ${title}`)
  console.log(`      ${path.relative(ROOT, h.f).replace(/\\/g, '/')}`)
}
