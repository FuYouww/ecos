import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'

export const inject = ['webServer']

const OPEN_EXTS = new Set(['.md', '.json', '.txt', '.png', '.jpg', '.jpeg', '.svg', '.html', '.csv'])

function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le')
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.slice(2))
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const t = swapped[i]
      swapped[i] = swapped[i + 1]
      swapped[i + 1] = t
    }
    return swapped.toString('utf16le')
  }
  const utf8 = buf.toString('utf8')
  if (utf8.includes('\u0000')) return buf.toString('utf16le')
  return utf8
}

function readText(file) {
  try { return decodeText(readFileSync(file)) } catch { return '' }
}

function readJson(file, fallback) {
  try { return JSON.parse(readText(file)) } catch { return fallback }
}

function safeText(file, max = 4000) {
  return readText(file).slice(0, max)
}

function serviceRegistry(root) {
  return readJson(join(root, 'config', 'web-artifacts-services.json'), {})
}

function startService(root, origin) {
  const registry = serviceRegistry(root)
  const entry = registry[origin]
  if (!entry?.start) throw new Error('no starter for this origin')
  const scriptsDir = resolve(root, 'scripts')
  const script = resolve(root, entry.start)
  const rel = relative(scriptsDir, script)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || extname(script).toLowerCase() !== '.ps1') {
    throw new Error('starter must be under scripts/ and .ps1')
  }
  if (!existsSync(script)) throw new Error('starter script missing')
  const logFile = join(root, '.runtime', 'logs', `web-artifacts-start-${new URL(origin).port}.log`)
  const run = `cmd.exe /c powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${script}" > "${logFile}" 2>&1`
  const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'"
  const wmi = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${quote(run)}} | Out-Null`
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wmi], {
    cwd: root,
    timeout: 10000,
    windowsHide: true,
  })
  return { started: true, script: rel, log: logFile, waitMs: Number(entry.waitMs || 12000) }
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function humanReportName(file) {
  const base = String(file).split(/[\\/]/).pop() || ''
  let s = base.replace(/\.(md|json|jsonl|txt|csv)$/i, '')
  s = s.replace(/^\d{4}-\d{2}-\d{2}[-_]?/, '')      // 去日期前缀
  s = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s) s = base
  return s.length > 38 ? s.slice(0, 37) + '…' : s
}

function reportTitle(file) {
  const text = safeText(file, 4000)
  const heading = /^#\s+(.+)$/m.exec(text)
  const desc = /^description:\s*(.+)$/m.exec(text)
  return {
    title: (heading?.[1] || humanReportName(file) || '').trim(),
    purpose: (desc?.[1] || '').trim(),
  }
}

function readLogOrigins(root) {
  const dir = join(root, '.runtime', 'logs')
  const found = new Map()
  if (!existsSync(dir)) return found
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.log')) continue
    const file = join(dir, name)
    const text = readText(file)
    if (!text) continue
    for (const match of text.matchAll(/https?:\/\/127\.0\.0\.1:\d+/g)) {
      const origin = match[0]
      if (!found.has(origin)) found.set(origin, [])
      if (!found.get(origin).includes(name)) found.get(origin).push(name)
    }
  }
  return found
}

function tokenFor(root, origin) {
  const dir = join(root, '.runtime', 'logs')
  if (!existsSync(dir)) return ''
  const escaped = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(escaped + "[^\\s\"']*[?&]token=([A-Za-z0-9_-]+)")
  // token 每次启动都会变：按 mtime 从新到旧取，避免命中过期 token
  const logs = readdirSync(dir)
    .filter((name) => name.endsWith('.log'))
    .map((name) => {
      try { return { name, mtime: statSync(join(dir, name)).mtimeMs } } catch { return { name, mtime: 0 } }
    })
    .sort((a, b) => b.mtime - a.mtime)
  for (const { name } of logs) {
    const text = readText(join(dir, name))
    const match = re.exec(text)
    if (match?.[1]) return match[1]
  }
  return ''
}

function knownOrigins(root, currentOrigin) {
  const all = new Set()
  if (currentOrigin) all.add(currentOrigin)
  for (const origin of readLogOrigins(root).keys()) all.add(origin)
  return all
}

function openExternalUrl(url) {
  const command = `cmd.exe /c start "" "${url}"`
  const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'"
  const wmi = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${quote(command)}} | Out-Null`
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wmi], {
    timeout: 10000,
    windowsHide: true,
  })
}

async function probe(origin) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  try {
    const res = await fetch(origin, { signal: controller.signal })
    const type = res.headers.get('content-type') || ''
    let title = ''
    let description = ''
    if (type.includes('text/html')) {
      const html = (await res.text()).slice(0, 120000)
      title = (/<title[^>]*>(.*?)<\/title>/is.exec(html)?.[1] || '').replace(/\s+/g, ' ').trim()
      description = (/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] || '').trim()
    }
    return {
      online: res.ok || res.status < 500,
      httpStatus: res.status,
      authRequired: res.status === 401 || res.status === 403,
      title,
      description,
    }
  } catch (error) {
    return { online: false, httpStatus: null, authRequired: false, title: '', description: '', error: String(error?.message || error).slice(0, 100) }
  } finally {
    clearTimeout(timer)
  }
}

const REGISTRY_NOTE = '登记表 config/web-artifacts-services.json'

async function discoverEndpoints(root, currentOrigin) {
  const registry = serviceRegistry(root)
  const origins = new Map()
  if (currentOrigin) origins.set(currentOrigin, ['当前 Harness 进程'])
  // 日志里扫到的口子只当线索：没写进登记表的一律不显示，免得幽灵端口混进面板
  for (const [origin, logs] of readLogOrigins(root)) {
    if (!registry[origin]) continue
    if (!origins.has(origin)) origins.set(origin, [])
    for (const log of logs) if (!origins.get(origin).includes(log)) origins.get(origin).push(log)
  }
  // 登记在册但日志还没出现过的，也要露脸，不然刚装好的服务等于不存在
  // 2026-11-29 fix: config/web-artifacts-services.json 里有 _note / _schema / _writers
  // 三个元数据键，它们不是 URL。原代码直接把它们当 origin 传给 new URL()，
  // 抛 Invalid URL → 整个 handler 崩 → /api/web-artifacts 返回 500（实测 11-29）。
  for (const origin of Object.keys(registry).filter((k) => !k.startsWith('_'))) {
    if (!origins.has(origin)) origins.set(origin, [REGISTRY_NOTE])
    else if (!origins.get(origin).length) origins.get(origin).push(REGISTRY_NOTE)
  }
  const items = []
  for (const [origin, sources] of origins) {
    const status = await probe(origin)
    const port = new URL(origin).port
    const meta = registry[origin] || {}
    // 标题给功能名，端口降级成小字注释：看面板的人关心的是"这是什么"，不是"几号口"
    const title = meta.name || status.title || `未登记的本机服务 :${port}`
    const subtitle = [meta.label, `127.0.0.1:${port}`].filter(Boolean).join(' · ')
    const requirements = ['本机回环（127.0.0.1）']
    if (status.authRequired) requirements.push('页面需要会话认证或 token；从对应启动日志获取')
    if (sources.length) requirements.push('来源：' + sources.join('、'))
    items.push({
      id: origin,
      title,
      subtitle,
      registered: Boolean(meta.name),
      url: origin + '/',
      purpose: meta.desc || status.description || (status.title ? `页面：${status.title}` : '本机 Web 服务'),
      requirements,
      online: status.online,
      httpStatus: status.httpStatus,
      authRequired: status.authRequired,
    })
  }
  return items.sort((a, b) => Number(new URL(a.url).port) - Number(new URL(b.url).port))
}

// 列表截断只影响「列几条」，不许影响「共几条」。
const REPORT_SHOWN = 80

function scanReports(root) {
  const dir = join(root, 'reports')
  // 2026-11-29 T1-3: 目录不存在 ≠ 目录空的。
  // 原写法 walk() 对不存在的目录返回 []，面板就显示「报告：0」—— 读的人会当成「没有成果」。
  // 队列那边缺文件报 error:unreadable（对），这里必须同样分开：missing 单独给，total 给 null 不给 0。
  if (!existsSync(dir)) return { missing: true, path: 'reports', total: null, list: [] }
  const all = walk(dir)
    .filter((file) => ['.md', '.json'].includes(extname(file).toLowerCase()))
    .map((file) => {
      const rel = relative(root, file).replaceAll('/', '\\')
      const meta = reportTitle(file)
      let bytes = 0
      let mtime = null
      try {
        const st = statSync(file)
        bytes = st.size
        mtime = st.mtime.toISOString()
      } catch {}
      return {
        path: rel,
        title: meta.title || rel.split('\\').pop(),
        purpose: meta.purpose || '',
        bytes,
        mtime,
      }
    })
    .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)))
  // 2026-11-29 T1-1: 原写法 .slice(0,80) 之后 counts.reports 直接取数组长度，
  // 于是「截断上限 80」被当成「报告总数」报出去（实测真数 125）。
  // 现在 total 在切片前算，cut 只作用于列表。
  return { missing: false, path: 'reports', total: all.length, list: all.slice(0, REPORT_SHOWN) }
}

function discoverPlugins() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const argv = process.argv.join(' ')
  const fromArgv = /--profile\s+([^\s]+)/.exec(argv)?.[1]
  const fromPath = /[\\/]profiles[\\/]([^\\/\s]+)/.exec(argv)?.[1]
  const profileDir = fromArgv ? join(home, 'profiles', fromArgv) : (fromPath ? join(home, 'profiles', fromPath) : (process.env.DSH_PROFILE_DIR || ''))
  if (!profileDir) return { profile: '', plugins: [] }
  const pkg = readJson(join(profileDir, 'package.json'), null)
  if (!pkg) return { profile: profileDir, plugins: [] }
  const names = new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...(pkg.dsh?.profile?.bundles || []),
  ])
  const plugins = [...names].sort().map((name) => {
    const p = readJson(join(profileDir, 'node_modules', name, 'package.json'), null)
    return {
      name,
      version: p?.version || '',
      description: p?.description || '',
    }
  })
  return { profile: profileDir, plugins }
}

async function snapshot(root, currentOrigin) {
  const base = safeText(join(root, 'reports', 'base-acceptance-check.md'))
  const verdict = /结论：\*\*(.+?)\*\*/.exec(base)?.[1] || '未找到验收结论'
  const endpoints = await discoverEndpoints(root, currentOrigin)
  const registry = serviceRegistry(root)
  for (const item of endpoints) {
    const entry = registry[item.id]
    // 光有 start 字段不算数：脚本得真在 scripts/ 下且是 .ps1，否则按钮点下去只会报错
    item.canStart = Boolean(entry?.start && /\.ps1$/i.test(entry.start) && existsSync(resolve(root, entry.start)))
    if (entry?.start && !item.canStart) item.requirements = [...item.requirements, '登记表里的启动脚本 ' + entry.start + ' 不存在或不是 .ps1，一键启动已停用']
    item.current = item.id === currentOrigin
  }
  const reports = scanReports(root)
  const pluginInfo = discoverPlugins()
  return {
    generatedAt: new Date().toISOString(),
    verdict,
    endpoints,
    reports: reports.list,
    // 2026-11-29 T1-1: counts.reports 从「列表长度」改成真实计数；
    // report_total / report_shown 一起给，页面才能写「共 125 · 列 80」而不是把 80 当总数。
    // reports_error 非空时 counts.reports 是 null —— 缺目录不许退化成 0。
    report_total: reports.total,
    report_shown: reports.list.length,
    reports_error: reports.missing ? { error: 'missing', path: reports.path } : null,
    plugins: pluginInfo.plugins,
    profile: pluginInfo.profile,
    counts: {
      endpoints: endpoints.length,
      online: endpoints.filter((item) => item.online).length,
      authRequired: endpoints.filter((item) => item.authRequired).length,
      reports: reports.total,
    },
    note: '动态发现：入口来自本机运行日志与当前 webServer；报告来自 reports 目录扫描；插件来自当前 profile 清单。只读，不含凭据或记忆正文。',
  }
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 262144) reject(new Error('body too large'))
    })
    req.on('end', () => resolveBody(body))
    req.on('error', reject)
  })
}

function openPath(root, rel) {
  const base = resolve(root)
  const target = resolve(base, rel)
  const relCheck = relative(base, target)
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) throw new Error('path outside root')
  const first = relCheck.split(/[\\/]/)[0]
  if (!['reports', 'workspace', 'plugins'].includes(first)) throw new Error('path outside artifacts')
  const ext = extname(target).toLowerCase()
  if (!OPEN_EXTS.has(ext)) throw new Error('unsupported file type')
  const st = statSync(target)
  if (!st.isFile()) throw new Error('not a file')
  const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  return target
}

export function apply(ctx, config) {
  const root = typeof config?.root === 'string' && config.root ? config.root : process.cwd()
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('method not allowed')
        return
      }
      try {
        const data = await snapshot(root, ctx.webServer.getOrigin())
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(data))
      } catch (error) {
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: String(error?.message || error) }))
      }
    },
  }))

  // 2026-11-29 TAB-QUEUE: 任务队列三口径一起给，不许挑一个说。
  // 缺文件 ≠ 0 —— 0 会被读成「没有待办」，实际是「读不到」，这是本页的硬规矩。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/queue',
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('method not allowed')
        return
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      const file = join(root, 'workspace', 'state', 'task-queue.json')
      // 口径唯一来源：queue_health.py:84-86 的 live_open（!archived && status != 'done'）。
      // 2026-11-29 OPEN-DEF：这里原来枚举 {pending, partial, blocked}，in_progress 的活一条都不算
      // （当天 3 条：QUEUE-LEN / BUDGET-FRESH / ATTN-WIRE）—— 面板与 queue_health 的「队列未完成」
      // 差的正好是这 3 条。queue_health.py:82-83 早写过为什么不许枚举：「换个状态名就能无限堆」。
      try {
        if (!existsSync(file)) throw new Error('missing: ' + file)
        const q = JSON.parse(readFileSync(file, 'utf8'))
        // 2026-11-29 审计 F5：原写法 `Array.isArray(q.items) ? q.items : []`
        // 把「schema 坏了」和「队列真的是空」合并成同一个结果（都是 0），
        // 而 0 会被读成「没有待办」—— 与本次改动要防的坑是同一个。
        // 字段缺失/不是数组 → 一律 throw，走 error 分支，让面板显示「读取失败」。
        if (!Array.isArray(q.items)) throw new Error('schema: items is not an array')
        const items = q.items
        const isArch = (x) => Boolean(x && (x.archived === true || x.status === 'archived'))
        // 2026-11-29 OPEN-DEF: 本接口的 open 与 queue_health 的「队列未完成」是**同一个口径**
        //   = task-queue.json 里 !archived && status !== 'done'（queue_health.py:84-86 的 live_open）。
        // 三个数仍不是一个分母，不许相加、不许互相顶替、也不许只用其中一个发言：
        //   · 本接口 open = 排除归档的未完成（= queue-health.json 的「队列未完成」）
        //   · queue-health.json 的 open = 同一组 status 但**不排除归档**（归档项仍带 pending/partial）
        //   · needs_design = 含归档那批的子集：还没设计过、现在根本不能动
        // queue_health.py:134-135 里「plugins/web-artifacts 按它显示 open」那句已过期 —— 这次改的
        // 正是面板：它显示 live_open，不是含归档的 open。那边没动（open 键还被判据和别处读着）。
        // 数字一律不写进注释：抄进来第二天就过期。
        // 文件读不到就给 null —— 0 会被读成「没有待设计的」，与「缺文件 ≠ 0」的规矩冲突。
        const health = readJson(join(root, 'workspace', 'state', 'queue-health.json'), null)
        const needsDesignRaw = Number(health?.needs_design)
        res.statusCode = 200
        res.end(JSON.stringify({
          total: items.length,
          active: items.filter((x) => x && !isArch(x)).length,
          // 必须先排除归档再按 status 统计：归档项里仍有 status=pending 的，按 status 数会虚高。
          // 口径见上方 OPEN-DEF；与 queue_health.py 的「队列未完成」逐条一致（含 in_progress）。
          open: items.filter((x) => x && !x.archived && String(x.status) !== 'done').length,
          archived: items.filter(isArch).length,
          asOf: statSync(file).mtime.toISOString(),
          needs_design: Number.isFinite(needsDesignRaw) ? needsDesignRaw : null,
          needs_design_at: String(health?.at || ''),
          // 2026-11-29 队列明细：只给 open 的前 30 条，页面自己滚。
          // 字段砍到 min：id/title/status/prio —— why 太长，爬一遍就是几千字。
          items: items.filter((x) => x && !x.archived && String(x.status) !== 'done').slice(0, 30).map((x) => ({
            id: String(x.id || ''),
            title: String(x.title || '').slice(0, 90),
            status: String(x.status || ''),
            prio: String(x.prio || x.priority || ''),
          })),
        }))
      } catch (error) {
        res.statusCode = 200
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  // 2026-11-29 E1: 点开一条待办。列表只给 id/title/prio，要动手必须能看到 why / accept / deps。
  // 三条失败路径分开写，一条都不许合并：
  //   · 没给 id            → bad_request
  //   · 队列文件读不到     → unreadable（含 schema 坏）
  //   · 给了 id 但没有这条 → not_found + 原样回显 id
  // not_found **不许**退化成 {} —— 空对象在页面上长得跟「这条任务什么都没有」一模一样。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/queue/item',
    handler: (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.statusCode = 200
      const file = join(root, 'workspace', 'state', 'task-queue.json')
      try {
        const u = new URL(String(req.url || ''), 'http://x')
        const id = String(u.searchParams.get('id') || '').trim()
        if (!id) {
          res.end(JSON.stringify({ error: 'bad_request', detail: 'missing id' }))
          return
        }
        if (!existsSync(file)) throw new Error('missing: ' + file)
        const q = JSON.parse(readFileSync(file, 'utf8'))
        if (!Array.isArray(q.items)) throw new Error('schema: items is not an array')
        const item = q.items.find((x) => x && String(x.id) === id)
        if (!item) {
          res.end(JSON.stringify({ error: 'not_found', id }))
          return
        }
        // deps / dep 两种字段名都在用（queue_health.py 同样两处都认），不另造一个口径。
        const deps = Array.isArray(item.deps) ? item.deps : (Array.isArray(item.dep) ? item.dep : [])
        res.end(JSON.stringify({
          id: String(item.id),
          title: String(item.title || ''),
          // 缺字段给空串，不给编好的话：空串页面上会显示「队列里没写」，编了就看不出来。
          why: String(item.why || ''),
          accept: String(item.accept || ''),
          deps,
          status: String(item.status || ''),
          prio: String(item.prio || item.priority || ''),
        }))
      } catch (error) {
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  // 2026-11-29 E2: 「其中待设计 67」点得开。
  // 数据源只有 workspace/state/queue-health.json。先读它的原件确认能给出什么：
  //   queue_health.py:58  needs_design.append(iid)   ← 收集的是 id
  //   queue_health.py:82  "needs_design": len(...)   ← 写出去的只有个数，id 当场丢了
  // 所以现在这份文件**没有 id 列表**，这里就直说 list_available:false。
  // 为什么不拿 task-queue.json 现算一份顶上：算出来的 67 与 queue-health 的 67 口径不同
  // （queue-health 不排除归档；能复算出 67 是巧合，不是同一份定义），
  // 顶上去以后面板会变成「写着 67，列出来的却是另一批」—— 那正是本页最怕的假数字。
  // 将来 queue-health.json 真带上 needs_design_ids，这里不用改前端就能用。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/queue/needs-design',
    handler: (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.statusCode = 200
      const file = join(root, 'workspace', 'state', 'queue-health.json')
      try {
        if (!existsSync(file)) throw new Error('missing: ' + file)
        const h = JSON.parse(readFileSync(file, 'utf8'))
        const n = Number(h?.needs_design)
        // 读不到计数 ≠ 0 条待设计：认不出数就报错，不给 0。
        if (!Number.isFinite(n)) throw new Error('schema: needs_design is not a number')
        const ids = Array.isArray(h?.needs_design_ids) ? h.needs_design_ids.map((x) => String(x)) : null
        if (!ids) {
          res.end(JSON.stringify({
            needs_design: n,
            list_available: false,
            why: 'queue-health.json 只给了计数没有 id 列表',
            at: String(h?.at || ''),
            source: 'workspace/state/queue-health.json',
          }))
          return
        }
        res.end(JSON.stringify({
          needs_design: n,
          list_available: true,
          ids,
          // 条数与 id 个数对不上就说出来，不许悄悄截断或补齐
          count_mismatch: ids.length !== n,
          at: String(h?.at || ''),
          source: 'workspace/state/queue-health.json',
        }))
      } catch (error) {
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  // 2026-11-29 TAB-BUDGET: 余额上屏。数据源 workspace/state/budget-mode.json。
  // 账龄只认 balance_source 里的 self_age_min —— 那是账本自己说「这个数多久没刷新」。
  // 不拿文件 mtime 顶：该文件每轮心跳都会重写，mtime 永远显示「刚刚」，
  // 正好把 19.8 天洗成 0 天 —— 那比不显示更坏。
  // 读不到不返回 0：0 元会被读成「没钱了」，与本页「缺文件 ≠ 0」的规矩冲突。
  const BUDGET_STALE_MIN = 1440
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/budget',
    handler: (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      const file = join(root, 'workspace', 'state', 'budget-mode.json')
      try {
        if (!existsSync(file)) throw new Error('missing: ' + file)
        const b = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
        const balance = Number(b?.balance)
        if (!Number.isFinite(balance)) throw new Error('schema: balance is not a number')
        const rawSource = String(b?.balance_source || '')
        const ageMin = Number(/self_age_min=(\d+(?:\.\d+)?)/.exec(rawSource)?.[1])
        const ageKnown = Number.isFinite(ageMin)
        res.statusCode = 200
        res.end(JSON.stringify({
          balance,
          mode: String(b?.mode || 'unknown'),
          source: rawSource.split('(')[0] || 'unknown',
          source_raw: rawSource,
          stale_min: ageKnown ? Math.round(ageMin) : null,
          stale_days: ageKnown ? Math.round((ageMin / 1440) * 10) / 10 : null,
          // 账龄读不到按「陈旧」算：未知不等于新鲜，不许当成 0 天。
          stale: ageKnown ? ageMin > BUDGET_STALE_MIN : true,
          age_known: ageKnown,
          at: String(b?.at || ''),
        }))
      } catch (error) {
        res.statusCode = 200
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  // 2026-11-29 LOGS: 只读日志，只给尾部。不接管任务输出 —— 接管一旦断，任务就瞎写。
  const LOG_DIRS = ['logs', '.runtime/logs', 'plugins/dsh-douyin-scroll/logs']
  const resolveLog = (rel) => {
    const norm = String(rel || '').replace(/\\/g, '/')
    if (!norm || norm.includes('..')) return null
    if (!/\.(log|txt|jsonl)$/i.test(norm)) return null
    const dir = LOG_DIRS.find((d) => norm.startsWith(d + '/'))
    if (!dir) return null
    const abs = join(root, norm)
    return abs.startsWith(join(root, dir)) ? abs : null
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/logs',
    handler: (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      try {
        const out = []
        for (const d of LOG_DIRS) {
          const abs = join(root, d)
          if (!existsSync(abs)) continue
          for (const name of readdirSync(abs)) {
            if (!/\.(log|txt|jsonl)$/i.test(name)) continue
            const fp = join(abs, name)
            try {
              const st = statSync(fp)
              if (!st.isFile()) continue
              out.push({ file: d + '/' + name, size: st.size, mtime: st.mtime.toISOString() })
            } catch (e) { /* 单个文件读不到不影响整表 */ }
          }
        }
        out.sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
        res.statusCode = 200
        res.end(JSON.stringify({ count: out.length, files: out.slice(0, 60) }))
      } catch (error) {
        res.statusCode = 200
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  // 2026-11-29 E3: 「看相关日志」—— 只在**能确定**对应关系时给，确定不了就直说。
  // 判据只有两条，都摆在这里，改它就是改这条功能的定义：
  //   ① 日志**文件名**里出现该 id（当作整个词：前后不能紧贴字母数字下划线连字符）
  //   ② 某一**行**里同时出现该 id 与该任务标题（标题去掉所有空白后 ≥6 字才用，
  //      太短的标题（如「F」）任何一行都能"包含"，那等于没判据）
  // 返回里带 file/line/text —— 让点开的人自己看得见依据。
  // 实测（2026-11-29，28 条待办 × 69 个可扫日志）：只有 M0 / GLM-FIX-01 两条命中，
  // 其余 26 条**确实没有**日志证据 —— 它们就该显示「无法确定」，不许拿最像的那个凑。
  const LOG_SCAN_MAX = 4 * 1024 * 1024   // 单文件上限：超过的不扫，且把跳过数报出来
  const LOG_SCAN_BUDGET = 48 * 1024 * 1024 // 单次请求总读取上限，防手滑扫出几百 MB
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/queue/item/logs',
    handler: (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.statusCode = 200
      try {
        const u = new URL(String(req.url || ''), 'http://x')
        const id = String(u.searchParams.get('id') || '').trim()
        if (!id) { res.end(JSON.stringify({ error: 'bad_request', detail: 'missing id' })); return }
        const qFile = join(root, 'workspace', 'state', 'task-queue.json')
        if (!existsSync(qFile)) throw new Error('missing: ' + qFile)
        const q = JSON.parse(readFileSync(qFile, 'utf8'))
        if (!Array.isArray(q.items)) throw new Error('schema: items is not an array')
        const item = q.items.find((x) => x && String(x.id) === id)
        if (!item) { res.end(JSON.stringify({ error: 'not_found', id })); return }
        const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const idRe = new RegExp('(^|[^A-Za-z0-9_-])' + esc + '([^A-Za-z0-9_-]|$)')
        const norm = (s) => String(s).replace(/\s+/g, '')
        const titleNorm = norm(item.title || '')
        const titleUsable = titleNorm.length >= 6
        const titleNeedle = titleNorm.slice(0, 40)
        const matched = []
        let scanned = 0
        let skipped = 0
        let budgetLeft = LOG_SCAN_BUDGET
        for (const d of LOG_DIRS) {
          const abs = join(root, d)
          if (!existsSync(abs)) continue
          for (const name of readdirSync(abs)) {
            if (!/\.(log|txt|jsonl)$/i.test(name)) continue
            const rel = d + '/' + name
            const fp = join(abs, name)
            let st
            try { st = statSync(fp) } catch { continue }
            if (!st.isFile()) continue
            if (idRe.test(name)) { matched.push({ file: rel, line: null, why: '文件名含 id', text: name }); continue }
            if (st.size > LOG_SCAN_MAX || st.size > budgetLeft) { skipped++; continue }
            budgetLeft -= st.size
            scanned++
            let text = ''
            try { text = readFileSync(fp, 'utf8') } catch { continue }
            const lines = text.split(/\r?\n/)
            for (let i = 0; i < lines.length; i++) {
              if (!idRe.test(lines[i])) continue
              if (titleUsable && !norm(lines[i]).includes(titleNeedle)) continue
              matched.push({ file: rel, line: i + 1, why: titleUsable ? 'id 与标题同行' : 'id 单独出现（标题太短，只按 id 判）', text: lines[i].trim().slice(0, 160) })
              break
            }
            if (matched.length >= 5) break
          }
          if (matched.length >= 5) break
        }
        res.end(JSON.stringify({
          id,
          list_available: matched.length > 0,
          matched: matched.slice(0, 5),
          scanned,
          skipped,
          note: '判据：文件名含 id，或某行同时出现 id 与该任务标题；没有命中就是没有，不猜。',
          why: matched.length ? '' : ('扫了 ' + scanned + ' 个日志（' + skipped + ' 个超 4MB/预算跳过），'
            + '没有一处能确定与 ' + id + ' 对应 —— 无法确定对应关系'),
        }))
      } catch (error) {
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/logs/tail',
    handler: (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      try {
        const u = new URL(String(req.url || ''), 'http://x')
        const rel = u.searchParams.get('file') || ''
        const rawN = parseInt(u.searchParams.get('lines') || '120', 10)
        const want = Math.min(Math.max(Number.isFinite(rawN) ? rawN : 120, 10), 500)
        const abs = resolveLog(rel)
        if (!abs || !existsSync(abs)) {
          res.statusCode = 200
          res.end(JSON.stringify({ error: 'denied_or_missing', detail: 'allowed: ' + LOG_DIRS.join(' | ') }))
          return
        }
        const st = statSync(abs)
        // 只读尾部 64KB 再切最后 want 行：heartbeat.log 1.5MB / purge 284KB，绝不整读
        const MAX = 64 * 1024
        const start = Math.max(0, st.size - MAX)
        const len = Math.min(MAX, st.size)
        const buf = Buffer.alloc(len)
        const fd = openSync(abs, 'r')
        try { readSync(fd, buf, 0, len, start) } finally { closeSync(fd) }
        let text = buf.toString('utf8')
        if (start > 0) { const i = text.indexOf('\n'); if (i >= 0) text = text.slice(i + 1) }
        const lines = text.split(/\r?\n/).filter((x) => x.length > 0)
        res.statusCode = 200
        res.end(JSON.stringify({
          file: rel, size: st.size, mtime: st.mtime.toISOString(),
          truncated: start > 0, lines: lines.slice(-want),
        }))
      } catch (error) {
        res.statusCode = 200
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  // 2026-11-29 NOTIFY: 侧边通知栏的数据源。只读 pending-notify.jsonl，
  // 不写、不标已读 —— 标记由心跳的 notify-flush 负责，插件只负责「看见」。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/notify',
    handler: (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      try {
        const f = join(root, 'workspace', 'state', 'pending-notify.jsonl')
        if (!existsSync(f)) {
          res.statusCode = 200
          res.end(JSON.stringify({ count: 0, items: [], note: 'no pending-notify.jsonl' }))
          return
        }
        // PowerShell 的 Set-Content -Encoding UTF8(PS5.1) 会写 BOM，第一行会带 \uFEFF
        // 导致 JSON.parse 失败 —— 实测 bad_lines=1，那条通知永远读不出来。
        const lines = readFileSync(f, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((x) => x.trim())
        const items = []
        let bad = 0
        for (const l of lines) {
          try {
            const o = JSON.parse(l)
            if (!o.notified) items.push({ id: o.id || '', title: o.title || '', body: o.body || '', at: o.at || '' })
          } catch (e) { bad++ }
        }
        res.statusCode = 200
        res.end(JSON.stringify({ count: items.length, unread: items.slice(-10), bad_lines: bad }))
      } catch (error) {
        res.statusCode = 200
        res.end(JSON.stringify({ error: 'unreadable', detail: String((error && error.message) || error) }))
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/open',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('method not allowed')
        return
      }
      try {
        const payload = JSON.parse(await readBody(req))
        const target = openPath(root, String(payload?.path || ''))
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: true, path: target }))
      } catch (error) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/launch',
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('method not allowed')
        return
      }
      try {
        const requestUrl = new URL(req.url, 'http://local')
        const origin = requestUrl.searchParams.get('origin') || ''
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !knownOrigins(root, ctx.webServer.getOrigin()).has(origin)) {
          res.statusCode = 400
          res.setHeader('Content-Type', 'text/plain; charset=utf-8')
          res.end('origin is not a discovered local service')
          return
        }
        const token = tokenFor(root, origin)
        const target = origin + '/' + (token ? '?token=' + encodeURIComponent(token) : '')
        res.statusCode = 302
        res.setHeader('Location', target)
        res.setHeader('Cache-Control', 'no-store')
        res.end()
      } catch (error) {
        res.statusCode = 500
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end(String(error?.message || error))
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/external',
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('method not allowed')
        return
      }
      try {
        const requestUrl = new URL(req.url, 'http://local')
        const origin = requestUrl.searchParams.get('origin') || ''
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !knownOrigins(root, ctx.webServer.getOrigin()).has(origin)) {
          throw new Error('origin is not a discovered local service')
        }
        const token = tokenFor(root, origin)
        const target = origin + '/' + (token ? '?token=' + encodeURIComponent(token) : '')
        openExternalUrl(target)
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: true }))
      } catch (error) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/web-artifacts/start',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('method not allowed')
        return
      }
      try {
        const payload = JSON.parse(await readBody(req))
        const origin = String(payload?.origin || '')
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('invalid origin')
        const result = startService(root, origin)
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(result))
      } catch (error) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ started: false, error: String(error?.message || error) }))
      }
    },
  }))
}
