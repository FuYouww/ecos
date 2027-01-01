// 反思管线（L2 自我叙事层）骨架
// 解决评价报告第 2 项短板：attachment.trend 标注"由反思管线维护"，但管线不存在；
// L0 状态只写不回读，缺少"自我叙事"。
//
// 设计约束（共识 §3.1.1 防注入）：
//   1. 反思只消费"事件摘要/脉冲"，绝不接收原始对话文本。
//   2. 结构化反思条目经 appendReflection 写入 ## Reflection 块；对话原文禁止直写。
//   3. 对 State 的修改（attachment.trend/level）只做温和增量，且经由 saveState 原子落盘。
//
// 调用方（harness）：
//   - runReflection({ pulses | summary })：在一段交互结束后调用，产出一条反思。
//   - idleConsolidate()：低频/空闲时调用，压缩近期脉冲、更新趋势，并生成第一人称时间线自述。

import { createHomeostaticState, clamp } from './state.js'
import { loadState, saveState, appendReflection, loadReflectionTimeline, stateFilePath } from './statefile.js'
import { loadAgreedSync } from './jointAttention.js'
import { applyInteractionRecovery } from './engine.js'
import { emitEcho, ECHO_MIN_GAP } from './echo.js'
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'

const PULSE_LOOKBACK = 12 // 参与趋势计算的近期脉冲数

// 2026-12-12 开销审计：反思条目增长上限 + 归档滚动（只归档不删除、可逆）。
// 保守默认保留近期 400 条；env DSH_REFLECTION_KEEP_RECENT 可覆盖。归档落到
// workspace/state/homeostasis-archive-<日期>.md，原件滚动前另存 .bak-cost-20261212。
const REFLECTION_KEEP_RECENT = Number(process.env.DSH_REFLECTION_KEEP_RECENT) || 400
const ARCHIVE_PREFIX = 'homeostasis-archive-'

function _archivePath(root, date) {
  return join(root, 'workspace', 'state', `${ARCHIVE_PREFIX}${date}.md`)
}

// 归档滚动：超出 keepRecent 的最旧条目移入当日归档文件；homeostasis.md 保留 State 段完整 + 近期条目。
// 只归档不删除：归档头记录原件路径/时间/条数；回滚用 .bak 原件覆盖即可还原。
export function rollReflectionArchive(root = process.cwd(), { keepRecent = REFLECTION_KEEP_RECENT } = {}) {
  const p = stateFilePath(root)
  if (!existsSync(p)) return { rolled: 0, reason: 'missing', kept: 0 }
  const text = readFileSync(p, 'utf8')
  const m = text.match(/^## Reflection[\s\S]*$/m)
  if (!m) return { rolled: 0, reason: 'no-reflection-block', kept: 0 }
  const reflLines = m[0].split('\n')
  const entryIdx = []
  const intro = []
  reflLines.forEach((l, i) => {
    if (l.includes('[reflection]')) entryIdx.push(i)
    else if (i !== 0) intro.push(l)
  })
  const entries = entryIdx.map((i) => reflLines[i])
  if (entries.length <= keepRecent) return { rolled: 0, reason: 'under-cap', kept: entries.length }

  const archived = entries.slice(0, entries.length - keepRecent)
  const kept = entries.slice(-keepRecent)
  const date = new Date().toISOString().slice(0, 10)
  const ap = _archivePath(root, date)
  mkdirSync(join(root, 'workspace', 'state'), { recursive: true })

  const header = [
    `# 反思归档（${date}）`,
    `> 由 rollReflectionArchive 自动归档；只归档不删除。`,
    `> 原件路径：${p}`,
    `> 归档时间：${new Date().toISOString()}；归档 ${archived.length} 条；homeostasis.md 保留近期 ${kept.length} 条。`,
    '',
  ].join('\n')
  if (existsSync(ap)) {
    appendFileSync(ap, archived.join('\n') + '\n', 'utf8')
  } else {
    writeFileSync(ap, header + archived.join('\n') + '\n', 'utf8')
  }

  const head = text.slice(0, m.index)
  const newRefl = [reflLines[0], ...intro, ...kept].join('\n')
  const newText = head + newRefl + '\n'
  const tmp = p + '.tmp'
  writeFileSync(tmp, newText, 'utf8')
  renameSync(tmp, p)

  return { rolled: archived.length, kept: kept.length, archive: ap, totalBefore: entries.length }
}

// 阈值触发：条目数超上限才滚动；归档失败吞掉，不阻塞反思主路径。
async function maybeRollArchive(root) {
  try {
    const tl = await loadReflectionTimeline(root)
    if (tl.length > REFLECTION_KEEP_RECENT) return rollReflectionArchive(root, { keepRecent: REFLECTION_KEEP_RECENT })
  } catch { /* 归档异常不阻塞主流程 */ }
  return null
}

// 2026-12-12 修复：依恋 level 内部保留 1e-6 精度。
// 旧实现 round 到 1e-3：单次增量 ≈ newTrend*0.01，当 newTrend≈0.014 时增量≈0.00014，
// 小于三位小数半阶 0.0005，被抹平；base 每次读回都是 0.3，增量永不累积（恒 0.3）。
const LEVEL_DRIFT = 0.01
const LEVEL_EPS = 1e6
const roundLevel = (x) => Math.round(x * LEVEL_EPS) / LEVEL_EPS

// 由脉冲样本量与一致性估计反思置信度（确定性，不引对话原文）。
// sampleSize 偏多 / 脉冲方向一致 → 置信度高；样本少或方向发散 → 降置信并打 uncertainty 标记。
function assessReflection(pulses) {
  const ps = (pulses || []).slice(-PULSE_LOOKBACK)
  const n = ps.length
  if (!n) return { confidence: 0, uncertainty: 'no-pulse', sampleSize: 0, consistency: 0 }
  const vs = ps.map((p) => p.v ?? 0)
  const mean = vs.reduce((a, b) => a + b, 0) / n
  const spread = Math.sqrt(vs.reduce((a, v) => a + (v - mean) * (v - mean), 0) / n)
  const sampleScore = n >= 8 ? 1 : n >= 4 ? 0.7 : 0.4
  const consistency = clamp(1 - spread, 0, 1)
  const confidence = clamp(sampleScore * 0.5 + consistency * 0.5, 0, 1)
  const uncertainty = n < 4 || spread > 0.5 ? 'low-sample-or-inconsistent' : 'ok'
  return {
    confidence: Math.round(confidence * 1000) / 1000,
    uncertainty,
    sampleSize: n,
    consistency: Math.round(consistency * 1000) / 1000,
  }
}

// 验证段（refactor2）：把上一条判断/预测与本轮兑现信号做确定性对比，产出 lesson。
// 方向一致 + 缺口兑现（上条声称被补上时本轮确实补上）→ verified；否则判落空。
// 纯确定性推导，不引对话原文；append-only：旧条目不回填，结果与教训另起 verification 新行。
function buildVerification(prev, realized, assess) {
  const prevTrend = Number(prev.trend) || 0
  const curTrend = Number(realized.trend) || 0
  const signOf = (t) => (t > 0.02 ? 1 : t < -0.02 ? -1 : 0)
  const dirMatch = signOf(prevTrend) === signOf(curTrend)
  let fulfilledMatch = true
  if (prev.needFulfilled) fulfilledMatch = Boolean(realized.needFulfilled)
  const verified = dirMatch && fulfilledMatch

  let lesson
  if (verified && prevTrend > 0.02) lesson = '正向判断被证实：维持当前接触节奏，不必追加主动热度。'
  else if (verified && prevTrend < -0.02) lesson = '负向判断被证实：节奏收着，不硬凑、不追问。'
  else if (verified) lesson = '中性判断被证实：维持平稳节奏，不主动加码。'
  else lesson = '上一轮判断落空：下轮降低主动预期，少追问，先把可交付的东西给到。'
  if (prev.uncertainty && prev.uncertainty !== 'ok') lesson = '样本偏少/方向不稳，结论待复查；' + lesson

  const prevConf = Number(prev.confidence)
  const confidence = Math.round(
    Math.min(Number.isFinite(prevConf) ? prevConf : 1, assess.confidence) * 1000,
  ) / 1000
  return {
    kind: 'verification',
    ref: prev._at || null,
    predicted: { judgment: prev.judgment, trend: Math.round(prevTrend * 1000) / 1000, confidence: prev.confidence ?? null },
    realized: { trend: Math.round(curTrend * 1000) / 1000, needFulfilled: realized.needFulfilled },
    verified,
    lesson,
    confidence,
    uncertainty: assess.uncertainty,
  }
}

// 轻量接 recall 取用/命中统计：只读快照计数 + 注入层计数；模块不可用或异常时返回 null，不阻塞反思。
// 三层口径诚实区分：被捞起（card-usage 检索候选）/ 被注入（recall-injection 真进提示词）/
// 被用上改变判断（无 producer，当前缺口，不冒充）。
async function recallEvidence() {
  try {
    const mod = await import('./recall.mjs')
    const s = typeof mod.snapshotStats === 'function' ? mod.snapshotStats() : null
    const inj = typeof mod.injectionUsageStats === 'function' ? mod.injectionUsageStats() : null
    if (!s && !inj) return null
    return {
      hits: s?.hits ?? 0,
      misses: s?.misses ?? 0,
      builds: s?.builds ?? 0,
      injected: inj?.injected ?? 0,
      injectedDistinct: inj?.distinct ?? 0,
      layers: {
        surfaced: 'card-usage.jsonl（被捞起，外部脚本写）',
        injected: 'recall-injection.jsonl（被注入提示词）',
        changedJudgment: '未观测：无 producer，记为缺口',
      },
    }
  } catch {
    return null
  }
}

// 从近期脉冲估计互动质量方向（valence 增量均值，近期加权）
export function estimateTrend(state) {
  const ps = (state.pulses || []).slice(-PULSE_LOOKBACK)
  if (!ps.length) return 0
  const n = ps.length
  let wsum = 0
  let vsum = 0
  ps.forEach((p, i) => {
    const w = (i + 1) / n // 越近期权重越大
    wsum += w
    vsum += (p.v ?? 0) * w
  })
  return clamp(vsum / wsum, -1, 1)
}

// 单次反思：消费一段交互的摘要，更新趋势并追加结构化条目
export async function runReflection(root, { summary = null, source = 'interaction', pulses = null } = {}) {
  let state = await loadState(root)
  if (!state) state = createHomeostaticState()
  const now = Date.now()

  const trend = estimateTrend(pulses ? { pulses } : state)
  const prevTrend = state.attachment?.trend ?? 0
  // 趋势缓动：向新估计靠近，避免抖动
  const newTrend = clamp(prevTrend * 0.6 + trend * 0.4, -1, 1)
  // 依恋水平随趋势温和漂移（正趋势↑，负趋势↓），幅度很小。
  // 2026-12-12：内部保留 1e-6 精度，让小于 1e-3 半阶的增量也能逐次累积。
  const base = typeof state.attachment?.level === 'number' ? state.attachment.level : 0.3
  const newLevel = clamp(base + newTrend * LEVEL_DRIFT, 0, 1)

  state.attachment = { level: roundLevel(newLevel), trend: Math.round(newTrend * 1000) / 1000 }

  // §7 A 方案闭环的「回升半环」：交互发生 → social 回升 + 衰减时钟重置。
  // 与 engine.tick() 的「随时间衰减」配对。这里与反思共用同一次 saveState，
  // 避免与 tick 循环并发写 homeostasis.md（旁路组件不碰关键路径）。
  // quality 用刚估计出的趋势：正向互动回升多，负向互动回升少。
  //
  // R7：先量出回升前的真实缺口，再「只补缺口、不过冲」；随后登记递减余韵。
  // 自洽时（gap < ECHO_MIN_GAP）既不回升也不回声——满足不能凭空制造。
  const socialBefore = state.drives?.find((d) => d.name === 'social')
  // 注意：applyInteractionRecovery 原地改 drive.level，这里必须存数值快照，
  // 不能留对象引用，否则 recovered 会算成 0（R7 首轮自测抓到的别名 bug）。
  const levelBefore = socialBefore ? socialBefore.level : null
  const gapBefore = socialBefore ? Math.max(0, socialBefore.setpoint - socialBefore.level) : 0
  applyInteractionRecovery(state, { quality: newTrend, gapBefore, now })
  const echo = emitEcho(state, { gapBefore, quality: newTrend, now, source })
  state.updatedAt = new Date(now).toISOString()

  const note =
    summary ||
    `互动(${source})：趋势=${round2(newTrend)}，依恋=${round2(newLevel)}`

  const trendR = Math.round(newTrend * 1000) / 1000
  const levelR = roundLevel(newLevel)

  // 结构化反思元数据（2026-12-12）：置信度/情境摘要/判断/结果/教训/不确定标记。
  // trigger 只取调用方传入的情境摘要（非对话原文）；无摘要时用确定性标签，绝不展开原文。
  const assess = assessReflection(pulses ? pulses : state.pulses || [])
  const trigger = typeof summary === 'string' && summary.trim()
    ? summary.trim().slice(0, 80)
    : `互动(${source})`
  const judgment = newTrend > 0.05 ? '倾向正向接触' : newTrend < -0.05 ? '倾向负向接触' : '中性/方向不明显'
  const recall = await recallEvidence()
  // 叙事回声：把「缺口被补上」写成结构化证据（不含对话原文），供自传体自述读取。
  // 与数值余韵解耦——余韵被活跃总量限流（echo=null）时，事实仍要留痕，记 echo='capped'。
  // 没有真实缺口时不写该字段——旧条目形态保持不变。
  const socialAfterDrive = state.drives?.find((d) => d.name === 'social')
  const recovered = socialAfterDrive && levelBefore !== null
    ? Math.round((socialAfterDrive.level - levelBefore) * 1000) / 1000
    : 0
  const needFulfilled = gapBefore >= ECHO_MIN_GAP && recovered > 0
    ? {
        gapBefore: Math.round(gapBefore * 1000) / 1000,
        recovered,
        quality: trendR,
        echo: echo
          ? {
              id: echo.id,
              pulses: echo.pulses.length,
              totalAmplitude: Math.round(echo.pulses.reduce((s, p) => s + p.amp, 0) * 10000) / 10000,
              firstDueAt: echo.pulses[0]?.dueAt ?? null,
            }
          : 'capped',
      }
    : null
  const entry = {
    kind: 'interaction-summary',
    source,
    trend: trendR,
    attachment: levelR,
    note,
    // —— 结构化元数据（旧读取方忽略未知字段，向后兼容）——
    confidence: assess.confidence,   // 0-1，基于样本量/脉冲一致性估计
    trigger,                        // 情境摘要（非原文）；无摘要为确定性标签
    judgment,                       // 方向判断：倾向正向 / 倾向负向 / 中性
    outcome: null,                  // 占位：append-only 约束下不回填旧行，验证结果落在 verification 条目
    lesson: null,                   // 可空：固化后由 consolidation 沉淀；单条教训见 verification 条目
    uncertainty: assess.uncertainty, // ok / low-sample-or-inconsistent / no-pulse
    sampleSize: assess.sampleSize,
    ...(recall ? { recallEvidence: recall } : {}),
    ...(needFulfilled ? { needFulfilled } : {}),
  }
  // 验证段：必须在当前条目落盘前取上一条带判断的互动条目，否则会匹配到自身（自引用）。
  // 落盘后再追加 verification；append-only：不编辑旧行，预测 vs 兑现另起新行。
  const timeline = await loadReflectionTimeline(root)
  const prev = [...timeline].reverse().find((e) => e.kind === 'interaction-summary' && e.judgment)

  await appendReflection(entry, root)

  let verification = null
  if (prev) {
    verification = buildVerification(prev, { trend: trendR, needFulfilled: Boolean(needFulfilled) }, assess)
    await appendReflection(verification, root)
  }

  await saveState(state, root)
  await maybeRollArchive(root)
  return {
    trend: trendR,
    attachment: levelR,
    social: socialAfterDrive ? Math.round(socialAfterDrive.level * 1000) / 1000 : null,
    gapBefore: Math.round(gapBefore * 1000) / 1000,
    echo: echo ? { id: echo.id, pulses: echo.pulses.length, firstDueAt: echo.pulses[0]?.dueAt ?? null } : null,
    entry,
    verification,
  }
}

// 第一人称时间线自述（概念层 / 自传体自我）
// 严格由结构化条目确定性拼装：不引入对话原文、不声称「感受过」、不让 LLM 自由发挥。
// 生成后作为 kind='autobiography' 的结构化条目写回 ## Reflection 块，受同一防注入约束。
export async function buildAutobiography(root, { lookback = 24 } = {}) {
  const timeline = (await loadReflectionTimeline(root)).slice(-lookback)
  // 自述条目本身不参与统计，避免自我引用无限增长
  const events = timeline.filter((e) => e.kind !== 'autobiography')
  if (!events.length) return null

  const interactions = events.filter((e) => e.kind === 'interaction-summary')
  const consolidations = events.filter((e) => e.kind === 'consolidation')
  // R7 叙事回声：只统计真正「缺口被补上」的交互（旧条目无此字段，天然不计）
  const fulfilled = interactions.filter((e) => e.needFulfilled)
  const from = events[0]._at || ''
  const to = events[events.length - 1]._at || ''
  const day = (s) => (typeof s === 'string' && s.length >= 10 ? s.slice(0, 10) : '某天')
  const agreed = loadAgreedSync(root)

  const lines = []
  lines.push(`从 ${day(from)} 到 ${day(to)}，我记下 ${interactions.length} 段互动、${consolidations.length} 次睡前整理。`)
  if (interactions.length >= 2) {
    const a = round2(interactions[0].trend ?? 0)
    const b = round2(interactions[interactions.length - 1].trend ?? 0)
    lines.push(`这段时间我把依恋的近况趋势从 ${a} 调到 ${b}。`)
  }
  if (agreed.length) {
    lines.push(`我们约好的事有 ${agreed.length} 件：${agreed.map((x) => x.topic).join('、')}。这些我认。`)
  }
  if (fulfilled.length) {
    lines.push(`其中 ${fulfilled.length} 次，我等到的回应把缺口补上了，余韵还留了一会儿。`)
  }
  // 置信度回述（旧条目无 confidence 字段时自动跳过）：平均置信度 + 低置信条数。
  const confs = interactions
    .map((e) => (typeof e.confidence === 'number' ? e.confidence : null))
    .filter(Number.isFinite)
  const lowConf = interactions.filter((e) => e.uncertainty && e.uncertainty !== 'ok').length
  if (confs.length) {
    const avg = Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 100) / 100
    lines.push(`这些判断的平均置信度约 ${avg}${lowConf ? `，其中 ${lowConf} 条样本偏少或方向不稳` : ''}。`)
  }
  // recall 取用分母（只读计数）：取最近一条带 recallEvidence 的互动，不触发检索。
  const lastRecall = [...interactions].reverse().find((e) => e.recallEvidence)?.recallEvidence
  if (lastRecall) {
    const denom = (lastRecall.hits || 0) + (lastRecall.misses || 0)
    if (denom > 0) lines.push(`期间记忆召回请求 ${denom} 次，命中 ${lastRecall.hits || 0} 次。`)
  }
  lines.push('这些是状态与记录，不是我「感受过」的东西；但我按它们接着往下走。')

  return {
    kind: 'autobiography',
    window: { from, to },
    firstPerson: lines.join(''),
    counts: { interactions: interactions.length, consolidations: consolidations.length, agreed: agreed.length, fulfilled: fulfilled.length },
  }
}

// 睡前固化：压缩脉冲窗口、重算趋势、写一条 consolidated 反思 + 一段自述
export async function idleConsolidate(root, { keepPulses = 8 } = {}) {
  let state = await loadState(root)
  if (!state) state = createHomeostaticState()

  const trend = estimateTrend(state)
  state.attachment = {
    level: state.attachment?.level ?? 0.3,
    trend: Math.round(clamp(trend, -1, 1) * 1000) / 1000,
  }
  // 压缩脉冲：只保留最近 keepPulses 条，避免状态文件无限增长
  if (Array.isArray(state.pulses)) state.pulses = state.pulses.slice(-keepPulses)
  state.updatedAt = new Date().toISOString()

  // 回流段：聚合近期 verification 的 lesson 进固化条目（确定性拼装，不引原文）。
  const timeline = await loadReflectionTimeline(root)
  const recentLessons = timeline
    .filter((e) => e.kind === 'verification')
    .slice(-3)
    .map((e) => e.lesson)
    .filter(Boolean)

  const entry = {
    kind: 'consolidation',
    retainedPulses: state.pulses.length,
    trend: state.attachment.trend,
    note: `睡前固化：趋势=${round2(state.attachment.trend)}，保留脉冲=${state.pulses.length}。`,
    ...(recentLessons.length ? { lessons: recentLessons } : {}),
  }
  if (recentLessons.length) entry.note += ` 近期复盘教训：${recentLessons.join('；')}。`
  await appendReflection(entry, root)
  await saveState(state, root)

  // 概念层：把已有结构化记录收敛成一段第一人称时间线（确定性拼装，不编造）
  const autobiography = await buildAutobiography(root)
  if (autobiography) {
    await appendReflection(autobiography, root)
    entry.autobiography = autobiography
  }
  await maybeRollArchive(root)
  return entry
}

function round2(n) {
  return Math.round(n * 100) / 100
}
