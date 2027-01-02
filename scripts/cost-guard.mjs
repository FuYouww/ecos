#!/usr/bin/env node
// cost-guard.mjs —— 只读成本自查：当前会话/默认模型、被锁成 Pro 的旧会话、最近用量、常驻 prompt 粗估。
// 不修改任何配置/会话/工具开关。用法：
//   node scripts/cost-guard.mjs
//   node scripts/cost-guard.mjs --json
//   node scripts/cost-guard.mjs --tools 101        # 估算常驻工具定义 tokens（默认 101 工具≈22k，可调）
// 环境变量：DSH_HOME 指定 ~/.dsh 位置；DSH_PROFILE 默认 desktop。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const ti = args.indexOf('--tools')
const toolCount = ti >= 0 ? Math.max(0, parseInt(args[ti + 1], 10) || 101) : Math.max(0, parseInt(process.env.COST_GUARD_TOOLS || '101', 10) || 101)
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const profile = process.env.DSH_PROFILE || 'desktop'
const out = { dsh_home: DSH_HOME, profile, default_model: null, pro_sessions: [], flash_sessions: [], usage: null, resident_estimate: null, hints: [] }

function safeRead(p) { try { return fs.readFileSync(p, 'utf8') } catch { return null } }

// 1) profile 默认模型：cordis.patch.yml 里 agent-default-model 段
const patchPath = path.join(DSH_HOME, 'profiles', profile, 'cordis.patch.yml')
const patch = safeRead(patchPath)
if (patch) {
  const idx = patch.indexOf('agent-default-model')
  if (idx >= 0) {
    const seg = patch.slice(idx, idx + 800)
    const mm = seg.match(/\bmodel:\s*['"]?([\w.\-]+)['"]?/)
    if (mm) out.default_model = mm[1]
  }
  if (!out.default_model) {
    const mm2 = patch.match(/defaultModel[:=]\s*['"]?([\w.\-]+)['"]?/)
    if (mm2) out.default_model = mm2[1]
  }
}

// 2) 旧会话的 per-session 模型覆盖（session_projcache）
const sessDir = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions')
try {
  for (const f of fs.readdirSync(sessDir)) {
    if (!f.endsWith('.json')) continue
    const raw = safeRead(path.join(sessDir, f))
    if (!raw) continue
    let j
    try { j = JSON.parse(raw) } catch { continue }
    const ms = j?.record?.rows?.modelSelection
    const lu = ms?.val?.lastUsed || ms?.val || null
    if (!lu || !lu.model) continue
    const rec = { session: f.replace(/\.json$/, ''), provider: lu.provider || null, model: lu.model, seq: ms.seq ?? null }
    if (String(lu.model).includes('pro')) out.pro_sessions.push(rec)
    else if (String(lu.model).includes('flash')) out.flash_sessions.push(rec)
  }
} catch { /* no dir */ }

// 3) 本地 usage 账本（只读，最后一条 + 当日汇总）
const usagePath = path.join(DSH_HOME, '.dshw-usage.json')
const usageRaw = safeRead(usagePath)
if (usageRaw) {
  try {
    const u = JSON.parse(usageRaw)
    const ev = Array.isArray(u.events) ? u.events : []
    const last = ev[ev.length - 1] || null
    out.usage = {
      ledger: usagePath,
      last_event: last,
      today_usage_cny: u.todayUsage ?? null,
      day_start_cny: u.dayStart ?? null,
      last_balance_cny: u.lastBalance ?? null,
      events_count: ev.length,
    }
  } catch { out.usage = { ledger: usagePath, error: 'parse_failed' } }
}

// 4) 常驻 prompt 粗估（透明公式，不冒充实测）：工具定义约 216 tokens/个 + 系统提示/规则约 4,000
const toolTokens = toolCount * 216
const sysTokens = 4000
out.resident_estimate = {
  tools: toolCount, tool_tokens: toolTokens, system_tokens_est: sysTokens,
  total_tokens_est: toolTokens + sysTokens,
  note: '粗估：工具 216 tokens/个（2027-01-02 实测 101 工具≈21,834）+ 系统 4,000；未含历史、ECOS 注入与人格段；真实值看宿主 usage',
}

// 5) 提示
if (out.default_model && !/flash/i.test(out.default_model)) out.hints.push(`默认模型是 ${out.default_model}；想日常省钱请在 profile 默认模型设为 deepseek-flash`)
else if (out.default_model) out.hints.push(`默认模型 ${out.default_model}（日常档）✅`)
if (out.pro_sessions.length) out.hints.push(`发现 ${out.pro_sessions.length} 个旧会话锁在 Pro（例：${out.pro_sessions.slice(0, 3).map(s => s.session).join(', ')}${out.pro_sessions.length > 3 ? ' 等' : ''}）；用 --json 看全量；在该会话 UI 切回 deepseek-flash（或见 docs/COST.md 的修复步骤）`)
if (out.resident_estimate.total_tokens_est > 18000) out.hints.push(`常驻估算约 ${out.resident_estimate.total_tokens_est} tokens；日常 profile 可按 docs/COST.md 精简非必需工具包`)

if (asJson) { console.log(JSON.stringify(out, null, 2)); process.exit(0) }
console.log('ECOS 成本自查（只读）')
console.log(`  DSH_HOME: ${DSH_HOME}  profile: ${profile}`)
console.log(`  profile 默认模型: ${out.default_model || '（未从 cordis.patch.yml 读到）'}`)
console.log(`  锁在 Pro 的旧会话: ${out.pro_sessions.length}`)
for (const s of out.pro_sessions) console.log(`    - ${s.session}  model=${s.model}  seq=${s.seq}`)
console.log(`  常驻体积粗估: 工具 ${out.resident_estimate.tools} 个 ≈ ${out.resident_estimate.tool_tokens} tokens + 系统 ${out.resident_estimate.system_tokens_est} ≈ ${out.resident_estimate.total_tokens_est} tokens（粗估，非实测）`)
if (out.usage?.last_event) {
  const e = out.usage.last_event
  console.log(`  最近一条 usage: ${new Date(e.ts).toISOString()} model=${e.model} cost=¥${e.cost} tokens=${e.tokens}`)
  console.log(`  当日累计(账本): ¥${out.usage.today_usage_cny ?? '?'}  起始余额 ¥${out.usage.day_start_cny ?? '?'}  最近余额 ¥${out.usage.last_balance_cny ?? '?'}`)
} else {
  console.log(`  最近 usage: 未找到（${usagePath}）`)
}
console.log('提示:')
for (const h of out.hints) console.log(`  - ${h}`)
console.log('详见 docs/COST.md（三杠杆：模型档 / 前缀稳定吃缓存 / 日常 profile 精简工具面）')
