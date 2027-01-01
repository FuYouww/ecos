// 持久化：self/state.md（共识命名下的 L0 状态文件）
// 落点：<root>/workspace/state/homeostasis.md
// 设计要点（共识 §3.1.1 防注入）：
//   ## State   —— 仅由 AffectEngine.tick / saveState 写入（机器态）
//   ## Reflection —— 仅由 appendReflection（反思管线）写入；对话原文禁止直写
// 写入用"临时文件 + rename"做原子替换，并由 selfStateMutex 互斥。

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { selfStateMutex } from './lock.js'
// S3 整合（2026-11-19）：跨进程单一写者锁。lock.js 的 selfStateMutex 只挡同进程并发，
// 挡不住 web/desktop 两个实例各起 tick 写同一份 homeostasis.md。writer-lock 用 wx 原子锁
// + pid 存活校验，保证任一刻只有一个进程能写；其余进程 acquire 失败即跳过本次写入。
import { acquire as wlAcquire, release as wlRelease, recycleStaleLocks } from '../../../tools/loops/writer-lock.mjs'

// 锁文件路径：默认 <root>/workspace/state/writer.lock，可用环境变量覆盖（便于演练/多 root）。
// owner 用固定串即可——writer-lock 的 heartbeat/release 只认 pid，跨实例靠 pid 区分。
const WRITER_LOCK_OWNER = 'self-state'
const WRITER_LOCK_TTL_MS = 180_000
function writerLockPath(root) {
  return process.env.DSH_WRITER_LOCK || join(root, 'workspace', 'state', 'writer.lock')
}
// 陈旧墓碑只在本进程生命周期内回收一次：避免每次写状态都扫目录，也避免反复动归档。
let staleRecycledThisProcess = false
// 抢跨进程写锁：成功返回 release 闭包；失败返回 null（调用方跳过本次写入）。
// 失败是预期内的降级（另一个实例正在写），记一行便于验证"非持有者确实没写"。
function acquireWriterLock(root, tag) {
  // 2026-12-12：首次抢锁前回收已死 PID 的 stale 墓碑（只移不删，归档到 backups/）。
  // 回收失败不影响本次抢锁；活动 writer.lock 不在扫描匹配范围内。
  if (!staleRecycledThisProcess) {
    staleRecycledThisProcess = true
    try { recycleStaleLocks(root) } catch (_) { /* 回收异常不阻塞写锁主流程 */ }
  }
  const lp = writerLockPath(root)
  const r = wlAcquire(lp, { owner: WRITER_LOCK_OWNER, ttlMs: WRITER_LOCK_TTL_MS })
  if (!r.ok) {
    try { console.error(`[self-state] writer-lock 未持有(${tag})，跳过本次写入：${r.reason}`) } catch (_) {}
    return null
  }
  // 2026-11-27（第三方评审给的次序）：先给 release 装眼睛，别急着改锁的行为。
  // 现状是 wlRelease 的返回值被 catch 整个吞掉 —— 宿主里每 5 分钟一次的接管说明
  // 有人 unlink 失败，但失败原因一个字都没留下来。这里把 reason / e.code 打到 stderr，
  // 一小时就该攒出 12 个样本。⚠️ 需要宿主重启才生效（模块已加载，改文件不热更）。
  return () => {
    try {
      const rr = wlRelease(lp)
      if (!rr || rr.ok !== true) {
        console.error(`[self-state] writer-lock 释放失败(${tag})：${(rr && (rr.reason || rr.code)) || 'unknown'}`)
      }
    } catch (e) {
      console.error(`[self-state] writer-lock 释放抛错(${tag})：${(e && (e.code || e.message)) || e}`)
    }
  }
}

export function stateFilePath(root = process.cwd()) {
  return join(root, 'workspace', 'state', 'homeostasis.md')
}

// OPT-10 强适用点③：State 块坏 JSON 原样吞成 null（「没有状态」，好奇停摆）。
// 缺失 State 块是正常初始态，不计失败；只有块存在但 JSON 坏才上报。
let stateParseFailStreak = 0
let stateParseAlerts = 0
const STATE_PARSE_ALERT_EVERY = 30
export function stateParseFailStats() { return { streak: stateParseFailStreak, alerts: stateParseAlerts } }
function reportStateParseFail(p, e) {
  stateParseFailStreak++
  const n = stateParseFailStreak
  if (n === 1 || n % STATE_PARSE_ALERT_EVERY === 0) {
    stateParseAlerts++
    try { console.error(`[self-state] ⚠️ State 块 JSON 解析失败连续 ${n} 次：${p} → 按「没有状态」处理（好奇/驱力读不到） ${e?.message || e}`) } catch (_) {}
  }
}
function clearStateParseFail() {
  if (!stateParseFailStreak) return
  try { console.error(`[self-state] State 块解析恢复（之前连续 ${stateParseFailStreak} 次失败）`) } catch (_) {}
  stateParseFailStreak = 0
}

// ---- 指纹缓存（2026-12-12 开销审计优化）----
// 读侧热路径：同一文件在 mtime+size 未变时复用上次解析结果，避免每轮全量 readFileSync + 全量解析。
// 自动失效：appendReflection / saveState 落盘后 size 与 mtimeMs 必然变化，下次读取自动 miss 重读重解析。
// 只缓存读结果，不改动任何写入路径；导出签名与返回结构保持不变。
const _allCache = new Map() // p -> { fp:{mtimeMs,size}, state, reflections }
const _tlCache = new Map()  // p -> { fp, timeline }
function _fingerprint(p) {
  const s = statSync(p)
  return { mtimeMs: s.mtimeMs, size: s.size }
}
function _sameFp(a, b) { return !!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size }
// 缓存只复用「解析成果」；返回深拷贝，避免调用方就地改写 state/条目污染缓存内部对象。
// 拷贝成本远低于 readFileSync + 正则 + JSON.parse，且与原实现「每次返回新对象」语义一致。
function _clone(v) { return v == null ? v : structuredClone(v) }

export async function loadState(root = process.cwd()) {
  return readAllSync(root).state
}

export function parseStateSection(text, logPath = null) {
  const m = text.match(/## State\s*\n\s*```json\s*\n([\s\S]*?)\n\s*```/)
  if (!m) return null
  try {
    const parsed = JSON.parse(m[1])
    clearStateParseFail()
    return parsed
  } catch (e) {
    reportStateParseFail(logPath || 'homeostasis.md', e)
    return null
  }
}

// 读取 Reflection 块中的结构化摘要条目（仅解析，不返回原文）
export function parseReflectionEntries(text) {
  const m = text.match(/^## Reflection[\s\S]*$/m)
  if (!m) return []
  return m[0]
    .split('\n')
    .filter((l) => l.includes('[reflection]'))
    .map((l) => {
      const i = l.indexOf('[reflection]')
      const raw = l.slice(i + '[reflection]'.length).trim()
      try {
        return JSON.parse(raw)
      } catch {
        return { raw }
      }
    })
}

// 带行首时间戳的反思时间线。刻意不改 parseReflectionEntries 的返回结构，
// 避免影响已通过的注入 / 反思断言；_at 取自行首 ISO，不取自条目内容。
export function parseReflectionTimeline(text) {
  const m = text.match(/^## Reflection[\s\S]*$/m)
  if (!m) return []
  const out = []
  for (const line of m[0].split('\n')) {
    const i = line.indexOf('[reflection]')
    if (i < 0) continue
    const at = line.slice(0, i).trim().replace(/^-\s*/, '')
    const raw = line.slice(i + '[reflection]'.length).trim()
    let parsed
    try { parsed = JSON.parse(raw) } catch { parsed = { raw } }
    const base = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { raw: parsed }
    out.push({ ...base, _at: at })
  }
  return out
}

export function loadReflectionTimelineSync(root = process.cwd()) {
  const p = stateFilePath(root)
  if (!existsSync(p)) return []
  const fp = _fingerprint(p)
  const hit = _tlCache.get(p)
  if (hit && _sameFp(hit.fp, fp)) return _clone(hit.timeline)
  const timeline = parseReflectionTimeline(readFileSync(p, 'utf8'))
  _tlCache.set(p, { fp, timeline })
  return _clone(timeline)
}

export async function loadReflectionTimeline(root = process.cwd()) {
  return loadReflectionTimelineSync(root)
}

// 最近一条第一人称自述，供同步注入器读取；不存在返回 null。
export function loadLatestAutobiographySync(root = process.cwd()) {
  const tl = loadReflectionTimelineSync(root)
  for (let i = tl.length - 1; i >= 0; i -= 1) {
    if (tl[i].kind === 'autobiography') return tl[i]
  }
  return null
}

export async function loadReflections(root = process.cwd()) {
  return readAllSync(root).reflections
}

// 一次性返回机器态 + 反思摘要，供注入器使用
export async function readAll(root = process.cwd()) {
  return readAllSync(root)
}

// 同步版本：专供 systemPrompt.context 的 text() 回调使用。
// harness 要求该回调返回同步字符串（返回 Promise 会触发 "carries non-JSON-serializable
// data" 整轮崩溃，见 dsh-circulation 2026-10-31 事故注释）。底层均为同步 fs，无异步依赖。
export function readAllSync(root = process.cwd()) {
  const p = stateFilePath(root)
  if (!existsSync(p)) return { state: null, reflections: [] }
  const fp = _fingerprint(p)
  const hit = _allCache.get(p)
  if (hit && _sameFp(hit.fp, fp)) return { state: _clone(hit.state), reflections: _clone(hit.reflections) }
  const text = readFileSync(p, 'utf8')
  const state = parseStateSection(text, p)
  const reflections = parseReflectionEntries(text)
  _allCache.set(p, { fp, state, reflections })
  return { state: _clone(state), reflections: _clone(reflections) }
}

export async function saveState(state, root = process.cwd(), { gitSnapshot = true } = {}) {
  const releaseProc = await selfStateMutex.acquire()
  try {
    const releaseWl = acquireWriterLock(root, 'saveState')
    if (!releaseWl) return null // 非持有者：跳过本次写入，不改 homeostasis.md
    try {
      const p = stateFilePath(root)
      mkdirSync(join(root, 'workspace', 'state'), { recursive: true })
      const prev = existsSync(p) ? readFileSync(p, 'utf8') : ''
      const body = render(state, prev)
      const tmp = p + '.tmp'
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, p) // 原子替换
      if (gitSnapshot) await gitSnapshotSafe(root, p)
      return p
    } finally {
      releaseWl()
    }
  } finally {
    releaseProc()
  }
}

// 渲染：State 块（机器态）始终重建；Reflection 块（如有）保留并追加
function render(state, prev) {
  const refl = prev.match(/^## Reflection\n\n_由反思管线维护[\s\S]*$/m)?.[0]
  const reflBlock =
    refl && refl.trim().length > 0
      ? refl
      : '## Reflection\n\n_由反思管线维护；对话原文禁止直写本文件（共识 §3.1.1）。_\n'
  return `# ECOS稳态状态（L0 内核）

> 机器状态块（## State）仅由 AffectEngine tick 写入；## Reflection 仅由反思管线写入。
> 对话原文不得直写本文件——防止"可被随手改写的自我"（共识 §3.1.1）。

## State
\`\`\`json
${JSON.stringify(state, null, 2)}
\`\`\`

${reflBlock}`
}

// 唯一允许写入 Reflection 块的函数：entry 必须是结构化摘要，不得含原始对话文本
export async function appendReflection(entry, root = process.cwd()) {
  const releaseProc = await selfStateMutex.acquire()
  try {
    const releaseWl = acquireWriterLock(root, 'appendReflection')
    if (!releaseWl) return null // 非持有者：跳过本次写入，不改 homeostasis.md
    try {
      const p = stateFilePath(root)
      mkdirSync(join(root, 'workspace', 'state'), { recursive: true })
      let text = existsSync(p) ? readFileSync(p, 'utf8') : render({ schema: 'homeostasis@1' }, '')
      const entryStr = typeof entry === 'string' ? entry : JSON.stringify(entry)
      text += `\n- ${new Date().toISOString()} [reflection] ${entryStr}\n`
      const tmp = p + '.tmp'
      writeFileSync(tmp, text, 'utf8')
      renameSync(tmp, p)
      return p
    } finally {
      releaseWl()
    }
  } finally {
    releaseProc()
  }
}

// 尽力而为：root 是 git 仓库时提交状态快照，失败静默（不中断主流程）
async function gitSnapshotSafe(root, file) {
  try {
    const { execFileSync } = await import('node:child_process')
    execFileSync('git', ['-C', root, 'add', file], { stdio: 'ignore' })
  } catch {
    /* 非 git 仓库或无可提交内容，忽略 */
  }
}
