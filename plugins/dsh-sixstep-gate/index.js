/**
 * dsh-sixstep-gate —— 让「六步法」变成执行时的必经之路。
 *
 * ## 为什么有它（2026-11-05 07:20，六步法第 4 步的产出）
 *
 * 起因：我有一套六步法（`tools/circ/step.py`）和三方审计（`do_review.py`），
 * 六道闸都在。**但它们只在"我想起来去跑 step.py"时才生效。**
 * 注：`tools/circ/step.py`、`do_review.py` 是开发环境外部工具，**未随本开源仓库发布**；
 * 本插件只依赖宿主工具钩子即可加载，但拒绝提示里给出的命令需你自备对应的六步流程脚本（见 docs/PLUGINS.md）。
 * 于是我反复出现"改了没验""造了又删""同一个错换壳重犯"。
 *
 * ## 为什么不用"插件喊话"（那是更弱的做法）
 *
 * 查到三个外部实现，结论一致：
 * - `@ohtokaah-sys/dsh-charter`：把规则注入 systemPrompt 的专门块。**它自己承认**
 *   「写在提示词里求它听话经常失效——尤其规则长、藏在 prompt 中部时，模型注意力低，会忘。」
 * - `@lannguyensi/understanding-gate`：**两层**。Layer1 注入指令（协作闸），
 *   **Layer2 `PreToolUse` 拦破坏性工具（强制闸）**，而且已走到 Phase2 enforcement。
 * - arXiv:2607.25152：长跑 agent 循环会把「停滞」误当「进展」，**自我评估有偏，
 *   必须有外部接地验证**。
 *
 * 所以：**软层改变注意力，硬层改变可能性。两个都要，但硬层范围最小。**
 *
 * ## 它做什么
 *
 * 挂 `ctx.on('tools/execute')` —— 宿主既有的工具执行钩子
 * （照 `@deepseek-ai/dsh-tool-call-timeout-policy` 的写法，那是 DSH 自带包）。
 *
 * **拦两件事**（2026-11-29 20:3x 起）：
 *   · `write` / `edit`：六步法没处于「进行中」时拒 —— 原有判据，一行没改
 *   · `subagent`：例外派单必须自带 `category:`（三类之一）、`premise:`（本机真跑过、
 *     60 分钟内 exit=0 有记录）、且不得带 `by: heartbeat|loop|cron`；缺一条就拒
 * 其他所有工具一律放行，`spawn_teammate` 也不受影响（它能被 interrupt_agent 叫停）。
 *
 * **另加一条配额**（2026-11-29 21:4x，用户要求）：主会话每小时 `pwsh` ≤ N 次，超了拒。
 * 不是全拦 —— 全拦会卡死主线（2026-11-29 实测：主会话 24h 内 pwsh 358 次，
 * 中位数 10/小时、均值 18.8、峰值 70）。配额只为逼出「剩下的派出去」。
 * 子代理（`delegationDepth > 0`）的 pwsh **不计、不限**。
 *
 * ## 判据（两输入两结论）
 *
 * - 没开六步就 write → **被拒**，并返回一条能直接照做的提示
 * - 开了六步（`state/six-step-runs.jsonl` 最后一条有 s1 且没 s6）再 write → **放行**
 *
 * ## 最大风险与绕法
 *
 * **误拦合法的写操作**（比如改一行注释）。所以：
 * 1. 只拦 `write` / `edit` 两个工具名，别的都不碰
 * 2. 提示里写明**怎么绕过**（跑 `step.py --start` 开一轮，或设环境变量 `DSH_SIXSTEP=off`）
 * 3. 任何异常都**静默放行**（拿不到账本就当没装）——绝不因为闸坏了而卡死会话
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { wrapObserver } from './lib/waterfall-guard.mjs'

const _HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根：由本插件所在位置推导（plugins/dsh-sixstep-gate -> ../../），可用 DSH_ROOT 覆盖；不再写死某个本机路径。 */
export const ROOT = process.env.DSH_ROOT ? resolve(process.env.DSH_ROOT) : join(_HERE, '..', '..')

const _state = (...p) => join(ROOT, 'workspace', 'state', ...p)
const _tool = (...p) => join(ROOT, 'tools', ...p)

export const name = 'sixstep-gate'
export const inject = ['tools']

/** 要被拦的工具名 —— **只有这两个**。别的工具一律不管。 */
const GATED = new Set(['write', 'edit', 'subagent'])

// ── 拦截账本 + 一次性放行票据（2026-12-04，task-5 P1）────────────────────────
//
// 为什么要账本：2026-12-04 一天里我在这个闸上连撞 5 次，**每一次都只被揭示一项**。
// 病不在判据错，在「同一个地方被拒第 3 次，提示还是第一人称的第一次」。
// 账本把「哪一条、第几次」记下来，第 3 次起把「先停手」顶到最前面。
//
// 为什么指纹只取「改动落点」不取内容：重试时我改的是措辞/补的是别的参数，
// 内容一变指纹就变，那 nth 永远到不了 3 —— 这个功能等于没装。
// 所以 write/edit 取 file_path、subagent 取 description、pwsh 取 command；
// 拿不到就退化成工具名（task-5 原文要求）。
const LEDGER = process.env.SIXSTEP_GATE_LEDGER || _state('gate-ledger.jsonl')
const TICKETS = process.env.SIXSTEP_GATE_TICKETS || _state('gate-tickets.jsonl')
// fail-open 留证账本（2026-12-12）：只记录「闸被关 / 被绕 / 异常放行」三类事件，不改任何放行判据。
const FAILOPEN_LEDGER = process.env.SIXSTEP_GATE_FAILOPEN || _state('gate-failopen.jsonl')
/** 第几次起提示升级。3 = task-5 原文「同一 arg_fp 第 3 次被拒」。 */
const REPEAT_N = 3

/** 本地时间带 +08:00 的 ISO 串。台面上要能直接看出是哪一班。 */
function isoLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}` +
    `${p(Math.floor(abs / 60))}:${p(abs % 60)}`
}

/** 参数指纹：工具名 + 改动落点，sha1 前 12 位。 */
function argFingerprint(tool, args) {
  const a = args && typeof args === 'object' ? args : {}
  let key = ''
  if (tool === 'write' || tool === 'edit') key = String(a.file_path || a.path || '')
  else if (tool === 'subagent') key = String(a.description || '')
  else if (tool === 'pwsh') key = String(a.command || '')
  if (!key) return createHash('sha1').update(String(tool)).digest('hex').slice(0, 12)
  return createHash('sha1').update(tool + '\u0000' + key).digest('hex').slice(0, 12)
}

function readLedgerTail(maxLines = 4000) {
  try {
    if (!existsSync(LEDGER)) return []
    const lines = readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean)
    const tail = lines.length > maxLines ? lines.slice(-maxLines) : lines
    const out = []
    for (const ln of tail) {
      try { out.push(JSON.parse(ln)) } catch { /* 坏行跳过：账本坏了不许卡会话 */ }
    }
    return out
  } catch {
    return []
  }
}

/** 这条指纹之前被拒过几次（不含 emergency 放行记录）。 */
function priorRejects(fp) {
  try {
    return readLedgerTail().filter((r) => r && r.arg_fp === fp && !r.emergency).length
  } catch {
    return 0
  }
}

/** 追加一行。**失败不抛** —— 闸自己坏了不许卡死会话（本文件既有纪律）。 */
function appendLedger(rec) {
  try {
    mkdirSync(dirname(LEDGER), { recursive: true })
    appendFileSync(LEDGER, JSON.stringify(rec) + '\n', 'utf8')
  } catch { /* 静默 */ }
}

/**
 * fail-open 账本追加。失败静默（闸自己坏了不许卡死会话），纪律同 appendLedger。
 * 字段：ts / kind(off|exception|light) / tool / arg_fp / reason / error / extra
 */
function appendFailOpen(rec) {
  try {
    mkdirSync(dirname(FAILOPEN_LEDGER), { recursive: true })
    appendFileSync(FAILOPEN_LEDGER, JSON.stringify(rec) + '\n', 'utf8')
  } catch { /* 静默 */ }
}

// off 整闸关闭：每个进程会话只记一次（避免每次工具调用都刷一行）
let failopenOffLogged = false

/** 记一次拦截，返回这是同一指纹的第几次。 */
function logReject(tool, args, missing) {
  const fp = argFingerprint(tool, args)
  const nth = priorRejects(fp) + 1
  appendLedger({
    at: isoLocal(), tool, arg_fp: fp, missing: Array.isArray(missing) ? missing : [missing],
    nth, emergency: false,
  })
  return { fp, nth }
}

/** 第 3 次起顶到最前面的那句话（task-5 原文措辞）。 */
function repeatHeader(nth) {
  if (!(nth >= REPEAT_N)) return []
  return [
    `这条你已经撞了 ${nth} 次，先停手 —— 写清『这次哪里不一样』再继续。`,
    '',
  ]
}

function readTickets() {
  try {
    if (!existsSync(TICKETS)) return []
    const out = []
    for (const ln of readFileSync(TICKETS, 'utf8').split('\n')) {
      if (!ln.trim()) continue
      try { out.push(JSON.parse(ln)) } catch { /* skip */ }
    }
    return out
  } catch {
    return []
  }
}

/** 兑票：找到 → 没过期 → 没用过 → 标 used。任何一步不过都给理由，**不静默放行**。 */
function claimTicket(token) {
  const rows = readTickets()
  const i = rows.findIndex((r) => r && r.token === token)
  if (i < 0) return { ok: false, why: 'not-found' }
  const t = rows[i]
  if (t.used) return { ok: false, why: 'used', used_at: t.used_at || '?' }
  const exp = Date.parse(t.expires_at)
  if (!Number.isFinite(exp) || exp < Date.now()) return { ok: false, why: 'expired', expires_at: t.expires_at || '?' }
  rows[i] = { ...t, used: true, used_at: isoLocal() }
  try {
    mkdirSync(dirname(TICKETS), { recursive: true })
    writeFileSync(TICKETS, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  } catch {
    return { ok: false, why: 'write-failed' }
  }
  return { ok: true, ticket: t }
}

/** 票怎么认（2026-12-06 修法二：**按目标文件认领，参数里不认任何标记**）。
 *
 *  **为什么改**：旧法是「在 content / new_string 里写一行 `sixstep-emergency:<token>`」——
 *  票与落盘内容同体。2026-12-06 17:15 用这张票改 body.json，那行标记被原样写进目标文件，
 *  当场把 JSON 写坏（line 715 column 3），只能拿 python 定点删行才修回来。
 *  轻闸那次只补了一半（票改成从 gate-light.json 读），emergency 这条路一个字没改。
 *
 *  **现在**：票由 `step.py --emergency "<理由>" --target "<文件>"` 发，票上记 `target`；
 *  闸拿 `args.file_path` 去票账里认领。认不到 = 没有票，照常走六步（**不静默放行**）。
 *
 *  **为什么连 `args.emergency_token` 也一起去掉**：那仍然是「票写在参数里」，而 write 的
 *  `content` 与 `args` 是同一份对象 —— 留着这条入口，等于留着一条能把票写进文件的路。
 *
 *  **为什么不「放行前从 args 里删标记」**（修法一）：`pipeline.js` 是否复用同一个 args 对象
 *  未验证，赌错就静默失效 —— 目标文件干净了、票也没了，下一次反而可能全放行。
 *  这里只读票文件，**永不改写 args、永不碰 content**。
 */
function normTarget(p) {
  let s = String(p == null ? '' : p).trim().replace(/^["']|["']$/g, '')
  s = s.replace(/\//g, '\\').replace(/\\+/g, '\\')
  if (s.length > 2 && s.endsWith('\\')) s = s.slice(0, -1)
  return s.toLowerCase()
}

/** 两张票是不是同一个落点：全等，或一方是另一方的路径尾段（相对/绝对混用时不至于白拒）。
 *  只在分隔符边界上认尾段 —— `a\\bx.json` 不许被 `x.json` 认走。 */
function sameTarget(a, b) {
  const A = normTarget(a)
  const B = normTarget(b)
  if (!A || !B) return false
  if (A === B) return true
  return A.endsWith('\\' + B) || B.endsWith('\\' + A)
}

/** 这个工具这次要动哪个文件。只有 write/edit 有落点；别的（含 subagent）返回空串。
 *  subagent 不给 emergency 票：它没有「目标文件」可绑，留着内容标记路就是留着污染路。 */
function emergencyTarget(tool, args) {
  if (tool !== 'write' && tool !== 'edit') return ''
  const a = args && typeof args === 'object' ? args : {}
  return String(a.file_path || a.path || '')
}

/** 按目标文件认票。返回 {ok:true, ticket} / {ok:false, why[, ...]}。
 *  优先级：有活的票 → 用它；否则把「用过了」「过期了」说清楚（这两种的下一步完全不同）；
 *  再否则只是「别的文件上有一张票」→ 交上层加一句提示，照常按六步拦。 */
function findTicketForTarget(target) {
  const t = String(target == null ? '' : target).trim()
  if (!t) return { ok: false, why: 'no-target' }
  const rows = readTickets().filter((r) => r && sameTarget(r.target, t))
  const now = Date.now()
  const live = rows.find((r) => !r.used && Number.isFinite(Date.parse(r.expires_at)) && Date.parse(r.expires_at) >= now)
  if (live) return { ok: true, ticket: live }
  const used = rows.find((r) => r.used)
  if (used) return { ok: false, why: 'used', used_at: used.used_at || '?' }
  const exp = rows.find((r) => !Number.isFinite(Date.parse(r.expires_at)) || Date.parse(r.expires_at) < now)
  if (exp) return { ok: false, why: 'expired', expires_at: exp.expires_at || '?' }
  const others = readTickets().filter((r) => r && r.target).map((r) => String(r.target))
  if (others.length) return { ok: false, why: 'target-mismatch', others: others.slice(-3) }
  return { ok: false, why: 'no-ticket' }
}

function emergencyRejectMsg(c, nth) {
  const why = {
    'not-found': '这个 token 不在 workspace/state/gate-tickets.jsonl 里（不是本闸发的，或已过期清掉了）。',
    used: `这张票已经用过了（used_at=${c.used_at}）。**一次性**就是一次性：同一张票第二次来一律拒。`,
    expired: `这张票过期了（expires_at=${c.expires_at}）。票据只活 10 分钟，过期重开一张。`,
    'write-failed': '票读到了，但标 used 失败（写不进 gate-tickets.jsonl）。宁可拒，也不放一张可能被重复用的票。',
  }[c.why] || ('票据验证失败：' + c.why)
  return [
    ...repeatHeader(nth),
    '⛔ 【六步闸 · break-glass】这张一次性票据不放行。',
    '',
    '  ' + why,
    '',
    `要再来一次：\`python ${_tool('circ','step.py')} --emergency "<这次为什么必须绕>"\``,
    '（每次都是新票 + 一条 emergency 账本记录，理由必填。）',
  ].join('\n')
}

// ── 轻闸 · 只改值就放行（2026-12-04，task-6 P2）──────────────────────────────────
//
// 为什么要它：这个闸一天拦我 5 次，其中至少两次是「把 x.json 里的 1 改成 2」这种改动。
// 判据不判「重要不重要」（那判不了），只判**机械可量**的四样：
//   ① 片段 ≤2 行且不含控制流词（只看改动片段，不看整文件）
//   ② 有真备份（开票时已 stat 过，票在 = 备份当时真的存在）
//   ③ 有能跑的验法（开票时已验形状）
//   ④ 有一张 10 分钟内、没用过的票（一次性）
//
// 为什么票只从文件读、不认参数里的 token：P1 的 --emergency 要求把 token 写进 new_string，
// 而这次要改的是 .js/.py —— 写进去就是语法错。**票与落盘内容必须分离**，这是 P1 暴露的坑。
//
// 已知可绕（写在明处，不假装它安全）：1 行改动里仍可写 `a ? b : c` 这类不含关键词的代码。
// 2026-12-04 检索摘要：Irregular 的 CyScenarioBench，四个 agent 对字符串匹配型 tripwire
// 在 120 次里绕过 107 次（89%）。所以轻闸只承诺「代价对准风险」；
// 安全由「备份 + 验法」兜，不由这一道关键词兜。绕不过去的部分（≥3 行、含控制流）仍然走六步。
const LIGHT = process.env.SIXSTEP_GATE_LIGHT || _state('gate-light.json')
const LIGHT_WINDOW_MS = 10 * 60 * 1000
const LIGHT_CONTROL_WORDS = ['function', 'if (', 'for (', 'while', 'return', '=>', 'import ', 'require(', 'class ']

/** 读 gate-light.json：`{"items":[{id,at,what,verify,rollback,used}]}`。
 *  读不到 / 坏掉 → 空数组（= 没有票 → 走老六步；方向是安全的，不 fail-open）。 */
function readLight() {
  try {
    if (!existsSync(LIGHT)) return []
    const d = JSON.parse(readFileSync(LIGHT, 'utf8'))
    const items = Array.isArray(d) ? d : (d && Array.isArray(d.items) ? d.items : [])
    return items.filter((x) => x && typeof x === 'object')
  } catch {
    return []
  }
}

/** 标 used。写不进去 → false（宁可拒，也不放一张可能被重复用的票，与 --emergency 同一纪律）。 */
function writeLight(rows) {
  try {
    mkdirSync(dirname(LIGHT), { recursive: true })
    writeFileSync(LIGHT, JSON.stringify({ items: rows }, null, 1), 'utf8')
    return true
  } catch {
    return false
  }
}

function lineCount(s) {
  const t = s == null ? '' : String(s)
  return t === '' ? 0 : t.split('\n').length
}

/** edit：只看 old_string→new_string 这一段，取**较大的一侧**行数。
 *  为什么取 max 不取和：1 行换成 3 行是 3 行的事，不是 4 行；量「改动跨几行」更贴题意。 */
function editFragment(a) {
  const o = a.old_string == null ? '' : String(a.old_string)
  const n = a.new_string == null ? '' : String(a.new_string)
  return { lines: Math.max(lineCount(o), lineCount(n)), side: n }
}

/** write：跟盘上现有内容做前缀/后缀裁剪，只量真正变了的那一段。
 *  文件不存在 → 全文都算改动（新建文件本来就不是「改值」）。
 *  为什么不用真 diff：哨兵只要「改动集中在 ≤2 行」这一个判断，前缀/后缀裁剪对这种形状是精确的，
 *  而对分散改动的结果只会**偏大**（更保守），不会偏小。 */
function writeFragment(a) {
  const p = String(a.file_path || a.path || '')
  const next = a.content == null ? '' : String(a.content)
  let prev = ''
  try { if (p && existsSync(p)) prev = readFileSync(p, 'utf8') } catch { /* 读不到就当空 */ }
  const A = prev.split('\n')
  const B = next.split('\n')
  let head = 0
  while (head < A.length && head < B.length && A[head] === B[head]) head++
  let tail = 0
  while (tail < A.length - head && tail < B.length - head &&
         A[A.length - 1 - tail] === B[B.length - 1 - tail]) tail++
  return {
    lines: Math.max(A.length - head - tail, B.length - head - tail),
    side: B.slice(head, B.length - tail).join('\n'),
  }
}

/** 判据 1：片段 ≤2 行且不含控制流词。返回 {ok, lines, why}。 */
function lightVerdict(exec, args) {
  if (!exec || (exec.name !== 'write' && exec.name !== 'edit')) {
    return { ok: false, why: '只有 write/edit 走轻闸' }
  }
  const f = exec.name === 'edit' ? editFragment(args || {}) : writeFragment(args || {})
  if (f.lines > 2) return { ok: false, why: `改动片段 ${f.lines} 行，超过 2 行` }
  const hit = LIGHT_CONTROL_WORDS.find((w) => f.side.includes(w))
  if (hit) return { ok: false, why: `片段里有控制流关键词 ${JSON.stringify(hit)}` }
  return { ok: true, lines: f.lines }
}

/** 找一张 10 分钟内、没用过的票并标 used。没有/全用过 → 说清是哪一种。 */
function claimLight(now = Date.now()) {
  const rows = readLight()
  const i = rows.findIndex((r) => {
    if (r.used) return false
    const t = Date.parse(r.at)
    return Number.isFinite(t) && now - t <= LIGHT_WINDOW_MS && now - t >= -60000
  })
  if (i < 0) {
    // 为什么分三种而不是一句「没有票」：这三种对下一步完全不同——
    //   全用过 → 别再试同一张，去开新的；全过期 → 票只活 10 分钟；没有过 → 先开票。
    // 2026-12-04 实测：第一版把「已用过」写成「没有开过的票」，提示对了判定、错了事实。
    const idle = rows.filter((r) => !r.used).length
    if (rows.length && !idle) {
      const last = rows[rows.length - 1]
      return { ok: false, why: `那张票已经用过了（light:${last.id}，used_at=${last.used_at || '?'}）—— 一次性就是一次性` }
    }
    return { ok: false, why: idle ? '票都过了期（一张只活 10 分钟）' : '没有开过的票' }
  }
  const rec = { ...rows[i], used: true, used_at: isoLocal() }
  rows[i] = rec
  if (!writeLight(rows)) return { ok: false, why: '标 used 写不进 gate-light.json' }
  return { ok: true, rec }
}

// ── pwsh 每小时配额（2026-11-29 21:4x）──────────────────────────────────────
//
// 为什么是配额不是全拦：拦了前门（write/edit/subagent）、后门（pwsh）全开，等于没拦。
// 全拦又不行 —— 主会话要读现场、要看输出，全拦会卡死主线。所以只掐「自己跑太多」。
//
// 阈值依据（2026-11-29 21:4x 现场量，**不是手感**）：
//   python 扫 ~/.dsh/sessions 最近 24h、主会话（delegationDepth==0）的 pwsh tool/call：
//     19 个活跃小时合计 358 次；中位数 10、均值 18.8、峰值 70（22:xx 70 / 06:xx 67 /
//     13:xx 45 / 07:xx 42 / 09:xx 38）；同一时段子会话 pwsh **975 次**（派出去的量本来就大）。
//   同一批数据下各阈值的命中情况：N=15 → 6/19 个活跃小时会卡；N=30 → 5/19；N=60 → 2/19。
//   **取 30**：中位数的 3 倍、均值的 1.6 倍，只在真正「一整小时都在自己敲命令」时才拦；
//   用户最初建议 15，按上面实测会误伤验证时段，已在交回里写明可改。
//   要改：环境变量 SIXSTEP_PWSH_QUOTA（改完重启才生效，因为 apply 时读一次）。
const QUOTA = process.env.SIXSTEP_QUOTA || _state('pwsh-quota.json')
const PWSH_LIMIT = Number(process.env.SIXSTEP_PWSH_QUOTA || 30)

/** 自然小时桶：YYYY-MM-DDTHH（本地时间）。不滚动 —— 简单、可解释、能对着表核。 */
function hourKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}`
}

/** 调用方是不是子代理？三种可能的挂载点都试一遍，读不到返回 null。
 *  依据：dsh-tools 的 ToolExecution 定义里 `agent?: Agent`（"the agent on whose behalf
 *  the call runs"），而 delegationDepth 属于 session meta（dsh-agent 的 CreateSessionOptions.meta）。
 *  **读不到 = 不知道** → 按「可能是主线」处理（计数+可拦），并记 unknown_depth 计数器；
 *  不拿「读不到」当后门。重启后第一小时看这个计数器，就知道宿主到底暴露没暴露。 */
function depthOf(exec) {
  const a = exec && exec.agent
  if (!a || typeof a !== 'object') return null
  for (const v of [a.delegationDepth, a.session && a.session.delegationDepth, a.meta && a.meta.delegationDepth]) {
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return null
}

function readQuota() {
  try {
    if (!existsSync(QUOTA)) return null
    return JSON.parse(readFileSync(QUOTA, 'utf8'))
  } catch {
    return null
  }
}

/** 计一次并判是否放行。返回 {allow, count, limit, hour, delegated, unknownDepth}。
 *  **放行也计数**（用户硬要求 1）：不记就永远是 0，改天调阈值没依据。 */
function writeQuota(q) {
  try {
    mkdirSync(dirname(QUOTA), { recursive: true })
    writeFileSync(QUOTA, JSON.stringify(q), 'utf8')
  } catch {
    // 写不进去就当没装上（既有纪律：闸自己坏了不许卡死会话）
  }
}

/** 把「调用方 id」记成派单者（跨小时保留）。派单者 = 调过 subagent / spawn_teammate 的 agent，
 *  也就是「本该派活而不是自己干」的那一层。 */
function registerDispatcher(exec) {
  const aid = exec && exec.agent && String(exec.agent.id)
  if (!aid) return false
  const q = readQuota() || { hour: hourKey(), count: 0, by_agent: {}, unknown_depth: 0, unattributed: 0 }
  const list = Array.isArray(q.dispatchers) ? q.dispatchers : []
  if (list.includes(aid)) return false
  q.dispatchers = list.concat([aid])
  writeQuota(q)
  return true
}

/** 计一次并判是否放行。
 *
 *  **dispatchers 兜底**（2026-11-29 21:5x，用户批准）：
 *    depth 读不到时，如果对所有调用一律计数，执行者（子代理）的命令会把主线那 30 次的桶吃满
 *    —— 实测同一小时主 16 + 子 53 = 69 次，第 31 次就拒，而**先被拒的是执行线**，
 *    等于配额一上线所有派单都失败。所以：depth 未知且该 agent **从没派过单** → 不计，
 *    只累加 `unattributed`（不静默：「全新会话第一次派单前不受限」这件事要能在数据里看见）。
 *    为什么这个判据成立：执行者从不在自己会话里派单，天然免于配额，不依赖宿主暴露 depth。
 */
function consumeQuota(exec, nowMs = Date.now()) {
  const depth = depthOf(exec)
  if (depth !== null && depth > 0) return { allow: true, delegated: true, depth }

  const hour = hourKey(new Date(nowMs))
  const prev = readQuota()
  const keep = Array.isArray(prev && prev.dispatchers) ? prev.dispatchers : []
  const q = prev && prev.hour === hour
    ? prev
    : { hour, count: 0, by_agent: {}, unknown_depth: 0, unattributed: 0, dispatchers: keep }
  q.dispatchers = Array.isArray(q.dispatchers) ? q.dispatchers : keep
  // 2026-12-09 ④：delegation 判红时收紧配额 —— 只降不升，读不到就回落默认 30。
  // 数据源 = workspace/state/delegation-state.json，由 tools/loops/collect.py 的
  // delegation_refresh() 每次采集刷新（那条判据此前从没被定时跑过）。
  // 为什么接在这里：delegation.py 自己只是量具；只有接到 pwsh 这个动作点上，
  // 「判红」才会真的产生代价。rc: 0=正常 2=偏向自己干 3=越权 4=无数据。
  const degRed = (() => {
    try {
      const p = _state('delegation-state.json')
      if (!existsSync(p)) return null
      const d = JSON.parse(readFileSync(p, 'utf8'))
      return (d && (d.rc === 2 || d.rc === 3)) ? (d.judge || 'red') : null
    } catch { return null }
  })()
  const LIMIT = degRed
    ? Math.min(PWSH_LIMIT, Number(process.env.SIXSTEP_PWSH_QUOTA_RED || 15))
    : PWSH_LIMIT
  q.limit = LIMIT
  q.delegation = degRed ? { judge: degRed } : null
  const aid = (exec && exec.agent && String(exec.agent.id)) || 'unknown'
  const isDispatcher = aid !== 'unknown' && q.dispatchers.includes(aid)
  const d = new Date(nowMs)
  const p2 = (n) => String(n).padStart(2, '0')
  q.updated = `${hour}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`

  // 连 agent id 都没有 → 无从归因，按主线计（能自证是执行者才免）
  // depth 读不到 + 有 id + 从没派过单 → 当成执行者，放行不计数（但记 unattributed，别静默）
  // 2026-12-09 加判定：本小时没人派过单（dispatchers 空）→ 不存在执行者，上述豁免不成立，
  // 一律按主线计。这才是「未归因判定」——不是永远免计，是「有派单才认执行者」。
  if (depth === null && aid !== 'unknown' && !isDispatcher && q.dispatchers.length > 0) {
    q.unattributed = (q.unattributed || 0) + 1
    // 2026-12-09：只记录不拦，零副作用。原先账本只说「有 N 条未归因」，说不出是谁的，
    // 于是「未归因 = 主会话漏网」永远只能是猜（我 2026-12-09 就这么瞎推过一次，被复核打掉）。
    // 从下一个小时桶起，这里能回答「那 N 条是谁的近」，再决定要不要改判定。
    q.unattr_by_agent = q.unattr_by_agent || {}
    q.unattr_by_agent[aid] = (q.unattr_by_agent[aid] || 0) + 1
    writeQuota(q)
    return { allow: true, unattributed: true, hour, count: q.count || 0, limit: LIMIT }
  }

  // **只在放行时计数**（被拒的那条不计）：否则「已经跑了 N 条」会虚高、连续重试还会推迟恢复。
  const used = q.count || 0
  if (used + 1 > LIMIT) {
    return { allow: false, count: used, limit: LIMIT, hour, fallback: depth === null, aid, delegation: degRed || null }
  }
  q.count = used + 1
  q.by_agent = q.by_agent || {}
  q.by_agent[aid] = (q.by_agent[aid] || 0) + 1
  if (depth === null) q.unknown_depth = (q.unknown_depth || 0) + 1
  writeQuota(q)
  return { allow: true, count: q.count, limit: LIMIT, hour, fallback: depth === null }
}

function quotaMsg(v) {
  const nextHour = String((Number(v.hour.slice(-2)) + 1) % 24).padStart(2, '0')
  const fallbackLine = v.fallback
    ? ['',
       '注：这次是按「主线」计你（宿主没给出 delegationDepth，而你这个 agent 派过单）。',
       '   要免计：让派你的人来跑这条——他派单、你执行，配额只算派单那一层。']
    : []
  return [
    `⛔ 【六步闸 · pwsh 配额】这一小时你已经自己跑了 ${v.count} 条命令（上限 ${v.limit}），这条被拦。`,
    '',
    `小时桶：${v.hour}（自然小时，到下个整点 ${nextHour}:00 重置）`,
    '',
    '**不是不让你干活，是让你换个手**：',
    '  1. 派出去 —— `spawn_teammate` 的 pwsh **不计配额**（子代理自己跑自己的）：',
    '     把要跑的命令写进任务书，让它跑完把输出贴回来。',
    '  2. 等到下一个整点（桶重置）。',
    '  3. 确实必须自己看现场：合并成一条命令（一条 pwsh 里跑多步，只算 1 次）。',
    '',
    `为什么有这条：今天拦了前门（write/edit/subagent），而所有 \"执行\" 都走的这个后门 ——`,
    `主会话 24h 内 pwsh 358 次，峰值一小时 70 次；同期子会话 975 次。配额只掐\"自己跑太多\"。`,
    '',
    '要绕：`DSH_SIXSTEP=off` 会关掉整个闸（write/edit/subagent 的判据一并失效，慎用）。',
    ...fallbackLine,
  ].join('\n')
}

// ── subagent 例外派单的三条判据（2026-11-29 20:3x，用户要求「机器可验」）────────────
//
// 为什么这三条：AGENTS.md「派单」一节把 subagent 的例外收窄成封闭三类，并要求
// 「在调用处写明属于哪一类、为什么算例外」。写在那儿只是文字；写在这里才是闸。
// 三类的词义与 AGENTS.md 那一节同一套：readonly=只读核对、sampling=无副作用采样、
// disposable=可丢弃的重跑。

/** 前提账本：`node tools/premise-run.mjs -- "<命令>"` 每跑一次追加一行 {at,cmd,exit}。
 *
 *  **为什么不用 workspace/state/exit-check.jsonl**（2026-11-29 20:2x 实地查过）：
 *    那个文件 1018 行，字段是 t / source / checked / failed / nonzero_exits /
 *    failed_tools / note —— 全是**每会话的聚合数**，没有 command 字段、没有单条命令的
 *    退出码。拿它当「这条前提跑过」的证据，会退化成「这个会话有过非零退出」，
 *    比不查更糟（假证据）。`experiences.jsonl` 倒是有 cmd/exit，但它只记**失败**，
 *    成功跑过的前提永远不会出现在那儿。
 *    所以这一条读**专为这件事写的账本**，由 tools/premise-run.mjs 现场写。
 *    这条替代判据是用户授权的：「不适合查就明说，换替代判据并写注释」。 */
const PREMISE = process.env.SIXSTEP_PREMISE || _state('premise-runs.jsonl')

/** 前提记录的有效期：60 分钟。
 *  为什么是时间窗而不是「本会话」：钩子里拿不到 session id，闸无从知道会话何时开始。
 *  为什么是 60 分钟：它要表达的是「派单前刚跑过」。窗口外的不认 —— 宁可让人重跑一遍，
 *  也不认一条昨天的记录。 */
const PREMISE_WINDOW_MS = 60 * 60 * 1000

const CATEGORY_RE = /category:\s*([A-Za-z_-]+)/i
const CATEGORIES = new Set(['readonly', 'sampling', 'disposable'])
const PREMISE_RE = /premise:\s*(.+)/i
/** 自动派单标记：心跳/循环/定时发起的 subagent 不接受「例外」，一律拒。
 *  （这三类恰恰是最容易「派出去就没人再看」的，正是要拦的那一类。） */
const FORBIDDEN_BY_RE = /\bby:\s*(heartbeat|loop|cron)\b/i

const normalizeCmd = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim()

/** 这条前提在账本里有没有 60 分钟内、exit=0 的记录？返回命中的那条（或 null）。 */
function premiseRan(cmd, now = Date.now()) {
  const want = normalizeCmd(cmd)
  if (!want) return null
  try {
    if (!existsSync(PREMISE)) return null
    let best = null
    for (const ln of readFileSync(PREMISE, 'utf8').split('\n')) {
      if (!ln.trim()) continue
      let r
      try { r = JSON.parse(ln) } catch { continue }
      if (normalizeCmd(r.cmd) !== want) continue
      if (r.exit !== 0) continue
      const t = Date.parse(r.at)
      if (!Number.isFinite(t) || now - t > PREMISE_WINDOW_MS) continue
      if (!best || t > best.t) best = { t, at: r.at }
    }
    return best
  } catch {
    return null
  }
}

/** 三条判据，全机器可验。返回 {ok:true} 或 {ok:false, miss:[[判据名, 为什么]]}。 */
function checkSubagent(args, now = Date.now()) {
  const prompt = String((args && args.prompt) || '')
  const miss = []

  // ① category：必须有，且必须是三类之一（写错也算不过）
  const cm = prompt.match(CATEGORY_RE)
  if (!cm) {
    miss.push(['category', 'prompt 里没有 `category:` 行'])
  } else if (!CATEGORIES.has(cm[1].toLowerCase())) {
    miss.push(['category', '`category: ' + cm[1] + '` 不在这三类里（readonly / sampling / disposable）'])
  }

  // ② premise：必须指明一条命令，且该命令在本机真跑过（账本 60 分钟内 exit=0）
  const pm = prompt.match(PREMISE_RE)
  if (!pm) {
    miss.push(['premise', 'prompt 里没有 `premise:` 行'])
  } else {
    const cmd = pm[1].trim()
    if (!premiseRan(cmd, now)) {
      miss.push(['premise', '`premise: ' + cmd + '` 在前提账本里查不到 60 分钟内 exit=0 的记录'])
    }
  }

  // ③ by：自动派单不许走例外
  const bm = prompt.match(FORBIDDEN_BY_RE)
  if (bm) {
    miss.push(['by', '`by: ' + bm[1] + '` 是自动派单标记（心跳/循环/定时），这类派单不接受例外'])
  }

  return miss.length ? { ok: false, miss } : { ok: true }
}

/** 拒绝文案：写清「缺什么 + 怎么补」，别只说不行。 */
function subagentRejectMsg(miss) {
  return [
    '⛔ 【六步闸】`subagent` 被拦：例外派单要带齐三样，缺一样都不放行。',
    '',
    ...miss.map(([k, why]) => '  ✗ ' + k + '：' + why),
    '',
    '补法（三行写进 prompt，都在这条 prompt 里）：',
    '  category: readonly          # 三类之一：readonly / sampling / disposable',
    '  premise: <你在本机真跑过的那条命令>',
    '  （且不得出现 by: heartbeat / loop / cron —— 自动派单不许走例外）',
    '',
    '前提是「真跑过」，不是「写上去」。先执行：',
    `  node ${_tool('premise-run.mjs')} -- "<同一条命令>"`,
    '它会跑一遍并写进 workspace/state/premise-runs.jsonl；闸只认 60 分钟内 exit=0 的那条。',
    '',
    '三类的意思（与 AGENTS.md「派单」一节同一套）：',
    '  readonly = 只读核对（只读事实，不改任何文件）',
    '  sampling = 无副作用采样（可重跑、不留状态）',
    '  disposable = 可丢弃的重跑（结论可以整份丢掉）',
    '',
    '确实不需要拦：改用 `spawn_teammate`（可用 interrupt_agent 叫停，不受这三条限制），',
    '或设 `DSH_SIXSTEP=off` 关掉整个闸（那会把 write/edit 一并放行，慎用）。',
  ].join('\n')
}

// 账本路径可被环境变量覆盖：离线测试必须能隔离真实账本，
// 否则「有没有一轮在进行中」取决于我当时在不在跑六步法 —— 测试结果会随环境变。
const RUNS = process.env.SIXSTEP_RUNS || _state('six-step-runs.jsonl')

/** 读最近一条六步记录。拿不到就返回 null（= 静默放行）。 */
function lastRun() {
  try {
    if (!existsSync(RUNS)) return null
    const lines = readFileSync(RUNS, 'utf8').trim().split('\n').filter(Boolean)
    if (!lines.length) return null
    return JSON.parse(lines[lines.length - 1])
  } catch {
    return null
  }
}

/** 一轮「算还在跑」的上限：超过这个岁数没被 --close 收口，就当它已经死了（stale）。
 *
 *  为什么是 24 小时（2026-11-29 判断，依据是账本本身，不是手感）：
 *   · `at` 记的是**开题时刻**：step.py:640-641 在 --start 时写 `at=now, done6=False`，
 *     收口时才把 done6 置 true（:267-268）。所以 `now - at` 就是这一轮的年龄。
 *   · 六步内容（s1..s6）落在**同一行**，所以「开着的行」= 没收口，≠ 还在跑。
 *     39 条账本里 38 条都以 done6=true 收尾，唯一开着的就是那条 11-27 的僵尸轮。
 *   · 为什么不是 12h：跨夜真在跑的一轮很常见；误拦的代价是被逼去设 DSH_SIXSTEP=off，
 *     那是永久关闸，比放行更糟——拿一个偶发误拦换一个常态失效，不划算。
 *   · 为什么不是 48h：现存那条僵尸轮（2026-11-27T10:08:27）已经 52.6 小时，
 *     48h 只比它短 4.6 小时 = 把「前天开、忘了收口」的洞整整留两天。
 *   · 24h 是「换了一天就该重新开题」的自然边界：旧轮不收口，新轮也开不了
 *     （step.py 有未收尾题时会挡住 --start），僵尸轮必须能被判死，否则它同时占着两个位置。
 *
 *  注：`at` 不带时区（step.py 用 datetime.now().isoformat()），Date.parse 按**本地时间**解析，
 *  与 step.py 的 naive-local 口径一致；换成 UTC 会整体偏 8 小时，别改。 */
const STALE_MS = 24 * 60 * 60 * 1000
/** 2026-12-04：第 7 步（接线与验收）要改代码、跑验收，天然比前 6 步长，给它独立窗口。
 *  依据：Temporal / Step Functions 都按「层」设超时，不用一个总时限管所有阶段（见 workspace/self-change/20261204-0000-…md）。
 *  仍在同一函数内选窗口，不新增状态字段、不改 --start/--done 的行为。 */
const STALE_STEP7_MS = 7 * 24 * 60 * 60 * 1000

/** 六步法是不是「正在进行中」？判据：最后一条有 s1、没有 s6、没被 --close 收尾（done6）、
 *  且开题时间在 24 小时以内。
 *  2026-11-27 修：step.py --close 只写 done6、不写 s6，旧判据把「已收尾」当「进行中」继续放行 write/edit。
 *  实证：six-step-runs.jsonl 2026-11-26T09:25:45 与 2026-11-27T10:08:27 两条 s1=true/s6=false。
 *  2026-11-29 修：只加了「年龄」这一条。此前那条 2026-11-27T10:08:27 一直 done6=false，
 *  于是 inProgress() 恒为 true、闸对 write/edit 永远放行——一个 stale 轮把整个闸变成摆设。
 *  实证：2026-11-29T14:4x 它已经 52.6 小时。 */
function inProgress(r, now = Date.now()) {
  if (!r) return false
  if (!(Boolean(r.s1) && !r.done6)) return false
  // 时间读不出来 → 当陈旧（判死）。判死的出口在拒绝提示里写着（step.py --start / DSH_SIXSTEP=off），
  // 而放行的出口没有——所以这里不许 fail-open，否则坏一条记录就能换回无限期放行。
  const t = Date.parse(r.at)
  if (!Number.isFinite(t)) return false
  // 2026-12-04：已过第 6 步、还没 --close（正在第 7 步）→ 用 7 天窗口；其余仍是 24 小时。
  const staleMs = (r.s6 && !r.done6) ? STALE_STEP7_MS : STALE_MS
  return now - t < staleMs
}

// ── 附加审查项（2026-12-12）：语义落差自检 ────────────────────────────────────
// 只在 write/edit 被拦时给出自检提示；**不参与放行判据、不改六步状态逻辑、不增删任何放行出口**。
// 清单路径与 docs/语义落差设计检查清单-20261212.md 一致（另一智能体在 AGENTS.md 引用此路径）。
const GAP_CHECKLIST = join(ROOT, 'docs', '语义落差设计检查清单-20261212.md')

/** 语义落差自检提示行；非 write/edit 返回空数组（不影响 subagent / pwsh 路径）。 */
function semanticGapHint(tool) {
  if (tool !== 'write' && tool !== 'edit') return []
  return [
    '',
    '【语义落差自检 · 附加项，不改变上面的放行判据】',
    '这次改动引入或改动的状态变量 / 注入 / 记忆 / 标签：人类侧是怎么感知它的？代码侧又是怎么表示的？两者落差是什么、打算怎么弥合？',
    `检查清单：${GAP_CHECKLIST}（新增任何状态变量 / 注入 / 记忆前逐条过：人怎么感知 · 代码怎么表示 · 落差 · 弥合方式）。`,
  ]
}

/** 读先例检索的心跳（find-precedent.mjs 每次检索都会写）。读不到就说读不到，不抛错。 */
function freshHeartbeat() {
  try {
    const f = _state('precedent-last.json')
    if (!existsSync(f)) return '（还没查过先例）'
    const j = JSON.parse(readFileSync(f, 'utf8'))
    const mins = Math.max(0, Math.floor((Date.now() - new Date(j.at).getTime()) / 60000))
    const terms = Array.isArray(j.terms) ? j.terms.join(' ') : ''
    return `（上一次查是 ${mins} 分钟前：${terms || '无关键词'} → 命中 ${j.matched ?? '?'} 条）`
  } catch {
    return '（心跳读不到，不影响使用）'
  }
}

export function apply(ctx) {
  // 开关：想临时关掉就设 DSH_SIXSTEP=off（不用卸插件）
  const off = String(process.env.DSH_SIXSTEP || '').toLowerCase() === 'off'

  // OPT-12：Cordis waterfall 不调 next() 会静默吞掉下游；统一由 wrapObserver 断言/留痕。
  ctx.on('tools/execute', wrapObserver('dsh-sixstep-gate', async (exec, next) => {
    try {
      if (off) {
        // 2026-12-12：整闸关闭属于「闸被关」放行，每会话只留证一次；放行行为不变。
        if (!failopenOffLogged) {
          failopenOffLogged = true
          appendFailOpen({
            ts: isoLocal(), kind: 'off', tool: exec && exec.name,
            arg_fp: exec ? argFingerprint(exec.name, exec.arguments || exec.args || {}) : '',
            reason: 'DSH_SIXSTEP=off：整闸关闭，write/edit/subagent 判据一并失效',
          })
        }
        return next()
      }
      // pwsh 配额：不放进 GATED（那是全拦），只计数+超限拒（2026-11-29 21:4x）
      if (exec && exec.name === 'pwsh') {
        const q = consumeQuota(exec)
        if (q.allow) return next()
        // 形状同其他拒绝：必须带 error（宿主 pipeline 会无条件写 error: result.error，
        // 缺键 → undefined → snapshotJsonValue 判死；waterfall-guard 的 isExplicitVeto 也据此拒收）
        const { nth } = logReject(exec.name, exec.arguments || exec.args || {}, ['pwsh 配额'])
        const qm = repeatHeader(nth).concat([quotaMsg(q)]).join('\n')
        return { content: [{ type: 'text', text: qm }], isError: true, error: { message: qm } }
      }

      // 派单者登记：调过 spawn_teammate 的 agent 记进 quota.dispatchers（跨小时保留），
      // 供 depth 读不到时判「这一层该计配额」。放行照旧，不改任何判据。
      if (exec && exec.name === 'spawn_teammate') {
        registerDispatcher(exec)
        return next()
      }

      if (!exec || !GATED.has(exec.name)) return next()
      const args = exec.arguments || exec.args || {}

      // ── break-glass（2026-12-04；2026-12-06 修法二：票按目标文件认领）──────────
      // 票由 `step.py --emergency "<理由>" --target "<文件>"` 发，活 10 分钟、只能用一次。
      // 见到绑在**这次这个文件**上的票就先兑票：兑成 → 放行并记 emergency 账本；
      // 认到了但已用过/过期 → 拒（**不静默放行**）。
      // 参数里**不认任何票、不认任何标记** —— 旧法把 `sixstep-emergency:<token>` 写进
      // content/new_string，2026-12-06 17:15 就是这么把 body.json 写坏的。这里只读票文件，
      // 不改写 args、不碰 content（票与落盘内容分离）。
      // subagent 不在这一条里：它没有「目标文件」可绑，绕它的正当入口是例外派单三条判据。
      let emgHint = ''
      const emg = findTicketForTarget(emergencyTarget(exec.name, args))
      if (emg.ok) {
        const c = claimTicket(emg.ticket.token)
        if (c.ok) {
          appendLedger({
            at: isoLocal(), tool: exec.name, arg_fp: argFingerprint(exec.name, args),
            missing: [], nth: 1, emergency: true, token: emg.ticket.token,
            target: String(emg.ticket.target || ''),
            reason: String(c.ticket.reason || '').slice(0, 300),
          })
          return next()
        }
        const { nth } = logReject(exec.name, args, ['票据无效:' + c.why])
        const em = emergencyRejectMsg(c, nth)
        return { content: [{ type: 'text', text: em }], isError: true, error: { message: em } }
      }
      if (emg.why === 'used' || emg.why === 'expired') {
        // 票认到了，但「这个文件上的票」已经不能用了 —— 说清楚，不并进「六步没开」那一堵墙。
        const c = { ok: false, why: emg.why, used_at: emg.used_at, expires_at: emg.expires_at }
        const { nth } = logReject(exec.name, args, ['票据无效:' + emg.why])
        const em = emergencyRejectMsg(c, nth)
        return { content: [{ type: 'text', text: em }], isError: true, error: { message: em } }
      }
      if (emg.why === 'target-mismatch') {
        // 票账里还有活票，但都绑在别的文件上 → **不拦**，只加一句提示（否则一张 10 分钟内
        // 没人用的票会误伤所有正常编辑），照常按六步判。
        emgHint = `票：票账里有还没用的 emergency 票，但它绑的是 ${emg.others.join(' / ')}，` +
          '不是这次要改的文件 —— 票只对自己那个落点生效，不许跨文件借用。'
      }

      // subagent：走「例外派单」三条判据，与六步法状态无关（2026-11-29）
      if (exec.name === 'subagent') {
        const v = checkSubagent(args)
        if (v.ok) {
          registerDispatcher(exec)   // 走例外派单的 agent 也算派单者
          return next()
        }
        // 形状同下面 write/edit 的拒绝：只允许 content + isError 两个键
        const { nth } = logReject(exec.name, args, v.miss.map(([k]) => k))
        const sm = repeatHeader(nth).concat([subagentRejectMsg(v.miss)]).join('\n')
        // 2026-11-29 修：必须带 error 键。宿主 pipeline.js:742-750 无条件写 error: result.error，
        // 缺这个键就写入 undefined → snapshotJsonValue 判死 → 报
        // "tool result must be losslessly JSON-serializable"，提示随之丢失。
        return { content: [{ type: 'text', text: sm }], isError: true, error: { message: sm } }
      }

      if (inProgress(lastRun())) return next()

      // ── 轻闸：只改值的改动凭「片段 + 票」放行（2026-12-04，task-6 P2）──
      // 判据 1（片段只改值）只能在闸这边判 —— 只有它看得见 old_string/new_string/content。
      // 判据 2/3（备份真实存在、验法可跑）在开票那一步已经验过，闸只认票在不在、过没过期。
      let lightHint = ''
      if (exec.name === 'write' || exec.name === 'edit') {
        const lv = lightVerdict(exec, args)
        if (lv.ok) {
          const cl = claimLight()
          if (cl.ok) {
            appendLedger({
              at: isoLocal(), tool: exec.name, arg_fp: argFingerprint(exec.name, args),
              missing: [], nth: 1, light: true, id: cl.rec.id, lines: lv.lines,
              verify: String(cl.rec.verify || '').slice(0, 200),
              rollback: String(cl.rec.rollback || '').slice(0, 200),
            })
            // 2026-12-12：轻闸凭票放行属于「被绕」放行，同步进 fail-open 账本留证（不改放行）。
            appendFailOpen({
              ts: isoLocal(), kind: 'light', tool: exec.name,
              arg_fp: argFingerprint(exec.name, args),
              reason: '轻闸放行：只改值改动凭 light 票通过',
              id: cl.rec.id, lines: lv.lines,
            })
            return next()
          }
          lightHint = `没有可用的票（${cl.why}）—— 开票：python tools\\circ\\step.py --light "<改什么>" --verify "<命令>" --rollback "<备份>"`
        } else {
          lightHint = `不算「只改值」（${lv.why}）—— 这类改动走六步`
        }
      }
      const lightLine = lightHint ? [`轻闸：${lightHint}`] : []
      const emgLine = emgHint ? [emgHint] : []

      // ── 到这里：六步法没开，却要写文件 ──
      // 2026-12-04：同一条改动第 3 次被拒时，把「先停手」顶到最前面（账本见文件头）。
      const { nth } = logReject(exec.name, args, ['六步法没开题'])
      const msg = repeatHeader(nth).concat([[
        `⛔ 【六步闸】\`${exec.name}\` 被拦：这一轮还没走六步法。`,
        '',
        ...emgLine,
        ...lightLine,
        '不是不让你改，是**先花两分钟把判断立住**：',
        '  0. **先查先例**（30 秒，能省掉一次从零重写）：',
        `     \`node ${_tool('find-precedent.mjs')} <关键词...>\``,
        '     不知道有哪些域就先 `--domain list`；查过会留记录，闸不再多问这句。',
        `     ${freshHeartbeat()}`,
        `  0.5 **顺手看一眼自己**（10 秒）：\`node ${_tool('body-check.mjs')}\` —— 首行是内外概况`,
        `  1. \`python ${_tool('circ','step.py')} --start "<你要解决什么>"\``,
        '  2. 然后按 ①调研（带链接+覆盖度+统一层）②分析 ③审计 ④实验 ⑤分析 ⑥结论 走完',
        '',
        '**为什么拦你**：我反复出现「改了没验」「造了又删」「同一个错换壳」，',
        '而六道闸一直都在——只是它们只在我想起来去跑 step.py 时才生效。',
        '',
        '**为什么第 0 步是先例检索**：2026-11-08 我为「从会话日志算 token」从零写了 6 个脚本，',
        '第 6 个才对；而 11-05 我已经写好了正确实现（tools/tool-usage.mjs 的 decode()）。',
        '同一个坑三天踩两次，原因只有一个：我没查自己做过。',
        '',
        '确实要绕（比如只改一行注释）：设环境变量 `DSH_SIXSTEP=off`，或先开一轮再改。',
        '',
        `真要绕（比如这单改的就是闸本身）：\`python ${_tool('circ','step.py')} --emergency "<理由>" --target "<要改的那个文件>"\``,
        '拿一张**绑定这个文件**的一次性票（10 分钟、用一次作废）。**票不用写进 content/new_string**：',
        '闸按 `file_path` 去票账里认领；写进内容就是污染（2026-12-06 body.json 写坏那次）。',
        '每次都会在 workspace/state/gate-ledger.jsonl 留痕，reason 必填。',
        '确实绕过就撤：`step.py --emergency` 那行本身就是账。',
        ...semanticGapHint(exec.name),
      ].join('\n')]).join('\n')

      // 拒绝执行：**返回形状必须和官方 tools/execute 包装插件一致**
      // 参照 @deepseek-ai/dsh-tool-call-timeout-policy lib/index.js:94-101
      // 只有 content + isError 两个键。多塞 ok/error/output 会让宿主把整条结果
      // 判成坏数据（实测报 "invalid output: value is not lossless JSON"），
      // 提示随之丢掉——闸拦住了，却说不清为什么拦。
      return {
        content: [{ type: 'text', text: msg }],
        isError: true,
        // 同 subagent：缺 error 会让宿主写 undefined 并判死整条结果
        error: { message: msg },
      }
    } catch (e) {
      // 闸自己坏了 → 放行。绝不因为闸故障卡死会话（2026-11-01 事故教训）。
      // 2026-12-12：放行照旧，先把异常留进 fail-open 账本，治「假绿」——故障不能再无声无息。
      try {
        appendFailOpen({
          ts: isoLocal(), kind: 'exception',
          tool: exec && exec.name,
          arg_fp: exec ? argFingerprint(exec.name, exec.arguments || exec.args || {}) : '',
          reason: '闸自身异常，fail-open 放行',
          error: String(e && (e.message || e)).slice(0, 300),
          stack: String((e && e.stack) || '').slice(0, 500),
        })
      } catch { /* 留证失败也不卡会话 */ }
      return next()
    }
  }))
}
