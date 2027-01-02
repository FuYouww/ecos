#!/usr/bin/env node
// ECOS Subject MVP —— 不依赖 DeepSeek Harness 的独立主体主干（纯 Node，零 npm 依赖）
//
// 它是什么：一个有自己的数据目录、人格、记忆、唤醒池、经验、会话文件的命令行主体。
// 复用公开仓已有模块：dsh-persona.digest、recall.mjs、dsh-circulation/wake-pool.mjs、
// tools/loops/evoke.mjs、tools/loops/skill-recall.mjs、tools/ecos-lessons.mjs。
// 不 import 宿主、不读 ~/.dsh、不碰用户主会话。
//
// 用法：
//   node subject/index.mjs init     [--data <目录>]
//   node subject/index.mjs demo     [--data <目录>] [--live]       # 默认 mock，展示完整管线
//   node subject/index.mjs selftest [--data <目录>]                # 临时目录离线自检，exit 0 才算过
//   node subject/index.mjs chat     [--data <目录>] [--message "..."] [--session <id>] [--env <file>] [--offline]
//
// 模型：默认 deepseek-flash（OpenAI 兼容 /chat/completions）。key 从 --env 或仓库根 .env 读取；
// 没有真实 key / 传 --offline / 网络失败时，明确回退 mock，不冒充真实模型回复。
// 数据：默认 <repo>/subject/.data（已 gitignore）；可用 ECOS_SUBJECT_DIR 或 --data 覆盖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import readline from 'node:readline'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const ARGS = process.argv.slice(2)
const CMD = ARGS[0] || 'help'
function opt(name, def = '') { const i = ARGS.indexOf(name); return i >= 0 && i + 1 < ARGS.length ? ARGS[i + 1] : def }
function has(name) { return ARGS.includes(name) }
const DATA = path.resolve(opt('--data') || process.env.ECOS_SUBJECT_DIR || path.join(ROOT, 'subject', '.data'))

const D = {
  persona: path.join(DATA, 'persona'),
  state: path.join(DATA, 'state'),
  knowledge: path.join(DATA, 'knowledge'),
  knowledgeSamples: path.join(DATA, 'knowledge', 'samples'),
  skills: path.join(DATA, 'skills', 'learned'),
  sessions: path.join(DATA, 'sessions'),
  docs: path.join(DATA, 'docs'),
  tools: path.join(DATA, 'tools'),
  empty: path.join(DATA, '.empty'),
}
const ensureDir = (d) => fs.mkdirSync(d, { recursive: true })
const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const writeJson = (f, v) => { ensureDir(path.dirname(f)); fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n', 'utf8') }

function isoEnv() {
  return {
    ...process.env,
    DSH_ROOT: ROOT,
    DSH_HOME: path.join(DATA, '.home'),
    DSH_STATE_WS: D.state,
    DSH_KNOWLEDGE_WS: D.knowledge,
    DSH_DOCS_WS: D.docs,
    DSH_SKILL_WS: D.skills,
    DSH_TOOLS_WS: D.tools,
    DSH_MEM_WS: path.join(DATA, '.empty-reme'),
    DSH_SOUL_DB: path.join(DATA, '.empty.sqlite'),
    DSH_EVIDENCE_DB: path.join(DATA, '.empty-evidence.db'),
    DSH_KB_DIR: path.join(DATA, '.empty-kb'),
    DSH_INJECT_LEDGER: path.join(D.state, 'recall-injection.jsonl'),
    DSH_EVIDENCE_LEDGER: path.join(D.state, 'evidence-injection.jsonl'),
    DSH_USE_LEDGER: path.join(D.state, 'card-usage.jsonl'),
  }
}

function applyEnv() {
  // 必须在 dynamic import recall.mjs / wake-pool.mjs 之前调用：它们在模块加载时读取这些变量。
  const e = isoEnv()
  for (const k of ['DSH_ROOT', 'DSH_HOME', 'DSH_STATE_WS', 'DSH_KNOWLEDGE_WS', 'DSH_DOCS_WS', 'DSH_SKILL_WS', 'DSH_TOOLS_WS', 'DSH_MEM_WS', 'DSH_SOUL_DB', 'DSH_EVIDENCE_DB', 'DSH_KB_DIR', 'DSH_INJECT_LEDGER', 'DSH_EVIDENCE_LEDGER', 'DSH_USE_LEDGER']) process.env[k] = e[k]
}

function runNode(script, args, env = isoEnv()) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, env, encoding: 'utf8' })
  return { ok: r.status === 0, status: r.status, out: String(r.stdout || ''), err: String(r.stderr || '').trim() }
}

function initData(dataDir = DATA) {
  for (const d of [D.persona, D.state, D.knowledgeSamples, D.skills, D.sessions, D.docs, D.tools, D.empty, path.join(DATA, '.empty-reme')]) ensureDir(d)
  const copyIfMissing = (src, dst) => {
    if (!fs.existsSync(src) || fs.existsSync(dst)) return false
    ensureDir(path.dirname(dst)); fs.copyFileSync(src, dst); return true
  }
  const sampleCorpus = path.join(ROOT, 'samples', 'corpus')
  if (fs.existsSync(sampleCorpus)) {
    for (const n of fs.readdirSync(sampleCorpus).filter((x) => x.endsWith('.md'))) copyIfMissing(path.join(sampleCorpus, n), path.join(D.knowledgeSamples, n))
  }
  copyIfMissing(path.join(ROOT, 'samples', 'persona', 'persona.example.json'), path.join(D.persona, 'persona.json'))
  copyIfMissing(path.join(ROOT, 'samples', 'skills', 'aster-sample-check.md'), path.join(D.skills, 'aster-sample-check.md'))
  // 可选笔记导入：--notes <目录>，以及自动接上 workspace/knowledge/imported（onboard --notes 的产物）与 workspace/notes
  const noteDirs = []
  if (opt('--notes')) noteDirs.push(path.resolve(opt('--notes')))
  for (const rel of [path.join('workspace', 'knowledge', 'imported'), path.join('workspace', 'notes')]) {
    const d = path.join(ROOT, rel)
    if (fs.existsSync(d)) noteDirs.push(d)
  }
  if (noteDirs.length) {
    const noteOut = path.join(D.knowledge, 'notes')
    ensureDir(noteOut)
    const copyNotes = (dir, depth = 0) => {
      if (!fs.existsSync(dir) || depth > 3) return
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const src = path.join(dir, ent.name)
        if (ent.isDirectory()) { copyNotes(src, depth + 1); continue }
        if (!ent.isFile() || !/\.(md|markdown|txt)$/i.test(ent.name)) continue
        const rel = path.relative(noteDirs[0] || dir, src).replace(/[\\/]+/g, '__')
        copyIfMissing(src, path.join(noteOut, rel || ent.name))
      }
    }
    for (const dir of noteDirs) copyNotes(dir)
  }
  if (!fs.existsSync(path.join(D.state, 'today.md'))) fs.writeFileSync(path.join(D.state, 'today.md'), '# 状态条\n- 独立主体（ECOS Subject）示例状态；可用 --data 换成你自己的目录。\n', 'utf8')
  if (!fs.existsSync(path.join(D.state, 'boundary.json'))) writeJson(path.join(D.state, 'boundary.json'), { rules: ['先核实事实与来源，再执行动作', '不确定就明说不确定', '对外发送/删除/发布前先确认', '不把未验证说成完成'] })
  if (!fs.existsSync(path.join(D.state, 'feel.json'))) writeJson(path.join(D.state, 'feel.json'), { mood: '平静', intensity: 2, shown_intensity: 1, debt: 0 })
  if (!fs.existsSync(path.join(D.state, 'lessons.jsonl'))) {
    const sample = path.join(ROOT, 'samples', 'lessons', 'lessons.example.jsonl')
    if (fs.existsSync(sample)) fs.copyFileSync(sample, path.join(D.state, 'lessons.jsonl'))
    else fs.writeFileSync(path.join(D.state, 'lessons.jsonl'), '', 'utf8')
  }
  const adv = runNode(path.join(ROOT, 'tools', 'ecos-lessons.mjs'), ['sync', '--state-dir', D.state])
  if (!adv.ok) throw new Error(`ecos-lessons sync 失败: ${adv.err || adv.out}`)
  const idx = runNode(path.join(ROOT, 'plugins', 'self-state', 'homeostasis', 'recall.mjs'), ['--build-index'])
  if (!idx.ok) throw new Error(`recall build-index 失败: ${idx.err || idx.out}`)
  const persona = readJson(path.join(D.persona, 'persona.json')) || {}
  const idFile = path.join(DATA, 'identity.json')
  if (!fs.existsSync(idFile)) {
    writeJson(idFile, {
      schema: 1,
      subject: 'ecos-subject',
      name: persona.name || '小岚',
      role: persona.role || '',
      personaVersion: 1,
      createdAt: new Date().toISOString(),
    })
  }
  let chunks = null
  try { chunks = JSON.parse(idx.out.trim().split(/\r?\n/).pop()).chunks } catch { /* ignore */ }
  return { dataDir: DATA, chunks, lessons: readJson(path.join(D.state, 'ecos-advice.json'))?.count ?? 0 }
}

function parseEnvFile(file) {
  const out = {}
  try {
    const txt = fs.readFileSync(file, 'utf8')
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
      if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
  } catch { /* ignore */ }
  return out
}
function resolveConfig() {
  const candidates = []
  if (opt('--env')) candidates.push(path.resolve(opt('--env')))
  if (process.env.ECOS_SUBJECT_ENV) candidates.push(path.resolve(process.env.ECOS_SUBJECT_ENV))
  candidates.push(path.join(ROOT, '.env'), path.join(DATA, '.env'))
  let merged = {}
  let from = ''
  for (const f of candidates) {
    if (!fs.existsSync(f)) continue
    const obj = parseEnvFile(f)
    if (obj.LLM_API_KEY || obj.LLM_MODEL_NAME) { merged = obj; from = f; break }
  }
  const key = process.env.LLM_API_KEY || merged.LLM_API_KEY || ''
  const base = process.env.LLM_BASE_URL || merged.LLM_BASE_URL || 'https://api.deepseek.com'
  const model = process.env.LLM_MODEL_NAME || merged.LLM_MODEL_NAME || 'deepseek-flash'
  const configured = !!key && !/^sk-your-key-here$/i.test(key) && !/^sk-x+$/i.test(key) && key.length >= 20
  return { key, base: base.replace(/\/+$/, ''), model, configured, from }
}

let _mods = null
async function mods() {
  if (_mods) return _mods
  applyEnv()
  const persona = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-persona', 'index.js')).href)
  const recall = await import(pathToFileURL(path.join(ROOT, 'plugins', 'self-state', 'homeostasis', 'recall.mjs')).href)
  const wake = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-circulation', 'wake-pool.mjs')).href)
  _mods = { persona, recall, wake }
  return _mods
}

function wakeOpts() {
  return {
    pool: path.join(D.state, 'wake-pool.json'),
    ledger: path.join(D.state, 'wake-use.jsonl'),
    shapeIndex: path.join(D.state, 'wake-shape-index.jsonl'),
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function ledgerRows() {
  const f = path.join(D.state, 'wake-use.jsonl')
  if (!fs.existsSync(f)) return []
  return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}
async function waitUpgrade(kind, shape, maxMs = 40000) {
  const t0 = Date.now()
  while (Date.now() - t0 < maxMs) {
    const row = ledgerRows().find((x) => x.event === 'upgrade' && x.shape === shape && x.kind === kind && (x.status === 'done' || x.status === 'failed'))
    if (row) return row
    await sleep(200)
  }
  return null
}

function readAdvice() { return readJson(path.join(D.state, 'ecos-advice.json'), { text: '', count: 0, adviceId: '' }) }
function readPersonaJson() { return readJson(path.join(D.persona, 'persona.json'), {}) }

async function buildTurnContext(query) {
  const m = await mods()
  const personaJson = readPersonaJson()
  const personaDigest = m.persona.digest(personaJson)
  const personaText = personaDigest
    ? `【人格】以下是"我"的基线基调（来自 persona.json，独立主体读取；不是角色扮演脚本）。\n${personaDigest}`
    : ''
  const advice = readAdvice()
  const mem = m.recall.recallHits(query, { top: 3 })
  const hits = Array.isArray(mem?.hits) ? mem.hits : []
  const memText = hits.length
    ? `【记忆召回】本批召回 ${hits.length} 条（词法，非向量；top rel=${hits[0].rel}）：\n` + hits.map((h) => `- [${h.src || 'memory'}] rel=${h.rel} ${String(h.text || '').replace(/\s+/g, ' ')}`).join('\n')
    : '【记忆召回】本批检索没找到（不是没记）。'
  const w = m.wake.produceWakePool(query, wakeOpts())
  const boundaries = readJson(path.join(D.state, 'boundary.json'), { rules: [] })
  const boundaryText = Array.isArray(boundaries.rules) && boundaries.rules.length ? `【边界】\n- ${boundaries.rules.join('\n- ')}` : ''
  const sections = [personaText, advice.text || '', memText, w.line || '', boundaryText].filter(Boolean)
  const system = `你是独立主体「${personaJson.name || '小岚'}」，不依赖任何聊天宿主；以下是你自己的系统层：\n\n` + sections.join('\n\n')
  return { system, personaText, advice, mem, memText, wake: w, boundaryText, sections, personaName: personaJson.name || '小岚' }
}

function mockReply(ctx, query, historyCount) {
  const q = String(query)
  if (/你是谁|什么身份|叫什么/.test(q)) {
    const first = ctx.personaText.split(/\r?\n/).slice(1, 4).join(' ')
    return `[mock] 我是${ctx.personaName}。${first ? '我的稳定人格片段：' + first.slice(0, 90) : ''}`
  }
  const hit = ctx.mem?.hits?.[0]
  return `[mock] 收到「${q.slice(0, 80)}」。已有 ${historyCount} 条历史轮次；本轮${hit ? `记忆命中 ${hit.src || 'memory'}（rel=${hit.rel}）` : '本批记忆检索没找到'}；${ctx.wake.line || '唤醒池未生成'}`
}

async function callModel(messages, cfg) {
  const url = `${cfg.base}/chat/completions`
  const body = { model: cfg.model, messages, temperature: 0.6, max_tokens: 512 }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
  const data = JSON.parse(text)
  const reply = data?.choices?.[0]?.message?.content || ''
  if (!reply) throw new Error('response has no choices[0].message.content')
  return { reply, usage: data.usage || null, model: data.model || cfg.model }
}

function loadSession(sessionId) {
  const f = path.join(D.sessions, `${sessionId.replace(/[^\w.-]+/g, '_')}.jsonl`)
  const rows = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) : []
  return { file: f, rows }
}
function appendSession(file, rec) { ensureDir(path.dirname(file)); fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8') }

async function oneTurn({ query, sessionId = 'default', cfg, offline = false, quiet = false }) {
  const t0 = Date.now()
  const ctx = await buildTurnContext(query)
  const sess = loadSession(sessionId)
  const history = sess.rows.slice(-12).map((r) => ({ role: r.role, content: r.content }))
  const messages = [{ role: 'system', content: ctx.system }, ...history, { role: 'user', content: query }]
  let reply, usage = null, model = cfg.model, mode = 'mock'
  if (!offline && cfg.configured) {
    try {
      const r = await callModel(messages, cfg)
      reply = r.reply; usage = r.usage; model = r.model; mode = 'live'
    } catch (e) {
      reply = `[live 失败，回退 mock] ${String(e?.message || e).slice(0, 160)}\n` + mockReply(ctx, query, sess.rows.length)
      mode = 'mock-fallback'
    }
  } else {
    reply = mockReply(ctx, query, sess.rows.length)
  }
  const at = new Date().toISOString()
  const ms = Date.now() - t0
  const memCount = Array.isArray(ctx.mem?.hits) ? ctx.mem.hits.length : 0
  const expCount = Number(ctx.advice?.count) || 0
  const wakeTier = Number(ctx.wake?.tier) || 0
  const wakeHits = Number(ctx.wake?.hits) || 0
  const receipt = {
    at, session: sessionId, mode, model, ms,
    memory: memCount,
    experience: expCount,
    wakeTier,
    wakeHits,
    wakeHitText: wakeHits > 0 ? `命中${wakeHits}` : '无命中',
  }
  const receiptLine = `[ECOS回执] 记忆${memCount}条 · 经验${expCount}条 · 唤醒池tier${wakeTier}(${receipt.wakeHitText}) · 耗时${ms}ms`
  receipt.line = receiptLine
  appendSession(sess.file, { at, role: 'user', content: query, mode, model })
  appendSession(sess.file, { at, role: 'assistant', content: reply, mode, model, usage, receipt })
  // 记忆写侧：把对话原文追加到本地知识目录（JSONL，后续 recall 可重建索引召回；不写个人数据到仓库）
  try {
    ensureDir(path.join(D.knowledge, 'dialogue'))
    fs.appendFileSync(path.join(D.knowledge, 'dialogue', 'sessions.jsonl'), JSON.stringify({ at, session: sessionId, user: query, assistant: reply }) + '\n', 'utf8')
    fs.appendFileSync(path.join(D.knowledge, 'dialogue', 'sessions.md'), `\n## ${at} (${sessionId})\n用户：${query}\n${ctx.personaName}：${reply}\n`, 'utf8')
  } catch { /* 记忆写侧失败不阻塞回复 */ }
  if (!quiet) {
    console.log(`[subject] mode=${mode} model=${model} session=${sessionId}`)
    console.log(`[subject] prompt sections: ${ctx.sections.map((s) => s.split(/\r?\n/)[0].slice(0, 24)).join(' | ')}`)
    console.log(`[subject] ${ctx.wake.line}`)
    if (usage) console.log(`[subject] usage=${JSON.stringify(usage)}`)
    console.log(`[subject] reply:\n${reply}`)
    console.log(receiptLine)
  }
  return { ctx, reply, usage, model, mode, sessionFile: sess.file, historyBefore: sess.rows.length, receipt }
}

function latestFile(dir) {
  if (!fs.existsSync(dir)) return ''
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((n) => path.join(dir, n))
  return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || ''
}

async function cmdReceipt() {
  initData()
  const sessionFile = opt('--session') ? path.join(D.sessions, `${opt('--session').replace(/[^\w.-]+/g, '_')}.jsonl`) : latestFile(D.sessions)
  let last = null
  if (sessionFile && fs.existsSync(sessionFile)) {
    const rows = fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].role === 'assistant' && rows[i].receipt) { last = rows[i]; break }
    }
  }
  console.log(`[ECOS回执] 汇总 data=${DATA}`)
  if (last) {
    const r = last.receipt
    console.log(`[ECOS回执] 最近一轮 session=${r.session} at=${r.at} mode=${r.mode} model=${r.model}`)
    console.log(r.line || `[ECOS回执] 记忆${r.memory}条 · 经验${r.experience}条 · 唤醒池tier${r.wakeTier}(${r.wakeHitText}) · 耗时${r.ms}ms`)
  } else {
    console.log('[ECOS回执] 最近一轮：暂无带回执的对话记录（先跑 node subject/index.mjs demo 或 chat）')
  }
  const ledger = path.join(D.state, 'wake-use.jsonl')
  if (fs.existsSync(ledger)) {
    const rows = fs.readFileSync(ledger, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const q = [...rows].reverse().find((x) => x.event === 'query')
    if (q) console.log(`[ECOS回执] 唤醒台账最近 query: tier=${q.tier} hits=${q.tier1_hits ?? q.raw_hits ?? 0} raw_hits=${q.raw_hits ?? 0} seen=${q.seen} shape=${q.shape} sources=${(q.sources || []).map((s) => `${s.name}:${s.hits}`).join(',')}`)
    const up = [...rows].reverse().find((x) => x.event === 'upgrade')
    if (up) console.log(`[ECOS回执] 唤醒台账最近 upgrade: kind=${up.kind} status=${up.status} hits=${up.hits ?? 0} sources=${(up.sources || []).map((s) => `${s.name}:${s.hits}`).join(',')}`)
    console.log(`[ECOS回执] 唤醒台账总行数=${rows.length} 文件=${ledger}`)
  } else {
    console.log('[ECOS回执] 唤醒台账：暂无 wake-use.jsonl（未发生过注入）')
  }
  const ev = path.join(D.state, 'ecos-events.jsonl')
  if (fs.existsSync(ev)) {
    const rows = fs.readFileSync(ev, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const adv = [...rows].reverse().find((x) => x.type === 'advice_served')
    if (adv) console.log(`[ECOS回执] 经验台账最近 advice_served: adviceId=${adv.adviceId} chars=${adv.chars} at=${adv.at}`)
    console.log(`[ECOS回执] 经验台账总行数=${rows.length} 文件=${ev}`)
  } else {
    const advNow = readAdvice()
    console.log(`[ECOS回执] 经验建议：ecos-advice.json count=${advNow.count ?? 0}（subject 不写 ecos-events.jsonl；经验来自本地 advice 文件）`)
  }
  console.log('[ECOS回执] 说明：以上均来自本地真实数据；没命中就写无命中，不伪造。')
}

async function cmdInit() {
  const r = initData()
  console.log(`[subject] init ok data=${DATA} chunks=${r.chunks} lessons=${r.lessons}`)
  console.log(`[subject] identity=${path.join(DATA, 'identity.json')} persona=${path.join(D.persona, 'persona.json')}`)
}

async function cmdDemo() {
  initData()
  const cfg = resolveConfig()
  const offline = !has('--live')
  console.log(`[subject] demo data=${DATA} mode=${offline ? 'mock（加 --live 才调用真实模型）' : (cfg.configured ? `live ${cfg.model}` : 'mock（未配置真实 key）')}`)
  const q = opt('--message', '岚星观测站的气象样本多久同步一次？')
  const r = await oneTurn({ query: q, sessionId: opt('--session', 'demo'), cfg, offline: offline || !cfg.configured })
  console.log(`[subject] 持久会话文件=${r.sessionFile}（本次前 ${r.historyBefore} 条）`)
}

async function cmdChat() {
  initData()
  const cfg = resolveConfig()
  const offline = has('--offline')
  const sessionId = opt('--session', 'default')
  if (has('--message')) {
    const q = opt('--message')
    const r = await oneTurn({ query: q, sessionId, cfg, offline })
    process.exitCode = 0
    return
  }
  console.log(`[subject] chat session=${sessionId} model=${cfg.model} key=${cfg.configured && !offline ? 'configured' : 'not-used(mock)'} data=${DATA}`)
  console.log('[subject] 输入消息回车发送；输入 /exit 退出；Ctrl+C 退出。')
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '你> ' })
  rl.prompt()
  for await (const line of rl) {
    const q = line.trim()
    if (!q) { rl.prompt(); continue }
    if (q === '/exit' || q === '/quit') break
    await oneTurn({ query: q, sessionId, cfg, offline })
    rl.prompt()
  }
  rl.close()
}

async function cmdSelftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecos-subject-selftest-'))
  const prevDataDir = DATA
  // 直接在独立进程内用临时数据目录：通过重建目录常量不现实，改为用子进程跑同一脚本的隐藏命令。
  const childData = path.join(tmp, 'data')
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'demo', '--data', childData, '--message', '岚星观测站的气象样本多久同步一次？'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 })
  let ok = r.status === 0 && /【人格】/.test(r.stdout) && /【唤醒池】/.test(r.stdout) && /reply:/.test(r.stdout) && /\[ECOS回执\]/.test(r.stdout)
  console.log(`[subject selftest] 1/2 isolated demo exit=${r.status} schema=${ok ? 'PASS' : 'FAIL'}`)
  if (!ok) { console.log(r.stdout); console.error(r.stderr); try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} process.exit(1) }
  const r2 = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'selftest-inner', '--data', childData], { cwd: ROOT, encoding: 'utf8', timeout: 180000 })
  process.stdout.write(r2.stdout || '')
  if (r2.stderr) process.stderr.write(r2.stderr)
  ok = ok && r2.status === 0
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  console.log(`[subject selftest] ${ok ? 'PASS' : 'FAIL'} (data=${childData} cleaned)`)
  process.exit(ok ? 0 : 1)
}

async function cmdSelftestInner() {
  // 数据已由上层 demo 初始化；这里在同一数据目录上做断言（进程级 env 在本进程首次 import 前设置）
  initData()
  const m = await mods()
  let pass = 0, fail = 0
  const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS  ${name}${detail ? ' — ' + detail : ''}`) } else { fail++; console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`) }
  }
  const pj = readPersonaJson()
  const pd = m.persona.digest(pj)
  check('persona digest 含名字/判断', pd.includes(pj.name || '小岚') && pd.length > 30, `chars=${pd.length}`)

  const rec = m.recall.recallHits('岚星观测站的气象样本多久同步一次？', { top: 3 })
  check('recallHits 命中合成语料', Array.isArray(rec.hits) && rec.hits.length >= 1 && rec.stats?.chunks >= 1, `chunks=${rec.stats?.chunks} hits=${rec.hits?.length} rel=${rec.hits?.[0]?.rel}`)

  const adv = readAdvice()
  check('经验注入文本 ecos-advice.json', String(adv.text || '').includes('【ECOS 经验提示】'), `count=${adv.count} id=${adv.adviceId}`)

  const q = '松果号补给艇停靠东码头时先做什么检查？'
  const opts = wakeOpts()
  const w1 = m.wake.produceWakePool(q, { ...opts, nowMs: Date.now() })
  await sleep(40)
  const w2 = m.wake.produceWakePool(q, { ...opts, nowMs: Date.now() + 40 })
  await sleep(40)
  const w3 = m.wake.produceWakePool(q, { ...opts, nowMs: Date.now() + 80 })
  check('唤醒池 tier 1→2→3（外部台账）', w1.tier === 1 && w2.tier === 2 && w3.tier === 3, `tiers=${w1.tier}/${w2.tier}/${w3.tier} seen=${w1.seen}/${w2.seen}/${w3.seen}`)
  const shape = m.wake.shapeOf(q)
  const upRecall = await waitUpgrade('recall', shape, 40000)
  check('tier2 recall 异步升级落账', !!upRecall && upRecall.status === 'done', upRecall ? `hits=${upRecall.hits} status=${upRecall.status}` : 'no upgrade row')
  const upSkill = await waitUpgrade('skill', shape, 30000)
  check('tier3 skill 异步升级落账', !!upSkill && (upSkill.status === 'done' || upSkill.status === 'failed'), upSkill ? `hits=${upSkill.hits} status=${upSkill.status}` : 'no upgrade row')
  const rows = ledgerRows()
  check('wake-use.jsonl 外部台账有 query/upgrade 行', rows.some((x) => x.event === 'query') && rows.some((x) => x.event === 'upgrade'), `rows=${rows.length}`)

  const ctx = await buildTurnContext('你是谁？')
  const full = ctx.system
  check('system 含【人格】', full.includes('【人格】'))
  check('system 含【唤醒池】', full.includes('【唤醒池】'))
  check('system 含【记忆召回】', full.includes('【记忆召回】'))
  check('system 含【ECOS 经验提示】', full.includes('【ECOS 经验提示】'))
  check('system 含【边界】', full.includes('【边界】'))

  const cfg = resolveConfig()
  const t1 = await oneTurn({ query: '第一轮：记住我喜欢简短回答。', sessionId: 'selftest-session', cfg, offline: true, quiet: true })
  const t2 = await oneTurn({ query: '第二句话：我们聊到哪了？', sessionId: 'selftest-session', cfg, offline: true, quiet: true })
  const srows = loadSession('selftest-session').rows
  check('多轮持久会话（JSONL 追加）', srows.length === 4 && t2.historyBefore === 2, `rows=${srows.length} historyBefore=${t2.historyBefore}`)
  check('mock 明确标注（不冒充真实模型）', String(t1.reply).startsWith('[mock]') && String(t2.reply).startsWith('[mock]'))
  check('对话写侧记忆文件存在', fs.existsSync(path.join(D.knowledge, 'dialogue', 'sessions.jsonl')))
  check('ECOS回执字段完整（记忆/经验/唤醒池tier/耗时/命中状态）',
    t1.receipt && Number.isInteger(t1.receipt.memory) && Number.isInteger(t1.receipt.experience) &&
    Number.isInteger(t1.receipt.wakeTier) && typeof t1.receipt.wakeHitText === 'string' &&
    Number.isFinite(t1.receipt.ms) && String(t1.receipt.line).startsWith('[ECOS回执] 记忆'), t1.receipt?.line || 'missing')

  console.log(`\n[subject selftest] summary: ${pass} passed / ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

async function main() {
  if (CMD === 'help' || CMD === '--help' || CMD === '-h') {
    console.log(`ECOS Subject MVP
  node subject/index.mjs init     [--data <dir>]
  node subject/index.mjs demo     [--data <dir>] [--live]
  node subject/index.mjs selftest [--data <dir>]
  node subject/index.mjs chat     [--data <dir>] [--message "..."] [--session <id>] [--env <file>] [--offline]
  node subject/index.mjs receipt  [--data <dir>] [--session <id>]   # 汇总最近一轮回执与唤醒/经验台账
  node subject/index.mjs selftest-inner [--data <dir>]   # internal
数据默认 <repo>/subject/.data；模型默认 deepseek-flash；无真实 key 时明确用 mock。`)
  } else if (CMD === 'init') await cmdInit()
  else if (CMD === 'demo') await cmdDemo()
  else if (CMD === 'chat') await cmdChat()
  else if (CMD === 'receipt') await cmdReceipt()
  else if (CMD === 'selftest') await cmdSelftest()
  else if (CMD === 'selftest-inner') await cmdSelftestInner()
  else { console.error(`未知命令: ${CMD}（用 help 查看）`); process.exit(2) }
}
main().catch((e) => { console.error('[subject] ERROR', e?.stack || e); process.exit(1) })
