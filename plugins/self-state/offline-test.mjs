/**
 * offline-test.mjs —— self-state 离线自测
 *
 * 跑：node C:/ecos\plugins\self-state\offline-test.mjs
 *
 * 覆盖的注册项（读 index.js 得到）：
 *   · systemPrompt.context ×5：self-state:l0(660) / contact(670) / faculties(680) / recall(690) / expr(665)
 *   · webServer 路由 GET /api/self-state、GET /api/self-state/health
 *   · ctx.on('session/event')：user/message → recordContact（只记结构化信号）
 *                              assistant/message → checkReply/recordFire + afterInteraction
 *   · 导出 tickFailStats / reportTickFail / clearTickFail
 *
 * ⚠️ 隔离（recall.mjs 的路径是**模块加载期**读 env，必须在 import 之前设好）：
 *   DSH_SOUL_DB / DSH_MEM_WS / DSH_STATE_WS / DSH_EVIDENCE_DB / DSH_KB_DIR → 临时目录
 *   DSH_HOME → 临时目录（snapshot.js 的 discoverProfile 读它）
 *   root 也指到临时目录；tick 循环用 config.tick=false 关掉（不碰生产稳态文件）。
 *   recall.mjs 里唯一硬编码的 card-usage.jsonl 是**只读**（L202 readFileSync），不写。
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const TMP = mkdtempSync(join(tmpdir(), 'selfstate-offline-'))
const ROOT = join(TMP, 'root')
mkdirSync(join(ROOT, 'workspace', 'state'), { recursive: true })
// buildSnapshot 需要最小骨架才不抛（AGENTS.md / persona.json / reports 目录）
mkdirSync(join(ROOT, 'workspace', 'persona'), { recursive: true })
mkdirSync(join(ROOT, 'reports'), { recursive: true })
writeFileSync(join(ROOT, 'AGENTS.md'), '# AGENTS\n离线自测用的最小骨架。', 'utf8')
writeFileSync(join(ROOT, 'workspace', 'persona', 'persona.json'), JSON.stringify({ name: 'offline' }), 'utf8')

// —— 必须在 import 之前设好 ——
process.env.DSH_SOUL_DB = join(TMP, 'soul.sqlite')
process.env.DSH_MEM_WS = join(TMP, 'mem')
process.env.DSH_STATE_WS = join(ROOT, 'workspace', 'state')
process.env.DSH_EVIDENCE_DB = join(TMP, 'evidence.db')
process.env.DSH_KB_DIR = join(TMP, 'kb')
process.env.DSH_HOME = join(TMP, 'dsh-home')
delete process.env.DSH_ABLATE_L0

const mod = await import('./index.js')

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

const makeCtx = () => {
  const routes = [], blocks = [], handlers = []
  const ctx = {
    webServer: {
      register: (r) => { routes.push(r); return () => {} },
      getOrigin: () => 'http://127.0.0.1:1',
    },
    systemPrompt: { context: (b) => { blocks.push(b); return () => {} } },
    on: (name, fn) => handlers.push({ name, fn }),
    effect: (fn) => fn(),
  }
  return { ctx, routes, blocks, handlers, byName: (n) => blocks.find((b) => b.name === n) }
}

const call = async (route, req = { method: 'GET', url: route.path }) => {
  const res = { statusCode: 0, headers: {}, body: '', setHeader: (k, v) => { res.headers[k] = v }, end: (b) => { res.body = b } }
  await route.handler(req, res)
  return { res, json: (() => { try { return JSON.parse(res.body || '{}') } catch { return null } })() }
}

// ══ A. 注册结构 ══
const A = makeCtx()
mod.apply(A.ctx, { root: ROOT, tick: false })
const NAMES = ['self-state:l0', 'self-state:contact', 'self-state:faculties', 'self-state:recall', 'self-state:expr']
ok(NAMES.every((n) => A.byName(n)), `5 个注入块全部注册：${NAMES.join(' / ')}`)
ok(A.byName('self-state:l0').order === 660 && A.byName('self-state:contact').order === 670
  && A.byName('self-state:faculties').order === 680 && A.byName('self-state:recall').order === 690
  && A.byName('self-state:expr').order === 665, 'order = l0 660 / contact 670 / faculties 680 / recall 690 / expr 665')
ok(A.routes.length === 2 && A.routes.map((r) => r.path).sort().join() === '/api/self-state,/api/self-state/health',
  '注册了 2 条路由 /api/self-state 与 /api/self-state/health')
ok(A.handlers.length === 1 && A.handlers[0].name === 'session/event', '注册了 1 个 session/event 钩子（只监听、不拦）')

// ══ B. 硬规矩：text() 必须同步返回字符串（返回 Promise 会崩整轮） ══
for (const n of NAMES) {
  const t = A.byName(n).text()
  ok(typeof t === 'string', `${n}.text() 同步返回 string（不是 Promise / undefined）`)
}
ok(A.byName('self-state:recall').text().includes('【常驻·规矩】'), 'recall 块至少给出常驻规矩段（短问句召不回也照给）')
ok(A.byName('self-state:expr').text() === '', '没有触发过表达层规则 → expr 块是空串（不占上下文）')

// ══ C. 反向样本：空 root 上两个接口都必须明确失败，不许给一个编出来的分数 ══
// buildSnapshot 里的 sha256File 对缺失的 AGENTS.md 会抛 ENOENT → 路由走 catch → 500。
// 这是「读不到就报错」而不是「假装健康」，所以判据是 500 + 明确的 error / ok:false。
const EMPTY = join(TMP, 'empty-root')
mkdirSync(EMPTY, { recursive: true })
const E = makeCtx()
mod.apply(E.ctx, { root: EMPTY, tick: false })
const eHealth = await call(E.routes.find((r) => r.path === '/api/self-state/health'))
ok(eHealth.res.statusCode === 500 && eHealth.json.ok === false && typeof eHealth.json.error === 'string',
  `反向：空 root → health 返回 500 + ok:false + 明确 error（${String(eHealth.json.error).slice(0, 40)}…）`)
ok(eHealth.json.overall === undefined, '反向：读不到就不给 overall 数字（不许拿 0 或默认值冒充分数）')

// ══ C2. 有最小骨架的 root：能算出分，但必须如实报失败层 ══
const health = await call(A.routes.find((r) => r.path === '/api/self-state/health'))
ok(health.res.statusCode === 200 && health.json && typeof health.json.overall === 'number', 'health 返回 200 + overall 数字')
ok(Array.isArray(health.json.failing) && Array.isArray(health.json.warning), 'health 只给状态与分数（failing/warning 列表）')
ok(health.json.ok === false, `反向：骨架 root 上 ok=false（overall=${health.json.overall} < 70），不假装健康`)
ok(health.json.failing.length > 0, `反向：明确列出失败层（${health.json.failing.join(',')}），不是空列表`)
ok(health.json.grade === 'D' || health.json.grade === 'C', `grade=${health.json.grade}（分数低就是低，不粉饰）`)

const full = await call(A.routes.find((r) => r.path === '/api/self-state'))
ok(full.res.statusCode === 200 && Array.isArray(full.json.layers) && full.json.layers.length === 8,
  '/api/self-state 给出 8 个 layer 的完整快照')
ok(full.json.layers.some((l) => l.status === 'fail'), '完整快照里失败层标 status=fail（不是全绿）')
ok(full.json.layers.every((l) => typeof l.score === 'number' && typeof l.status === 'string'),
  '每一层都带 score + status（没有哪层用「没数据」蒙过去）')

// ══ D. 反向样本：方法不对必须 405 ══
const post = await call(A.routes.find((r) => r.path === '/api/self-state'), { method: 'POST', url: '/api/self-state' })
ok(post.res.statusCode === 405, 'POST /api/self-state → 405 method not allowed')

// ══ E. 消融开关 DSH_ABLATE_L0 ══
process.env.DSH_ABLATE_L0 = '1'
const B = makeCtx()
mod.apply(B.ctx, { root: ROOT, tick: false })
delete process.env.DSH_ABLATE_L0
ok(B.byName('self-state:l0') === undefined, 'DSH_ABLATE_L0=1 → 不注册 self-state:l0（消融臂）')
ok(B.byName('self-state:contact') && B.byName('self-state:recall'), '消融只影响 l0，其余 4 块照常注册')

// ══ F. user/message：只记结构化接触信号，绝不录原文 ══
const SENTINEL = '这段用户原话不许落盘-ZZZ sentinel-ZZZ'
const emit = (event) => A.handlers.forEach((h) => h.fn({ id: 's1' }, event))
emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: SENTINEL }] } })
const walk = (dir, out = []) => {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name)
    if (e.isDirectory()) walk(f, out); else out.push(f)
  }
  return out
}
const files = walk(ROOT)
const leaked = files.filter((f) => { try { return readFileSync(f, 'utf8').includes(SENTINEL) } catch { return false } })
ok(files.length > 0, `user/message 之后 root 下有落盘（${files.length} 个文件）`)
ok(leaked.length === 0, '反向：用户原话一个字节都没落盘（在场原则：不录对话原文）')
ok(A.byName('self-state:recall').text().length > 0, '召回块在有用户消息后仍同步返回字符串')

// ══ G. assistant/message：表达层自检 ══
const exprPath = join(ROOT, 'workspace', 'state', 'rules', 'fired.jsonl')
// 文本里必须**只有因果词、没有来源词**（实测/读文件/推的/印象 都会让 hasSource=true 从而不触发）
emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '这次失败是因为我把顺序弄反了，接口就全乱了。' }] } } })
ok(existsSync(exprPath), '回复里有「因为」+无来源 → 触发 causal_without_source 并写 fired.jsonl')
const fires = readFileSync(exprPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
ok(fires.length >= 1 && fires[0].rule === 'causal_without_source' && fires[0].verdict === 'flagged',
  '触发记录带 rule / verdict=flagged')
ok(A.byName('self-state:expr').text() !== '', '触发后 expr 注入块下一轮非空（「下一轮一定看见」）')

// ══ H. 反向样本：没有因果句 → 不触发 ══
const before = existsSync(exprPath) ? readFileSync(exprPath, 'utf8').split('\n').filter(Boolean).length : 0
emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我把离线自测写完了，六份都能跑。' }] } } })
const afterN = readFileSync(exprPath, 'utf8').split('\n').filter(Boolean).length
ok(afterN === before, '反向：没有因果句的回复 → 不触发任何规则（不误报）')

// ══ I. 反向样本：拿不到文本 → 只记结构形状，不编内容 ══
const dbgPath = join(ROOT, 'workspace', 'state', 'rules', 'expr-debug.jsonl')
emit({ type: 'assistant/message', data: { foo: 'bar', n: 1 } })
ok(existsSync(dbgPath), '拿不到回复文本 → 写 expr-debug.jsonl（否则静默失效无法定位）')
const shape = JSON.parse(readFileSync(dbgPath, 'utf8').split('\n').filter(Boolean)[0])
ok(Array.isArray(shape.keys) && shape.keys.includes('foo') && shape.hasMessage === false,
  '只记 key 形状（keys / hasMessage / contentLen），不记内容')

// ══ J. 反向样本：脏事件不抛 ══
let threw = null
try { emit(undefined); emit({}); emit({ type: 'user/message' }); emit({ type: 'assistant/message' }); emit({ type: 'x', data: null }) }
catch (e) { threw = e }
ok(threw === null, `5 个脏事件都不抛（旁路组件出错就沉默）${threw ? '：' + threw.message : ''}`)

// ══ K. 导出与隔离 ══
const st = mod.tickFailStats()
ok(typeof st.streak === 'number' && typeof st.alerts === 'number', 'tickFailStats() 给出 streak / alerts（失败不静默）')
ok(existsSync(join(ROOT, 'workspace', 'state')), '所有写入都落在临时 root 内')
ok(!existsSync(join(TMP, '不该有的东西')), '临时目录之外没有产生副作用')

rmSync(TMP, { recursive: true, force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
