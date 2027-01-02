import { buildSnapshot } from './snapshot.js'
import { renderSelfContextSync, createTickLoop, afterInteraction } from './homeostasis/index.js'
import { renderContactPromptSync, recordContact } from './homeostasis/contactSignal.js'
import { renderFacultiesSync } from './homeostasis/faculties.js'
import { buildRecallSync } from './homeostasis/recall.mjs'
import { checkReply, recordFire, renderExprPromptSync, debugShape } from './homeostasis/exprCheck.mjs'
import { mkdirSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
// 可移植：默认根目录 = 插件所在仓库根（plugins/self-state/index.js → 上两级）；DSH_ROOT 可覆盖。
const DEFAULT_ROOT = process.env.DSH_ROOT ? process.env.DSH_ROOT : join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// 2026-12-09：按长度截断改走代理对安全切法（孤立代理会让服务端 JSON 解析失败）。
import { safeSlice } from './homeostasis/surrogate-safe.js'
// 2026-12-12：入站表情/贴纸「按样子理解」语义层（标签/官方名/alt 不可信，外观为准）。
import { renderStickerSemanticsPromptSync } from './stickerSemantics.js'
// 2026-12-12：文风/语境动态注入层（writing-style.md 语境用法，动态注入，不碰 persona.json）。
import { renderStyleContextPromptSync } from './styleContext.js'

export const inject = ['webServer', 'systemPrompt']

// —— 记忆自动召回（2026-11-07）——
// 为什么需要：soul 每轮注入的 13 条是按 pin/weight 排的固定卡片，与当前问题无关；
// 9429 条长期记忆只有手动调 soul_recall 才碰得到 → 「记过的事想不起来」。
// 这里在内存里留最近一条用户消息，每轮做一次切块 bigram 召回。
// 注意：**只在内存，不落盘**——不违反「不录对话原文进记忆」的在场原则。
let lastUserText = ''

// P0：心脏起搏。模块级单例，避免 apply 被多次调用时起多个定时器。
let activeTick = null
const REFLECT_MIN_GAP_MS = 5 * 60 * 1000
// §7 A 方案后 social 会随时间持续衰减，安静期每个 tick（5min）都会产生需求事件。
// onProactive 守 T2 恒返回 false、不计入引擎配额，若每个 tick 都记账会一天 288 条。
// 这里按 root 做 6 小时最小间隔节流：只留证「她确实在想」，不制造日志洪水。
const DECISION_LOG_MIN_GAP_MS = 6 * 60 * 60 * 1000
const lastDecisionAt = new Map()

// OPT-10 强适用点①：心脏起搏失败原本被两处空 catch 吞掉——状态永不再更新且无声。
// 照 OPT-04 四件套：连续计数 + 首次/每30次节流告警 + 恢复清零；返回语义不变（不自动对外动作）。
let tickFailStreak = 0
let tickFailAlerts = 0
const TICK_ALERT_EVERY = 30
export function tickFailStats() { return { streak: tickFailStreak, alerts: tickFailAlerts } }
export function reportTickFail(root, e) {
  tickFailStreak++
  const n = tickFailStreak
  if (n === 1 || n % TICK_ALERT_EVERY === 0) {
    tickFailAlerts++
    try { console.error(`[self-state] ⚠️ 心脏起搏连续 ${n} 次失败（createTickLoop）：${e?.message || e}；稳态不再更新，查 ${join(root, 'workspace', 'state')}`) } catch (_) {}
  }
}
export function clearTickFail() {
  if (!tickFailStreak) return
  try { console.error(`[self-state] 心脏起搏恢复（之前连续 ${tickFailStreak} 次失败）`) } catch (_) {}
  tickFailStreak = 0
}

function appendDecision(root, decision) {
  const now = Date.now()
  if (now - (lastDecisionAt.get(root) ?? 0) < DECISION_LOG_MIN_GAP_MS) return
  lastDecisionAt.set(root, now)
  try {
    const p = join(root, 'workspace', 'state', 'proactive-decisions.jsonl')
    mkdirSync(dirname(p), { recursive: true })
    appendFileSync(p, JSON.stringify({
      at: new Date().toISOString(),
      reason: decision.reason,
      need: decision.need?.name ?? null,
      deviation: decision.need?.deviation ?? null,
      dailyUsed: decision.dailyUsed ?? 0,
      sent: false, // 守 T2：不自动对外发
    }) + '\n', 'utf8')
  } catch { /* 旁路：记账失败不影响循环 */ }
}

function sendJson(res, code, payload) {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

export function apply(ctx, config) {
  const root = typeof config?.root === 'string' && config.root ? config.root : DEFAULT_ROOT

  // —— P0：让心脏起搏（低频 tick，状态持续衰减并落盘）——
  // 只起一个循环；不碰 pre-step / 不注入关键路径；任何异常静默降级。
  if (config?.tick !== false && !activeTick) {
    try {
      void createTickLoop({
        root,
        tickMs: Number(config?.tickMs) || 5 * 60 * 1000,
        onProactive: (decision) => {
          appendDecision(root, decision)
          return false // 不自动发送，主动配额不计入；对外动作仍 T2 需批准
        },
      }).then((loop) => { activeTick = loop; clearTickFail() }).catch((e) => { reportTickFail(root, e) })
    } catch (e) { reportTickFail(root, e) }
  }

  // —— 第一点裁决：接触即判断（每轮同步注入，不攒、不外包给定时器）——
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'self-state:contact',
      text: () => renderContactPromptSync(root), // 同步！Promise 会触发整轮崩溃
      interpolate: false,
      order: 670,
    }))
  }

  // —— 表情语义指引（2026-12-12）：按样子理解，不按标签 ——
  // 兜底覆盖所有通道（含无法改 lib 的 QQ）：官方名/标签/alt 不可信，外观与行为含义为准。
  // 同步返回字符串、带围栏标记非用户输入、不录对话原文；异常静默降级为空串。
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'self-state:sticker-semantics',
      text: () => { try { return renderStickerSemanticsPromptSync() } catch { return '' } },
      interpolate: false,
      order: 675,
    }))
  }

  // —— P4：大脑三项（习惯 / 爱好 / 注意力）同步注入 ——
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'self-state:faculties',
      text: () => renderFacultiesSync(root), // 同步
      interpolate: false,
      order: 680,
    }))
  }

  // —— 文风/语境指引（2026-12-12）：writing-style.md 的中文语境用法，动态注入 ——
  // 纪律同既有块：text 同步返回字符串；围栏标记非用户输入；不录对话原文；异常静默降级为空串。
  // 不走 persona.json 静态规则（人格层归另一智能体独占）；素材更新下一轮自动带上。
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'self-state:style-context',
      text: () => { try { return renderStyleContextPromptSync(root) } catch { return '' } },
      interpolate: false,
      order: 685,
    }))
  }

  // —— 记忆自动召回（每轮按当前问题捞相关过往记录）——
  // 规矩：text 必须同步返回字符串；内部任何异常都返回 ''（它在每轮必经路径上，抛错会崩整轮）。
  // 质量门槛（2026-11-07 实测）：五问中「无关问题」返回 0 条、四个相关问题各 3~4 条且首条命中。
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'self-state:recall',
      text: () => buildRecallSync(lastUserText), // 同步！返回 Promise 会触发整轮 non-serializable 崩溃
      interpolate: false,
      order: 690,
    }))
  }

  // —— 旁路交互钩子（dsh-gate 11-01 事故教训：只监听、不拦、出错沉默）——
  // 宿主暂无"轮次结束"钩子（organ-system-v0.md §9），用 assistant/message 近似并节流。
  let lastReflection = 0
  let exprShapeLogged = false // 表达层自检：只在第一次拿不到文本时记一次结构形状
  try {
    ctx.on?.('session/event', (session, event) => {
      try {
        const type = event?.type
        if (type === 'user/message') {
          // 只录结构化接触信号，绝不录对话原文（防注入 / 在场原则）
          const hhmm = new Date().toISOString().slice(11, 16)
          recordContact(root, { source: 'session', kind: 'new-material', hint: `一轮输入到达 ${hhmm}（不录原文）` })
          // 例外：召回需要"当前问题"——但只在内存里留一条，不落盘（上面那条原则不受影响）
          try {
            const d = event?.data
            const t = typeof d?.text === 'string' ? d.text
                    : typeof d?.content?.[0]?.text === 'string' ? d.content[0].text
                    : ''
            if (t) lastUserText = safeSlice(t, 0, 2000)
          } catch { /* 取不到就留旧值 */ }
          return
        }
        if (type === 'assistant/message') {
          // —— 表达层自检（V7 最小实现 · 2026-11-09）——
          // 只监听、不拦、出错沉默（dsh-gate 11-01 事故教训）。
          // 检查这一轮回复，写 fired.jsonl + last-fire.json；注入由下面 order 665 那节做。
          try {
            const d = event?.data
            const msg = d?.message ?? d
            const t = typeof msg?.content?.[0]?.text === 'string' ? msg.content[0].text
                    : typeof msg?.text === 'string' ? msg.text
                    : ''
            if (t) {
              const fires = checkReply(t)
              if (fires.length) recordFire(root, fires)
            } else if (!exprShapeLogged) {
              // 拿不到文本 = 结构假设错了 = 会静默失效。只记一次形状（不记内容），方便事后定位。
              exprShapeLogged = true
              debugShape(root, d)
            }
          } catch { /* 旁路：检查失败不影响对话 */ }

          const now = Date.now()
          if (now - lastReflection < REFLECT_MIN_GAP_MS) return
          lastReflection = now
          void afterInteraction(root, { source: 'session', summary: null }).catch(() => {})
        }
      } catch { /* 旁路组件：出错就沉默 */ }
    })
  } catch { /* 宿主没有事件总线时跳过 */ }

  // L0 自我上下文注入：把稳态内核状态变成"每轮必经之路"（闭合评价报告第 1 项"只写不读"漏洞）。
  // 只读、带围栏、标记非用户输入；不写盘、不出网。状态文件缺失时安全返回空串。
  // 消融开关（盲判实验用）：DSH_ABLATE_L0=1 时跳过 l0，用于生成 l0 的消融臂。
  // l0 是「状态层」（当前心境/驱动/依恋），与 persona:core（人格主层）是两层，
  // 各自有独立开关，才能精确对照。
  if (process.env.DSH_ABLATE_L0 !== '1' && typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'self-state:l0',
      text: () => renderSelfContextSync(root), // 同步！返回 Promise 会触发整轮 non-serializable 崩溃
      interpolate: false,
      order: 660,
    }))
  }

  // —— 表达层自检注入（V7 最小实现 · 2026-11-09）——
  // 把上一轮触发的规则注入本轮，让它「下一轮一定看见」——这是它和一份躺在磁盘上的文档的唯一区别。
  // 没有触发 / 超过 30 分钟 → 返回空串，不占上下文。
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'self-state:expr',
      text: () => renderExprPromptSync(root), // 同步！Promise 会触发整轮崩溃
      interpolate: false,
      order: 665,
    }))
  }

  const snapshot = async () => buildSnapshot(root, ctx.webServer.getOrigin())

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/self-state',
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
      try { sendJson(res, 200, await snapshot()) } catch (error) { sendJson(res, 500, { error: String(error?.message || error) }) }
    },
  }))

  // 轻量探针：给外部监控/健康检查用，只回状态与分数
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/self-state/health',
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
      try {
        const s = await snapshot()
        sendJson(res, 200, {
          ok: s.overall >= 70,
          overall: s.overall,
          grade: s.grade,
          failing: s.layers.filter((l) => l.status === 'fail').map((l) => l.id),
          warning: s.layers.filter((l) => l.status === 'warn').map((l) => l.id),
          generatedAt: s.generatedAt,
        })
      } catch (error) { sendJson(res, 500, { ok: false, error: String(error?.message || error) }) }
    },
  }))
}
