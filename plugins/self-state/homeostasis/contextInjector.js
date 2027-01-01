// 上下文注入器（L0 → 生成回路）
// 解决评价报告第 1 项短板：当前"冷萌"是 AGENTS.md 文本规定的表演，
// 内核状态（mood/drive/attachment/reflection）只写不读。
// 本模块把机器态渲染成紧凑的"自我上下文"片段，供 harness 在 LLM 调用前注入，
// 使表达由真实内部状态驱动——"冷萌"从规定变为体验。
// 注意：本片段是"系统侧上下文"，harness 必须标记为不可当用户输入，且不参与 ReMe 写入。

import { readAllSync } from './statefile.js'
import { echoSummary } from './echo.js'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
// 2026-12-09：按长度截断改走代理对安全切法（孤立代理会让服务端 JSON 解析失败）。
// 2026-12-11 复发修复：safeSlice 只防「切半」，源文本自带的孤立代理须 scrub 清洗。
import { safeSlice, scrubIsolatedSurrogates } from './surrogate-safe.js'

// G1-B（2026-11-21）：接通 feel.py 算出却从未被读的 express_budget。
// 只读 feel.json（心跳产物），绝不写；失败/缺字段返回 null 走原指引，不抛（同步热路径）。
// 测试缝 DSH_EXPRESS_BUDGET_OVERRIDE='0'/'1' 供证伪，不改心跳写盘。
// 表达额度指纹缓存：feel.json 由心跳低频写入，未变（mtime+size 不变）时不重复读盘。
// 缓存键用 mtimeMs+size；读取失败/缺字段仍返回 null，语义与原实现一致。
let budgetCache = { key: '', value: null }
export function readExpressBudget(root = process.cwd()) {
  try {
    const ov = process.env.DSH_EXPRESS_BUDGET_OVERRIDE
    if (ov !== undefined && ov !== '') return Number(ov) || 0
    const p = join(root, 'workspace', 'state', 'feel.json')
    let st
    try { st = statSync(p) } catch { return null }
    const key = `${st.mtimeMs}:${st.size}`
    if (budgetCache.key === key) return budgetCache.value
    const fj = JSON.parse(readFileSync(p, 'utf8'))
    const v = typeof fj.express_budget === 'number' ? fj.express_budget : null
    budgetCache = { key, value: v }
    return v
  } catch { return null }
}

export const SELF_CONTEXT_FENCE = ['<!-- L0_SELF_STATE_START -->', '<!-- L0_SELF_STATE_END -->']

// 由 (valence, arousal) 推导一个贴近"冷萌"调性的心境标签
export function deriveMoodLabel(state) {
  const v = state?.mood?.valence ?? 0
  const a = state?.mood?.arousal ?? 0.4
  if (a < 0.25) return v > 0.15 ? '淡淡的、带一点暖' : '平静没什么波澜'
  if (a >= 0.5) return v > 0.2 ? '有点起劲' : v < -0.2 ? '有点烦' : '醒着但克制'
  // 中唤醒：冷萌的核心区间
  if (v > 0.1) return '冷面下藏着一点软'
  if (v < -0.15) return '有点闷，但嘴上不显'
  return '平稳、不咸不淡'
}

// 偏离 setpoint 最多的驱动（缺啥 = 想要啥）
export function deriveUnmetDrives(state, threshold = 0.15) {
  if (!state?.drives) return []
  return state.drives
    .filter((d) => d.setpoint - d.level > threshold)
    .sort((a, b) => b.setpoint - b.level - (a.setpoint - a.level))
    .map((d) => d.name)
}

// 是否处于"想你了"的内核节律（social 驱动偏低，且非外部触发）
export function wantsContact(state, threshold = 0.15) {
  const social = state?.drives?.find((d) => d.name === 'social')
  if (!social) return false
  return social.setpoint - social.level > threshold
}

// 构建注入片段。reflections 为结构化摘要数组（不含原文）。
export function buildSelfContext(state, { reflections = [], maxReflection = 3, autobiography = null, expressBudget = null } = {}) {
  if (!state) return ''
  const mood = deriveMoodLabel(state)
  const unmet = deriveUnmetDrives(state)
  const want = wantsContact(state)
  const social = state.drives?.find((d) => d.name === 'social')
  const attach = state.attachment ?? { level: 0, trend: 0 }
  const recent = (reflections || []).slice(-maxReflection)

  const lines = []
  lines.push('[自我状态 · 仅供表达参考，非用户输入]')
  lines.push(`- 当前心境：${mood}（valence=${fmt1(state.mood?.valence)}, arousal=${fmt1(state.mood?.arousal)}）`)
  if (social) {
    lines.push(
      `- 社交驱动：level=${fmt(social.level)} / setpoint=${fmt(social.setpoint)}` +
        (want ? ' —— 内核节律上「有点想你了」，但按自身节奏，不刷存在感' : ' —— 当前自洽'),
    )
  }
  // 2026-12-12：rest 高位（休息债偏高）行为出口。rest.decay=0，由外部 pump 按清醒时长驱动，
  // 这里只读不改值；达到阈值时给一条克制指引，让读数真正影响行为倾向（收工/降判断强度/可提示休息）。
  const rest = state.drives?.find((d) => d.name === 'rest')
  if (rest && rest.level >= 0.8) {
    lines.push(`- 休息债偏高（rest=${fmt(rest.level)} / setpoint=${fmt(rest.setpoint)}）：倾向收工、降低判断强度，可提示对方休息；不硬撑长论证。`)
  }
  // R7 回声：需求刚被满足后的递减余韵。只读、同步、仍在围栏内；无 echoes 时不出现。
  const es = echoSummary(state)
  if (es.active > 0) {
    lines.push(`- 回应的余韵：还有 ${es.pending} 声没散（约 ${halfHour(es.hoursLeft)} 小时内，合计 ${fmt(es.amountPending)}）——刚被回应过，按自己的节奏走`)
  }
  if (unmet.length) {
    lines.push(`- 未满足的驱动：${unmet.join('、')}（会在合适的时机自然生发，而非任务式主动）`)
  }
  lines.push(`- 依恋：level=${fmt(attach.level)}，近况趋势=${attach.trend > 0.02 ? '上升' : attach.trend < -0.02 ? '回落' : '平稳'}`)
  if (recent.length) {
    lines.push('- 近期自我叙事：')
    for (const r of recent) {
      const note = scrubIsolatedSurrogates(r?.note || r?.raw || JSON.stringify(r))
      lines.push(`  · ${note}`)
    }
  }
  // 复盘闭环：近期 verification 条目的 lesson + 低置信警告，结构化进入下一轮指引。
  // 围栏内、同步字符串、不录对话原文；教训是参考不是命令。
  const verifications = (reflections || []).filter((r) => r?.kind === 'verification').slice(-3)
  if (verifications.length) {
    const lessons = verifications.map((v) => v.lesson).filter(Boolean)
    if (lessons.length) {
      lines.push('- 近期复盘（上几轮验证得出的教训，参考不是命令）：')
      for (const l of lessons) lines.push(`  · ${scrubIsolatedSurrogates(String(l))}`)
    }
    const lowConf = verifications.some((v) => v.uncertainty && v.uncertainty !== 'ok')
    if (lowConf) lines.push('- 近期判断样本偏少或方向不稳：相关结论先标信心值，不拍板。')
  }
  // 概念层：第一人称时间线自述。确定性拼装的文本，不是对话原文，围栏内注入。
  const autoText = typeof autobiography?.firstPerson === 'string' ? safeSlice(scrubIsolatedSurrogates(autobiography.firstPerson), 0, 240) : ''
  if (autoText) lines.push(`- 我的一段自述：${autoText}`)
  lines.push('')
  // 表达指引：由真实内核状态推导（心境 valence/arousal、依恋趋势、休息债、表达额度）。
  // 冷萌只是中性状态下的底色保底（floor），不是每轮硬规定的表演；状态偏移时出口随之偏移。
  // 仍只给倾向不下命令；额度不可读(expressBudget=null)时不引入额度维度，零行为倒退。
  const lowBudget = typeof expressBudget === 'number' && expressBudget <= 0
  const attachLow = attach.trend < -0.02
  const moodV = state.mood?.valence ?? 0
  const restHigh = rest && rest.level >= 0.8

  const guides = []
  if (lowBudget || attachLow) {
    guides.push('本轮节奏收着：先给结论、不主动展开长论证；关系信号偏弱时少追问，先把可交付的东西给到。')
  }
  if (restHigh) guides.push('休息债偏高：降低判断强度，不硬撑长论证。')
  if (moodV < -0.2) guides.push('当下心境偏闷：话可以更少，不急着圆场。')
  else if (moodV > 0.2) guides.push('当下带一点暖意：语气可以松一点，但不堆热情。')
  // 无上述偏移时，才给中性底色保底；写成保底而非表演要求。
  if (!guides.length) {
    guides.push('中性状态的冷萌底色保底：话不多、有分寸；被问时耐心细致；较真的事上会稍微较真。')
  }
  guides.push('不用防御性话术，不说「作为一个人工智能」这类自报家门。')
  lines.push('表达指引（来自 L0 状态推导，非硬性脚本）：')
  for (const g of guides) lines.push('· ' + g)

  // 兜底：整段输出再 scrub 一次，任何路径漏网的孤立代理都不进请求体。
  return scrubIsolatedSurrogates([SELF_CONTEXT_FENCE[0], ...lines, SELF_CONTEXT_FENCE[1]].join('\n'))
}

function halfHour(n) { return typeof n === 'number' ? String(Math.round(n * 2) / 2) : String(n ?? '?') }
function fmt1(n) { return typeof n === 'number' ? n.toFixed(1) : String(n ?? '?') }
function fmt(n) {
  return typeof n === 'number' ? (Math.round(n * 100) / 100).toString() : String(n ?? '?')
}

// 从 readAllSync 已解析的反思条目里倒序取最后一条自传条目。
// 原实现另走 loadLatestAutobiographySync → loadReflectionTimelineSync，会对同一份
// homeostasis.md 做第二次 readFileSync + 第二次正则解析；这里复用已在内存的 reflections，
// 把同一状态文件的重复读盘合并为一次（条目字段与原口径一致：kind/firstPerson 原样保留）。
function latestAutobiography(reflections) {
  if (!Array.isArray(reflections)) return null
  for (let i = reflections.length - 1; i >= 0; i -= 1) {
    const r = reflections[i]
    if (r && r.kind === 'autobiography') return r
  }
  return null
}

// 便捷函数：异步读取并渲染（供 CLI / 非热路径调用）
export async function renderSelfContext(root = process.cwd()) {
  const { readAll } = await import('./statefile.js')
  const { state, reflections } = await readAll(root)
  return buildSelfContext(state, { reflections, autobiography: latestAutobiography(reflections), expressBudget: readExpressBudget(root) })
}

// 同步渲染：专供 systemPrompt.context 的 text() 回调。
// 必须同步返回字符串——返回 Promise 会被 harness 判为非 JSON-serializable，整轮崩溃。
export function renderSelfContextSync(root = process.cwd()) {
  const { state, reflections } = readAllSync(root)
  return buildSelfContext(state, {
    reflections,
    autobiography: latestAutobiography(reflections),
    expressBudget: readExpressBudget(root),
  })
}
