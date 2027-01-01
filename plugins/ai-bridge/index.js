// index.js —— @dafeiyu/ai-bridge 宿主端
// 把本机若干 AI 客户端收成统一通道，对外提供：
//   · 状态看板（哪些通道现在能用）
//   · 多方评审（同一份材料分发给多个模型，交叉出报告，落盘可追溯）
//   · 自动签到（站点计划表 + 探测/点击，默认只探不点）
// 扩展方式：往 clients/ 丢一个 xxx.client.mjs（导出 makeWebClient / makeWebAi 的产物），
//          重启后自动出现在通道表里 —— 宿主代码不用改一行。
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))

export const inject = ['webServer', 'tools']

const sendJson = (res, code, payload) => {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** 读请求体（JSON），失败返回 {} */
const readBody = (req) => new Promise((ok) => {
  let buf = ''
  req.on('data', (c) => { buf += c; if (buf.length > 4_000_000) req.destroy() })
  req.on('end', () => { try { ok(JSON.parse(buf || '{}')) } catch { ok({}) } })
  req.on('error', () => ok({}))
})

export function apply(ctx, config) {
  const root = typeof config?.root === 'string' && config.root ? config.root : 'C:/ecos'
  const stateDir = join(HERE, 'state')
  const runsDir = join(stateDir, 'runs')
  try { mkdirSync(runsDir, { recursive: true }) } catch { }

  // 动态 import：插件加载时不要去连任何客户端（那会把宿主启动拖慢 / 卡住）
  const mod = (rel) => import(new URL(rel, import.meta.url).href)

  const getRegistry = async () => (await mod('./lib/registry.mjs'))
  const statusOf = async (ids) => {
    const { resolveClients } = await getRegistry()
    const list = await resolveClients({ withStatus: true, ids })
    return list.map((c) => ({
      id: c.id,
      label: c.label,
      order: c.order,
      transport: c.transport,
      enabled: c.cfg.enabled !== false,
      metered: !!c.capabilities?.metered,
      capabilities: c.capabilities || {},
      notes: c.notes || '',
      state: c.status || { ready: false, detail: '未探测' },
      cfg: { ...{ port: c.cfg.port, exe: c.cfg.exe, url: c.cfg.url } },
    }))
  }

  // ───────────────────────── HTTP API ─────────────────────────
  const route = (path, handler) => {
    try {
      ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path,
        handler: async (req, res) => {
          try { await handler(req, res) }
          catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message || e) }) }
        },
      }))
    } catch { /* 宿主没有 webServer 能力时静默跳过 */ }
  }

  route('/api/ai-bridge/status', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const channels = await statusOf()

    // 登录看板与通道表打通：网页版通道的真实可用性由「登录态」决定，不让它自己猜
    try {
      const { checkAll } = await loginMod()
      const lg = await checkAll()
      const byId = new Map(lg.sites.map((s) => [s.id, s]))
      const stateZh = { ready: '已登录', 'need-login': '待登录', offline: '无调试口', 'no-tab': '未打开', unknown: '不确定' }
      for (const c of channels) {
        const l = byId.get(c.id)
        if (!l) continue
        const ready = l.state === 'ready'
        c.login = { state: l.state, label: stateZh[l.state] || l.state, detail: l.detail }
        c.state = { ...(c.state || {}), ready, detail: (stateZh[l.state] || l.state) + ' · ' + l.detail }
      }
    } catch { /* 登录探测失败不影响通道表本身 */ }
    sendJson(res, 200, {
      ok: true,
      root,
      pluginDir: HERE,
      counts: {
        total: channels.length,
        ready: channels.filter((c) => c.state?.ready).length,
        free: channels.filter((c) => !c.metered).length,
        metered: channels.filter((c) => c.metered).length,
      },
      channels,
      generatedAt: new Date().toISOString(),
    })
  })

  // ── 登录看板：只 attach 现有浏览器，不重启、不杀标签页 ──
  // 按文件 mtime 做缓存失效：改了 lib/login.mjs 不用重启宿主，下一次调用自动加载新版
  const loginMod = async () => {
    let v = '1'
    try { const { statSync } = await import('node:fs'); v = String(Math.round(statSync(new URL('./lib/login.mjs', import.meta.url)).mtimeMs)) } catch { }
    return mod('./lib/login.mjs?m=' + v)
  }

  route('/api/ai-bridge/login/state', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const { checkAll, DEFAULT_PORT } = await loginMod()
    const q = (() => { try { return new URL(req.url, 'http://x').searchParams } catch { return new URLSearchParams() } })()
    const port = Number(q.get('port') || DEFAULT_PORT)
    sendJson(res, 200, await checkAll(port))
  })

  route('/api/ai-bridge/login/open', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readBody(req)
    const { openSite, DEFAULT_PORT } = await loginMod()
    const r = await openSite(String(body.id || ''), Number(body.port || DEFAULT_PORT), { mode: String(body.mode || 'home') })
    sendJson(res, r.ok ? 200 : 400, r)
  })

  // 单通道问一句（不落盘，给调试用）
  route('/api/ai-bridge/ask', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readBody(req)
    const id = String(body.app || '')
    const text = String(body.text || '')
    if (!id || !text) return sendJson(res, 400, { ok: false, error: '缺 app 或 text' })
    const { resolveClients } = await getRegistry()
    const [c] = await resolveClients({ withStatus: false, ids: [id] })
    if (!c) return sendJson(res, 404, { ok: false, error: `没有这个通道：${id}` })
    const r = await c.ask(c.cfg, text, {
      waitReply: Number(body.timeout || 180),
      timeoutSec: Number(body.timeout || 180),
      newChat: !!body.newChat,
    })
    sendJson(res, 200, { ok: r.ok, text: r.text || '', error: r.error || null, meta: r.meta || {} })
  })

  // 多方评审：同材料 → 多模型 → 交叉报告
  route('/api/ai-bridge/review', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readBody(req)
    const material = String(body.text || '')
    if (!material.trim()) return sendJson(res, 400, { ok: false, error: '材料为空' })
    const { runReview } = await mod('./review/review.mjs')
    const apps = Array.isArray(body.apps) ? body.apps : (config?.reviewChannels || ['doubao-desktop', 'workbuddy-desktop'])
    const r = await runReview({
      text: material,
      question: String(body.question || ''),
      lens: String(body.lens || 'harsh'),
      apps,
      round2: !!body.round2,
      timeoutSec: Number(body.timeout || 200),
      newChat: !!body.newChat,
      title: String(body.title || ''),
    })
    sendJson(res, 200, { ok: r.ok, dir: r.dir, meta: r.meta, results: r.results, cross: r.cross })
  })

  route('/api/ai-bridge/runs', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    try {
      const { listRuns } = await mod('./review/review.mjs')
      sendJson(res, 200, { ok: true, runs: await listRuns(20) })
    } catch (e) { sendJson(res, 200, { ok: false, runs: [], error: String(e?.message || e) }) }
  })

  // 单份评审全文
  route('/api/ai-bridge/run', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const u = new URL(req.url, 'http://x')
    const id = String(u.searchParams.get('id') || '')
    if (!/^\d{8}-\d{6}$/.test(id)) return sendJson(res, 400, { ok: false, error: 'id 格式不对（形如 20261104-070505）' })
    const f = join(runsDir, id, 'review.md')
    if (!existsSync(f)) return sendJson(res, 404, { ok: false, error: '没有这份评审' })
    sendJson(res, 200, { ok: true, id, markdown: readFileSync(f, 'utf8') })
  })

  // ── 签到：站点表（扩展接口就在这）──
  route('/api/ai-bridge/checkin/sites', async (req, res) => {
    const m = await mod('./checkin/plans.mjs')
    if (req.method === 'GET') {
      const sites = m.loadSites()
      return sendJson(res, 200, { ok: true, sites, path: m.SITES_PATH })
    }
    if (req.method === 'POST') {
      const body = await readBody(req)
      const op = String(body.op || '')
      if (op === 'add') return sendJson(res, 200, { ok: true, site: m.addSite(body.site || {}) })
      if (op === 'enable') { m.setEnabled(String(body.id), true); return sendJson(res, 200, { ok: true }) }
      if (op === 'disable') { m.setEnabled(String(body.id), false); return sendJson(res, 200, { ok: true }) }
      if (op === 'remove') { m.removeSite(String(body.id)); return sendJson(res, 200, { ok: true }) }
      return sendJson(res, 400, { ok: false, error: 'op 只支持 add/enable/disable/remove' })
    }
    sendJson(res, 405, { error: 'method not allowed' })
  })

  route('/api/ai-bridge/checkin/run', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readBody(req)
    const { runCheckin } = await mod('./checkin/checkin.mjs')
    const doIt = body.doIt === true // 默认只探不点
    const r = await runCheckin({
      sites: Array.isArray(body.sites) && body.sites.length ? body.sites : undefined,
      doIt,
      port: Number(body.port || 0) || undefined,
    })
    sendJson(res, 200, { ok: r.ok, dir: r.dir, rows: r.rows, seconds: r.seconds, clicked: doIt })
  })

  route('/api/ai-bridge/checkin/last', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const dir = join(stateDir, 'checkin')
    try {
      if (!existsSync(dir)) return sendJson(res, 200, { ok: true, rows: [], note: '还没跑过' })
      const subs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
      const last = subs.at(-1)
      if (!last) return sendJson(res, 200, { ok: true, rows: [], note: '还没跑过' })
      const f = join(dir, last, 'rows.json')
      const rows = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : []
      sendJson(res, 200, { ok: true, run: last, rows })
    } catch (e) { sendJson(res, 200, { ok: false, rows: [], error: String(e?.message || e) }) }
  })

  // ───────────────────────── 给 agent 用的工具 ─────────────────────────
  if (ctx.tools?.register) {
    try {
      const tool = (spec) => ctx.tools.register({
        ...spec,
        async execute(args) {
          const v = await spec.execute(args || {})
          try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
        },
      })

      tool({
        name: 'ai_bridge_status',
        description: '列出本机所有 AI 通道（豆包/WorkBuddy/网页版…）现在能不能用。不加参数。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          const channels = await statusOf()

    // 登录看板与通道表打通：网页版通道的真实可用性由「登录态」决定，不让它自己猜
    try {
      const { checkAll } = await loginMod()
      const lg = await checkAll()
      const byId = new Map(lg.sites.map((s) => [s.id, s]))
      const stateZh = { ready: '已登录', 'need-login': '待登录', offline: '无调试口', 'no-tab': '未打开', unknown: '不确定' }
      for (const c of channels) {
        const l = byId.get(c.id)
        if (!l) continue
        const ready = l.state === 'ready'
        c.login = { state: l.state, label: stateZh[l.state] || l.state, detail: l.detail }
        c.state = { ...(c.state || {}), ready, detail: (stateZh[l.state] || l.state) + ' · ' + l.detail }
      }
    } catch { /* 登录探测失败不影响通道表本身 */ }
          return {
            ready: channels.filter((c) => c.state?.ready).map((c) => c.id),
            unavailable: channels.filter((c) => !c.state?.ready).map((c) => ({ id: c.id, why: c.state?.detail })),
            metered: channels.filter((c) => c.metered).map((c) => c.id),
          }
        },
      })

      tool({
        name: 'ai_bridge_ask',
        description: '把一个提问发给指定的本机 AI 客户端，返回它的回答。app 用 ai_bridge_status 查到的 id。',
        inputSchema: {
          type: 'object',
          properties: {
            app: { type: 'string', description: '通道 id，如 doubao / workbuddy / web-kimi' },
            text: { type: 'string', description: '要问的话' },
            timeoutSec: { type: 'number', description: '等回复上限，默认 180' },
          },
          required: ['app', 'text'],
          additionalProperties: false,
        },
        async execute(args) {
          const { resolveClients } = await getRegistry()
          const [c] = await resolveClients({ withStatus: false, ids: [String(args.app)] })
          if (!c) return { ok: false, error: `没有这个通道：${args.app}` }
          const r = await c.ask(c.cfg, String(args.text), { waitReply: Number(args.timeoutSec || 180), timeoutSec: Number(args.timeoutSec || 180) })
          return { ok: r.ok, app: c.id, text: r.text || '', error: r.error || null, meta: r.meta || {} }
        },
      })

      tool({
        name: 'ai_bridge_review',
        description: '把同一份材料分发给多个本机 AI 交叉评审，落盘成报告。默认走免费通道（doubao + workbuddy）。',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '被评审的材料全文' },
            question: { type: 'string', description: '要它们回答什么问题（留空用默认审稿问题）' },
            lens: { type: 'string', enum: ['harsh', 'fair', 'build', 'external'], description: '评审立场' },
            apps: { type: 'array', items: { type: 'string' }, description: '指定通道 id 列表' },
            timeoutSec: { type: 'number' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        async execute(args) {
          const { runReview } = await mod('./review/review.mjs')
          const r = await runReview({
            text: String(args.text),
            question: String(args.question || ''),
            lens: String(args.lens || 'harsh'),
            apps: Array.isArray(args.apps) && args.apps.length ? args.apps : (config?.reviewChannels || ['doubao-desktop', 'workbuddy-desktop']),
            timeoutSec: Number(args.timeoutSec || 200),
          })
          return {
            ok: r.ok,
            report: r.dir ? join(r.dir, 'review.md') : null,
            meta: r.meta,
            perReviewer: (r.results || []).map((x) => ({ app: x.app, ok: x.ok, chars: (x.text || '').length, error: x.error || null })),
          }
        },
      })

      tool({
        name: 'ai_bridge_checkin',
        description: '探（默认）或执行本机 AI 站点的每日签到。doIt=false 只打开站点看有没有签到按钮，不点击。',
        inputSchema: {
          type: 'object',
          properties: {
            doIt: { type: 'boolean', description: 'true 才真的点签到（默认 false 只探）' },
            sites: { type: 'array', items: { type: 'string' }, description: '只要这些站点 id' },
          },
          additionalProperties: false,
        },
        async execute(args) {
          const { runCheckin } = await mod('./checkin/checkin.mjs')
          const r = await runCheckin({ doIt: args.doIt === true, sites: Array.isArray(args.sites) ? args.sites : undefined })
          return { ok: r.ok, dir: r.dir, clicked: args.doIt === true, rows: r.rows }
        },
      })
    } catch { /* 宿主没 tools 能力时静默跳过 */ }
  }

  // ───────────────────────── 定时签到（低频，自己兜异常）─────────────────────────
  const chk = config?.checkin || {}
  if (chk.enabled !== false) {
    const hour = Number(chk.hour) >= 0 ? Number(chk.hour) : 9
    let lastDay = ''
    const timer = setInterval(async () => {
      try {
        const now = new Date()
        const day = now.toISOString().slice(0, 10)
        if (now.getHours() !== hour || lastDay === day) return
        lastDay = day
        const { runCheckin } = await mod('./checkin/checkin.mjs')
        // 每天到点只探不点；真要自动点，必须在 cordis.patch.yml 里显式写 autoClick: true
        await runCheckin({ doIt: chk.autoClick === true })
      } catch { /* 定时器里的异常必须自己吃掉，否则会杀掉宿主进程 */ }
    }, 10 * 60 * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    ctx.effect(() => () => clearInterval(timer))
  }
}
