// L0 内核命令行运行器 / 演示
//   node cli.mjs                 → 临时目录演示（不改真实文件）
//   node cli.mjs --live          → 读写 C:/ecos/workspace/state/homeostasis.md
//   node cli.mjs --live --inject → 渲染"自我上下文"片段（给 harness 注入 LLM 前）
//   node cli.mjs --live --reflect → 跑一次示例反思（写 Reflection 块 + 更新趋势）
//   node cli.mjs --live --consolidate → 睡前固化
//   node cli.mjs --audit-reme        → 只读审计 ReMe 记忆有效期（不写盘）
//   node cli.mjs --apply-reme-ttl   → 为 ReMe 卡写 TTL 边车（不改原文）+ ttl-manifest.json
//   node cli.mjs --live --autobiography → 只读展示最新第一人称时间线自述
//   node cli.mjs --live --ja-status     → 只读展示联合注意 / 共同约定登记
//   node cli.mjs --live --propose-ja="主题|内容" → 提出候选约定（不生效）
//   node cli.mjs --live --confirm-ja=<id>        → 确认候选，进入生效约定
//   node cli.mjs --live --contact-status         → 接触即判断：待表态 / 四档分布 / 讨好预警
//   node cli.mjs --live --contact-prompt         → 只读展示每轮同步注入的待表态行
//   node cli.mjs --live --contact="来源|类型|提示" → 记一次接触（只录结构化事实）
//   node cli.mjs --live --stance=<id:四档>       → 在场者表态（讨厌/想要/有用/待证）
//   node cli.mjs --live --curiosity             → P1 跑一步好奇探寻，写 queue.jsonl
//   node cli.mjs --live --curiosity-status      → 只读展示探寻队列
//   node cli.mjs --live --faculties             → P4 查看习惯/爱好/注意力
//   node cli.mjs --live --habit="名称|线索|动作" → 记一次习惯
//   node cli.mjs --live --pref="主题|四档"      → 记一条偏好表态
//   node cli.mjs --live --focus=<主题>          → 把注意力移到某主题
//   node cli.mjs --live --tick                  → P0 跑一次 tick（不启动循环，打印 needs）
//   node cli.mjs --live --social-status         → 只读展示 social 想念强度与空闲时长（§7 A 方案）
//   node cli.mjs --live --echo-status           → 只读展示回应的余韵 / 回声参数（§9 R7）
import { AffectEngine, createHomeostaticState } from './index.js'
import { loadState, saveState } from './statefile.js'
import { renderSelfContext, buildSelfContext, wantsContact } from './contextInjector.js'
import { runReflection, idleConsolidate } from './reflection.js'
import { loadJointAttentionSync, proposeJointAttention, confirmJointAttention } from './jointAttention.js'
import { loadLatestAutobiographySync } from './statefile.js'
import { audit, applyTtl, DEFAULT_ROOT } from './remeExpiry.js'
import { recordContact, renderContactPromptSync, resolveStance, contactStatsSync } from './contactSignal.js'
import { runCuriosityStep, curiosityStatusSync } from './curiosityLoop.js'
import { loadFacultiesSync, facultiesStatsSync, renderFacultiesSync, recordHabitSync, setPreferenceSync, focusAttentionSync } from './faculties.js'
import { createTickLoop } from './integration.js'
import { echoSummary, ECHO_MIN_GAP, ECHO_MAX_PULSES, ECHO_HALFLIFE_MIN, ECHO_BASE_AMPLITUDE, ECHO_GROUP_CAP, ECHO_ACTIVE_CAP, ECHO_RELEASE_MIN } from './echo.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const args = new Set(process.argv.slice(2))
const live = args.has('--live')
const root = live ? 'C:/ecos' : join(tmpdir(), 'dafeiyu-homeostasis-demo')

function argValue(prefix) {
  const a = process.argv.slice(2).find((x) => x.startsWith(prefix + '='))
  return a ? a.slice(prefix.length + 1) : null
}

// —— 第一点裁决：接触即判断（不断接收信息 / 当轮表态 / 不攒）——
if (args.has('--contact-status')) {
  console.log(JSON.stringify(contactStatsSync(root), null, 2))
  process.exit(0)
}
if (args.has('--contact-prompt')) {
  console.log(renderContactPromptSync(root) || '(无待表态接触)')
  process.exit(0)
}
const contact = argValue('--contact')
if (contact) {
  const [source, kind, ...rest] = contact.split('|')
  console.log('contact ->', JSON.stringify(recordContact(root, { source, kind, hint: rest.join('|') })))
  process.exit(0)
}
const stance = argValue('--stance')
if (stance) {
  const [id, s] = stance.split(':')
  const r = resolveStance(root, id, s)
  console.log(r ? 'stance -> ' + JSON.stringify(r) : '(未找到待表态 id)')
  process.exit(0)
}

// —— P1：好奇探寻回路 ——
if (args.has('--curiosity')) {
  console.log(JSON.stringify(await runCuriosityStep(root), null, 2))
  process.exit(0)
}
if (args.has('--curiosity-status')) {
  console.log(JSON.stringify(curiosityStatusSync(root), null, 2))
  process.exit(0)
}

// —— P4：大脑三项 ——
if (args.has('--faculties')) {
  console.log(JSON.stringify(loadFacultiesSync(root), null, 2))
  console.log('stats  ->', JSON.stringify(facultiesStatsSync(root)))
  console.log('prompt ->', renderFacultiesSync(root) || '(空)')
  process.exit(0)
}
const habit = argValue('--habit')
if (habit) {
  const [name, cue, action] = habit.split('|')
  console.log('habit ->', JSON.stringify(recordHabitSync(root, { name, cue, action })))
  process.exit(0)
}
const pref = argValue('--pref')
if (pref) {
  const [topic, s] = pref.split('|')
  console.log('pref ->', JSON.stringify(setPreferenceSync(root, { topic, stance: s })))
  process.exit(0)
}
const focus = argValue('--focus')
if (focus) {
  console.log('focus ->', JSON.stringify(focusAttentionSync(root, { topic: focus })))
  process.exit(0)
}

// —— §7 A 方案：只读观测 social 想念强度（时间生发，非事件触发）——
if (args.has('--social-status')) {
  const s = await loadState(root)
  const d = s?.drives?.find((x) => x.name === 'social')
  if (!d) {
    console.log('(无 State 或 social 驱动)')
    process.exit(0)
  }
  const gap = Math.round((d.setpoint - d.level) * 1000) / 1000
  const idleHours = Math.round(((Date.now() - Date.parse(s.updatedAt)) / 3_600_000) * 10) / 10
  console.log(JSON.stringify({
    level: d.level,
    setpoint: d.setpoint,
    gap,
    wantsContact: wantsContact(s),
    needsTriggered: gap > 0.18,
    idleHours,
    updatedAt: s.updatedAt,
  }, null, 2))
  process.exit(0)
}

// —— §9 R7：只读观测回应的余韵（含门控 / 限流参数，便于体感调参）——
if (args.has('--echo-status')) {
  const s = await loadState(root)
  const social = s?.drives?.find((x) => x.name === 'social')
  console.log(JSON.stringify({
    summary: echoSummary(s || {}),
    social: social ? { level: social.level, setpoint: social.setpoint, gap: Math.round((social.setpoint - social.level) * 1000) / 1000 } : null,
    params: { ECHO_MIN_GAP, ECHO_MAX_PULSES, ECHO_HALFLIFE_MIN, ECHO_BASE_AMPLITUDE, ECHO_GROUP_CAP, ECHO_ACTIVE_CAP, ECHO_RELEASE_MIN },
  }, null, 2))
  process.exit(0)
}

// —— P0：单次 tick（不启动循环；插件里跑的是同一个 createTickLoop）——
if (args.has('--tick')) {
  const loop = await createTickLoop({ root, tickMs: 0, onProactive: () => false })
  const decision = await loop.stepOnce()
  console.log('tick -> drives:', JSON.stringify(loop.engine.snapshot().drives))
  console.log('tick -> decision:', JSON.stringify(decision))
  console.log('tick -> echoes :', JSON.stringify(echoSummary(loop.engine.snapshot())))
  loop.stop()
  process.exit(0)
}

// —— 概念层：第一人称时间线自述（只读）——
if (args.has('--autobiography')) {
  const a = loadLatestAutobiographySync(root)
  console.log(a ? a.firstPerson : '(还没有自述：先跑几次 --reflect / --consolidate)')
  process.exit(0)
}

// —— 概念层：联合注意登记（只读）——
if (args.has('--ja-status')) {
  console.log(JSON.stringify(loadJointAttentionSync(root), null, 2))
  process.exit(0)
}

// —— 概念层：提出 / 确认共同约定 ——
const propose = argValue('--propose-ja')
if (propose) {
  const [topic, ...rest] = propose.split('|')
  const e = await proposeJointAttention(root, { topic, content: rest.join('|') })
  console.log('proposed ->', JSON.stringify(e))
  process.exit(0)
}

const confirm = argValue('--confirm-ja')
if (confirm) {
  const e = await confirmJointAttention(root, confirm)
  console.log(e ? 'agreed -> ' + JSON.stringify(e) : '(未找到该候选 id)')
  process.exit(0)
}

// —— ReMe 有效期：只读审计 ——
if (args.has('--audit-reme')) {
  const r = audit(DEFAULT_ROOT)
  console.log(JSON.stringify(r, null, 2))
  process.exit(0)
}

// —— ReMe 有效期：写 TTL 边车（不改原文）——
if (args.has('--apply-reme-ttl')) {
  const dry = args.has('--dry')
  const r = applyTtl(DEFAULT_ROOT, { dryRun: dry })
  console.log(JSON.stringify(r, null, 2))
  process.exit(0)
}

// —— 注入模式：渲染自我上下文 ——
if (args.has('--inject')) {
  const ctx = await renderSelfContext(root)
  console.log(ctx || '(无状态文件，无法渲染；先 --live 初始化或跑一次 demo)')
  process.exit(0)
}

// —— 反思模式：示例反思 ——
if (args.has('--reflect')) {
  const r = await runReflection(root, { source: 'owner', summary: '示例反思：一次有来有回的闲聊，质量偏正向。' })
  console.log('reflection ->', JSON.stringify(r))
  process.exit(0)
}

// —— 固化模式 ——
if (args.has('--consolidate')) {
  const e = await idleConsolidate(root)
  console.log('consolidate ->', JSON.stringify(e))
  process.exit(0)
}

// —— 默认 / 演示模式 ——
const engine = new AffectEngine((await loadState(root)) || createHomeostaticState())

// 演示事件（仅摘要，不含原文）
engine.processEvent({ source: 'owner', valenceHint: 0.7, importance: 0.8, targetDrives: ['social', 'curiosity'] })
engine.processEvent({ source: 'owner', valenceHint: -0.3, importance: 0.5, targetDrives: ['social'] })
const { needs } = engine.tick()
const decision = engine.decideProactive()

console.log('mood   :', JSON.stringify(engine.state.mood))
console.log('drives :', engine.state.drives.map((d) => `${d.name}=${d.level.toFixed(2)}/${d.setpoint.toFixed(2)}`).join('  '))
console.log('needs  :', JSON.stringify(needs))
console.log('proactive:', JSON.stringify(decision))
console.log('\n--- 自我上下文预览 ---')
console.log(buildSelfContext(engine.state, { reflections: [] }))

const path = await saveState(engine.state, root)
console.log('\nsaved  ->', path)
if (!live) console.log('(demo 模式：未写入 C:/ecos；加 --live 写入真实状态文件)')
