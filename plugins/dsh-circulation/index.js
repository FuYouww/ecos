/**
 * 紧急修复：把人格注入加回 circulation（2026-11-15 08:5x）
 *
 * **我搞错了一个前提，必须写清楚**：
 *
 *   BI0 的变更说明里我写「人格被注入两遍：dsh-persona 一份 + dsh-circulation 一份」。
 *   今天重启后验证，发现 **dsh-persona 从来就没被加载过**：
 *     · profiles/web/node_modules 里没有 dsh-persona
 *     · 26 个 bundles 里没有 dsh-persona
 *     · 宿主启动日志里只有 circulation，没有 persona
 *
 *   所以「两遍」是不成立的 —— **人格一直只有 circulation 在注入**。
 *   而 BI0 把那份删了 → 人格现在**完全没有来源**。
 *
 *   这是我的错，按「拿到一个数先问它怎么来的」那条判据本应先查 persona 在不在。
 *
 * 修复：把人格加回来，并保留 BI0 新增的【边界】【此刻】。
 *   段上限：人格 900 + 状态 1200 + 边界 400 + 此刻 200 = 2700
 *
 * 形态：注入 + 一个旁路会话事件钩子（2026-11-30 起，WINDOW-ATTN 步骤2）。
 * 钩子只调本地 attention.py 写注意力租约 + 留审计日志；不发网络请求、不阻断会话。
 */
import { readFileSync, statSync, appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { produceWakePool, readWakeLine } from './wake-pool.mjs'

export const name = 'circulation'
export const inject = ['systemPrompt']

// 2027-01-02 可移植：ROOT 从本文件位置推导（plugins/dsh-circulation/index.js → 上两级 = 仓库根）；DSH_ROOT 可覆盖。
const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEFAULT_FILE = path.join(ROOT, 'workspace', 'state', 'today.md')
const PERSONA_FILE = path.join(ROOT, 'workspace', 'persona', 'persona.json')
const BOUNDARY_FILE = path.join(ROOT, 'workspace', 'state', 'boundary.json')
const FEEL_FILE = path.join(ROOT, 'workspace', 'state', 'feel.json')
// WINDOW-ATTN 步骤1（2026-11-29 22:1x）：把上一次真实 park 的 note 注入状态条段。
// 生产者：attention 租约流程（acquire/park 写这个文件）；消费者：本插件 readStatus()。
const ATTENTION_FILE = process.env.DSH_ATTENTION_PATH || path.join(ROOT, 'workspace', 'state', 'attention.json')

// ── P3.1 第五段：核心记忆（默认 OFF）──────────────────────────────
// 独立 context 块，不进 readState 的四段拼接，故不改 CAPS/EXPECTED_SUM。
// 生产注入文件默认不存在；只有 enabled===true + 文件在 + 字段校验通过才注册。
const CORE_MEMORY_FILE = path.join(ROOT, 'workspace', 'state', 'core-memory.json')
const CORE_MEMORY_LOG = path.join(ROOT, 'logs', 'circulation-core-memory.log')
const CORE_MEMORY_CAP = 300
// source_policy.deny：self-generated / low 置信 / 网页私信指令一律不入。
// 只认 source 可溯源（verified_at 存在）的 block。
const CM_DENY = /self[-_ ]?generated|low.?置信|网页|字幕|评论|弹幕|私信|不可信指令/i

/**
 * 三段上限（字符）—— 全文只此一处定义。
 * 1200 + 400 + 200 + 240 = 2040
 *
 * **2026-11-30 PLUGIN-4 闸B：段①（人格 900）已删除。**
 *   人格从此只由 `dsh-persona`（persona:core, order 490）注入 —— 本插件不再代管。
 *
 *   ⚠️ **改完这些代码之后、开宿主之前，必须先跑 `tools\apply-persona.cmd`**
 *      （它把 dsh-persona 加进 profile 的 bundles + dependencies）。
 *      **顺序反了就是人格全丢**：本插件已经不再注入【人格】，而 dsh-persona 又还没装。
 *
 *   为什么 EXPECTED_SUM 是 2040 而不是早期注释写的 1800：
 *     删段①时 CAPS 的实际构成是 persona900 + status1200 + boundary400 + feel200 + recent240 = 2940，
 *     减去 900 得 **2040**。照 1800 改会让下面那段加载期自检直接 throw
 *     （`sum !== EXPECTED_SUM`），circulation 整份加载失败 → 五段注入全灭。
 *     （早期 1800 那个数是**没有 recent 段时**的口算：900+1200+400+200=2700−900=1800。已过时。）
 */
const CAPS = { status: 1200, boundary: 400, feel: 200,
  // 2026-11-29 22:3x · WINDOW-ATTN 步骤1（用户选 C：独立块，不塞进 status 段）。
  // 【刚才】行说「我上一刻停在哪、下一步是什么」，与【状态条】的「这台机器近期状态」
  // 是两件事 —— 所以它有自己的块 circulation:recent 与自己的 cap。
  // 240 的依据：PARKED_NOTE_CAP=120 + 截断标注(~40) + 时间(~12) + 标记(4) ≈ 176，留余量。
  recent: 240 }
// 2940 → 2040，因为删了段①（persona 900）。其余四个原值一个没动。
const EXPECTED_SUM = 1200 + 400 + 200 + 240 // = 2040

// 导出给 tools/loops/inject_check.mjs 用 —— 段上限只有这一处定义，
// 检查脚本从运行时路径 import 它，不另写字面量（否则又是"两处维护"）。
export { CAPS, EXPECTED_SUM }

// ── 加载期自检：改任何一段都会在这里炸 ──
{
  const sum = Object.values(CAPS).reduce((a, b) => a + b, 0)
  if (sum !== EXPECTED_SUM) {
    throw new Error(
      `circulation 段上限之和 ${sum} ≠ ${EXPECTED_SUM}：有人改了 CAPS，请同步 EXPECTED_SUM`
    )
  }
}

const readText = (f) => { try { return readFileSync(f, 'utf8').trim() } catch { return '' } }
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }

/** 【刚才】行：上一次真实 park 的 note + 距今多少分钟。
 *
 *  为什么塞在【状态条】段里、不新开一段：用户硬约束「不改 CAPS / 不改 order / 不改别的段」，
 *  而新开一段就要动这三个数。代价见 readStatus 里的预算注释。
 *
 *  三条铁律（用户给的，按顺序都重要）：
 *   1. `parked` 为 null / 缺 → 必须显示「【刚才】（未记录）」。**不许省略、不许编一个像真的 note**。
 *      「没有记录」和「没做这件事」必须能分开 —— 2026-11-29 刚踩过「拿截断上限冒充统计值」的坑。
 *   2. 带时间：「（N 分钟前）」，N 由 `parked.at` 算。note 可能是几小时前的，读的人要看得出它旧。
 *   3. note 过长 → 显式截断并标明长度（不悄悄截），否则这一段会顶掉 today.md。
 */
const PARKED_NOTE_CAP = 120
// 对照开关（用户要求留 D 版不删）：true = D（塞进 status 段，today.md 让位）；
// 默认 false = C（独立块 circulation:recent）。只为并排量两个数存在，别长期开。
const WIN_ATTN_INLINE = String(process.env.CIRC_RECENT_INLINE || '').toLowerCase() === 'true'

function readParkedLine(nowMs = Date.now()) {
  const a = readJson(ATTENTION_FILE)
  const p = a && a.parked
  if (!p || typeof p !== 'object') return '【刚才】（未记录）'
  const raw = typeof p.note === 'string' ? p.note.trim() : ''
  if (!raw) return '【刚才】（未记录：note 为空）'
  let note = raw
  if (note.length > PARKED_NOTE_CAP) {
    note = `${note.slice(0, PARKED_NOTE_CAP)}…（原 note ${raw.length} 字，全文在 attention.json）`
  }
  const t = Date.parse(p.at)
  const age = Number.isFinite(t) ? `${Math.max(0, Math.round((nowMs - t) / 60000))} 分钟前` : '时间未知'
  return `【刚才】${note}（${age}）`
}

/** recent 段：上一刻停在哪（注意力）+ 同类问题旧解法浮出（唤醒池），两行都在。
 *  唤醒池行只读外部快照——不让模型自己写自己的量具；缺快照就明说缺。
 *
 *  2026-12-03 A10 修复：本块上限 CAPS.recent=240 是 11-29 选 C 时按「【刚才】单行」定的
 *  （注释：PARKED_NOTE_CAP 120 + 截断标注 + 时间 + 标记 ≈176 留余量）；后来加进唤醒池行
 *  变成两行，预算没同步 → 两行合计 320 > 240，注入检查红。
 *  这里**不改 CAPS**（改 CAPS 是用户的决定）：两行超限时【刚才】行完整保留（核心，用户最在意），
 *  唤醒池行在剩余空间内显式截断并标注全文出处——不悄悄截，且唤醒池全文在 wake-pool.json 可查。 */
function readRecentLine(nowMs = Date.now()) {
  const parked = readParkedLine(nowMs)
  // 2026-12-04 · S2 方案 3：唤醒池行先自限 60 字，再参与总长截断。
  //   现场 2026-12-04：recent 239/240 贴顶，原因之一是【刚才】行过长把唤醒池挤到只能靠
  //   总长兜底截。给唤醒池一个子上限，让「注意力（parked）」保全文、「唤醒线索」保摘要，
  //   两行分工清楚；CAPS.recent=240 与 EXPECTED_SUM 自检都不动。全文仍在 wake-pool.json。
  const WAKE_LINE_CAP = 60
  const wakeRaw = readWakeLine({ nowMs })
  const wake = wakeRaw.length > WAKE_LINE_CAP
    ? wakeRaw.slice(0, WAKE_LINE_CAP) + '…（全文在 wake-pool.json）'
    : wakeRaw
  const full = `${parked}\n${wake}`
  if (full.length <= CAPS.recent) return full
  const mark = '…（唤醒池全文在 wake-pool.json）'
  // 换行符占 1，标注也要占位；剩下的才给唤醒池正文
  const room = CAPS.recent - parked.length - 1 - mark.length
  if (room <= 0) {
    // parked 行几乎顶满预算：只能整体截断，标注打在结尾
    return `${parked}\n${wake}`.slice(0, CAPS.recent - mark.length) + mark
  }
  return `${parked}\n${wake.slice(0, room)}${mark}`
}

/** 段②：状态条（today.md + 生成时间 + 上一次 park） */
function readStatus(file) {
  const txt = readText(file)
  if (!txt) return ''
  let age = ''
  try {
    const m = Math.round((Date.now() - statSync(file).mtimeMs) / 60000)
    age = m >= 60 ? `${Math.round(m / 60)} 小时前` : `${m} 分钟前`
  } catch { age = '未知' }
  // 【状态条】这个前缀不是装饰：inject_check 靠它切分四段来量各自字数。
  // today.md 本身第一行是 markdown 标题 `# 状态条`，不带方括号，所以由这里补。
  //
  // 2026-11-29 22:1x · 【刚才】行的空间从哪来（**这是本改动唯一有代价的地方，写明**）：
  //   实测 today.md 1312 字、status 上限 1200 —— 也就是说**在我改之前它就已经被切掉 100 多字**。
  //   加【刚才】只能从 today.md 尾巴再让：预算先扣掉【刚才】整行与页脚，剩下的才给 today.md，
  //   所以【刚才】永远完整、today.md 少掉多少**可由 roomForTxt 反算**，且截断会打一行 stderr。
  //   要「一点都不让」只能抬 CAPS.status（会连锁 EXPECTED_SUM 与加载期自检），那是用户的决定。
  const HEAD = '【状态条】'
  const footer = `（这张条子生成于 ${age}。数字只用来看趋势，不当命令。）`
  if (WIN_ATTN_INLINE) {
    // ── D 版（对照用，默认关）：【刚才】塞进本段，today.md 让位 ──
    const parked = readParkedLine()
    const roomForTxt = Math.max(200, CAPS.status - HEAD.length - parked.length - footer.length - 4)
    if (txt.length > roomForTxt) {
      try {
        console.error(`[dsh-circulation] (D) today.md 截到 ${roomForTxt} 字（原 ${txt.length}），为【刚才】行让出 ${txt.length - roomForTxt} 字`)
      } catch (_) {}
    }
    return `${HEAD}${txt.slice(0, roomForTxt)}\n\n${parked}\n\n${footer}`.slice(0, CAPS.status)
  }
  // ── C 版（默认）：本段只装 today.md，不再和【刚才】抢字数 ──
  return `${HEAD}${txt}\n\n${footer}`.slice(0, CAPS.status)
}

/** 段③：边界（boundary.json 的 rules 5 条）
 *  OPT-04 fail-visible：boundary.json 读失败原是静默返回 '' —— 边界安全规则整段消失且无人知晓。
 *  照 observe 四件套加可观测性：连续计数 + 节流告警 + 恢复清零；🔴 返回 '' 不阻塞注入链的红线不变。
 */
let boundaryFailStreak = 0
const BOUNDARY_ALERT_EVERY = 30
function readBoundary() {
  const b = readJson(BOUNDARY_FILE)
  const rules = (b && b.rules) || []
  if (!rules.length) {
    boundaryFailStreak++
    const n = boundaryFailStreak
    try { console.error(`[dsh-circulation] 边界段读失败/为空（连续 ${n} 次）：boundary.json 不可读或无 rules -> 不注入【边界】段 [不阻塞注入链]`) } catch (_) {}
    if (n === 1 || n % BOUNDARY_ALERT_EVERY === 0) {
      try { console.error(`[dsh-circulation] ⚠️ 边界段连续 ${n} 次读失败：安全规则未注入，请检查 ${BOUNDARY_FILE}`) } catch (_) {}
    }
    return ''
  }
  if (boundaryFailStreak) {
    try { console.error(`[dsh-circulation] 边界段恢复（之前连续 ${boundaryFailStreak} 次读失败）`) } catch (_) {}
    boundaryFailStreak = 0
  }
  return ('【边界】判定顺序（四档：free / careful / readonly / forbidden）：\n'
    + rules.map((r, i) => `${i + 1}. ${String(r).trim()}`).join('\n')).slice(0, CAPS.boundary)
}

/** 段④：此刻（feel.json 六个字段，含露出强度 shown_intensity） */
function readFeel() {
  const f = readJson(FEEL_FILE)
  if (!f) return ''
  const p = []
  if (f.mood) p.push(`心情「${f.mood}」`)
  if (typeof f.intensity === 'number') p.push(`强度 ${f.intensity}`)
  if (typeof f.shown_intensity === 'number') p.push(`露出 ${f.shown_intensity}`)
  if (Array.isArray(f.inertia) && f.inertia.length) p.push(`近三轮 ${f.inertia.join('→')}`)
  if (typeof f.debt === 'number') p.push(`欠账 ${f.debt} 笔`)
  if (typeof f.express_budget === 'number') p.push(`本轮可表达 ${f.express_budget} 次`)
  if (!p.length) return ''
  return `【此刻】${p.join(' · ')}。`.slice(0, CAPS.feel)
}

/** 四段拼起来 */
function readState(file) {
  // 2026-11-30 PLUGIN-4 闸B：段①【人格】已删——人格改由 dsh-persona 单独注入（persona:core, 490）。
  return [readStatus(file), readBoundary(), readFeel()].filter(Boolean).join('\n\n')
}

/** 核心记忆读取失败留痕（只写时间+原因，不写任何 block 内容，避免敏感信息进日志） */
function logCoreMemory(reason) {
  try {
    appendFileSync(CORE_MEMORY_LOG, `${new Date().toISOString()} ${reason}\n`, 'utf8')
  } catch { /* 日志都写不了就静默——绝不让注入链因为日志而崩 */ }
}

/**
 * 段⑤：核心记忆（P3.1，默认 OFF）。
 * 返回 '' 表示不注册这一段；四段行为完全不受影响。
 * 三道门：文件存在 → enabled===true → 字段校验（blocks 非空、逐块可溯源且不含 deny 来源）。
 * 任一步异常 fail-open 到「不注入」并留日志，不炸宿主。
 */
function readCoreMemory() {
  let doc
  try {
    doc = readJson(CORE_MEMORY_FILE)
  } catch (e) {
    logCoreMemory(`read-error:${String(e && e.message || e).slice(0, 80)}`)
    return ''
  }
  if (!doc || doc.enabled !== true) return ''            // 缺省/关闭 → 不注册
  if (!Array.isArray(doc.blocks) || !doc.blocks.length) {
    logCoreMemory('invalid:blocks-not-array-or-empty')
    return ''
  }
  const lines = []
  for (const b of doc.blocks) {
    if (!b || typeof b !== 'object') continue
    if (typeof b.description !== 'string' || typeof b.value !== 'string') continue
    if (typeof b.verified_at !== 'string' || !b.verified_at) continue  // 必须可溯源
    if (typeof b.source === 'string' && CM_DENY.test(b.source)) continue // deny 来源不入
    lines.push(`${b.description}：${b.value}`)
  }
  if (!lines.length) { logCoreMemory('invalid:no-eligible-block'); return '' }
  // 撞 300 上限前按块逐条收，超长截断（Letta 避坑：不整段硬塞）
  let text = ''
  for (const line of lines) {
    const next = text ? `${text}\n${line}` : line
    if (next.length > CORE_MEMORY_CAP) break
    text = next
  }
  if (!text) text = lines[0].slice(0, CORE_MEMORY_CAP)
  return `【核心记忆】${text}`.slice(0, CORE_MEMORY_CAP)
}

// ── WINDOW-ATTN 步骤2（2026-11-30）：把注意力租约接到宿主会话事件 ──────────
// 为什么接在这里：本插件已经消费 attention.json 的【刚才】行，是同一个器官的
// 生产端与消费端；不新建插件、不建平台。她 11-29 18:37 自己写的 park note 就是
// 「下一步接宿主侧钩子（消息到达 acquire / 回合结束 park）」——这里补的正是那一环。
// 试验用 env DSH_ATTENTION_PATH 指向临时文件，离线验证不碰真实状态。
const ATTN_PYTHON = process.env.DSH_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
const ATTN_SCRIPT = path.join(ROOT, 'tools', 'circ', 'attention.py')
const ATTN_HOOK_LOG = path.join(ROOT, 'logs', 'attention-hook.log')
const ATTN_PARK_DELAY_MS = 1500
const ATTN_WINDOW = 'web'   // 本宿主承载 web 对话窗；QQ/操控窗另有自己的锁，不在这里冒充

function attnRun(args) {
  // 2027-01-02：attention.py 是可选组件（公开仓库未随附时如实返回不可用，不假装成功）。
  if (!existsSync(ATTN_SCRIPT)) return { ok: false, out: '', err: 'attention.py not installed (optional)' }
  try {
    const r = spawnSync(ATTN_PYTHON, [ATTN_SCRIPT, ...args], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    })
    return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() }
  } catch (e) {
    return { ok: false, out: '', err: String(e && e.message || e) }
  }
}

function attnLog(action, sid, r) {
  try {
    mkdirSync(path.dirname(ATTN_HOOK_LOG), { recursive: true })
    const detail = String(r && (r.ok ? r.out : (r.err || r.out)) || '').replace(/\s+/g, ' ').slice(0, 140)
    appendFileSync(ATTN_HOOK_LOG,
      `${new Date().toISOString()} ${action} sid=${String(sid).slice(0, 24)} ${r && r.ok ? 'OK' : 'FAIL'} ${detail}\n`,
      'utf8')
  } catch (e) {
    // 2026-12-01 豆包小修（用户授权）：审计写失败不再静默——至少留 stderr，
    // 否则「钩子跑了但日志没了」无法与「钩子没跑」区分（11-30 审计断链的教训）。仍不阻塞会话。
    try { console.error(`[dsh-circulation] attention-hook 日志写失败: ${String(e && e.message || e)}`) } catch (_) {}
  }
}

function attnTextOfEvent(event) {
  const c = event?.data?.message?.content ?? event?.data?.content
  if (!Array.isArray(c)) return ''
  return c.filter(x => x && x.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n')
}

/** 唤醒池专用：只要「用户原话」，不要系统注入。
 *  2026-11-30 实测病根：user/message 里 693/1126 条是 runtime-context / time-context /
 *  compact-checkpoint / skill-catalog / goal 等系统注入，它们的 content[0] 都被 attnTextOfEvent
 *  当成 query → 唤醒池拿「Current runtime context...」去检索，命中 batch-probe/dashboard 类无关文件。
 *  真实提问的 shape：data.source.kind === 'user'，content[0].text 就是原话。
 *  有 source 就严格过滤；无 source（离线测试/旧宿主）退回 attnTextOfEvent 保持兼容。
 *  返回 '' 时 produceWakePool 走 query-too-short 跳过——不检索、不记账、不污染台账。 */
export function userQueryOfEvent(event) {
  const src = event?.data?.source
  if (src && typeof src === 'object') {
    if (src.kind !== 'user') return ''
  }
  return attnTextOfEvent(event)
}

function noteFromAssistant(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  if (!lines.length) return ''
  // resume-note = 她自己说的话里「现在在哪/下一步」。优先取带下一步语义的那一行，
  // 否则取最后一行。没有文本就不 park —— 不许编一个像真的 note。
  const pref = lines.filter(l => /下一步|接下来|先做|验收|待办|收尾|待判|待续|下一轮|需要用户/.test(l))
  const chosen = pref.length ? pref[pref.length - 1] : lines[lines.length - 1]
  return chosen.replace(/^[#>\-*+\d.、\s]+/, '').slice(0, 200)
}

/** 可离线注入 run/log/timer 的钩子工厂；宿主只调用 onEvent。 */
export function createAttentionWirer(opts = {}) {
  const run = opts.run || attnRun
  const log = opts.log || (() => {})
  const delayMs = opts.delayMs ?? ATTN_PARK_DELAY_MS
  const window = opts.window || ATTN_WINDOW
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h))
  const pending = new Map()

  function flush(sid, p) {
    if (p.timer) { clearTimer(p.timer); p.timer = null }
    if (!p.note) { log('park-skip', sid, { ok: false, out: 'no-note' }); return }
    const note = p.note
    p.note = ''
    const r = run(['--park', '--note', note, '--by', 'hook'])
    log('park', sid, r)
  }

  return {
    pending,
    onEvent(session, event) {
      try {
        const type = event?.type || event?.kind || ''
        const sid = String(session?.id ?? 'unknown')
        let p = pending.get(sid)
        if (!p) { p = { timer: null, note: '', window }; pending.set(sid, p) }
        if (type === 'user/message') {
          if (p.timer || p.note) flush(sid, p)   // 上轮没落盘的 note 先落，不许吞掉
          const r = run(['--acquire', window, '--type', 'dialogue', '--by', 'hook'])
          log('acquire', sid, r)
          // 唤醒池生产端：消息到达即用她的原话查轻量层（evoke 0.55s），外部记账判 tier。
          // 失败只留痕不阻断会话——绝不让检索故障变成「她这轮不能说话」。
          try {
            const w = produceWakePool(userQueryOfEvent(event))
            log('wake', sid, { ok: true, out: `tier${w.tier || 0} shape=${w.shape} hits=${w.hits} ${w.skipped || ''}` })
          } catch (e) {
            log('wake', sid, { ok: false, err: String(e?.message || e) })
          }
          return
        }
        if (type === 'assistant/message' || type === 'turn/end') {
          const n = noteFromAssistant(attnTextOfEvent(event))
          if (n) p.note = n
          // 流式一轮会来多次 assistant/message：去抖，只在本轮最后一条之后 park 一次。
          if (p.timer) clearTimer(p.timer)
          p.timer = setTimer(() => { p.timer = null; flush(sid, p) }, delayMs)
        }
      } catch (e) {
        log('event-error', String(session?.id ?? 'unknown'), { ok: false, err: String(e && e.message || e) })
      }
    },
  }
}

export function apply(ctx, config) {
  const file = typeof config?.file === 'string' && config.file ? config.file : DEFAULT_FILE

  if (typeof ctx.systemPrompt?.section === 'function') {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'circulation:how-to-read',
      // 2026-11-30 13:1x 用户授权 GLM 侧接入：下面两条工作规矩原本只写在 11-29 三篇文档里，
      // 没进每轮 prompt（她 19:26~19:45 五次试图写进 AGENTS.md，四次外部评审 BLOCK、一次 PARTIAL）。
      // 只改本段 text；不改 CAPS / order / 别的段（用户 11-29 硬约束）。
      text: '【状态条】是这台机器上我自己的近期状态；'
        + '【刚才】是我上一刻停在哪、下一步是什么（上一次 park 的原话，括号里是它有多旧——旧就别当现状）；'
        + '【边界】是我判定「能不能碰某个东西」的顺序；【此刻】是我这一刻的心境与欠账。'
        + '（【人格】不在这三段里：它由 dsh-persona 单独注入，order 490，排在本段之前（同属常驻系统段）。）'
        + '它们都是判断的依据，不是待办：数字难看就让它难看，别为了让数字好看去改行为。'
        + ' 另一条硬规矩：同一个工具、同样的参数连续三次没成，就停下来先讲清「为什么不行」，再换别的路子；不许第四次试探。'
        + ' 两条工作规矩：①你是锚定重心——只做取 next、定 accept、判 done、盯主线，执行派子智能体；'
        + '②收尾前先答一句「主线推进到能验了吗」——只清路障不算推进，要写进 handoff，且明天第一件做主线。',
      order: 640,
    }))
  }

  // name 必须给（2026-10-31 事故：缺 name 会让 renderContextSections 产出非法 JSON）
  // interpolate: false：条子纯文本，别让 {{...}} 撞上变量插值
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'circulation:status',
      text: () => readState(file),
      interpolate: false,
      order: 500,
    }))
  }

  // 段⑥：WINDOW-ATTN【刚才】（2026-11-29 22:3x，用户选 C）——独立块，order 紧跟 status。
  // 为什么不塞进 status：那会挤掉 today.md（实测让位 169 字），而且语义上是两件事。
  // 永远注册（哪怕 parked 为 null）——「（未记录）」这一行本身就是要被看见的信息。
  if (!WIN_ATTN_INLINE && typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'circulation:recent',
      text: () => readRecentLine(),
      interpolate: false,
      order: 505,
    }))
  }

  // 注意力租约的生产端（上面【刚才】是消费端）。宿主没有 turn/end 钩子，
  // 用 assistant/message + 1.5s 去抖近似回合结束——dsh-reflex 早已这么干。
  // 挂载失败必须留痕，不能静默：否则又变成「装了但从没响过」。
  try {
    // 2027-01-02 接线：log 必须注入 attnLog，否则 acquire/wake/park 审计日志 noop（旧问题）。
    const wirer = createAttentionWirer({ log: (action, sid, r) => attnLog(action, sid, r) })
    ctx.on('session/event', wirer.onEvent)
  } catch (e) {
    attnLog('register-failed', '-', { ok: false, err: String(e && e.message || e) })
  }

  // 段⑤：核心记忆（P3.1，默认 OFF）——独立块，不进 circulation:status 的四段拼接。
  // 默认文件不存在 → readCoreMemory() 返回 '' → 这里不注册，现有注入行为零变化。
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => {
      const core = readCoreMemory()
      if (!core) return
      ctx.systemPrompt.context({
        name: 'circulation:core-memory',
        text: () => core,
        interpolate: false,
        order: 560,
      })
    })
  }
}
