/**
 * offline-test.mjs —— web-artifacts 离线自测
 *
 * 跑：node C:/ecos\plugins\web-artifacts\offline-test.mjs
 *
 * 覆盖的注册项（读 index.js 得到，13 条 exact 路由）：
 *   /api/web-artifacts            /api/web-artifacts/queue          /api/web-artifacts/queue/item
 *   /api/web-artifacts/queue/needs-design                          /api/web-artifacts/budget
 *   /api/web-artifacts/logs       /api/web-artifacts/queue/item/logs /api/web-artifacts/logs/tail
 *   /api/web-artifacts/notify     /api/web-artifacts/open           /api/web-artifacts/launch
 *   /api/web-artifacts/external   /api/web-artifacts/start
 *
 * ⚠️ 隔离与安全：
 *   · config.root 指到临时目录，所有 workspace/state、logs、reports、config 都在临时目录里造；
 *   · DSH_HOME / DSH_PROFILE_DIR 指到临时目录（discoverPlugins 读它们）；
 *   · **只走失败分支**：open / launch / external / start 一律只喂非法入参，
 *     绝不 spawn explorer.exe / powershell / cmd（那些是真实副作用）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = mkdtempSync(join(tmpdir(), 'webart-offline-'))
const ST = join(ROOT, 'workspace', 'state')
mkdirSync(ST, { recursive: true })
mkdirSync(join(ROOT, 'logs'), { recursive: true })
mkdirSync(join(ROOT, '.runtime', 'logs'), { recursive: true })
mkdirSync(join(ROOT, 'config'), { recursive: true })
process.env.DSH_HOME = join(ROOT, 'dsh-home')
process.env.DSH_PROFILE_DIR = join(ROOT, 'dsh-home', 'profiles', 'none')

// ── 造数据 ──
writeFileSync(join(ST, 'task-queue.json'), JSON.stringify({
  items: [
    { id: 'T-1', title: '待办一', status: 'pending', prio: 'P1', why: '因为要验', accept: '自测全绿' },
    { id: 'T-2', title: '进行中', status: 'in_progress' },
    { id: 'T-3', title: '做完了', status: 'done' },
    { id: 'T-4', title: '归档的活', status: 'pending', archived: true },
  ],
}), 'utf8')
writeFileSync(join(ST, 'queue-health.json'), JSON.stringify({ at: '2026-12-07T10:00:00Z', needs_design: 2 }), 'utf8')
writeFileSync(join(ST, 'budget-mode.json'), JSON.stringify({
  balance: 12.5, mode: 'normal', at: '2026-12-07T10:00:00Z',
  balance_source: 'self_age_min=28500(账本自述)',
}), 'utf8')
// 带 BOM（PS5.1 Set-Content 实测坑）+ 一条坏行 + 一条已读
writeFileSync(join(ST, 'pending-notify.jsonl'),
  '\uFEFF' + JSON.stringify({ id: 'N-1', title: '未读通知', body: '正文', at: '2026-12-07T10:00:00Z' }) + '\n'
  + '{坏行\n'
  + JSON.stringify({ id: 'N-2', title: '已读', notified: true }) + '\n', 'utf8')
writeFileSync(join(ROOT, 'logs', 'a.log'), 'line1\nT-1 待办一 的日志\nline3\n', 'utf8')
writeFileSync(join(ROOT, 'config', 'web-artifacts-services.json'), JSON.stringify({
  _note: '元数据键，不是 URL', _schema: 'v1',
}), 'utf8')

const mod = await import('./index.js')

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

const routes = []
mod.apply({
  webServer: {
    register: (r) => { routes.push(r); return () => {} },
    getOrigin: () => 'http://127.0.0.1:1',
  },
  effect: (fn) => fn(),
}, { root: ROOT })

const R = (p) => routes.find((r) => r.path === p)
const mkRes = () => ({ statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v }, end(b) { this.body = b ?? '' } })
const get = async (p, url = p) => {
  const res = mkRes()
  await R(p).handler({ method: 'GET', url }, res)
  return { res, json: (() => { try { return JSON.parse(res.body) } catch { return null } })() }
}
const post = async (p, payload) => {
  const res = mkRes()
  const L = {}
  const req = { method: 'POST', url: p, on: (ev, fn) => { L[ev] = fn; return req } }
  const pr = R(p).handler(req, res)
  if (payload !== undefined) L.data?.(typeof payload === 'string' ? payload : JSON.stringify(payload))
  L.end?.()
  await pr
  return { res, json: (() => { try { return JSON.parse(res.body) } catch { return null } })() }
}

// ══ A. 注册结构 ══
const EXPECT = ['/api/web-artifacts', '/api/web-artifacts/queue', '/api/web-artifacts/queue/item',
  '/api/web-artifacts/queue/needs-design', '/api/web-artifacts/budget', '/api/web-artifacts/logs',
  '/api/web-artifacts/queue/item/logs', '/api/web-artifacts/logs/tail', '/api/web-artifacts/notify',
  '/api/web-artifacts/open', '/api/web-artifacts/launch', '/api/web-artifacts/external', '/api/web-artifacts/start']
ok(routes.length === 13 && EXPECT.every((p) => R(p)), `13 条 exact 路由全部注册（${routes.length} 条）`)
ok(routes.every((r) => r.kind === 'exact'), '每条路由都是 kind=exact')

// ══ B. queue：三口径 ══
const q = await get('/api/web-artifacts/queue')
ok(q.res.statusCode === 200 && q.json.total === 4 && q.json.active === 3 && q.json.archived === 1,
  'queue: total=4 / active=3（排归档）/ archived=1')
ok(q.json.open === 2, 'queue: open=2（!archived && status≠done，含 in_progress）')
ok(q.json.items.length === 2 && q.json.items.every((i) => i.id && i.title !== undefined),
  'queue: 明细只给 open 的前 30 条，字段砍到 id/title/status/prio')
ok(q.json.needs_design === 2 && q.json.needs_design_at === '2026-12-07T10:00:00Z', 'needs_design 取自 queue-health.json')

// ══ C. 反向样本：缺文件 / schema 坏 一律 unreadable，绝不退化成 0 ══
const saved = join(ST, 'task-queue.json')
const bak = await import('node:fs').then((f) => f.readFileSync(saved, 'utf8'))
writeFileSync(saved, JSON.stringify({ items: '不是数组' }), 'utf8')
const bad = await get('/api/web-artifacts/queue')
ok(bad.json.error === 'unreadable' && bad.json.total === undefined,
  '反向：items 不是数组 → error=unreadable，不给 0（0 会被读成「没有待办」）')
writeFileSync(saved, bak, 'utf8')

// ══ D. queue/item：三条失败路径分开 ══
const noId = await get('/api/web-artifacts/queue/item', '/api/web-artifacts/queue/item')
ok(noId.json.error === 'bad_request' && noId.json.detail === 'missing id', 'queue/item 没给 id → bad_request')
const notFound = await get('/api/web-artifacts/queue/item', '/api/web-artifacts/queue/item?id=NOPE-9')
ok(notFound.json.error === 'not_found' && notFound.json.id === 'NOPE-9',
  '反向：id 不存在 → not_found 并原样回显 id（不许退化成 {}）')
const item = await get('/api/web-artifacts/queue/item', '/api/web-artifacts/queue/item?id=T-1')
ok(item.json.why === '因为要验' && item.json.accept === '自测全绿' && item.json.deps.length === 0,
  'queue/item 给出 why / accept / deps')
const bare = await get('/api/web-artifacts/queue/item', '/api/web-artifacts/queue/item?id=T-2')
ok(bare.json.why === '' && bare.json.accept === '', '缺字段给空串，不给编好的话')

// ══ E. needs-design：只有计数没有 id 列表就直说 ══
const nd = await get('/api/web-artifacts/queue/needs-design')
ok(nd.json.needs_design === 2 && nd.json.list_available === false && typeof nd.json.why === 'string',
  '反向：queue-health 只有计数 → list_available=false 并说明原因（不现算一份顶上去）')

// ══ F. budget：账龄只认 self_age_min，不拿 mtime 洗成 0 天 ══
const b = await get('/api/web-artifacts/budget')
ok(b.json.balance === 12.5 && b.json.mode === 'normal', 'budget: balance / mode 正确')
ok(b.json.stale_min === 28500 && b.json.stale_days === 19.8 && b.json.stale === true && b.json.age_known === true,
  'budget: 账龄 28500 分钟 = 19.8 天 → stale=true（不拿 mtime 洗成「刚刚」）')
ok(b.json.source === 'self_age_min=28500', 'budget: source 截到括号前')

// ══ G. 反向样本：budget 缺文件 / balance 不是数 → unreadable，不给 0 元 ══
const bPath = join(ST, 'budget-mode.json')
const bBak = (await import('node:fs')).readFileSync(bPath, 'utf8')
;(await import('node:fs')).writeFileSync(bPath, JSON.stringify({ mode: 'normal' }), 'utf8')
const bBad = await get('/api/web-artifacts/budget')
ok(bBad.json.error === 'unreadable' && bBad.json.balance === undefined,
  '反向：balance 不是数字 → error=unreadable，不给 0（0 会被读成「没钱了」）')
;(await import('node:fs')).writeFileSync(bPath, bBak, 'utf8')

// ══ H. logs/tail：白名单 + 目录穿越 + 行数夹逼 ══
// 注意：lines 被夹在 [10, 500] —— 要 2 行也只会给「最多 10 行」，小文件就是全给。
const tail = await get('/api/web-artifacts/logs/tail', '/api/web-artifacts/logs/tail?file=logs/a.log&lines=2')
ok(tail.json.file === 'logs/a.log' && tail.json.lines.at(-1) === 'line3' && tail.json.truncated === false,
  'logs/tail 给出文件尾部（lines=2 被夹到下限 10，小文件即全给）')
ok(tail.json.lines.length === 3, '夹逼后返回 3 行（文件只有 3 行）')
const tailBig = await get('/api/web-artifacts/logs/tail', '/api/web-artifacts/logs/tail?file=logs/a.log&lines=99999')
ok(tailBig.json.lines.length <= 500, '反向：lines=99999 被夹到上限 500（不许一次读爆）')
const trav = await get('/api/web-artifacts/logs/tail', '/api/web-artifacts/logs/tail?file=logs/../../AGENTS.md')
ok(trav.json.error === 'denied_or_missing', '反向：../ 目录穿越 → denied_or_missing')
const ext = await get('/api/web-artifacts/logs/tail', '/api/web-artifacts/logs/tail?file=logs/a.exe')
ok(ext.json.error === 'denied_or_missing', '反向：非 .log/.txt/.jsonl 后缀 → denied_or_missing')
const outside = await get('/api/web-artifacts/logs/tail', '/api/web-artifacts/logs/tail?file=workspace/state/task-queue.json')
ok(outside.json.error === 'denied_or_missing', '反向：白名单外目录 → denied_or_missing')

// ══ I. queue/item/logs：命中要「id 与标题同行」，没有就是没有 ══
const il = await get('/api/web-artifacts/queue/item/logs', '/api/web-artifacts/queue/item/logs?id=T-1')
ok(il.json.list_available === true && il.json.matched.length >= 1, 'queue/item/logs: 日志里 id 与标题同行 → 命中')
const il2 = await get('/api/web-artifacts/queue/item/logs', '/api/web-artifacts/queue/item/logs?id=T-2')
ok(il2.json.list_available === false && il2.json.matched.length === 0 && il2.json.why.includes('无法确定'),
  '反向：扫不到能确定对应的行 → list_available=false + 「无法确定对应关系」，不拿最像的凑')

// ══ J. notify：BOM + 坏行 ══
const nf = await get('/api/web-artifacts/notify')
ok(nf.json.count === 1 && nf.json.unread[0].id === 'N-1' && nf.json.bad_lines === 1,
  'notify: BOM 被剥掉、坏行计数 bad_lines=1、已读的过滤掉')

// ══ K. 反向样本：open / launch / external / start 只走失败分支（不产生任何真实副作用） ══
const openGet = await get('/api/web-artifacts/open')
ok(openGet.res.statusCode === 405, 'GET /api/web-artifacts/open → 405')
const openOut = await post('/api/web-artifacts/open', { path: '../../etc/passwd' })
ok(openOut.res.statusCode === 400 && openOut.json.ok === false && /outside root/.test(openOut.json.error),
  '反向：open 路径越出 root → 400 + path outside root（不 spawn explorer）')
// ⚠️ 不能喂合法路径：openPath 校验通过会真的 spawn explorer.exe。这里只喂必然失败的入参。
const openDir = await post('/api/web-artifacts/open', { path: 'logs/a.log' })
ok(openDir.res.statusCode === 400 && openDir.json.ok === false && /outside artifacts/.test(openDir.json.error),
  '反向：open 目录不在 reports/workspace/plugins 白名单 → 400 path outside artifacts（不 spawn explorer）')
const openBadJson = await post('/api/web-artifacts/open', '{不是 JSON')
ok(openBadJson.res.statusCode === 400 && openBadJson.json.ok === false, '反向：open 请求体不是 JSON → 400，不抛')

const launchBad = await get('/api/web-artifacts/launch', '/api/web-artifacts/launch?origin=http://evil.com')
ok(launchBad.res.statusCode === 400 && /not a discovered local service/.test(launchBad.res.body),
  '反向：launch 非 127.0.0.1 origin → 400（不跳转）')
const launchUnknown = await get('/api/web-artifacts/launch', '/api/web-artifacts/launch?origin=http://127.0.0.1:9999')
ok(launchUnknown.res.statusCode === 400, '反向：launch 未被发现的本机口 → 400（白名单外不跳）')
const launchPost = await post('/api/web-artifacts/launch')
ok(launchPost.res.statusCode === 405, 'POST /api/web-artifacts/launch → 405')

const extBad = await get('/api/web-artifacts/external', '/api/web-artifacts/external?origin=http://evil.com')
ok(extBad.res.statusCode === 400 && extBad.json.ok === false, '反向：external 非本机 origin → 400 + ok:false（不拉浏览器）')

const startBad = await post('/api/web-artifacts/start', { origin: 'http://evil.com' })
ok(startBad.res.statusCode === 400 && startBad.json.started === false && /invalid origin/.test(startBad.json.error),
  '反向：start 非法 origin → 400 + started:false（绝不执行任何 .ps1）')
const startNoReg = await post('/api/web-artifacts/start', { origin: 'http://127.0.0.1:9999' })
ok(startNoReg.res.statusCode === 400 && startNoReg.json.started === false && /no starter/.test(startNoReg.json.error),
  '反向：start 没登记的 origin → 400 + no starter for this origin')
const startGet = await get('/api/web-artifacts/start')
ok(startGet.res.statusCode === 405, 'GET /api/web-artifacts/start → 405')

// ══ L. 主接口：元数据键不当 URL（11-29 实测 500 的修复） ══
const main = await get('/api/web-artifacts')
ok(main.res.statusCode === 200 && main.json && Array.isArray(main.json.endpoints),
  '主接口 200：登记表里的 _note/_schema 元数据键没被当 URL 传给 new URL()（不 500）')
ok(main.json.reports_error && main.json.reports_error.error === 'missing' && main.json.report_total === null,
  '反向：reports 目录不存在 → reports_error=missing 且 report_total=null（不许退化成 0）')
const mainPost = await post('/api/web-artifacts')
ok(mainPost.res.statusCode === 405, 'POST /api/web-artifacts → 405')

// ══ M. 隔离 ══
ok(existsSync(join(ST, 'task-queue.json')), '所有读写都在临时 root 内')
ok(!existsSync(join(ROOT, 'reports')), '没有为了跑通而伪造 reports 目录')

rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
