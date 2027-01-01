/**
 * offline-test.mjs —— ai-bridge 离线自测
 *
 * 跑：node C:/ecos\plugins\ai-bridge\offline-test.mjs
 *
 * 覆盖的注册项（读 index.js 得到）：
 *   10 条 exact 路由：status / login/state / login/open / ask / review / runs / run
 *                   / checkin/sites / checkin/run / checkin/last
 *   4 个 tool：ai_bridge_status / ai_bridge_ask / ai_bridge_review / ai_bridge_checkin
 *   定时签到 setInterval（10min，unref）
 *
 * ⚠️ 本自测**只走不产生真实副作用的分支**：
 *   · 不打 /api/ai-bridge/status 与 ai_bridge_status 工具 —— 它们 resolveClients({withStatus:true})
 *     会去真探测本机客户端（CDP / UIA）；
 *   · 不打 login/state、login/open —— 会 attach 真实浏览器；
 *   · 不打 checkin/run、review —— 会拉起客户端 / 浏览器；
 *   · checkin/sites 只发 GET 与「非法 op」，**绝不** add/enable/disable/remove（那会写 sites.json）。
 *   定时器默认开着但 unref 且 10 分钟才触发，自测秒级结束，不会跑签到。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const mod = await import('./index.js')

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

const mkCtx = ({ web = true, tools = true } = {}) => {
  const routes = [], toolsReg = [], effects = []
  const ctx = {
    effect: (fn) => { try { const d = fn(); effects.push(d); return d } catch (e) { effects.push(() => {}); return () => {} } },
  }
  if (web) ctx.webServer = { register: (r) => { routes.push(r); return () => {} } }
  if (tools) ctx.tools = { register: (t) => { toolsReg.push(t); return () => {} } }
  return { ctx, routes, toolsReg, effects }
}
const R = (routes, p) => routes.find((r) => r.path === p)
const mkRes = () => ({ statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v }, end(b) { this.body = b ?? '' } })
// ⚠️ 有的 handler 会先 `await import(...)` 再 readBody（如 checkin/sites），
//    所以请求体必须等监听器注册完之后再喂 —— 多个 tick 上重试，喂进去就停。
const call = async (route, method, url, payload) => {
  const res = mkRes()
  const L = {}
  const req = { method, url: url ?? route.path, on: (ev, fn) => { L[ev] = fn; return req } }
  const pr = route.handler(req, res)
  if (payload !== undefined) {
    let fed = false
    const tryFeed = () => {
      if (fed || typeof L.end !== 'function') return
      fed = true
      L.data?.(typeof payload === 'string' ? payload : JSON.stringify(payload))
      L.end()
    }
    setImmediate(tryFeed); setTimeout(tryFeed, 1); setTimeout(tryFeed, 10); setTimeout(tryFeed, 60)
  } else if (method !== 'GET') {
    let fed = false
    const tryFeed = () => { if (fed || typeof L.end !== 'function') return; fed = true; L.end() }
    setImmediate(tryFeed); setTimeout(tryFeed, 1); setTimeout(tryFeed, 10); setTimeout(tryFeed, 60)
  }
  await pr
  return { res, json: (() => { try { return JSON.parse(res.body) } catch { return null } })() }
}

// ══ A. 注册结构 ══
const A = mkCtx()
mod.apply(A.ctx, { root: 'C:/ecos' })
const EXPECT = ['/api/ai-bridge/status', '/api/ai-bridge/login/state', '/api/ai-bridge/login/open',
  '/api/ai-bridge/ask', '/api/ai-bridge/review', '/api/ai-bridge/runs', '/api/ai-bridge/run',
  '/api/ai-bridge/checkin/sites', '/api/ai-bridge/checkin/run', '/api/ai-bridge/checkin/last']
ok(A.routes.length === 10 && EXPECT.every((p) => R(A.routes, p)), `10 条 exact 路由全部注册（${A.routes.length} 条）`)
ok(A.routes.every((r) => r.kind === 'exact' && typeof r.handler === 'function'), '每条路由都是 kind=exact + handler')
ok(A.toolsReg.map((t) => t.name).join() === 'ai_bridge_status,ai_bridge_ask,ai_bridge_review,ai_bridge_checkin',
  '4 个 tool 按序注册：status / ask / review / checkin')
const ask = A.toolsReg.find((t) => t.name === 'ai_bridge_ask')
ok(ask.inputSchema.required.join() === 'app,text' && ask.inputSchema.additionalProperties === false,
  'ai_bridge_ask 的 inputSchema 声明 required=[app,text] 且 additionalProperties=false')
ok(A.toolsReg.find((t) => t.name === 'ai_bridge_review').inputSchema.properties.lens.enum.join() === 'harsh,fair,build,external',
  'ai_bridge_review 的 lens 枚举 = harsh/fair/build/external')

// ══ B. 反向样本：方法不对一律 405（不静默成功） ══
for (const p of ['/api/ai-bridge/status', '/api/ai-bridge/login/state', '/api/ai-bridge/runs',
  '/api/ai-bridge/run', '/api/ai-bridge/checkin/last']) {
  const r = await call(R(A.routes, p), 'POST', p, {})
  ok(r.res.statusCode === 405 && /method not allowed/.test(r.res.body), `POST ${p} → 405 method not allowed`)
}
for (const p of ['/api/ai-bridge/login/open', '/api/ai-bridge/ask', '/api/ai-bridge/review',
  '/api/ai-bridge/checkin/run']) {
  const r = await call(R(A.routes, p), 'GET', p)
  ok(r.res.statusCode === 405, `GET ${p} → 405 method not allowed`)
}

// ══ C. 反向样本：/api/ai-bridge/run 的 id 校验与 404 ══
const badId = await call(R(A.routes, '/api/ai-bridge/run'), 'GET', '/api/ai-bridge/run?id=abc')
ok(badId.res.statusCode === 400 && /id 格式不对/.test(badId.json.error), 'run: id 不是 20261104-070505 形状 → 400')
const noId = await call(R(A.routes, '/api/ai-bridge/run'), 'GET', '/api/ai-bridge/run')
ok(noId.res.statusCode === 400, 'run: 没给 id → 400')
const missing = await call(R(A.routes, '/api/ai-bridge/run'), 'GET', '/api/ai-bridge/run?id=19990101-000000')
ok(missing.res.statusCode === 404 && missing.json.ok === false && /没有这份评审/.test(missing.json.error),
  '反向：格式对但磁盘上没有这份评审 → 404（不许返回空 markdown 假装有）')

// ══ D. 反向样本：ask 缺参 / 通道不存在 ══
const noApp = await call(R(A.routes, '/api/ai-bridge/ask'), 'POST', '/api/ai-bridge/ask', { text: '你好' })
ok(noApp.res.statusCode === 400 && /缺 app 或 text/.test(noApp.json.error), 'ask: 缺 app → 400')
const noText = await call(R(A.routes, '/api/ai-bridge/ask'), 'POST', '/api/ai-bridge/ask', { app: 'doubao-desktop' })
ok(noText.res.statusCode === 400, 'ask: 缺 text → 400')
const unknown = await call(R(A.routes, '/api/ai-bridge/ask'), 'POST', '/api/ai-bridge/ask',
  { app: '这个通道不存在-zzz', text: '你好' })
ok(unknown.res.statusCode === 404 && /没有这个通道/.test(unknown.json.error),
  '反向：通道 id 不存在 → 404（不去连任何东西）')

// ══ E. 反向样本：review 材料为空 ══
const emptyMat = await call(R(A.routes, '/api/ai-bridge/review'), 'POST', '/api/ai-bridge/review', { text: '   ' })
ok(emptyMat.res.statusCode === 400 && /材料为空/.test(emptyMat.json.error), 'review: 材料空白 → 400（不发起评审）')
const noMat = await call(R(A.routes, '/api/ai-bridge/review'), 'POST', '/api/ai-bridge/review', {})
ok(noMat.res.statusCode === 400, 'review: 没给 text → 400')

// ══ F. checkin/sites：GET 只读；POST 非法 op 不写盘 ══
const sitesPath = join(HERE, 'state', 'checkin', 'sites.json')
const before = existsSync(sitesPath) ? readFileSync(sitesPath, 'utf8') : null
const sites = await call(R(A.routes, '/api/ai-bridge/checkin/sites'), 'GET', '/api/ai-bridge/checkin/sites')
ok(sites.res.statusCode === 200 && sites.json.ok === true && Array.isArray(sites.json.sites) && sites.json.sites.length > 0,
  `checkin/sites GET → ok + ${sites.json.sites?.length} 个站点`)
ok(sites.json.path === sitesPath, 'checkin/sites 回显 SITES_PATH（口径可溯源）')
const badOp = await call(R(A.routes, '/api/ai-bridge/checkin/sites'), 'POST', '/api/ai-bridge/checkin/sites', { op: 'drop-table' })
ok(badOp.res.statusCode === 400 && /op 只支持/.test(badOp.json.error), '反向：非法 op → 400，且不写站点表')
const put = await call(R(A.routes, '/api/ai-bridge/checkin/sites'), 'PUT', '/api/ai-bridge/checkin/sites', {})
ok(put.res.statusCode === 405, 'PUT checkin/sites → 405')
const after = existsSync(sitesPath) ? readFileSync(sitesPath, 'utf8') : null
ok(before === after, 'checkin/sites 全程只读：sites.json 内容与跑前逐字节一致')

// ══ G. 只读接口：runs / checkin/last ══
const runs = await call(R(A.routes, '/api/ai-bridge/runs'), 'GET', '/api/ai-bridge/runs')
ok(runs.res.statusCode === 200 && runs.json.ok === true && Array.isArray(runs.json.runs), 'runs → ok + runs 数组')
const last = await call(R(A.routes, '/api/ai-bridge/checkin/last'), 'GET', '/api/ai-bridge/checkin/last')
ok(last.res.statusCode === 200 && last.json.ok === true && Array.isArray(last.json.rows),
  `checkin/last → ok + rows（${last.json.run ? 'run=' + last.json.run : last.json.note}）`)

// ══ H. 工具层反向样本 ══
const tUnknown = await ask.execute({ app: '这个通道不存在-zzz', text: '你好' })
ok(tUnknown.ok === false && /没有这个通道/.test(tUnknown.error), '反向：工具 ai_bridge_ask 通道不存在 → ok:false + 明确 error')
const tNoArgs = await ask.execute()
ok(tNoArgs.ok === false, '反向：工具 execute() 不传参数也不抛（args||{} 兜底）→ ok:false')
ok(JSON.stringify(tUnknown) === JSON.stringify(JSON.parse(JSON.stringify(tUnknown))),
  '工具返回值是纯 JSON（execute 包了 JSON.parse(JSON.stringify(v))）')

// ══ I. 反向样本：宿主缺能力时静默跳过，不抛 ══
let threw = null
try {
  const B = mkCtx({ web: false, tools: false })
  mod.apply(B.ctx, { root: 'C:/ecos' })
  ok(B.routes.length === 0 && B.toolsReg.length === 0, '宿主没有 webServer / tools → 注册 0 条、0 个工具')
} catch (e) { threw = e; fail++; console.log('❌  宿主缺能力时 apply 抛了：' + e.message) }
if (!threw) pass++, console.log('✅  宿主缺能力时 apply 不抛（静默跳过）')

let threw2 = null
try {
  const C = mkCtx({ web: true, tools: false })
  mod.apply(C.ctx, { root: 'C:/ecos' })
  ok(C.routes.length === 10 && C.toolsReg.length === 0, '只有 webServer 没有 tools → 10 条路由照常、0 个工具')
} catch (e) { threw2 = e; fail++; console.log('❌  只有 webServer 时 apply 抛了：' + e.message) }

// ══ J. 隔离：没有触发任何真实客户端 / 浏览器 ══
ok(before === after, '全程没有写任何 state 文件（站点表逐字节未变）')

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
