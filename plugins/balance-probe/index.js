// dsh-balance-probe —— 只读余额探针（2026-11-09）
//
// 为什么有它：状态条的「余额/今日花费」来自 ~/.dsh/.dshw-usage.json，
// 而那个文件的唯一写手（dsh-whale-widget）只在有人请求它的端点时才写 ——
// 于是没人看界面时，读数会静默地冻住，而界面照旧显示旧数。
// 这里不改那条链，只做一件事：把**宿主自己的账号服务**（官方接口）的余额
// 暴露成一个本机端点 + 落一份带 as_of 的文件，给 tools/ 侧按需取。
//
// 定死的规矩（下次改之前先读这五条）：
//   1. 只读：只 GET，不写账本、不动凭据、不改余额。
//   2. 不缓存错误：失败就回 unavailable，不拿旧值凑数。
//   3. 不重试：一次失败就停，由调用方下次再来。
//   4. 必须带 as_of：没有时间的数，不许当成「现在」。
//   5. deepseekAccount **不进 inject**：它是可选服务，进 inject 会让整个插件永远不 apply。

import { writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const inject = ['webServer']

const OUT_FILE = join(homedir(), '.dsh', 'balance-self.json')
const TIMEOUT_MS = 8000
const MIN_INTERVAL_MS = 60_000 // 冷却：一分钟内重复请求直接回上次结果

let last = null // 最近一次**成功**结果 | null（失败永远不进这里 —— 规矩 2「不缓存错误」）
let lastError = null // 最近一次失败（只用于冷却期内原样回报，不冒充读数）
let inFlight = null
let lastAttempt = 0

function sendJson(res, code, payload) {
  try {
    res.statusCode = code
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(JSON.stringify(payload))
  } catch {
    /* 响应已经断了就算了 */
  }
}

function isLoopback(req) {
  try {
    const host = String((req && req.headers && req.headers.host) || '')
    const name = host.split(':')[0].toLowerCase()
    return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1'
  } catch {
    return false
  }
}

// 把平台返回的钱包数组按币种加总；normal=充值，bonus=赠金。
function sumWallets(list) {
  const out = {}
  if (!Array.isArray(list)) return out
  for (const w of list) {
    if (!w || typeof w !== 'object') continue
    const n = Number(w.balance)
    if (!Number.isFinite(n)) continue
    const cur = String(w.currency || 'CNY')
    out[cur] = (out[cur] || 0) + n
  }
  return out
}

async function probe(ctx) {
  let account = null
  try {
    account = typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : null
  } catch {
    account = null
  }
  if (!account || typeof account.getBalance !== 'function') {
    return { ok: false, reason: 'no-account-service' }
  }
  const call = account.getBalance({
    version: String(process.env.DSH_CLIENT_VERSION || process.env.DSH_VERSION || '') || 'unknown',
    locale: String(process.env.DSH_LOCALE || '') || 'zh_CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  })
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS)
  })
  let result
  try {
    result = await Promise.race([call, timeout])
  } catch (err) {
    return { ok: false, reason: 'call-failed', detail: String((err && err.message) || err).slice(0, 160) }
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (!result) return { ok: false, reason: 'no-credential' }
  if (result.status !== 'ready') return { ok: false, reason: 'not-ready', status: String(result.status || 'unknown') }

  const normal = sumWallets(result.value)
  const bonus = sumWallets(result.bonusWallets)
  const currencies = Array.from(new Set([...Object.keys(normal), ...Object.keys(bonus)]))
  const total = {}
  for (const cur of currencies) total[cur] = (normal[cur] || 0) + (bonus[cur] || 0)

  return {
    ok: true,
    source: 'deepseekAccount',
    at: Date.now(),
    as_of: new Date().toISOString(),
    normal,
    bonus,
    total,
    wallets: Array.isArray(result.value) ? result.value.length : 0,
    bonusWallets: Array.isArray(result.bonusWallets) ? result.bonusWallets.length : 0,
  }
}

function persist(payload) {
  // 测试时置 BALANCE_PROBE_NO_PERSIST=1，别把假数据写进生产的 balance-self.json
  // （2026-11-09 18:26 踩过：单测 E 用例的 10.75 覆盖了真实值，得再探一次才盖回来）
  if (process.env.BALANCE_PROBE_NO_PERSIST === '1') return
  try {
    mkdirSync(join(homedir(), '.dsh'), { recursive: true })
    // 2026-11-09 18:3x 修：失败**不许**覆盖上一次的成功值 —— 否则一次网络抽风就把
    // 「最后已知真值」换成一条错误，比没有这个文件更糟。失败时保留 ok/last_at，另附 error。
    if (payload && payload.ok) {
      writeFileSync(OUT_FILE, JSON.stringify(payload), 'utf8')
      return
    }
    const prev = last && last.ok ? last : null
    writeFileSync(OUT_FILE, JSON.stringify({
      ok: false,
      reason: payload && payload.reason,
      at: payload && payload.at,
      as_of: payload && payload.as_of,
      // 最后已知真值（可能很旧，但它是真的；有没有用由读方按 as_of 自己判）
      last_ok: prev ? { total: prev.total, at: prev.at, as_of: prev.as_of } : null,
    }), 'utf8')
  } catch {
    /* 落盘失败不影响返回 */
  }
}

export function apply(ctx) {
  if (!ctx || !ctx.webServer || typeof ctx.webServer.register !== 'function') return

  const disposers = []
  const handler = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, reason: 'read-only' })
    if (!isLoopback(req)) return sendJson(res, 403, { ok: false, reason: 'loopback-only' })

    const now = Date.now()
    const cachedPayload = last && last.ok ? last : lastError
    if (cachedPayload && now - lastAttempt < MIN_INTERVAL_MS) {
      // 冷却期内原样回报上一次的结果（成功就是成功，失败就是失败，标 cached 不冒充新读数）
      return sendJson(res, 200, { ...cachedPayload, cached: true, age_ms: now - lastAttempt })
    }
    if (inFlight) return sendJson(res, 200, { ...(cachedPayload || { ok: false, reason: 'in-flight' }), cached: true })

    lastAttempt = now
    inFlight = probe(ctx)
    let payload
    try {
      payload = await inFlight
    } catch (err) {
      payload = { ok: false, reason: 'probe-threw', detail: String((err && err.message) || err).slice(0, 160) }
    } finally {
      inFlight = null
    }
    // 规矩 2：失败**不进**成功缓存，只记在 lastError 里（下次冷却期内原样回报它）
    if (payload && payload.ok) {
      last = payload
      lastError = null
    } else {
      lastError = { ...payload, at: (payload && payload.at) || now, as_of: (payload && payload.as_of) || new Date(now).toISOString() }
      payload = lastError
    }
    persist(payload)
    return sendJson(res, 200, payload)
  }

  try {
    disposers.push(ctx.webServer.register({ kind: 'exact', path: '/balance-probe.json', handler }))
  } catch (err) {
    try {
      console.warn('[balance-probe] 注册路由失败：' + String((err && err.message) || err))
    } catch {
      /* 忽略 */
    }
  }

  return () => {
    for (const d of disposers) {
      try {
        if (typeof d === 'function') d()
      } catch {
        /* 忽略 */
      }
    }
  }
}
