#!/usr/bin/env node
// skill-recall.mjs —— 开源版技能召回（wake-pool 第 3 层升级检索器；纯 Node，无依赖）
//
// 用法：node tools/loops/skill-recall.mjs --query "<query>" [--top 3] [--json]
// 约定：有候选 → exit 0 + {candidates:[...]}；没有候选（含技能目录不存在/为空）→ exit 3 + {candidates:[]}。
//       wake-pool 已把 exit 3 按「正常无候选」记 done；其他非 0 才是失败。
// 技能来源：DSH_SKILL_WS（默认 <repo>/workspace/skills/learned）下的 *.md；
//   支持极简 frontmatter（title/trigger/keywords），正文进 body（≤300 字截取用于注入，bodyBytes 为原文字节数）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SKILL_WS = process.env.DSH_SKILL_WS || path.join(ROOT, 'workspace', 'skills', 'learned')
const args = process.argv.slice(2)
const opt = (name, d = '') => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : d }
const query = String(opt('--query', '')).trim()
const topN = Math.max(1, Number(opt('--top', '3')) || 3)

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
function parseSkill(file) {
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch { return null }
  const id = path.basename(file, path.extname(file))
  let fm = {}; let body = raw
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/)
      if (kv) fm[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, '').trim()
    }
    body = raw.slice(m[0].length).trim()
  }
  const heading = (body.split(/\r?\n/).find((l) => /^#\s+/.test(l)) || '').replace(/^#\s+/, '').trim()
  return {
    id: fm.id || id,
    title: fm.title || heading || id,
    trigger: fm.trigger || fm.keywords || '',
    body,
    bodyBytes: Buffer.byteLength(body, 'utf8'),
    path: path.relative(ROOT, file).replace(/\\/g, '/'),
  }
}
function walk(dir, out = []) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(p)
  }
  return out
}

function main() {
  const files = walk(SKILL_WS)
  const qt = terms(query)
  const cands = []
  if (qt.size) {
    for (const f of files) {
      const sk = parseSkill(f)
      if (!sk) continue
      const titleT = terms(sk.title); const trigT = terms(sk.trigger); const bodyT = terms(sk.body)
      let score = 0
      for (const t of qt) {
        if (titleT.has(t)) score += 2
        if (trigT.has(t)) score += 1.5
        if (bodyT.has(t)) score += 0.5
      }
      if (score > 0) {
        const max = qt.size * 4
        cands.push({
          id: sk.id, title: sk.title, trigger: sk.trigger || sk.title,
          score: +(score / max).toFixed(4), bodyBytes: sk.bodyBytes,
          body: sk.body.slice(0, 300), path: sk.path,
        })
      }
    }
  }
  cands.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  const out = { candidates: cands.slice(0, topN), skill_ws: path.relative(ROOT, SKILL_WS).replace(/\\/g, '/'), scanned: files.length }
  process.stdout.write(JSON.stringify(out) + '\n')
  process.exit(cands.length ? 0 : 3)
}
main()
