#!/usr/bin/env node
// 一键便携自检：preflight → demo → selfcheck → subject selftest（不需要 DSH 宿主/真实 key）
// 用法（在解压目录根）：node scripts/portable-check.mjs  或  npm run portable-check
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const steps = [
  ['preflight', ['scripts/preflight.mjs']],
  ['demo', ['scripts/demo.mjs']],
  ['selfcheck', ['scripts/selfcheck.mjs']],
  ['subject-selftest', ['subject/index.mjs', 'selftest']],
]
let failed = 0
for (const [name, args] of steps) {
  console.log(`\n[portable-check] >>> ${name}: node ${args.join(' ')}`)
  const fullArgs = [path.join(ROOT, args[0]), ...args.slice(1)]
  const r = spawnSync(process.execPath, fullArgs, { cwd: ROOT, stdio: 'inherit', timeout: 240000 })
  if (r.status !== 0) {
    failed++
    console.error(`[portable-check] FAIL ${name} exit=${r.status}`)
    break
  }
  console.log(`[portable-check] PASS ${name}`)
}
if (failed) process.exit(1)
console.log('\n[portable-check] ALL PASS（preflight / demo / selfcheck / subject selftest）')
