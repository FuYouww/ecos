/**
 * offline-test.mjs —— dsh-reflex 离线自测
 *
 * 跑：node C:/ecos\plugins\dsh-reflex\offline-test.mjs
 *
 * 覆盖的注册项（读 index.js 得到）：
 *   · ctx.systemPrompt.context({ text: () => warn, order: 520 })  —— 动态块，没问题返回空串
 *   · ctx.on('session/event')  —— 数同一工具同一参数的次数，到 limit=3 喊停
 *   · 落盘：reflex.log（触发记录）/ reflex-debug.log（探针）/ experience-candidates.jsonl（BI1 候选）
 *
 * ⚠️ 隔离方式：index.js 里的三个落盘路径是**硬编码的 C:/ecos//workspace//state//**，
 *    没有 env 开关。这里 monkeypatch node:fs 的 appendFileSync，把凡是落在
 *    workspace/state 下的写入重定向到临时目录 —— 只改 IO 出口，被测逻辑一行没动。
 *    跑完后断言真实生产文件的 mtime 没变。
 */
import fs from 'node:fs'
import { mkdtempSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'reflex-offline-'))

// ── 生产文件基线（跑完要比） ──
const PROD = [
  'C:/ecos/workspace/state/reflex-debug.log',
  'C:/ecos/workspace/state/reflex.log',
  'C:/ecos/workspace/state/reflex-blocked.jsonl',
  'C:/ecos/workspace/state/experience-candidates.jsonl',
]
const baseline = PROD.map((p) => { try { return statSync(p).mtimeMs } catch { return null } })

// ── IO 出口重定向（必须在 import 之前打补丁也无所谓：index.js 是调用时取属性） ──
const realAppend = fs.appendFileSync
const redirected = []
fs.appendFileSync = (p, data, ...rest) => {
  const s = String(p).replace(/\\/g, '/')
  if (/workspace\/+state\//.test(s)) {
    const target = join(SANDBOX, basename(s))
    redirected.push(basename(s))
    return realAppend(target, data, ...rest)
  }
  return realAppend(p, data, ...rest)
}

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

// ── 假 ctx ──
const handlers = []
const blocks = []
const makeCtx = () => ({
  on: (name, fn) => handlers.push({ name, fn }),
  systemPrompt: { context: (b) => { blocks.push(b); return () => {} } },
  effect: (fn) => fn(),
})

let n = 0
const fresh = async () => {
  const mod = await import(`./index.js?v=${++n}`)
  const h = [], b = []
  const ctx = {
    on: (name, fn) => h.push({ name, fn }),
    systemPrompt: { context: (x) => { b.push(x); return () => {} } },
    effect: (fn) => fn(),
  }
  mod.apply(ctx, { limit: 3 })
  return { mod, h, b, emit: (event, session = { id: 's1' }) => h.forEach((x) => x.fn(session, event)) }
}
const toolCall = (name, args) => ({ type: 'tool/call', data: { name, arguments: args } })
const cand = () => {
  const f = join(SANDBOX, 'experience-candidates.jsonl')
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
}

// ══ A. 注册结构 ══
{
  const { h, b } = await fresh()
  ok(h.length === 2 && h.some((x) => x.name === 'session/event') && h.some((x) => x.name === 'tools/execute'),
    '注册了 2 个监听：session/event（数+喊）、tools/execute（拦）')
  ok(b.length === 1 && b[0].order === 520, '注册了 1 个 systemPrompt 动态块（order 520）')
  ok(b[0].name === 'reflex:repeat' && b[0].interpolate === false,
    '动态块带 name 且不插值（缺 name 时宿主快照含 undefined → session.append 拒收，整轮死）')
  ok(typeof b[0].text === 'function' && b[0].text() === '', '没有问题时注入块返回空串（宿主当成没有内容）')
}

// ══ B. 反向样本：2 次不该喊，3 次才喊 ══
{
  const { b, emit } = await fresh()
  emit(toolCall('bash', { cmd: 'ls' }))
  emit(toolCall('bash', { cmd: 'ls' }))
  ok(b[0].text() === '', '同一工具同一参数调 2 次 → 还不喊（不许提前报警）')
  emit(toolCall('bash', { cmd: 'ls' }))
  const w = b[0].text()
  ok(w.includes('【反射】') && w.includes('bash') && w.includes('3 次'), '第 3 次 → 注入【反射】硬话并写出次数')
  ok(w.includes('不许第 4 次'), '硬话里写明「不许第 4 次」')
  emit(toolCall('bash', { cmd: 'ls' }))
  ok(b[0].text().includes('4 次'), '第 4 次 → 计数继续涨（它不拦工具，只喊）')
  ok(existsSync(join(SANDBOX, 'reflex.log')), '触发记录落进 reflex.log（有痕迹才能验证它响过）')
}

// ══ C. 反向样本：不同参数 / 不同工具 不算重复 ══
{
  const { b, emit } = await fresh()
  emit(toolCall('bash', { cmd: 'ls' }))
  emit(toolCall('bash', { cmd: 'pwd' }))
  emit(toolCall('read', { cmd: 'ls' }))
  ok(b[0].text() === '', '3 次但参数/工具不同 → 不喊（key = 工具名 + 参数哈希）')
}

// ══ D. 反向样本：脏事件不许抛、不许误喊 ══
{
  const { b, emit } = await fresh()
  let threw = null
  try {
    emit(undefined)
    emit({})
    emit({ type: 'tool/call' })
    emit({ type: 'tool/call', data: null })
    emit({ type: 'tool/call', data: { arguments: { a: 1 } } })   // 有参数没工具名
    emit({ type: 'tool/call', data: { name: 'x' } })
  } catch (e) { threw = e }
  ok(threw === null, `6 个脏事件都不抛异常${threw ? '（实际抛了：' + threw.message + '）' : ''}`)
  ok(b[0].text() === '', '脏事件不产生误报（没工具名的不计数）')
}

// ══ E. user/message 重置 ══
{
  const { b, emit } = await fresh()
  for (let i = 0; i < 3; i++) emit(toolCall('bash', { cmd: 'ls' }))
  ok(b[0].text() !== '', '先触发一次')
  emit({ type: 'user/message', data: { text: '下一轮' } })
  ok(b[0].text() === '', 'user/message 到来 → 计数与警告清零（新的一轮重新数）')
}

// ══ F. BI1 候选：正常收尾 signal 为空，重复命中 signal=repeat ══
{
  const before = cand().length
  const { emit } = await fresh()
  emit({ type: 'assistant/message', data: { reason: 'message' } })
  const rows = cand()
  ok(rows.length === before + 1, 'assistant/message 写了一条候选（不是经历）')
  const r = rows.at(-1)
  ok(r.via === 'assistant/message' && r.signal === '' && r.repeatHits === 0,
    '正常收尾 → signal 为空（不把正常轮次污染成 aborted）')
  ok(r.session === 's1', '候选里带 session id')
}

{
  const before = cand().length
  const { emit } = await fresh()
  for (let i = 0; i < 3; i++) emit(toolCall('bash', { cmd: 'ls' }))
  emit({ type: 'assistant/message', data: { reason: 'message' } })
  const r = cand().at(-1)
  ok(cand().length === before + 1 && r.signal === 'repeat' && r.repeatHits === 1 && r.toolKinds === 1,
    '本轮有工具重复命中 → signal=repeat、repeatHits=1、toolKinds=1')
}

// ══ G. 反向样本：60 秒去抖，一轮流式多条 assistant/message 只写一条 ══
{
  const before = cand().length
  const { emit } = await fresh()
  emit({ type: 'assistant/message', data: { reason: 'message' } })
  emit({ type: 'assistant/message', data: { reason: 'message' } })
  emit({ type: 'assistant/message', data: { reason: 'message' } })
  ok(cand().length === before + 1, '60 秒内连来 3 条 assistant/message → 只写 1 条候选（不刷爆）')
}

// ══ I. 拦：tools/execute 同工具同参失败 2 次 → 第 3 次被否决（不调 next） ══
const exOf = (h) => h.find((x) => x.name === 'tools/execute').fn
const FAIL_RES = { content: [{ type: 'text', text: 'Error: boom' }], isError: true, error: { message: 'boom' } }
const OK_RES = { content: [{ type: 'text', text: 'fine' }] }
{
  const { h } = await fresh()
  const ex = exOf(h)
  let calls = 0
  const fail = async () => { calls++; return FAIL_RES }
  const r1 = await ex({ name: 'bash', arguments: { cmd: 'ls' } }, fail)
  ok(calls === 1 && r1.isError === true, '第 1 次失败：放行去执行（next 被调），失败原样返回')
  const r2 = await ex({ name: 'bash', arguments: { cmd: 'ls' } }, fail)
  ok(calls === 2 && r2.isError === true, '第 2 次失败：仍放行')
  const r3 = await ex({ name: 'bash', arguments: { cmd: 'ls' } }, fail)
  ok(calls === 2 && r3 && r3.isError === true, '第 3 次：被拦下——next 没被调，工具没有执行')
  const t3 = r3 && r3.content && r3.content[0] && r3.content[0].text || ''
  ok(t3.includes('【反射】') && t3.includes('bash') && t3.includes('没有执行'), '拦截文案点名工具并说明「没有执行」')
  ok(!!r3.error && typeof r3.error.message === 'string', '否决形状带 error.message（宿主不会把结果判死）')
  const r4 = await ex({ name: 'bash', arguments: { cmd: 'pwd' } }, fail)
  ok(calls === 3 && r4.isError === true, '换参数 → 不拦（另一组参数另起计数）')
  ok(existsSync(join(SANDBOX, 'reflex-blocked.jsonl')), '拦截写进 reflex-blocked.jsonl（有账可查）')
}

// ══ J. 参数归一化：JSON 字符串与对象、键序不同 → 同一组参数 ══
{
  const { h } = await fresh()
  const ex = exOf(h)
  let calls = 0
  const fail = async () => { calls++; return FAIL_RES }
  await ex({ name: 't', arguments: '{"a":1,"b":2}' }, fail)
  await ex({ name: 't', arguments: { b: 2, a: 1 } }, fail)
  const r = await ex({ name: 't', arguments: { a: 1, b: 2 } }, fail)
  ok(calls === 2 && r.isError === true && r.content[0].text.includes('【反射】'), '字符串/对象/换键序 → 认成同一组参数，第 3 次拦')
}

// ══ K. 成功一次 → 失败计数清零 ══
{
  const { h } = await fresh()
  const ex = exOf(h)
  let calls = 0
  const fail = async () => { calls++; return FAIL_RES }
  const good = async () => { calls++; return OK_RES }
  await ex({ name: 't', arguments: { a: 1 } }, fail)       // fails=1
  await ex({ name: 't', arguments: { a: 1 } }, good)       // 成功 → 清零
  await ex({ name: 't', arguments: { a: 1 } }, fail)       // fails=1
  const r = await ex({ name: 't', arguments: { a: 1 } }, fail)  // fails=2（不是拦）
  ok(calls === 4 && r.isError === true, '中间成功过一次 → 计数清零，之后两次失败仍放行')
  const r5 = await ex({ name: 't', arguments: { a: 1 } }, fail)
  ok(calls === 4 && r5.isError === true && r5.content[0].text.includes('【反射】'), '清零后再失败到 2 次 → 下一次才拦')
}

// ══ L. user/message 到来 → 失败计数也清零 ══
{
  const { h, emit } = await fresh()
  const ex = exOf(h)
  let calls = 0
  const fail = async () => { calls++; return FAIL_RES }
  await ex({ name: 't', arguments: { a: 1 } }, fail)
  await ex({ name: 't', arguments: { a: 1 } }, fail)
  const blocked = await ex({ name: 't', arguments: { a: 1 } }, fail)
  ok(blocked.content[0].text.includes('【反射】'), '先拦一次')
  emit({ type: 'user/message', data: { text: '下一轮' } })
  const r = await ex({ name: 't', arguments: { a: 1 } }, fail)
  ok(calls === 3 && r.isError === true, 'user/message → 新的一轮，不拦（重新计数）')
}

// ══ M. 开关 DSH_REFLEX=off → 只喊不拦 ══
{
  process.env.DSH_REFLEX = 'off'
  try {
    const { h } = await fresh()
    const ex = exOf(h)
    let calls = 0
    const fail = async () => { calls++; return FAIL_RES }
    await ex({ name: 't', arguments: { a: 1 } }, fail)
    await ex({ name: 't', arguments: { a: 1 } }, fail)
    const r = await ex({ name: 't', arguments: { a: 1 } }, fail)
    ok(calls === 3 && r.isError === true && r.error.message === 'boom', 'DSH_REFLEX=off → 第 3 次照常执行（退回旧版行为）')
  } finally { delete process.env.DSH_REFLEX }
}

// ══ N. next 抛错 → 计入失败并原样抛回（不吞错） ══
{
  const { h } = await fresh()
  const ex = exOf(h)
  let calls = 0
  const boom = async () => { calls++; throw new Error('host-crash') }
  let caught = null
  try { await ex({ name: 't', arguments: { a: 2 } }, boom) } catch (e) { caught = e }
  ok(caught && caught.message === 'host-crash' && calls === 1, 'next 抛错 → 异常原样抛回（会话不静默失败）')
  await ex({ name: 't', arguments: { a: 2 } }, boom).catch(() => {})
  const r = await ex({ name: 't', arguments: { a: 2 } }, boom).catch((e) => e)
  ok(calls === 2, '抛错也算失败：两次抛错后第 3 次被拦（next 不再被调）')
}

// ══ O. 正常结果不误判成失败（放行之后不计数） ══
{
  const { h } = await fresh()
  const ex = exOf(h)
  let calls = 0
  const good = async () => { calls++; return OK_RES }
  for (let i = 0; i < 5; i++) await ex({ name: 't', arguments: { a: 3 } }, good)
  ok(calls === 5, '连续 5 次成功 → 一次都没被拦（不误伤正常调用）')
}

// ══ P. 注入类 user/message 不重置拦截（2026-12-17 真机 glm-4-flash 抓到） ══
{
  const { h, emit } = await fresh()
  const ex = exOf(h)
  let calls = 0
  const fail = async () => { calls++; return FAIL_RES }
  await ex({ name: 'p', arguments: { z: 1 } }, fail)
  await ex({ name: 'p', arguments: { z: 1 } }, fail)
  const blocked = await ex({ name: 'p', arguments: { z: 1 } }, fail)
  ok(blocked.content[0].text.includes('【反射】') && calls === 2, '先按预期：第 3 次被拦、next 未调')
  for (const kind of ['runtime-context', 'skill-catalog', 'repeat-tool-reminder', 'agent-instructions', 'time-context', 'reme-memory']) {
    emit({ type: 'user/message', data: { source: { kind }, content: [] } })
  }
  const again = await ex({ name: 'p', arguments: { z: 1 } }, fail)
  ok(calls === 2 && again.content[0].text.includes('【反射】'), '注入类 user/message 不清零：第 4 次仍被拦（「本轮有效」真的跨步）')
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [] } })
  const r = await ex({ name: 'p', arguments: { z: 1 } }, fail)
  ok(calls === 3 && r.isError === true && r.error.message === 'boom', '真正的新一轮（source.kind=user）才清零、放行执行')
  emit({ type: 'user/message', data: { source: { kind: 'schedule' }, content: [] } })
  const r2 = await ex({ name: 'p', arguments: { z: 1 } }, fail)
  ok(calls === 4 && r2.isError === true, '定时投递（source.kind=schedule）也算新一轮、会清零')
}

// ══ H. 隔离：生产文件一个都没动 ══
const after = PROD.map((p) => { try { return statSync(p).mtimeMs } catch { return null } })
ok(JSON.stringify(baseline) === JSON.stringify(after), '生产 workspace/state 三个文件 mtime 与跑前完全一致')
ok(redirected.length > 0 && new Set(redirected).size >= 2,
  `所有落盘都被重定向进临时目录（${[...new Set(redirected)].join(' / ')}）`)

fs.appendFileSync = realAppend
rmSync(SANDBOX, { recursive: true, force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
