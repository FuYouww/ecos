/**
 * offline-test.mjs —— dsh-ecos-bridge 离线自测
 *
 * 跑：node C:/ecos\plugins\dsh-ecos-bridge\offline-test.mjs
 *
 * 用临时 state 目录当隔离区（不碰生产 workspace/state），验证：
 *   · 建议文件缺失/损坏 → 注入空串，不抛错
 *   · 建议文件正常 → 动态上下文返回文本，注册名 ecos:advice / order 530 / interpolate:false
 *   · 真实用户消息 → 记一条 advice_served；注入类消息不记
 *   · 轮次结束/启动在 spawn:false 配置下不拉起子进程
 *   · resolvePython / buildSyncArgs 形状
 */
import fs from 'node:fs'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'ecos-bridge-offline-'))
process.env.DSH_ECOS_STATE_DIR = SANDBOX
delete process.env.DSH_ECOS_BRIDGE
delete process.env.DSH_ECOS_PYTHON

const mod = await import('./index.js')
const { apply, readAdvice, clearAdviceCache, resolvePython, buildSyncArgs, ADVICE_FILE, EVENTS_FILE } = mod

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }
const ADVICE = { adviceId: 'abc123def456', text: '【ECOS 经验提示】\n- 反射规则：不要原样重试。' }

function fakeCtx() {
  const handlers = []
  const blocks = []
  return {
    handlers, blocks,
    ctx: {
      on: (name, fn) => handlers.push({ name, fn }),
      systemPrompt: { context: (b) => { blocks.push(b); return () => {} } },
      effect: (fn) => fn(),
    },
  }
}

const fire = (h, type, data = {}) => {
  for (const item of h.handlers) {
    if (item.name === 'session/event') item.fn({ id: 'session-test-1' }, { type, data })
  }
}

// 1. 缺失建议：注册成功但文本为空
{
  const { ctx, blocks } = fakeCtx()
  apply(ctx, { spawn: false })
  const b = blocks.find((x) => x.name === 'ecos:advice')
  ok(!!b, '注册动态上下文 ecos:advice')
  ok(b && b.order === 530 && b.interpolate === false, '注册参数 order=530 / interpolate=false')
  ok(typeof b?.text === 'function' && b.text() === '', '建议文件缺失 → 注入空串')
}

// 2. 正常/损坏切换
{
  writeFileSync(ADVICE_FILE, JSON.stringify(ADVICE), 'utf8')
  clearAdviceCache()
  ok(readAdvice().text === ADVICE.text, '建议文件正常 → 返回正文')
  ok(readAdvice().adviceId === ADVICE.adviceId, 'adviceId 一并读出')

  writeFileSync(ADVICE_FILE, '{not json', 'utf8')
  clearAdviceCache()
  ok(readAdvice().text === '', '建议文件损坏 → 静默降级为空串')

  writeFileSync(ADVICE_FILE, JSON.stringify(ADVICE), 'utf8')
  clearAdviceCache()
  const { ctx, blocks } = fakeCtx()
  apply(ctx, { spawn: false })
  const b = blocks.find((x) => x.name === 'ecos:advice')
  ok(b.text() === ADVICE.text, '动态上下文取到建议正文')
}

// 3. advice_served 事件：仅真实用户消息记
{
  const f = fakeCtx()
  apply(f.ctx, { spawn: false })
  const readEvents = () => {
    try { return readFileSync(EVENTS_FILE, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
  }
  fire(f, 'user/message', { source: { kind: 'runtime-context' } })
  ok(readEvents().length === 0, '注入类 user/message 不记 advice_served')
  fire(f, 'user/message', { source: { kind: 'user' } })
  const rows = readEvents()
  ok(rows.length === 1 && rows[0].type === 'advice_served', '真实用户消息 → 记 1 条 advice_served')
  ok(rows[0].adviceId === ADVICE.adviceId && rows[0].chars === ADVICE.text.length, '事件带 adviceId 与字数')
  ok(typeof rows[0].session === 'string' && rows[0].session.length === 12, '会话标识已哈希（12 位）')
}

// 4. spawn:false 不拉子进程（事件照记）
{
  const before = existsSync(EVENTS_FILE) ? readFileSync(EVENTS_FILE, 'utf8').length : 0
  const f = fakeCtx()
  apply(f.ctx, { spawn: false })
  fire(f, 'assistant/message', {})
  fire(f, 'turn/end', {})
  const after = existsSync(EVENTS_FILE) ? readFileSync(EVENTS_FILE, 'utf8').length : 0
  ok(after === before, 'spawn:false 下轮次结束不乱写事件、不拉进程')
}

// 5. enabled:false / 环境变量开关
{
  const { ctx, blocks } = fakeCtx()
  apply(ctx, { enabled: false })
  ok(blocks.length === 0, 'config.enabled=false → 不注册')
  process.env.DSH_ECOS_BRIDGE = 'off'
  const second = fakeCtx()
  apply(second.ctx, { spawn: false })
  ok(second.blocks.length === 0, 'DSH_ECOS_BRIDGE=off → 不注册')
  delete process.env.DSH_ECOS_BRIDGE
}

// 6. 工具函数
{
  const args = buildSyncArgs()
  ok(args.join(' ') === `-E -B -m ecos_adapter bridge-sync --state-dir ${SANDBOX} --compact`, '同步命令参数形状正确')
  ok(args[0] === '-E', '隔离模式 -E 置首（忽略 PYTHONPATH/sitecustomize，避免宿主注入的 shim 干扰）')
  ok(buildSyncArgs('X:/s').includes('X:/s'), '同步命令显式携带 state-dir')
  const envPy = resolvePython({ DSH_ECOS_PYTHON: 'C:/fake/python.exe' })
  ok(envPy === 'C:/fake/python.exe', 'DSH_ECOS_PYTHON 优先')
  const guessed = resolvePython({})
  ok(/python(\.exe)?$/i.test(guessed), `resolvePython 给出可执行名: ${guessed}`)
  if (guessed.includes('/') || guessed.includes('\\')) ok(existsSync(guessed), '探测到的 python 实际存在')
}

try { rmSync(SANDBOX, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
