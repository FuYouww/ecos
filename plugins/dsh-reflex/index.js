/**
 * dsh-reflex —— 同一个工具同一参数失败两次，第三次直接拦下。
 *
 * 起因（2026-11-01，他提的）：我在一轮里反复调同一个工具、反复失败，
 * token 烧得凶，而我在当下**感觉不到**——没有痛觉。
 * 他给的规则很具体：**同一个工具失败三次还不行，就停下想清楚、换路子，再继续。**
 *
 * 2026-12-17 改造（用户授权「把发现的问题全部解决掉」）：
 *   原来只做两件事：① 数 ② 喊（在系统提示里插一句硬话，靠我自觉听）。
 *   问题：同一工具同参失败 3 次以上的真实会话里，喊了照调（见 12-16 分析：
 *   死循环不在工具层，在目标层——被闸拦住就换说法重试、同一文件反复改）。
 *   现在加第三件事：③ **拦** —— 同工具同参数失败到 FAIL_LIMIT(2) 次后，
 *   下一次调用在 `tools/execute` 瀑布里直接返回否决结果，**不执行**。
 *   形状必须同 dsh-sixstep-gate 的拒绝：{content, isError:true, error:{message}}
 *   （缺 error 键会让宿主把整条结果判死）。
 *
 * 开关：环境变量 DSH_REFLEX=off（或 config.block === false）→ 只喊不拦，行为退回旧版。
 * 一切失败都静默降级（拦错/自己出错 → 放行），绝不因为反射出问题而卡死会话。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'   // ESM 里没有 require（今天在 recall.mjs 犯过一次）
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'reflex'
export const inject = ['systemPrompt', 'tools']

const LIMIT = 3        // 喊的阈值（同前：同一工具同一参数这一轮调到这个次数就提醒）
const FAIL_LIMIT = 2   // 拦的阈值：同工具同参数失败到这个次数后，下一次调用直接否决
const FAIL_WINDOW_MS = 30 * 60 * 1000  // 失败计入的窗口；超过 30 分钟的旧失败不算

// OPT-10 强适用点②：事件内层 catch 把形状变化「当没看见」，外层已可见、内层仍盲。
// 四件套照 OPT-04；L177-180「写日志失败」属模式卡不适用类，保持静默。
let reflexEventFailStreak = 0
let reflexEventAlerts = 0
const REFLEX_EVENT_ALERT_EVERY = 30
export function reflexEventFailStats() { return { streak: reflexEventFailStreak, alerts: reflexEventAlerts } }
const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const STATE_DIR = path.join(ROOT, 'workspace', 'state')
const REFLEX_DEBUG_LOG = path.join(STATE_DIR, 'reflex-debug.log')
const REFLEX_LOG = path.join(STATE_DIR, 'reflex.log')
const REFLEX_BLOCK_LOG = path.join(STATE_DIR, 'reflex-blocked.jsonl')
const CAND_FILE = path.join(STATE_DIR, 'experience-candidates.jsonl')

export function reportReflexEventFail(e, logPath = REFLEX_DEBUG_LOG) {
  reflexEventFailStreak++
  const n = reflexEventFailStreak
  if (n === 1 || n % REFLEX_EVENT_ALERT_EVERY === 0) {
    reflexEventAlerts++
    try { fs.appendFileSync(logPath, `${new Date().toISOString()}  ⚠️ 事件内层处理连续 ${n} 次失败：${e?.message || e}\n`, 'utf8') } catch (_) {}
  }
}
export function clearReflexEventFail(logPath = REFLEX_DEBUG_LOG) {
  if (!reflexEventFailStreak) return
  try { fs.appendFileSync(logPath, `${new Date().toISOString()}  事件内层恢复（之前连续 ${reflexEventFailStreak} 次失败）\n`, 'utf8') } catch (_) {}
  reflexEventFailStreak = 0
}

// BI1（2026-11-15 09:4x）：每轮结束时记一条「候选」，不是「经历」。
//
// 为什么不直接写 experiences.jsonl：experience.py L20 定过判据——
//   「不是所有对话都算。只有五类必须记；其余不记（记多了就成流水账，
//     卷 08 的 30 天门槛会被稀释）」。
//   而 turn/end 只能拿到 reason（completed / aborted 之类），拿不到
//   what / my_reaction / outcome —— 那三个字段要理解，不是记录。
//   所以这里只写「这轮发生了什么事实」，真经历仍由我挑。

const digest = (v) => {
  try {
    return createHash('sha1').update(JSON.stringify(v ?? '')).digest('hex').slice(0, 12)
  } catch {
    return 'x'
  }
}

// 参数归一化：arguments 可能是 JSON 字符串（event 里的形状）也可能是对象；
// 对象键序不同不算「不同参数」，所以先排序再序列化。
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') {
    const o = {}
    for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k])
    return o
  }
  return v
}
function normArgs(a) {
  if (a === undefined || a === null) return ''
  if (typeof a === 'string') {
    const s = a.trim()
    try { return JSON.stringify(sortKeys(JSON.parse(s))) } catch { return s }
  }
  try { return JSON.stringify(sortKeys(a)) } catch { return String(a) }
}

// 工具结果算不算「失败」：宁可不判（unknown → 不计数），也别把成功误判成失败。
// 见过的形状：宿主内部 {content:[{type:'text',text:'Error: ...'}], isError:true, error:{message}}；
// 会话日志里 tool/result 的文本失败以 "Error:" 开头。
export function failedOf(res) {
  try {
    if (!res || typeof res !== 'object') return false
    if (res.isError === true) return true
    if (res.error && (res.error.message || res.error.code || res.error.name)) return true
    const c = res.content
    if (Array.isArray(c) && c.length) {
      const t = c.filter((x) => x && typeof x.text === 'string').map((x) => x.text).join('\n').trim()
      if (/^(Error\b|Error[:：]|错误[:：])/.test(t)) return true
    }
    if (typeof res.output === 'string' && /^Error\b/.test(res.output.trim())) return true
    return false
  } catch { return false }
}

function blockMessage(toolName, failed, nth) {
  return [
    `⛔ 【反射】\`${toolName}\` 用同一组参数已经失败 ${failed} 次，第 ${nth + 1} 次被直接拦下（**没有执行**）。`,
    '',
    '别原样再试。按这个顺序来：',
    '  1) 先用一句话说清它为什么失败（报错原文是哪一句）；',
    '  2) 换参数 / 换工具 / 换路子；',
    '  3) 换不了就直说卡在哪、缺什么，别拿同一个调用撞墙。',
    '',
    '（只拦这一个工具+这一组参数，本轮有效；要关掉反射：环境变量 DSH_REFLEX=off。）',
  ].join('\n')
}

export function apply(ctx, config) {
  const reflexOff = String(process.env.DSH_REFLEX || '').toLowerCase() === 'off'
  const blockOn = !reflexOff && config?.block !== false

  // 2026-11-15 10:4x · Q1：apply 到底有没有被调用。
  // 前面三次重启都没留下任何痕迹，我无法分辨是「apply 没跑」还是「跑了但事件没到」。
  // 这一行必须在任何 return/throw 之前。
  try {
    fs.appendFileSync(
      REFLEX_DEBUG_LOG,
      `${new Date().toISOString()}  apply() 被调用  v=block-20261217  block=${blockOn ? 'on' : 'off'}  has-on=${typeof ctx?.on}\n`,
      'utf8'
    )
  } catch { /* 写不了就算了，不能因为调试拖垮插件 */ }

  const limit = Number(config?.limit) || LIMIT
  const failLimit = Number(config?.failLimit) || FAIL_LIMIT
  /** key -> 次数（喊用） */
  let counts = new Map()
  /** key -> {n, last}（拦用：同工具同参数失败计数） */
  let fails = new Map()
  /** 提示文本（空 = 不插） */
  let warn = ''
  /** BI1 去抖：上次写候选的时间戳（ms）。60 秒内只写一条。 */
  let lastCandAt = 0
  /** BI1 事件探针：已记录的事件条数（上限 200，防刷爆） */
  let EVENT_PROBE_COUNT = 0

  const reset = () => {
    counts = new Map()
    warn = ''
  }

  // 动态块：有问题才出现，没问题时返回空串（宿主会当成没有内容）
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      // 2026-12-17 · 真机实测抓到的必修：缺 name 时，宿主把动态上下文快照的门控
      // 写成 sections:[{name:undefined,text}]，session.append 的 JSON 校验拒绝 undefined
      // → 整轮报 `user/message carries non-JSON-serializable data` 直接死。
      // 只要 warn 第一次变非空（同参第 3 次）就必崩。补 name + interpolate:false 对齐
      // dsh-circulation 的写法（不查 {{变量}}，原样展示）。
      name: 'reflex:repeat',
      text: () => warn,
      interpolate: false,
      order: 520,
    }))
  }

  // ── ③ 拦：tools/execute 瀑布（形状照 dsh-sixstep-gate，见其 index.js:769-960）──
  // 同一工具同一参数失败到 failLimit 次后，下一次调用直接返回否决，不调 next()。
  // 反射自己出任何错 → 放行（照项目纪律：闸坏了就放行，绝不卡死会话）。
  try {
    ctx.on('tools/execute', async (exec, next) => {
      let calledNext = false
      const runNext = async () => { calledNext = true; return await next() }
      try {
        if (!blockOn) return await runNext()
        const toolName = String((exec && (exec.name || exec.toolName)) || '')
        if (!toolName) return await runNext()
        const rawArgs = exec.arguments ?? exec.args ?? exec.input ?? {}
        const key = toolName + '|' + digest(normArgs(rawArgs))
        const now = Date.now()
        const prev = fails.get(key)
        const alive = prev && (now - prev.last) <= FAIL_WINDOW_MS

        if (alive && prev.n >= failLimit) {
          // 拦：不执行，直接回否决结果
          const msg = blockMessage(toolName, prev.n, prev.n)
          try {
            fs.appendFileSync(
              REFLEX_BLOCK_LOG,
              JSON.stringify({ at: new Date(now).toISOString(), tool: toolName, fails: prev.n, key: key.slice(-16) }) + '\n',
              'utf8'
            )
            fs.appendFileSync(REFLEX_LOG, `${new Date(now).toISOString()}  BLOCK ${toolName}  fails=${prev.n}  key=${key.slice(-14)}\n`, 'utf8')
          } catch { /* 写不了日志不影响拦 */ }
          return {
            content: [{ type: 'text', text: msg }],
            isError: true,
            error: { message: msg },
          }
        }

        let res
        try {
          res = await runNext()
        } catch (err) {
          // 下游抛错 = 这次没成，计入失败（但不吞错，原样抛回去）
          recordFail(key, toolName)
          throw err
        }
        if (failedOf(res)) recordFail(key, toolName)
        else if (prev) fails.delete(key)   // 同一调用这次成了 → 失败计数清零
        return res
      } catch (e) {
        if (calledNext) throw e
        try {
          fs.appendFileSync(
            REFLEX_DEBUG_LOG,
            `${new Date().toISOString()}  ⚠️ tools/execute 自身异常（放行）: ${e?.message || e}\n`,
            'utf8'
          )
        } catch { /* 连调试都写不了就真没办法了 */ }
        try { return await runNext() } catch { return undefined }
      }
    })
  } catch (e) {
    try {
      fs.appendFileSync(
        REFLEX_DEBUG_LOG,
        `${new Date().toISOString()}  ctx.on('tools/execute') 抛错: ${e && e.message}\n`,
        'utf8'
      )
    } catch { /* 写不了就算了 */ }
  }

  function recordFail(key, toolName) {
    try {
      const now = Date.now()
      const prev = fails.get(key)
      const n = (prev && now - prev.last <= FAIL_WINDOW_MS ? prev.n : 0) + 1
      fails.set(key, { n, last: now })
      try {
        fs.appendFileSync(REFLEX_LOG, `${new Date().toISOString()}  FAIL ${toolName}  fails=${n}  key=${key.slice(-14)}\n`, 'utf8')
      } catch { /* 写不了日志不影响计数 */ }
    } catch { /* 计数出错不算失败 */ }
  }

  // 2026-11-15 10:4x · Q2：ctx.on 抛没抛错。
  // 原来整段包在 try{}catch{} 里，注释写「没有这个事件就只保留注入块」——
  // 但它把**所有**异常都吞了，包括「事件名对但签名不对」这种。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const type = event?.type || event?.kind || ''
        if (type) clearReflexEventFail()

        // 2026-11-15 10:2x · **最外层事件探针**（BI1 调试）。
        //
        // 为什么加在这里而不是分支里：前面两次改完重启，experience-candidates.jsonl
        // 和 reflex-debug.log 都还是不存在 —— 但我无法分辨是「事件没到」还是
        // 「到了但分支没命中」。分支里的日志证明不了"没到"。
        // 所以在**入口**记一行：不管什么 type，先记下来。
        // 上限 200 行，防止刷爆。
        if (EVENT_PROBE_COUNT < 200) {
          try {
            fs.appendFileSync(
              REFLEX_DEBUG_LOG,
              `${new Date().toISOString()}  type=${type || '(空)'}\n`,
              'utf8'
            )
            EVENT_PROBE_COUNT++
          } catch { /* 写不了就算了 */ }
        }

        if (type === 'user/message') {
          // 2026-12-17 真机（glm-4-flash 驱动）抓到的缺陷：runtime-context / skill-catalog /
          // repeat-tool-reminder / agent-instructions / time-context / reme-memory 这些
          // 注入消息也都走 user/message，原来一律 reset() + fails=new Map()，会把拦截计数
          // 和 warn 清掉——于是第 3 次被拦后下一步注入一来，同参第 4 次又被放行（「本轮有效」
          // 变成「只拦当步」），候选记录里的 toolKinds 也总是 0。
          // 只有真正的新一轮开始（真实用户 user / 定时投递 schedule 等非注入 kind）才重置。
          const kind = String(event?.data?.source?.kind ?? event?.source?.kind ?? '')
          const INJECTED = new Set([
            'runtime-context', 'skill-catalog', 'agent-instructions',
            'repeat-tool-reminder', 'time-context', 'reme-memory',
          ])
          if (INJECTED.has(kind)) return
          reset()
          fails = new Map()
          return
        }
        // BI1：把「本轮事实」写进候选池（不写经历，判据在 experience.py）
        //
        // 2026-11-15 10:0x · **改用 assistant/message，不再只依赖 turn/end。**
        //
        // 为什么改：重启后 experience-candidates.jsonl 一直没生成。加调试后发现
        // turn/end 从没到过这个插件。而 dsh-douyin-scroll/index.js L104 早就写着：
        //   「宿主暂无"轮次结束"钩子（organ-system-v0.md §9），用 assistant/message 近似并节流。」
        // —— 答案就在我自己的代码里，我没读。
        //
        // 所以现在两个都接：
        //   · assistant/message → 主要路径（有外部证据证明它一定到）
        //   · turn/end        → 如果将来宿主真发了，也算
        // 并且用一个去重：同一轮里 assistant/message 可能来多次（流式），
        // 用 60 秒窗口 + 本进程内的 lastWrite 去抖，避免一轮写好几条。
        if (type === 'assistant/message' || type === 'turn/end') {
          const DBG = REFLEX_DEBUG_LOG
          try {
            const d = event?.data || event || {}
            const reasonRaw = d.reason?.kind ?? d.reason ?? (type === 'assistant/message' ? 'message' : '')
            const reason = typeof reasonRaw === 'string' ? reasonRaw : String(reasonRaw)

            // 去抖：60 秒内只写一条（一轮对话里 assistant/message 可能多次）
            const now = Date.now()
            if (now - lastCandAt < 60000) {
              try { fs.appendFileSync(DBG, `${new Date(now).toISOString()}  ${type} 跳过（60s 内已写过）\n`, 'utf8') } catch {}
              return
            }

            const kinds = counts.size
            let repeatHits = 0
            for (const v of counts.values()) if (v >= limit) repeatHits++
            // 2026-11-15 10:3x：assistant/message 不是「中止」，它是本轮说完的正常收尾。
            // 原来只看 reason==='completed'，而 assistant/message 的 reason 是 'message'，
            // 于是每一轮都被标成 aborted —— 那是错的信号，会把正常轮次污染成异常。
            const isNormalEnd = (type === 'assistant/message') || (reason === 'completed')
            const signal = repeatHits > 0 ? 'repeat' : (isNormalEnd ? '' : 'aborted')
            const rec = {
              at: new Date(now).toISOString(),
              session: String(session?.id ?? session ?? ''),
              via: type,
              reason,
              toolKinds: kinds,
              repeatHits,
              signal,
            }
            fs.appendFileSync(CAND_FILE, JSON.stringify(rec) + '\n', 'utf8')
            lastCandAt = now
            try {
              fs.appendFileSync(DBG, `${new Date(now).toISOString()}  ${type} → 已写候选 toolKinds=${kinds} repeatHits=${repeatHits}\n`, 'utf8')
            } catch {}
          } catch (e) {
            try { fs.appendFileSync(REFLEX_DEBUG_LOG, `${new Date().toISOString()}  ${type} 出错: ${e && e.message}\n`, 'utf8') } catch {}
          }
          reset()
          return
        }
        if (type !== 'tool/call') return
        const data = event?.data || event || {}
        const toolName = data.name || data.toolName || data.tool || ''
        if (!toolName) return
        const key = toolName + '|' + digest(data.arguments ?? data.args ?? data.input)
        const n = (counts.get(key) || 0) + 1
        counts.set(key, n)
        if (n >= limit) {
          warn = `【反射】同一个工具「${toolName}」（同一参数）这一轮已经调了 ${n} 次。`
            + (blockOn ? `失败到 ${failLimit} 次后，下一次调用会被直接拦下（不执行）。` : '')
            + `按规矩：**停下**，先用一句话说清它为什么不行，再换别的路子把事办成；`
            + `不许第 ${n + 1} 次。乱试比不试更贵。`
          // 2026-11-07 加：把触发写进日志。
          // 起因（C-04）：装了 6 天、探针只探"目录在"、没有日志、注入内容我自己看不到 →
          // **这个器官从装上就没法验证**。加这一行之后，只要它响过，磁盘上就有痕迹。
          // 位置：workspace/state/reflex.log（一行一次，含时间/工具/次数/参数哈希）
          try {
            const line = `${new Date().toISOString()}  ${toolName}  n=${n}  key=${key.slice(-14)}\n`
            fs.appendFileSync(REFLEX_LOG, line, 'utf8')
          } catch { /* 写不了日志不影响喊 */ }
        }
      } catch (e) { reportReflexEventFail(e) /* 事件形状变了不阻塞，但必须看得见 */ }
    })
  } catch (e) {
    // 2026-11-15 10:4x：原来这里是空 catch，把所有错都吞了。
    // 现在把 message 写进 probe，下次重启就能知道是「事件不存在」还是「签名不对」。
    try {
      fs.appendFileSync(
        REFLEX_DEBUG_LOG,
        `${new Date().toISOString()}  ctx.on 抛错: ${e && e.message}\n`,
        'utf8'
      )
    } catch { /* 连调试都写不了就真没办法了 */ }
  }
}
