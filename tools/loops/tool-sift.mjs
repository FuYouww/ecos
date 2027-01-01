#!/usr/bin/env node
// tool-sift.mjs — 离线工具预筛原型（零风险切口，2026-11-18）
//
// 纪律边界（写死在注释里，防误用）：
//   - 纯离线：只读问题文本 + 本地工具表语料，输出候选工具子集。
//   - 不接运行时、不改注入面、不碰启动配置 —— 那一步归自改护栏闸门，本脚本绝不越界。
//   - 不伪造：不编造 token 数（用字符数代理）、不编造样本、不改 ground truth。
//
// 用法：
//   node tools/loops/tool-sift.mjs --selftest          逻辑自测（隔离，不碰生产）
//   node tools/loops/tool-sift.mjs "问题文本"           输出候选工具（JSON）
//   echo "问题" | node tools/loops/tool-sift.mjs       从 stdin 读
//   作为模块：import { sift } from './tool-sift.mjs'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TABLE = path.join(ROOT, 'workspace', 'eval', 'tool-table-proxy.json')

// 分词：中文按字/词，英文数字按 token。简单但确定性、可复算。
function tokens(q) {
  const out = []
  const lower = String(q || '').toLowerCase()
  // 英文/数字/点号路径
  for (const m of lower.matchAll(/[a-z0-9_.\-\/]+/g)) out.push(m[0])
  // 中文：单字 + 相邻双字（覆盖"编码""末行"等）
  const cjk = lower.match(/[\u4e00-\u9fa5]+/g) || []
  for (const seg of cjk) {
    for (const ch of seg) out.push(ch)
    for (let i = 0; i + 1 < seg.length; i++) out.push(seg.slice(i, i + 2))
  }
  return out
}

// 打分：命中关键词权重高（3），命中描述字符权重低（1），同义/能力词由关键词表覆盖。
export function sift(question, tablePath = TABLE, topK = 3) {
  const table = JSON.parse(fs.readFileSync(tablePath, 'utf8'))
  const toks = new Set(tokens(question))
  const scored = table.tools.map((t) => {
    let score = 0
    const kwHits = []
    for (const kw of t.keywords || []) {
      // 关键词本身可能多字；命中任一 token 或作为子串出现在问题里都算
      if (toks.has(kw.toLowerCase()) || String(question).toLowerCase().includes(kw.toLowerCase())) {
        score += 3; kwHits.push(kw)
      }
    }
    const desc = String(t.desc || '').toLowerCase()
    for (const tk of toks) if (tk.length >= 2 && desc.includes(tk)) score += 1
    return { name: t.name, score, hits: kwHits }
  })
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  const picked = scored.filter((x) => x.score > 0).slice(0, topK)
  return {
    question: String(question),
    candidates: picked.map((x) => x.name),
    detail: picked,
    all_scores: scored,
    note: '离线预筛原型输出；未接运行时/未改注入面；topK=' + topK,
  }
}

// 能力矩阵过期检查（ECOS指正："空字段和没有一样，得有个会响的提醒"）。
// 每次调用都读 verified_at + 环境指纹，过期/指纹变了就返回 STALE + 醒目提示，
// 让消费方（大纲/评测）立刻看到红标，而不是躺在字段里等没人回来验。
export function matrixFreshness(matrixPath = path.join(ROOT, 'workspace', 'eval', 'tool-capability-matrix.json')) {
  const out = { status: 'UNKNOWN', stale: true, alert: '', verified_at: null, age_days: null, fingerprint_match: null }
  try {
    const m = JSON.parse(fs.readFileSync(matrixPath, 'utf8'))
    const f = m._meta.freshness || {}
    out.verified_at = f.verified_at || null
    const verified = new Date((f.verified_at || '') + 'T00:00:00')
    if (isNaN(verified.getTime())) { out.alert = '⚠ 矩阵无有效 verified_at —— 视为过期，禁止引用'; return out }
    const ageDays = (Date.now() - verified.getTime()) / 86400000
    out.age_days = +ageDays.toFixed(1)
    const maxAge = f.stale_after_days || 30
    // 环境指纹：只核对能可靠拿到的 node 版本；profile/dsh 版本由维护者变更时手动更新指纹
    const fp = f.env_fingerprint || {}
    const nodeNow = process.version
    const nodeMatch = !fp.node || fp.node === nodeNow
    out.fingerprint_match = nodeMatch
    const expired = ageDays > maxAge
    if (expired || !nodeMatch) {
      out.status = 'STALE'
      out.stale = true
      out.alert = '⚠⚠ 能力矩阵已过期（' + out.age_days + '天 > ' + maxAge + '天 或 环境指纹变化' + (nodeMatch ? '' : '：node ' + fp.node + '→' + nodeNow) + '）—— 必须重新实测验证，禁止直接引用！'
    } else {
      out.status = 'FRESH'
      out.stale = false
      out.alert = ''
    }
  } catch (e) {
    out.alert = '⚠ 能力矩阵读取失败（' + e.message.slice(0, 60) + '）—— 视为过期'
  }
  return out
}

// 字符数代理指标：全量工具表 vs 预筛子集的相对体积（不冒充真实 token 数）
export function charCost(tablePath = TABLE, names = []) {
  const table = JSON.parse(fs.readFileSync(tablePath, 'utf8'))
  const full = JSON.stringify(table.tools)
  const sub = JSON.stringify(table.tools.filter((t) => names.includes(t.name)))
  return { full_chars: full.length, subset_chars: sub.length, ratio: +(sub.length / full.length).toFixed(3) }
}

function selftest() {
  let pass = 0, fail = 0
  const ok = (cond, label) => { if (cond) { pass++; console.log('  ✓', label) } else { fail++; console.log('  ✗', label) } }

  // 1. 中文编码/统计类问题应优先 pwsh
  const a = sift('统计 skill-usage.jsonl 行数与最近日期', TABLE, 2)
  ok(a.candidates.includes('pwsh'), '统计行数→pwsh 命中')
  // 2. '验证 ps1 前三字节 BOM' → pwsh
  const b = sift('验证改过的 .ps1 前三字节是否 EF BB BF', TABLE, 2)
  ok(b.candidates.includes('pwsh'), 'BOM 字节→pwsh 命中')
  // 3. '找某个文件' → glob 应进候选
  const c = sift('列出 runs 目录下所有文件', TABLE, 3)
  ok(c.candidates.includes('glob'), '列文件→glob 命中')
  // 4. '在文件里搜关键字' → grep 应进候选
  const d = sift('在源码里搜 systemPrompt 出现的地方', TABLE, 3)
  ok(d.candidates.includes('grep'), '搜内容→grep 命中')
  // 5. topK 生效
  const e = sift('读文件然后写入再编辑再搜索再列目录再跑命令', TABLE, 2)
  ok(e.candidates.length === 2, 'topK=2 生效（得到 ' + e.candidates.length + '）')
  // 6. 空问题不崩、返回空候选
  const f = sift('', TABLE, 3)
  ok(Array.isArray(f.candidates) && f.candidates.length === 0, '空问题→空候选不崩')
  // 7. 确定性：同输入两次一致
  const g1 = sift('查 budget-mode.json 余额来源字段', TABLE, 3)
  const g2 = sift('查 budget-mode.json 余额来源字段', TABLE, 3)
  ok(JSON.stringify(g1.candidates) === JSON.stringify(g2.candidates), '同输入确定性一致')
  // 8. 字符成本代理可复算
  const cc = charCost(TABLE, ['pwsh'])
  ok(cc.subset_chars < cc.full_chars && cc.ratio > 0 && cc.ratio < 1, '字符成本代理：子集<全量（ratio=' + cc.ratio + '）')
  // 9. 不碰生产：工具表文件未被写入（mtime 前后一致）
  const before = fs.statSync(TABLE).mtimeMs
  sift('任意问题', TABLE, 3)
  const after = fs.statSync(TABLE).mtimeMs
  ok(before === after, 'selftest 未写工具表（只读）')

  console.log('\n  tool-sift selftest: ' + pass + '/' + (pass + fail) + (fail ? ' · 有失败' : ' · 全过'))
  return fail ? 1 : 0
}

// 只有作为主程序直接运行才执行 CLI；被 import 时保持静默（否则污染调用方的 stdout）
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  if (argv.includes('--selftest')) {
    process.exit(selftest())
  }
  const q = argv.filter((x) => x !== '--selftest').join(' ')
  if (!q) {
    // 从 stdin 读
    let buf = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (d) => { buf += d })
    process.stdin.on('end', () => { console.log(JSON.stringify(sift(buf.trim()), null, 2)) })
  } else {
    console.log(JSON.stringify(sift(q), null, 2))
  }
}
