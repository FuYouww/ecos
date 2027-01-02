// wake-pool.mjs — 唤醒池统一入口（生产端 + 消费端只读行）
//
// 为什么存在：用户 11-29 05:57/21:36 要的完整注入 = 状态 + 注意力 + 目标/next + 唤醒池。
// 四套检索现场（2026-11-30 16:1x 实测）：
//   evoke.mjs     0.55s  可用（同步层）
//   recall.mjs    5.3s   可调用，太慢不能每轮同步
//   skill-recall  16.4s  可调用，更慢
//   soul_recall / reme_search  本机已无可执行入口（只在 attic 归档里）
// 所以不做「每轮同步跑四套」，也不重建 route-weights.json 权重平台：
//   第 1 次同类提问 → 轻量层（evoke top3，同步）
//   第 2 次同类     → 升级层（recall top3，异步，下一轮显现）
//   第 3 次同类     → 再升级（skill top3，异步）
// 升级 = 换检索器 / 扩 topK，不是「全量兜底」，也不是让模型自己判权重。
// 「同类」由外部台账 shape 计数判定——模型自己判就是被测者自写量具。
// 2026-12-02 加诊断口径（先例检索 0 命中，tools/find-precedent.mjs "给 wake-use 账本加诊断字段"）：
// query 行多记 index_size / top_score 两个数——只加字段，不改 tier 判定、不改注入文案、不改检索。

import { spawnSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'

// 2027-01-03 可移植：ROOT 从本文件位置推导（plugins/dsh-circulation/wake-pool.mjs → 上两级 = 仓库根）；DSH_ROOT 可覆盖。
const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const STATE = process.env.DSH_STATE_WS ? path.resolve(process.env.DSH_STATE_WS) : path.join(ROOT, 'workspace', 'state')
// NODE：优先 DSH_NODE（宿主内置 node 可用 env 指定）；未设置时回退到当前 node 解释器 process.execPath，避免写死本机路径。
const NODE = process.env.DSH_NODE || process.execPath
const EVOKE = path.join(ROOT, 'tools', 'loops', 'evoke.mjs')
const EDGES = path.join(STATE, 'edge-table.jsonl')   // evoke 读的同一份索引；诊断用的 index_size 就是它的去重节点数
const SKILL = path.join(ROOT, 'tools', 'loops', 'skill-recall.mjs')
const RECALL = path.join(ROOT, 'plugins', 'self-state', 'homeostasis', 'recall.mjs')

export const POOL = path.join(STATE, 'wake-pool.json')
export const LEDGER = path.join(STATE, 'wake-use.jsonl')
export const SOURCES = ['evoke', 'recall', 'skill', 'soul_recall', 'reme_search']
const MAX_LINE = 240
const STALE_MIN = 30
// 2027-01-02：evoke 的 pr 低于门槛不当命中（否则 0.02 的无关文件名会进注入行）；DSH_WAKE_MIN_SCORE 可覆盖。
export const WAKE_MIN_SCORE = (() => {
  const n = Number(process.env.DSH_WAKE_MIN_SCORE)
  return Number.isFinite(n) && n >= 0 ? n : 0.05
})()

// 异步升级的硬超时（ms）。
// 2026-12-08（#211）：recall 原先只有 9000ms，而 recallHits 冷启动要**全量重建索引** ——
//   进程内缓存对 `node -e` 新进程恒空，磁盘快照超龄（SNAP_TTL=120s）时必然同步重建。
//   隔离实测（2026-12-08，全量索引 172405 块，DSH_STATE_WS 指临时目录）：冷 6284/6442/6512ms，
//   首次冷跑 9242ms；快照命中热 401–432ms。9000ms 连实测最大值都盖不住（9242 > 9000），
//   机器一忙就翻成 timeout、升级层整路拿不到命中。
//   取 20000 = 实测最大值 9242 的 2.2 倍、中位 6442 的 3.1 倍，且与 skill 路同档（skill 本来就是 20000）。
//   没有改任何判据：这里只是「等它跑完」的墙钟上限，不参与打分、不参与 tier 判定。
// 2027-01-02：全量索引冷重建实测可到 ~56s，旧 20s 超时会让 tier2 恒 failed；提到 90s（只是墙钟上限，不改判据）。
// 2027-01-02 live 实测：recall 升级墙钟约 90.6s（名义 90s，status done 未 timeout，但只剩约 0.6s 余量）。
// 提到 150000ms = 实测 90.6s 的 1.66x；只是「等它跑完」的墙钟上限，不改检索判据/打分/tier；超时仍显式 failed/timeout。
const ASYNC_TIMEOUT_MS = { recall: 150000, skill: 20000 }
const ASYNC_TIMEOUT_DEFAULT_MS = 9000        // 其余 kind（evoke）沿用原值

// P0-2（2026-12-05）：shape 碰撞 sidecar。shapeOf 只取规范化前 48 字，同形不同义会撞车。
// append-only、唤醒池独占写；记 {at, shape, norm}，norm 是规范化原文，用来判「同 shape 是否同义」。
export const SHAPE_INDEX = path.join(STATE, 'wake-shape-index.jsonl')
function normOf(q) {
  // 取前 200 字而不是 48：shape 只取 48，碰撞判定要比 48 之后的内容，否则永远撞不出来。
  return String(q || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 200)
}
function shapeHistory(f) {
  const m = new Map()
  for (const r of readLines(f)) {
    if (!r || !r.shape) continue
    if (!m.has(r.shape)) m.set(r.shape, new Set())
    m.get(r.shape).add(String(r.norm || ''))
  }
  return m
}

export function shapeOf(q) {
  const s = String(q || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 48)
  return s ? createHash('sha1').update(s).digest('hex').slice(0, 10) : ''
}

export function tierFor(seen) {
  return seen >= 3 ? 3 : seen >= 2 ? 2 : 1
}

function readJson(f) { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }
function readLines(f) {
  try { return readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) } catch { return [] }
}
function ensure(f) { try { mkdirSync(path.dirname(f), { recursive: true }) } catch {} }

function defaultRunSync(script, args, ms) {
  try {
    const r = spawnSync(NODE, [script, ...args], { encoding: 'utf8', timeout: ms, windowsHide: true })
    if (r.error) return { ok: false, out: '', err: String(r.error.message || r.error) }
    return { ok: r.status === 0, out: String(r.stdout || ''), err: String(r.stderr || '').trim() }
  } catch (e) { return { ok: false, out: '', err: String(e?.message || e) } }
}

function parseEvoke(out) {
  try {
    const o = JSON.parse(out)
    return (o.workspace || []).slice(0, 3).map(w => ({
      source: 'evoke', id: path.basename(String(w.node || '')), score: Number(w.pr) || 0,
      when: String(w.node || '').replace(/\\/g, '/'),
    })).filter(h => h.id)
  } catch { return [] }
}

// ── 诊断口径（2026-12-02）：0 命中要能分清「库是空的」和「库有东西但 query 没匹配上」。
// 两个数都取自现成实现，不新造：
//   index_size = 索引里可检索的节点数（evoke 的 all.size；同一份 edge-table 的 from/to 去重）
//   top_score  = 本次检索返回的最高 pr（evoke 的那个分数，未被阈值筛掉之前的原值）
// 尺度的口径（别当成跨 query 的「相关性排名」）：pr 的总质量恒为 1，但每个种子的起始质量是
// 1/种子数、且分数取决于周围的图结构 —— 所以 top_score 只在「同一个 query 的历次」之间可比，
// 跨 query 只能看趋势，跟 index_size 一起看才知道「差多远」。
function parseEvokeMeta(out) {
  try {
    const o = JSON.parse(out)
    const sc = (o.workspace || []).map(w => Number(w.pr)).filter(Number.isFinite)
    // 取 max 而不是取第一条：别名点着的种子会被强制置顶，第一条不一定是最高的
    return { nodes: Number(o.nodes) || null, top: sc.length ? Math.max(...sc) : null }
  } catch { return { nodes: null, top: null } }
}

// 0 个种子时 evoke 走文字分支、不打 JSON，而那正是最需要诊断的一格。
// 所以 nodes 拿不到就直接数边表（同一口径，实测两边都得 3693）。
// 按 size+mtime 缓存：每轮只多一次 stat，索引没变就不重读 2.6MB。
let _idx = { key: '', nodes: null }
function indexSize(evokeNodes) {
  if (Number.isFinite(evokeNodes)) return evokeNodes
  try {
    const st = statSync(EDGES)
    const key = `${st.size}:${Math.round(st.mtimeMs)}`
    if (_idx.key === key) return _idx.nodes
    const all = new Set()
    for (const l of readFileSync(EDGES, 'utf8').split('\n')) {
      if (!l) continue
      try { const r = JSON.parse(l); if (r.from) all.add(r.from); if (r.to) all.add(r.to) } catch { /* 坏行跳过；少一行只让小一点点，不编造 */ }
    }
    _idx = { key, nodes: all.size }
    return _idx.nodes
  } catch { return null }
}

function parseRecall(out) {
  try {
    const o = JSON.parse(out)
    return (o.hits || []).slice(0, 3).map(h => ({
      source: 'recall', id: String(h.seq || '').slice(0, 60), score: Number(h.eff || h.rel) || 0,
      when: String(h.text || '').replace(/\s+/g, ' ').slice(0, 46),
    })).filter(h => h.id)
  } catch { return [] }
}

function parseSkill(out) {
  try {
    const o = JSON.parse(out)
    return (o.candidates || []).slice(0, 3).map(h => ({
      source: 'skill', id: String(h.id || h.title || '').slice(0, 60), score: Number(h.score) || 0,
      when: String(h.trigger || h.title || '').replace(/\s+/g, ' ').slice(0, 46),
      bodyBytes: Number(h.bodyBytes) || 0,
      body: String(h.body || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      path: String(h.path || ''),
    })).filter(h => h.id)
  } catch { return [] }
}

/** 异步升级器：只在第 2/3 次同类提问时启动。返回 child 句柄，供离线验证 await。
 *  返回 null = 本机起不了异步升级（runtime 缺失 / spawn 抛错），
 *  调用方据此记 upgrade-unavailable —— 不假装已升级，也不把异常抛出去炸掉主流程。 */
function defaultSpawnAsync(kind, q, onDone) {
  // 2026-12-08：recall 的模块路径改用 RECALL 常量（原来把 file:///<repo>/... 硬编码在 -e 字符串里，
  // 与同文件 RECALL 常量是两份真相 —— 改一处另一处不会跟着变）。
  // pathToFileURL 负责把 Windows 盘符路径转成 file:/// 形式并正确转义非 ASCII 字符。
  // 2027-01-04：evoke.mjs / skill-recall.mjs 未随开源仓库发布时，明确返回 null（记为 upgrade-unavailable），
  // 不 spawn 不存在的文件、不假装环境支持升级。
  if (kind === 'skill' && !existsSync(SKILL)) return null
  if (kind !== 'recall' && kind !== 'skill' && !existsSync(EVOKE)) return null
  const args = kind === 'recall'
    ? ['-e', `import(${JSON.stringify(pathToFileURL(RECALL).href)}).then(m=>process.stdout.write(JSON.stringify(m.recallHits(process.argv[1],{top:3}))))`, q]
    : kind === 'skill'
      ? [SKILL, '--query', q, '--top', '3', '--json']
      : [EVOKE, q, '--json']
  if (typeof spawn !== 'function') return null
  if (!existsSync(NODE)) return null          // 运行时不在本机 → 环境不支持异步升级
  let c
  try {
    c = spawn(NODE, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch { return null }                     // 起不来就明说，不吞异常也不编命中
  if (!c) return null
  let out = '', err = ''
  c.stdout?.on('data', d => { out += String(d) })
  c.stderr?.on('data', d => { err += String(d) })
  let done = false
  const finish = (ok, reason) => {
    if (done) return; done = true
    onDone({ ok, out, err: String(err).trim(), reason })
  }
  c.on('error', e => finish(false, String(e?.message || e)))
  // skill-recall 约定 exit 3 = 正常跑完但无候选（不是失败）；2027-01-02 按 done 记，避免把「无技能」误判成故障。
  c.on('close', code => { const noCand = kind === 'skill' && code === 3; finish(code === 0 || noCand, code === 0 || noCand ? null : `exit=${code}`) })
  const t = setTimeout(() => { try { c.kill() } catch {} ; finish(false, 'timeout') }, ASYNC_TIMEOUT_MS[kind] || ASYNC_TIMEOUT_DEFAULT_MS)
  c.on('close', () => clearTimeout(t))
  return c
}

// 2027-01-02 修复：sources 归属/展示统一从「实际 hits + upgraded」对齐——
// 旧实现把复用或升级追加的命中数记到 evoke、recall 仍写 0，导致注入行「来源 无命中」与正文矛盾。
function summarySources(pool, visibleHits) {
  const counts = new Map()
  const reused = new Map()
  for (const s of pool?.sources || []) {
    if (!s || !s.name) continue
    if (s.reused) reused.set(s.name, true)
    const n = Number(s.hits) || 0
    if (s.ok && n > 0) counts.set(s.name, (counts.get(s.name) || 0) + n)
  }
  if (visibleHits.length) {
    const hitCounts = new Map()
    for (const x of visibleHits) {
      const name = String(x?.source || '')
      if (name) hitCounts.set(name, (hitCounts.get(name) || 0) + 1)
    }
    for (const name of ['evoke', 'recall', 'skill']) {
      if (hitCounts.has(name)) counts.set(name, hitCounts.get(name))
      else counts.delete(name)
    }
    for (const [name, n] of hitCounts) counts.set(name, n)
    for (const u of pool?.upgraded || []) {
      if (u && u.status === 'done' && Number(u.hits) > 0 && !counts.has(u.kind)) counts.set(u.kind, Number(u.hits))
    }
  }
  const order = [...SOURCES]
  const names = [...counts.keys()].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return names.map(name => `${name}:${counts.get(name)}${reused.get(name) ? '(直取)' : ''}`).join('/') || '无命中'
}

export function buildLine(pool, nowMs = Date.now()) {
  // 展示层也过同一道低分门控：旧快照（阈值上线前写入的 0.02 命中）即使没被重检，也不许再注入噪声。
  const h = (pool?.hits || []).filter(x => !(x && x.source === 'evoke' && Number(x.score) < WAKE_MIN_SCORE))
  const tier = pool?.tier || 1
  const sources = summarySources(pool, h)
  const seen = Number(pool?.seen) || 1
  // 装载分级（第 1 步）：skill 命中带 bodyBytes 时按正文字节数机械分级——
  // ≤300 注入正文 / 300–2000 注入何时用 / >2000 只注入指针。非 skill 或无数维持现状。
  const fmtHit = (x) => {
    const sc = Number(x.score).toFixed(2)
    const bytes = Number(x.bodyBytes) || 0
    if (x.source === 'skill' && bytes > 0) {
      if (bytes <= 300) return `${x.source}·${x.id}(${sc})｜${String(x.body || '').slice(0, 120)}`
      if (bytes <= 2000) return `${x.source}·${x.id}(${sc})｜何时用:${String(x.when || '')}`
      return `${x.source}·${x.id}(${sc})@${String(x.path || `skills/${x.id}.md`)}`
    }
    return `${x.source}·${x.id}(${sc})`
  }
  const body = h.length
    ? h.slice(0, tier >= 2 ? 6 : 3).map(fmtHit).join(' · ')
    : '本批检索没找到（不是没记）'
  const up = (pool?.upgraded || []).filter(u => u.status === 'done' && u.hits > 0).map(u => u.kind).join('+')
  const srcText = h.length ? sources : '无命中'
  const tag = up ? `；已升级 ${up}` : (tier >= 2 ? '；升级检索进行中' : `；重检索器待第 2 次同类`)
  let line = `【唤醒池】tier${tier}。${body}。来源 ${srcText}（第 ${seen} 次同类）${tag}`
  if (line.length > MAX_LINE) line = line.slice(0, MAX_LINE - 20) + `…（截断，全文在 ${path.basename(POOL)}）`
  // P0-1（2026-12-05）：age 用「证据时刻」retrieved_at，不是「写入时刻」at。
  // 直取轮 at 是本轮 now、retrieved_at 是旧命中被检索出来的时刻——用 at 会让旧快照永远显示 0 分钟。
  const t = Date.parse(pool?.retrieved_at ?? pool?.at)
  if (Number.isFinite(t)) {
    const age = Math.max(0, Math.round((nowMs - t) / 60000))
    line += `（${age} 分钟前${age >= STALE_MIN ? '·旧快照，不当现状' : ''}）`
  } else line += '（时间未知）'
  return line
}

/** 消费端：只读快照，不跑检索。缺快照必须显式说缺，不许编。 */
export function readWakeLine(opts = {}) {
  const poolPath = opts.pool || POOL
  const p = readJson(poolPath)
  if (!p) return '【唤醒池】（未生成）'
  return buildLine(p, opts.nowMs)
}

/**
 * 生产端：用户消息到达时调用。
 * opts: { pool, ledger, runSync, spawnAsync, nowMs, onUpgrade } —— 全可注入，供离线验证。
 */
export function produceWakePool(query, opts = {}) {
  const q = String(query || '').trim()
  const poolPath = opts.pool || POOL
  const ledgerPath = opts.ledger || LEDGER
  const runSync = opts.runSync || defaultRunSync
  // 未注入时用真执行器（默认 spawn node 跑 recall / skill / evoke）。
  // 曾被兜成 `() => null`，导致宿主单参调用永远拿不到升级层（2026-12-08 修复）。
  const spawnAsync = opts.spawnAsync || defaultSpawnAsync
  const nowMs = opts.nowMs || Date.now()
  const at = new Date(nowMs).toISOString()

  if (q.length < 3) {
    return { skipped: 'query-too-short', shape: '', seen: 0, tier: 0,
      line: '【唤醒池】（查询太短，不触发检索）' }
  }

  const shape = shapeOf(q)
  const prev = readJson(poolPath)                 // 必须在覆盖写之前读：升级历史在这里
  const prevUpgraded = prev && prev.shape === shape ? (prev.upgraded || []) : []
  const rows = readLines(ledgerPath)
  // 只数「用户又问了一次」——upgrade / upgrade-unavailable 是系统自己的动作，
  // 算进去就会把第 3 次同类误判成第 5 次（16:2x 实测踩过），等于量具自证。
  const mine = rows.filter(r => r && r.event === 'query' && r.shape === shape)
  const seen = mine.length + 1
  const tier = tierFor(seen)
  const minScore = opts.minScore != null && Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : WAKE_MIN_SCORE

  // tier0 直取（11-30 增长成本第 1 刀）：同 shape 已有有效解法且快照新鲜时，
  // 直接复用快照里的 hits，不再每轮无条件跑 evoke —— 命中即停，重复提问的检索成本降为 0。
  // 只在「有命中 + 快照新鲜 + 同 shape」三件齐全时直取：
  //   空结果不许缓存成「永远没找到」（下次必须重检）；旧快照不许当现状（下次必须重检）。
  // seen/tier 仍按外部台账推进，升级链照常触发——直取只省检索，不省判断。
  // P0-1：新鲜度看「证据时刻」retrieved_at；旧版快照只有 at 时按 at 回退，兼容不破坏。
  const prevRetrieved = Date.parse(prev?.retrieved_at ?? prev?.at)
  const fresh = Number.isFinite(prevRetrieved) && (nowMs - prevRetrieved) < STALE_MIN * 60000
  // P0-2：同 shape 但规范化原文不同 → 碰撞，必须重检，不许拿别的意思的解法复用。
  const norm = normOf(q)
  const shapeIndexPath = opts.shapeIndex || SHAPE_INDEX
  const prevNorms = shapeHistory(shapeIndexPath).get(shape)
  const collision = !!(prevNorms && prevNorms.size > 0 && !prevNorms.has(norm))
  const reuse = !!(fresh && !collision && prev && prev.shape === shape && Array.isArray(prev.hits) && prev.hits.length > 0)
  let hits
  let rawHits = 0
  let evokeSource
  let retrievedAt = at          // 默认：本轮真检索，证据时刻=本轮写入时刻
  let num = { nodes: null, top: null }   // 诊断数：本轮检索能给出的索引规模与最高分
  if (reuse) {
    const prevHits = prev.hits.slice()
    rawHits = prevHits.length
    // 旧快照可能含阈值上线前的低分 evoke 命中：直取时也过同一门槛。
    hits = prevHits.filter(h => !(h && h.source === 'evoke' && Number(h.score) < minScore))
    retrievedAt = prev.retrieved_at || prev.at || at   // 沿用旧证据时刻，不洗成 now
    // 直取轮没跑检索：分数取快照里那次的（reused:true 可区分，不冒充本轮新算）
    // 2027-01-02 修复：复用命中按真实 source 归属，不再把全部 hits 记到 evoke。
    const bySrc = new Map()
    for (const h of hits) { const src = String(h?.source || ''); if (src) bySrc.set(src, (bySrc.get(src) || 0) + 1) }
    const sc = hits.map(h => Number(h.score)).filter(Number.isFinite)
    num = { nodes: null, top: sc.length ? Math.max(...sc) : null }
    evokeSource = { name: 'evoke', ok: true, hits: bySrc.get('evoke') || 0, reused: true,
      reason: 'tier0 直取：同 shape 有效解法，未重跑检索' }
  } else {
    // 轻量层：同步跑 evoke，1.5s 硬超时。跑不动就明说，不伪造命中。
    const r = runSync(EVOKE, [q, '--json'], 1500)
    const parsed = r.ok ? parseEvoke(r.out) : []
    rawHits = parsed.length
    // 低分门控：低于 minScore 不当命中。
    hits = parsed.filter(h => Number(h.score) >= minScore)
    if (r.ok) num = parseEvokeMeta(r.out)
    evokeSource = { name: 'evoke', ok: !!r.ok, hits: hits.length,
      reason: r.ok ? null : String(r.err || r.reason || 'unavailable').slice(0, 100) }
  }
  const sources = [evokeSource]
  // 2026-12-09 假话修正：原写法把 ok:false 钉死 + 「本机无可执行入口（只在 attic 归档）」，
  // 实测是假的 —— scripts/reme-semantic.mjs 三次 504/527/508ms、EXIT=0、能返回语义命中（0.41）。
  // 改成真跑 + 真超时（1500ms = 实测 510ms 的 3 倍）+ 真原因；跑不动就报超时/失败，不许再编固定理由。
  // soul_recall：底层 span-index.js（FTS5），2026-12-09 在 C:/ecos 全盘未定位 ——
  // 这是「未定位」，不是「只在 attic 归档」；宿主工具侧可用，插件层没有通道。
  sources.push({ name: 'soul_recall', ok: false, hits: 0,
    reason: '插件层无宿主工具通道（span-index.js 2026-12-09 全盘未定位）' })
  if (!reuse) {
    const REME = path.join(ROOT, 'scripts', 'reme-semantic.mjs')
    const r = runSync(REME, [q, '--k', '3'], 1500)
    const lines = r.ok
      ? String(r.out || '').split(/\r?\n/).filter(l => /^\s{2,}\S/.test(l) && /\.(md|jsonl|json)\b/.test(l)).length
      : 0
    sources.push({ name: 'reme_search', ok: !!r.ok, hits: lines,
      reason: r.ok ? null : String(r.err || r.reason || 'unavailable').slice(0, 100) })
  } else {
    // tier0 直取：本轮根本没检索，reme 也不许跑（否则「成本降为 0」就成了假话）。
    sources.push({ name: 'reme_search', ok: true, hits: 0, reused: true,
      reason: 'tier0 直取：未重跑检索' })
  }
  for (const n of ['recall', 'skill']) {
    const reusedHits = reuse ? hits.filter(h => h && h.source === n).length : 0
    sources.push({ name: n, ok: tier > (n === 'recall' ? 1 : 2) || reusedHits > 0, hits: reusedHits,
      ...(reuse && reusedHits > 0 ? { reused: true } : {}),
      reason: tier > (n === 'recall' ? 1 : 2) ? null : `第 ${n === 'recall' ? 2 : 3} 次同类才启动（成本 5.3s/16s）` })
  }

  const pool = {
    at, retrieved_at: retrievedAt, query: q.slice(0, 160), shape, seen, tier,
    version: (Number(prev?.version) || 0) + 1,
    hits, sources, upgraded: prevUpgraded, reused: reuse,
    line: '',
  }
  pool.line = buildLine(pool, nowMs)

  ensure(poolPath); ensure(ledgerPath)
  writeFileSync(poolPath, JSON.stringify(pool, null, 2) + '\n', 'utf8')
  // P0-2：每个 (shape, norm) 只记一次，避免 sidecar 膨胀。
  ensure(shapeIndexPath)
  if (!prevNorms || !prevNorms.has(norm)) {
    appendFileSync(shapeIndexPath, JSON.stringify({ at, shape, norm }) + '\n', 'utf8')
  }
  appendFileSync(ledgerPath, JSON.stringify({
    at, retrieved_at: retrievedAt, event: 'query', provenance: 'host', shape, seen, tier,
    tier1_hits: hits.length, raw_hits: rawHits, min_score: minScore, reused: reuse,
    index_size: indexSize(num.nodes), top_score: num.top,
    sources: sources.map(s => ({ name: s.name, ok: s.ok, hits: s.hits })),
  }) + '\n', 'utf8')
  // P0-1：同 shape 有命中、但快照过期被迫重检 —— 单独留痕，便于观测「旧快照不当现状」真的生效。
  if (!reuse && prev && prev.shape === shape && Array.isArray(prev.hits) && prev.hits.length > 0 && !fresh) {
    appendFileSync(ledgerPath, JSON.stringify({
      at, event: 'stale-forced-recheck', provenance: 'host', shape,
      retrieved_at: prev.retrieved_at ?? prev.at ?? null,
    }) + '\n', 'utf8')
  }

  // 升级层：异步，结果写回快照下一轮显现；不阻塞当前对话。
  const need = []
  const done = new Set(prevUpgraded.filter(u => u.status === 'done').map(u => u.kind))
  // 已成功的重检索器不重复跑：第 3 次只该补 skill，不该再把 5.3s 的 recall 跑一遍。
  if (tier >= 2 && !done.has('recall')) need.push('recall')
  if (tier >= 3 && !done.has('skill')) need.push('skill')
  const myVersion = pool.version
  for (const kind of need) {
    const c = spawnAsync(kind, q, (res) => {
      try {
        const cur = readJson(poolPath)
        if (!cur || cur.shape !== shape) return          // 已被更新查询覆盖，不写旧结果
        // P0-3：同 shape 的重问也会覆盖快照，单靠 shape 拦不住 —— 用 version 做乐观锁。
        // 同轮多个升级共享 myVersion、写回不递增 version，所以互不丢弃。
        if ((Number(cur.version) || 0) !== myVersion) return
        const parsed = kind === 'recall' ? parseRecall(res.out) : parseSkill(res.out)
        const entry = { kind, at: new Date().toISOString(), status: res.ok ? 'done' : 'failed',
          hits: parsed.length, reason: res.ok ? null : String(res.reason || 'unavailable').slice(0, 100) }
        cur.upgraded = [...(cur.upgraded || []), entry]
        // 2027-01-02 修复：升级结果同步回 sources（归属/ok/hits），否则注入行来源仍按升级前写「无命中」。
        const srcEntry = { name: kind, ok: entry.status === 'done', hits: entry.status === 'done' ? parsed.length : 0,
          reason: entry.status === 'done' ? null : String(entry.reason || res.reason || 'failed').slice(0, 100) }
        cur.sources = Array.isArray(cur.sources) ? cur.sources.slice() : []
        const sIdx = cur.sources.findIndex(x => x && x.name === kind)
        if (sIdx >= 0) cur.sources[sIdx] = { ...cur.sources[sIdx], ...srcEntry }
        else cur.sources.push(srcEntry)
        if (parsed.length) cur.hits = [...(cur.hits || []), ...parsed]
        cur.retrieved_at = entry.at    // 升级确实跑了新检索，证据时刻刷新
        cur.line = buildLine(cur)
        writeFileSync(poolPath, JSON.stringify(cur, null, 2) + '\n', 'utf8')
        appendFileSync(ledgerPath, JSON.stringify({
          at: entry.at, event: 'upgrade', provenance: 'host', shape, kind, status: entry.status, hits: entry.hits,
          sources: cur.sources.map(s => ({ name: s.name, ok: !!s.ok, hits: Number(s.hits) || 0 })),
        }) + '\n', 'utf8')
        if (opts.onUpgrade) opts.onUpgrade(entry)
      } catch { /* 升级失败不能影响主流程 */ }
    })
    if (!c && opts.spawnAsync === undefined) {
      // 默认执行器返回空句柄说明环境不支持异步；记账仍留痕，不假装已升级。
      ensure(ledgerPath)
      appendFileSync(ledgerPath, JSON.stringify({ at, event: 'upgrade-unavailable', provenance: 'host', shape, kind }) + '\n', 'utf8')
    }
  }

  return { shape, seen, tier, hits: hits.length, line: pool.line, sources, reused: reuse }
}

// CLI 只用于离线自检；生产路径由 dsh-circulation 的 session/event 钩子调用。
if (process.argv[1] && process.argv[1].endsWith('wake-pool.mjs') && process.argv.includes('--selftest')) {
  const i = process.argv.indexOf('--selftest')
  const q = process.argv[i + 1] || '注意力 唤醒池 钩子'
  console.log(JSON.stringify(produceWakePool(q, { pool: path.join(ROOT, 'workspace/tmp/wake-pool-test.json'), ledger: path.join(ROOT, 'workspace/tmp/wake-use-test.jsonl') }), null, 2))
}
