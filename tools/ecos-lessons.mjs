#!/usr/bin/env node
// ecos-lessons.mjs —— 开源版经验/教训库（纯 Node 的 ecos_adapter bridge-sync 精简替代）
//
// 为什么需要：公开仓库不随附仓外 Python 模块 ecos_adapter；dsh-ecos-bridge 的只读 advice 注入
// 需要一个能由本仓库自己生成/增长的 advice 文件。本工具把「经验」存成 JSONL，并原子生成
// workspace/state/ecos-advice.json，桥接插件读取后注入为 ecos:advice。
//
// 用法：
//   node tools/ecos-lessons.mjs init  --state-dir <dir> [--sample]
//   node tools/ecos-lessons.mjs add   --state-dir <dir> --summary "<经验一句话>" [--evidence <路径>] [--tags a,b]
//   node tools/ecos-lessons.mjs list  --state-dir <dir> [--json]
//   node tools/ecos-lessons.mjs sync  --state-dir <dir> [--compact]
//   node tools/ecos-lessons.mjs --selftest
//
// 文件：<state-dir>/lessons.jsonl（append-only，记录 id/at/summary/evidence/tags/source）
//       <state-dir>/ecos-advice.json（原子写：{adviceId,text,count,at}；无经验时 text=""）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_SAMPLE = '排查问题先复述验收线与已测读数，再给下一步；没有现场证据不要把「离线通过」说成完成。'
const MAX_ADVICE_CHARS = 1500

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[k] = true
      else { out[k] = next; i++ }
    } else out._.push(a)
  }
  return out
}
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }) }
function lessonsFile(stateDir) { return path.join(stateDir, 'lessons.jsonl') }
function adviceFile(stateDir) { return path.join(stateDir, 'ecos-advice.json') }
function readLessons(stateDir) {
  try {
    return fs.readFileSync(lessonsFile(stateDir), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch { return [] }
}
function buildAdvice(lessons) {
  const seen = new Set(); const lines = []
  for (const x of lessons.slice().reverse()) {
    const s = String(x.summary || '').trim().replace(/\s+/g, ' ')
    if (!s || seen.has(s)) continue
    seen.add(s); lines.push('- ' + s)
    if (lines.length >= 8) break
  }
  let text = lines.length ? `【ECOS 经验提示】\n${lines.join('\n')}` : ''
  if (text.length > MAX_ADVICE_CHARS) text = text.slice(0, MAX_ADVICE_CHARS - 1) + '…'
  const adviceId = createHash('sha1').update(text || 'empty').digest('hex').slice(0, 12)
  return { adviceId, text, count: lines.length, at: new Date().toISOString() }
}
function sync(stateDir, compact = false) {
  ensureDir(stateDir)
  const lessons = readLessons(stateDir)
  const advice = buildAdvice(lessons)
  const f = adviceFile(stateDir)
  const tmp = f + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(advice, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, f)
  return { ok: true, action: 'sync', stateDir, lessons: lessons.length, adviceId: advice.adviceId, chars: advice.text.length, count: advice.count, compact: !!compact }
}
function addLesson(stateDir, { summary, evidence = '', tags = [], source = 'manual', at }) {
  ensureDir(stateDir)
  const s = String(summary || '').trim()
  if (!s) throw new Error('--summary is required (non-empty)')
  const ts = at || new Date().toISOString()
  const id = createHash('sha1').update(`${ts}|${s}`).digest('hex').slice(0, 12)
  const rec = { id, at: ts, summary: s, evidence: String(evidence || ''), tags: Array.isArray(tags) ? tags : [], source }
  fs.appendFileSync(lessonsFile(stateDir), JSON.stringify(rec) + '\n', 'utf8')
  return rec
}
function cmdMain(argv) {
  const a = parseArgs(argv)
  const cmd = a._[0]
  const stateDir = path.resolve(a['state-dir'] || path.join(ROOT, 'workspace', 'state'))
  if (cmd === 'init') {
    ensureDir(stateDir)
    if (a.sample) {
      const existing = readLessons(stateDir)
      if (!existing.some((x) => x.summary === DEFAULT_SAMPLE)) {
        addLesson(stateDir, { summary: DEFAULT_SAMPLE, evidence: 'samples/README.md', tags: ['sample', 'starter'], source: 'sample' })
      }
    }
    const r = sync(stateDir, false)
    console.log(JSON.stringify({ ...r, action: 'init', sample: !!a.sample }, null, 2)); return 0
  }
  if (cmd === 'add') {
    const tags = typeof a.tags === 'string' ? a.tags.split(',').map((s) => s.trim()).filter(Boolean) : []
    const rec = addLesson(stateDir, { summary: a.summary, evidence: a.evidence || '', tags })
    const r = sync(stateDir, false)
    console.log(JSON.stringify({ ok: true, action: 'add', record: rec, advice: { adviceId: r.adviceId, chars: r.chars, count: r.count } }, null, 2)); return 0
  }
  if (cmd === 'list') {
    const rows = readLessons(stateDir)
    if (a.json) console.log(JSON.stringify({ stateDir, count: rows.length, lessons: rows }, null, 2))
    else console.log(rows.map((r) => `${r.at || ''} [${r.id}] ${r.summary}`).join('\n') || '(no lessons)')
    return 0
  }
  if (cmd === 'sync') {
    const r = sync(stateDir, !!a.compact)
    console.log(JSON.stringify(r)); return 0
  }
  console.error('usage: node tools/ecos-lessons.mjs <init|add|list|sync> --state-dir <dir> [--sample] [--summary ...] [--evidence ...] [--tags a,b] [--json] [--compact]')
  console.error('       node tools/ecos-lessons.mjs --selftest')
  return 2
}
function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecos-lessons-test-'))
  let pass = 0, fail = 0
  const ok = (c, m) => { console.log(`${c ? '✅' : '❌'}  ${m}`); c ? pass++ : fail++ }
  try {
    const r0 = sync(tmp)
    ok(r0.ok && r0.count === 0, '空库 sync → 0 条经验、不报错')
    const adv0 = JSON.parse(fs.readFileSync(adviceFile(tmp), 'utf8'))
    ok(adv0.text === '' && adv0.adviceId.length === 12, '空库 advice.text="" 且 adviceId 稳定字段在')

    addLesson(tmp, { summary: DEFAULT_SAMPLE, source: 'selftest' })
    const r1 = sync(tmp)
    const adv1 = JSON.parse(fs.readFileSync(adviceFile(tmp), 'utf8'))
    ok(r1.count === 1 && adv1.text.includes('【ECOS 经验提示】') && adv1.text.includes('验收线'), 'add+sync → advice 含经验正文')
    ok(adv1.text.split('\n')[0] === '【ECOS 经验提示】', 'advice 首行带【ECOS 经验提示】前缀（桥接注入契约）')

    addLesson(tmp, { summary: '第二条验证经验：先测反例再测正例。', evidence: 'samples/README.md', tags: ['selftest'] })
    const r2 = sync(tmp)
    const adv2 = JSON.parse(fs.readFileSync(adviceFile(tmp), 'utf8'))
    ok(r2.count === 2 && adv2.text.includes('先测反例') && adv2.text.includes('验收线'), '再 add → advice 累积两条')
    ok(adv2.adviceId !== adv1.adviceId, '经验变化 → adviceId 跟着变（缓存可失效）')

    addLesson(tmp, { summary: DEFAULT_SAMPLE, source: 'selftest' })
    const adv3 = JSON.parse(fs.readFileSync(adviceFile(tmp), 'utf8'))
    ok(adv3.text.split('\n').filter((l) => l.includes('验收线')).length === 1, '重复 summary 去重（advice 不堆重复行）')
    let threw = false
    try { addLesson(tmp, { summary: '   ' }) } catch { threw = true }
    ok(threw, '反向：空 summary 被拒')
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } }
  console.log(`\necos-lessons selftest: ${pass} passed / ${fail} failed`)
  return fail ? 1 : 0
}

if (process.argv.includes('--selftest')) process.exit(selftest())
try { process.exit(cmdMain(process.argv.slice(2))) } catch (e) { console.error(String(e?.message || e)); process.exit(1) }
