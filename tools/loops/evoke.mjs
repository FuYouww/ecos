#!/usr/bin/env node
// evoke.mjs —— 开源版轻量记忆/线索唤起（wake-pool 第 1 层同步检索器；纯 Node，无依赖、无个人数据）
//
// 用法：node tools/loops/evoke.mjs "<query>" [--json] [--top 3]
// 输出：{ "nodes": <可检索文件数>, "mode": "lexical", "workspace": [{ "node": "<相对路径>", "pr": <0..1> }, ...] }
// 口径：对 docs/、workspace/knowledge/、workspace/notes/ 做词法重叠打分（英文按词、中文按二元组），
//       pr 是 query 词项在该文件中的覆盖率（0..1），不是 PageRank，不跨 query 比较绝对值。
// 环境变量：DSH_ROOT 覆盖仓库根；DSH_DOCS_WS / DSH_KNOWLEDGE_WS / DSH_EVOKE_EXTRA_WS(分号或逗号分隔) 覆盖语料目录。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const args = process.argv.slice(2)
const json = args.includes('--json')
const topIdx = args.indexOf('--top')
const topN = topIdx >= 0 ? Math.max(1, Number(args[topIdx + 1]) || 3) : 3
const skipIdx = topIdx >= 0 ? topIdx + 1 : -1
const q = args.filter((a, i) => !a.startsWith('--') && i !== skipIdx).join(' ').trim()

const ALLOW = new Set(['.md', '.txt', '.jsonl', '.json', '.yaml', '.yml'])
const EXCLUDE = new Set(['node_modules', '.git', '.runtime', 'logs', 'audit', 'backups'])
function dirs() {
  const list = [
    process.env.DSH_DOCS_WS || path.join(ROOT, 'docs'),
    process.env.DSH_KNOWLEDGE_WS || path.join(ROOT, 'workspace', 'knowledge'),
    path.join(ROOT, 'workspace', 'notes'),
  ]
  if (process.env.DSH_EVOKE_EXTRA_WS) list.push(...process.env.DSH_EVOKE_EXTRA_WS.split(/[;,]/).map((s) => s.trim()).filter(Boolean))
  return [...new Set(list.map((p) => path.resolve(p)))]
}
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
function main() {
  const roots = dirs()
  const files = []
  for (const d of roots) walk(d, files)
  // 去重 + 大小上限（超大文件跳过：不把个人大日志拖进热路径）
  const seen = new Set(); const docs = []
  for (const f of files) {
    let real; try { real = fs.realpathSync(f) } catch { continue }
    if (seen.has(real)) continue; seen.add(real)
    let st; try { st = fs.statSync(f) } catch { continue }
    if (st.size > 1_000_000) continue
    let txt = ''
    try { txt = fs.readFileSync(f, 'utf8') } catch { continue }
    docs.push({ f, txt })
  }
  const qt = terms(q)
  let hits = []
  if (qt.size) {
    for (const d of docs) {
      const dt = terms(d.txt)
      let matched = 0
      for (const t of qt) if (dt.has(t)) matched++
      const pr = matched / qt.size
      if (pr > 0) hits.push({ node: path.relative(ROOT, d.f).replace(/\\/g, '/'), pr: +pr.toFixed(4) })
    }
    hits.sort((a, b) => b.pr - a.pr || a.node.localeCompare(b.node))
    hits = hits.slice(0, topN)
  }
  const out = { nodes: docs.length, mode: 'lexical', workspace: hits }
  if (json) process.stdout.write(JSON.stringify(out) + '\n')
  else {
    console.log(`evoke(lexical) query=${JSON.stringify(q)} nodes=${docs.length}`)
    for (const h of hits) console.log(`  ${h.pr.toFixed(2)}  ${h.node}`)
  }
}
main()
