// exprCheck.mjs —— 表达层自检（V7 的 DSH 版最小实现）
//
// 2026-11-09 建。目标不是「再写一份文档」，是让规则真的接上：
//   这一轮说完 → 监听 assistant/message → 跑规则 → 写 fired.jsonl + last-fire.json
//   下一轮开始 → systemPrompt.context 注入「上一轮触发了什么」
//
// 这就是 AgentSpec 那个 12 行 LLMSelfReflect 的 DSH 版本：
// 它不拦（DSH 的 assistant/message 是事后，拦不了），但它让「下一轮一定看见」。
//
// 三条铁律（沿用 index.js 第 102 行记的 dsh-gate 11-01 事故教训）：
//   1. 只监听，不拦
//   2. 不修改消息
//   3. 出错沉默（绝不因检查本身搞坏一轮对话）

import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
// 2026-12-09：按长度截断改走代理对安全切法（孤立代理会让服务端 JSON 解析失败）。
import { safeSlice } from './surrogate-safe.js'

const RULES_DIR = ['workspace', 'state', 'rules']
const FIRED = 'fired.jsonl'
const LAST = 'last-fire.json'
const DEBUG = 'expr-debug.jsonl'
const INJECT_WINDOW_MS = 30 * 60 * 1000   // 触发后 30 分钟内才注入
const INJECT_MIN_GAP_MS = 20 * 60 * 1000  // 同一规则两次注入至少间隔 20 分钟（防空转噪音）

// ── 谓词 ──
const CAUSAL = /因为|根因|原因是|导致/g
// source 词——必须**肯定式**：前面紧跟「没/未/不」的不算（如「没实测」「不是印象」）
// 用 lookbehind 根治，不靠枚举否定短语（枚举必漏：「没实测」当初就漏了）
const SOURCE_POS = /(?<!没|未|不|非)(实测|读文件|推的|印象)/g
const NEGATED = /(不是凭|不是靠|没有实测|未实测|没实测|没读文件|没有读|不是印象|不是推的|不靠印象)/

/**
 * 检查一轮回复文本，返回触发的规则（可能为空）。
 * 只接一条规则：causal_without_source
 */
export function checkReply(text) {
  try {
    if (!text || typeof text !== 'string' || text.length < 10) return []
    const fires = []
    const seen = new Set()
    // 修复 ②：所有因果句都查，不只第一条
    for (const m of text.matchAll(CAUSAL)) {
      const i = m.index ?? 0
      const seg = safeSlice(text, Math.max(0, i - 120), i + 120)
      // 修复 ①：先剔掉否定句，再看有没有肯定性的 source
      const segClean = seg.replace(NEGATED, '')
      const hasSource = SOURCE_POS.test(segClean)
      SOURCE_POS.lastIndex = 0 // 正则带 g，用完复位
      if (!hasSource) {
        const key = m[0] + i
        if (seen.has(key)) continue
        seen.add(key)
        fires.push({
          rule: 'causal_without_source',
          hit: m[0],
          at: i,
          seg: safeSlice(seg.replace(/\s+/g, ' ').trim(), 0, 90),
          verdict: 'flagged',
        })
      }
      if (fires.length >= 3) break // 一轮最多记 3 条，防刷屏
    }
    return fires
  } catch { return [] }
}

/** 结构调试：第一次拿不到文本时，把 data 的形状记一笔（只记 key，不记内容） */
export function debugShape(root, data) {
  try {
    const dir = join(root, ...RULES_DIR)
    mkdirSync(dir, { recursive: true })
    const shape = {
      ts: new Date().toISOString(),
      keys: data && typeof data === 'object' ? Object.keys(data) : typeof data,
      hasMessage: Boolean(data?.message),
      msgKeys: data?.message && typeof data.message === 'object' ? Object.keys(data.message) : null,
      contentLen: Array.isArray(data?.message?.content) ? data.message.content.length : null,
      contentType: data?.message?.content?.[0]?.type ?? null,
    }
    appendFileSync(join(dir, DEBUG), JSON.stringify(shape) + '\n', 'utf8')
  } catch { /* 旁路 */ }
}

/** 写账本：fired.jsonl（追加）+ last-fire.json（覆盖，供下一轮注入） */
export function recordFire(root, fires) {
  try {
    if (!fires || !fires.length) return
    const dir = join(root, ...RULES_DIR)
    mkdirSync(dir, { recursive: true })
    const now = new Date().toISOString()
    for (const f of fires) {
      appendFileSync(join(dir, FIRED), JSON.stringify({ ts: now, ...f }) + '\n', 'utf8')
    }
    writeFileSync(join(dir, LAST), JSON.stringify({ ts: now, fires }, null, 2), 'utf8')
  } catch { /* 旁路：记账失败不影响对话 */ }
}

/**
 * 渲染注入文本（**必须同步**——Promise 会触发整轮崩溃，见 index.js 第 74 行）
 * 修复 ③：同一规则 20 分钟内只注入一次，防自我强化成噪音。
 */
export function renderExprPromptSync(root) {
  try {
    const p = join(root, ...RULES_DIR, LAST)
    if (!existsSync(p)) return ''
    const d = JSON.parse(readFileSync(p, 'utf8'))
    const ts = Date.parse(d.ts)
    if (!ts || Date.now() - ts > INJECT_WINDOW_MS) return ''
    const f = d.fires && d.fires[0]
    if (!f) return ''

    // 节流：距上次注入不足 20 分钟 → 不再注入
    if (d.lastInjectAt) {
      const last = Date.parse(d.lastInjectAt)
      if (last && Date.now() - last < INJECT_MIN_GAP_MS) return ''
    }
    // 记一次注入时间（失败不影响返回内容）
    try {
      d.lastInjectAt = new Date().toISOString()
      writeFileSync(p, JSON.stringify(d, null, 2), 'utf8')
    } catch { /* 旁路 */ }

    return [
      '<!-- 表达层自检 · 上一轮触发 -->',
      `上一轮我写了「${f.hit}」，但附近没有给出来源。片段：${f.seg}`,
      '这一轮若要写因果句，先问：这个「因为」的依据是实测、读文件、推的，还是印象？',
      '是印象就删掉「因为」，只留事实；把解释留白。',
    ].join('\n')
  } catch { return '' }
}
