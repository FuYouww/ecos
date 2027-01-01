/**
 * offline-test.mjs —— 插件上线前的离线验证（新规矩：拦在关键路径上的代码必须先离线跑通）
 *
 * 不需要 DSH，不需要宿主 API：造一个假 ctx，喂假事件，断言行为。
 * 跑：node C:/ecos\plugins\dsh-gate\offline-test.mjs
 */
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmp = mkdtempSync(join(tmpdir(), 'gate-test-'))
process.env.DSH_HOME = tmp

const mod = await import('./index.js')

const handlers = { 'session/event': [], 'agent/pre-step': [] }
const tools = []
const ctx = {
  on: (name, fn) => { (handlers[name] ??= []).push(fn) },
  tools: { register: (t) => tools.push(t) },
}

let pass = 0, fail = 0
const check = (cond, label) => { if (cond) { pass++; console.log(`PASS  ${label}`) } else { fail++; console.log(`FAIL  ${label}`) } }

const emit = (event) => handlers['session/event'].forEach(fn => fn({ id: 's1' }, event))
const msg = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const call = (name) => ({ type: 'tool/call', data: { name, arguments: { file_path: 'x.md' } } })

// 0) 结构断言：绝不能再碰 agent/pre-step（那是上次崩机的根因）
check(handlers['agent/pre-step'].length === 0, '没有注册 agent/pre-step（不碰关键路径）')

mod.apply(ctx)
check(handlers['session/event'].length === 1, '注册了 session/event 监听')

// 1) 没声明就改文件 → 记账
emit(call('write'))
const logPath = join(tmp, 'gate', 'violations.md')
check(existsSync(logPath) && readFileSync(logPath, 'utf8').includes('UNCHECKED write'), '未声明 + write → 记一条违规')

// 2) 声明过（同一轮）→ 不记账
emit(msg('查过：Claude Code 文档 / PR #5253 / 仓库 commit'))
const before = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length
emit(call('edit'))
const after = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length
check(before === after, '写了「查过：」之后再改动 → 不记账')

// 3) 非改动类工具 → 不记账
emit(call('read'))
const after2 = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length
check(after2 === after, 'read 之类的只读工具 → 不记账')

// 4) 工具注册与读取
check(tools.length === 1 && tools[0].name === 'gate', '注册了 gate 工具')
const out = await tools[0].execute({ lines: 5 })
const text = out?.content?.[0]?.text ?? ''
check(text.includes('UNCHECKED') || text.includes('账本是空的'), 'gate 工具能读账本')

// 5) 脏数据不抛
try { emit(undefined); emit({ type: 'tool/call' }); emit({ type: 'tool/call', data: null }); pass++; console.log('PASS  脏事件不抛异常') }
catch (e) { fail++; console.log(`FAIL  脏事件抛了：${e.message}`) }

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
