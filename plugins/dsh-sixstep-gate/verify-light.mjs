#!/usr/bin/env node
// 五段验收驱动（task-6 P2）。与 offline-test 的差别只有隔离范围：
//   不隔离 gate-light.json / gate-ledger.jsonl —— 验收要能在**真实路径**里查到那条 light:true
//   只隔离 six-step-runs（指向空账本）—— 我自己这一轮六步还开着，不隔离就什么都放行，测的就不是轻闸
// 用法：node verify-light.mjs <1|2|3|4>
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const TMP_RUNS = path.join(os.tmpdir(), 'sixstep-verify-runs-' + process.pid + '.jsonl')
fs.writeFileSync(TMP_RUNS, '', 'utf8')
process.env.SIXSTEP_RUNS = TMP_RUNS
process.env.SIXSTEP_PREMISE = path.join(os.tmpdir(), 'sixstep-verify-premise-' + process.pid + '.jsonl')
process.env.SIXSTEP_QUOTA = path.join(os.tmpdir(), 'sixstep-verify-quota-' + process.pid + '.json')
process.env.SIXSTEP_PWSH_QUOTA = '999'

const { apply } = await import('./index.js')
let handler = null
apply({ on: (e, fn) => { if (e === 'tools/execute') handler = fn } })

const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const LIGHT = process.env.SIXSTEP_GATE_LIGHT || path.join(ROOT, 'workspace', 'state', 'gate-light.json')
const LEDGER = process.env.SIXSTEP_GATE_LEDGER || path.join(ROOT, 'workspace', 'state', 'gate-ledger.jsonl')
const tickets = (() => { try { return JSON.parse(fs.readFileSync(LIGHT, 'utf8')).items } catch { return [] } })()

const step = process.argv[2]
const probe = path.join(ROOT, 'workspace', 'tmp', 'light-probe.json')
const codeProbe = path.join(ROOT, 'workspace', 'tmp', 'light-probe-code.js')
const cases = {
  '1': { label: '段1｜1 行改值，**不开**轻闸', exec: { name: 'edit', arguments: { file_path: probe, old_string: '{"a":1}', new_string: '{"a":2}' } } },
  '2': { label: '段2｜同一改动，**已开** light', exec: { name: 'edit', arguments: { file_path: probe, old_string: '{"a":1}', new_string: '{"a":2}' } } },
  '3': { label: '段3｜同一张 light 再用一次', exec: { name: 'edit', arguments: { file_path: probe, old_string: '{"a":1}', new_string: '{"a":2}' } } },
  '4': { label: '段4｜改代码（片段含 if (），已开新 light', exec: { name: 'edit', arguments: { file_path: codeProbe, old_string: 'a = 1', new_string: 'if (a) { b = 2 }' } } },
}
const c = cases[step]
if (!c) { console.error('用法：node verify-light.mjs <1|2|3|4>'); process.exit(2) }

const open = tickets.filter((x) => !x.used).length
console.log(c.label)
console.log('  票账：共 ' + tickets.length + ' 张，未用 ' + open + ' 张')
let passed = false
const r = await handler(c.exec, async () => { passed = true; return { ok: true, passedThrough: true } })
const text = String((r && r.content && r.content[0] && r.content[0].text) || '')
const lightLine = text.split('\n').find((l) => l.startsWith('轻闸：')) || '（无）'
console.log('  判定：' + (passed ? '**放行**（next() 被调用）' : '**被拦**（isError=' + (r && r.isError) + '，next 未被调用）'))
console.log('  首行：' + (text.split('\n')[0] || '（空）'))
console.log('  轻闸行：' + lightLine)
const after = (() => { try { return JSON.parse(fs.readFileSync(LIGHT, 'utf8')).items } catch { return [] } })()
console.log('  票账（判定后）：' + JSON.stringify(after.map((x) => ({ id: x.id, used: x.used }))))
const led = (() => { try { return fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)) } catch { return [] } })()
const lastLight = led.filter((x) => x.light === true).slice(-1)[0]
console.log('  账本里最后一条 light:true：' + (lastLight ? JSON.stringify({ at: lastLight.at, tool: lastLight.tool, id: lastLight.id, lines: lastLight.lines }) : '（还没出现过）'))
