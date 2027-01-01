import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

// 只读聚合：把「同一个我」分散在各子系统里的状态收成一份
// 借鉴：Home Assistant 的 entity/state/attribute 模型、Generative Agents 的 memory stream + reflection、
// k8s 的 liveness 语义、OpenTelemetry 的 attributions 命名。全部只读，不写盘，不含凭据。

const DEFAULT_FACT_CARD = 'C:/ecos-data/reme-workspace\\digest\\personal\\dafeiyu-profile.md'
const FACT_CARD = process.env.DSH_FACT_CARD ?? DEFAULT_FACT_CARD

function readText(file) {
  try {
    const t = readFileSync(file, 'utf8')
    return t.charCodeAt(0) === 0xfeff ? t.slice(1) : t
  } catch { return '' }
}
function readJson(file, fallback = null) {
  const t = readText(file)
  if (!t) return fallback
  try { return JSON.parse(t) } catch { return fallback }
}
function readJsonl(file, limit = 0) {
  const t = readText(file)
  if (!t) return []
  const rows = []
  for (const line of t.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try { rows.push(JSON.parse(s)) } catch { /* 跳过坏行，不中断整体 */ }
  }
  return limit > 0 ? rows.slice(-limit) : rows
}
function statSafe(file) {
  try { return statSync(file) } catch { return null }
}
function sha256(buf) { return createHash('sha256').update(buf).digest('hex') }
function sha256File(file) {
  try { return sha256(readFileSync(file)) } catch { return '' }
}
function latestBaseline(root) {
  const dir = join(root, 'reports', 'ops')
  if (!existsSync(dir)) return null
  const candidates = readdirSync(dir)
    .filter((n) => n.startsWith('capability-baseline-'))
    .sort()
    .reverse()
  for (const name of candidates) {
    const p = join(dir, name, 'baseline.json')
    const j = readJson(p)
    if (j) return { path: join(dir, name, 'baseline.json').replace(root, '').replace(/^[\\/]/, ''), data: j }
  }
  return null
}

function check(label, ok, detail = '') { return { label, ok: Boolean(ok), detail: String(detail).slice(0, 200) } }

function layer(id, name, checks, note = '') {
  const total = checks.length || 1
  const passed = checks.filter((c) => c.ok).length
  const score = Math.round((passed / total) * 100)
  const status = passed === total ? 'ok' : passed === 0 ? 'fail' : 'warn'
  return { id, name, status, score, passed, total, checks, note }
}

function buildRuleLayer(root) {
  const agents = join(root, 'AGENTS.md')
  const wa = join(root, 'workspace', 'AGENTS.md')
  const expected = readText(join(root, 'reports', 'agents.sha256')).trim().toLowerCase()
  const actual = sha256File(agents)
  const s1 = statSafe(agents); const s2 = statSafe(wa)
  const sameInode = s1 && s2 && s1.ino === s2.ino
  // 2026-11-09 改判据：原判据要求「根与 workspace 同一 inode（硬链接）」，
  // 但 workspace/AGENTS.md 第一行明写「本文件不写规则；规则正文唯一出处是根文件」——
  // 它是**指针 + 5 条硬约束兜底**（1030 B），根文件是正文（9603 B）。两者本就该是不同文件。
  // 硬链接会让「兜底副本」失去意义，也和 AGENTS.md L38「两份独立文件」的记录冲突。
  // 新判据：校验指针里的「规则版本: XXXX」= 根文件 md5 前 8 位（指针文件自己写明了这条校验方法）。
  const waText = readText(wa)
  const mv = waText.match(/规则版本[:：]\s*([0-9A-Fa-f]{8})/)
  const rootMd5 = createHash('md5').update(readFileSync(agents)).digest('hex').toUpperCase()
  const pointerOk = Boolean(mv && mv[1].toUpperCase() === rootMd5.slice(0, 8))
  const checks = [
    check('AGENTS.md 存在', existsSync(agents)),
    check('sha256 与 reports/agents.sha256 一致', actual && expected ? actual === expected : false, actual.slice(0, 16)),
    check('workspace/AGENTS.md 指针版本 = 根 md5 前 8 位', pointerOk,
      mv ? `${mv[1].toUpperCase()} vs ${rootMd5.slice(0, 8)}` : '指针里没有版本行'),
  ]
  const rc = join(root, 'workspace', 'rolebook')
  for (const f of ['role-card.md', 'companion-policy.md', 'writing-style.md', 'memory-policy.yml']) {
    checks.push(check(`rolebook/${f}`, existsSync(join(rc, f))))
  }
  return layer('rule', '规则与身份', checks, 'AGENTS.md 是唯一正式规则；硬链接保证根与 workspace 两份不会分叉。')
}

function buildPersonaLayer(root) {
  const src = join(root, 'workspace', 'persona', 'persona.json')
  const pet = join(root, 'pet', 'config', 'persona.json')
  const manifest = readJson(join(root, 'reports', 'ops', 'persona-sync.json'), {})
  const p = readJson(src, null) || {}
  const srcHash = sha256File(src)
  const norm = (f) => readText(f).trim()
  const derivedSame = existsSync(src) && existsSync(pet) ? norm(src) === norm(pet) : false
  const checks = [
    check('persona.json 存在', existsSync(src)),
    check('来源 sha256 与同步清单一致', manifest.sha256 ? manifest.sha256 === srcHash : false, srcHash.slice(0, 16)),
    check('派生 pet/config 规范化后一致', derivedSame),
    check('必需字段齐全', ['name', 'role', 'purpose', 'voice', 'boundaries', 'proactive', 'pet'].every((k) => p[k] !== undefined)),
    check('时间感三条纪律在位', Boolean(p.self?.timeSense?.checks?.length >= 3), p.self?.timeSense?.checks?.length ?? 0),
  ]
  return layer('persona', '人格参数', checks, `v${p.version ?? '?'} · status=${p.status ?? '?'} · updated=${p.updated ?? '?'}`)
}

function buildMemoryLayer(root) {
  const checks = [
    check('ReMe 唯一事实卡存在', existsSync(FACT_CARD), FACT_CARD.replace(/^E:\\/, 'E:\\')),
    check('记忆结构说明存在', existsSync(join(root, 'reports', 'memory-structure.md'))),
  ]
  const reports = listReports(root)
  checks.push(check('报告索引存在', existsSync(join(root, 'reports', 'README.md'))))
  checks.push(check('报告数量 ≥ 30', reports.length >= 30, `${reports.length} 份`))
  return layer('memory', '记忆与档案', checks, '单一事实卡为权威；reports/ 是外部化的经验。')
}

function buildMetaLayer(root) {
  const conf = readJsonl(join(root, 'workspace', 'curiosity', 'confusion-log.jsonl'))
  const cal = readJsonl(join(root, 'reports', 'ops', 'calibration.jsonl'))
  const resolved = cal.filter((r) => r.outcome === 0 || r.outcome === 1)
  let brier = null
  if (resolved.length) {
    brier = resolved.reduce((a, r) => a + (r.confidence - r.outcome) ** 2, 0) / resolved.length
  }
  const open = conf.filter((r) => r.status === 'open').length
  const checks = [
    check('缺口账本可用', conf.length > 0, `${conf.length} 条，open ${open}`),
    check('校准样本 ≥ 5', resolved.length >= 5, `${resolved.length} 条`),
    check('Brier < 0.25（校准尚可）', brier !== null && brier < 0.25, brier === null ? '无样本' : brier.toFixed(4)),
    check('无高置信错误（≥0.9 且错）', resolved.filter((r) => r.confidence >= 0.9 && r.outcome === 0).length === 0),
  ]
  return layer('meta', '元认知', checks, `缺口 ${conf.length} 条 · 校准 ${resolved.length} 条 · Brier ${brier === null ? 'n/a' : brier.toFixed(4)}`)
}

function buildProactiveLayer(root) {
  const policy = readJson(join(root, 'workspace', 'curiosity', 'policy.json'), {}) || {}
  const log = readJsonl(join(root, 'reports', 'ops', 'proactivity-log.jsonl'))
  const speak = log.filter((r) => r.decision === 'speak').length
  const checks = [
    check('策略文件存在', Boolean(policy.tau !== undefined), `τ=${policy.tau ?? '?'}`),
    check('影子日志有记录', log.length > 0, `${log.length} 条`),
    check('模式为影子（不发声）', policy.status === 'shadow', String(policy.status)),
    check('探索配额保持关闭（无数据期）', policy.off_topic_quota ? policy.off_topic_quota.enabled === false : true),
  ]
  return layer('proactive', '主动性（影子）', checks, `${log.length} 条候选 · 若允许会说 ${speak} 条`)
}

function buildEngineeringLayer(root) {
  const base = latestBaseline(root)
  const handoff = readText(join(root, 'workspace', 'handoff.md'))
  const markers = ['- 当前目标：', '- 已完成：', '- 下一步：', '- 阻塞：', '- 最近更新时间：']
  const st = base?.data?.suites || {}
  const checks = [
    check('能力基线存在', Boolean(base), base ? base.path : '缺'),
    check('结构校验满分', st.structure_checks ? st.structure_checks.failed === 0 : false,
      st.structure_checks ? `${st.structure_checks.passed}/${st.structure_checks.total}` : 'n/a'),
    check('离线参考测试通过', st.offline_reference ? st.offline_reference.ok === true : false,
      st.offline_reference ? `${st.offline_reference.ran} 项` : 'n/a'),
    check('handoff 五个标记齐全', markers.every((m) => handoff.includes(m))),
  ]
  const hm = statSafe(join(root, 'workspace', 'handoff.md'))
  return layer('engineering', '工程基线', checks,
    handoff ? `handoff 更新于 ${hm ? new Date(hm.mtime).toLocaleString() : '?'}` : '缺 handoff')
}

function buildRuntimeLayer(root, currentOrigin) {
  const profile = discoverProfile()
  // 2026-11-05 00:20 · **从"报数量"改成"报名单"。**
  //
  // 起因（今晚最有价值的一条）：
  //   `ai-bridge` 昨天就装在 desktop profile，我在 web 端一整天手搓等价物
  //   （`desktop-ai-bridge.ps1` 加 Edit 控件），因为**没有任何地方告诉我"我有什么"**。
  //   这层原来只输出「22 个 bundle」——**一个数字不构成记忆。**
  //
  // 判据（两输入两结论）：把某个 bundle 从 package.json 里删掉，这行里就该没有它。
  const names = (profile.bundles || []).map((b) => String(b).replace(/^@deepseek-ai\//, '').replace(/^@dafeiyu\//, '★'))
  const checks = [
    check('当前 Harness 入口可用', Boolean(currentOrigin), currentOrigin || '未知'),
    check('profile 已识别', Boolean(profile.name), profile.name || '未知'),
    check('插件清单可读', profile.bundles.length > 0, `${profile.bundles.length} 个 bundle`),
  ]
  return layer('runtime', '运行时', checks,
    `profile ${profile.name} · ${profile.bundles.length} bundle\n    ${names.join(' · ')}`)
}

// 第八层：单一状态文件（workspace/self-state.json）与实况是否一致
// 完整漂移检查由 scripts/self-state.mjs check 负责；这里只抽查几项关键声明，避免插件与脚本重复实现。
function buildStateFileLayer(root, live) {
  const file = join(root, 'workspace', 'self-state.json')
  const declared = readJson(file, null)
  const st = statSafe(file)
  const ageDays = st ? Math.round((Date.now() - st.mtimeMs) / 86400000) : null
  const dAgents = declared?.identity?.agents?.sha256 || ''
  const dPersona = declared?.persona?.source_sha256 || ''
  const dReports = declared?.memory?.reports?.count ?? null
  const dBundles = declared?.runtime?.profile?.bundles ?? null
  const checks = [
    check('workspace/self-state.json 存在', Boolean(declared)),
    check('schema 版本为 1', declared?.spec?.version === 1, declared?.spec?.version ?? 'n/a'),
    check('30 天内更新过', ageDays !== null && ageDays <= 30, ageDays === null ? '缺文件' : `${ageDays} 天`),
    check('声明的 AGENTS.md 哈希与实况一致', Boolean(dAgents) && dAgents === live.agentsSha, dAgents.slice(0, 16)),
    check('声明的人格来源哈希与实况一致', Boolean(dPersona) && dPersona === live.personaSha, dPersona.slice(0, 16)),
    check('声明的报告数与实况相差 ≤10', dReports === null ? false : Math.abs(dReports - live.reportCount) <= 10, `${dReports} → ${live.reportCount}`),
    check('声明的 bundle 数与实况一致', dBundles === null ? false : dBundles === live.bundleCount, `${dBundles} → ${live.bundleCount}`),
  ]
  return layer('statefile', '状态文件', checks,
    declared ? `更新于 ${st ? new Date(st.mtime).toLocaleString() : '?'} · changelog ${(declared.changelog || []).length} 条` : '缺 workspace/self-state.json')
}

function discoverProfile() {
  const home = process.env.DSH_HOME || join(process.env.USERPROFILE || '', '.dsh')
  const argv = process.argv.join(' ')
  const fromArgv = /--profile\s+([^\s]+)/.exec(argv)?.[1]
  const fromPath = /[\\/]profiles[\\/]([^\\/\s]+)/.exec(argv)?.[1]
  let name = fromArgv || fromPath || process.env.DSH_PROFILE || ''

  // 2026-11-04 23:20 · **兜底：环境变量和 argv 都拿不到时，自己扫 profile 目录。**
  //
  // 起因：`运行时` 那层一直只有 33 分，`profile 已识别 :: 未知`、`0 个 bundle`。
  // 而同一段逻辑我在 pwsh 里手动跑是好的（name=web / bundles=22）——
  // **说明插件被加载的那个进程里，`process.env.DSH_PROFILE` 和 `process.argv` 都缺 profile。**
  //
  // 判据：哪个 profile 的 package.json 里含 `@dafeiyu/self-state`，那就是我。
  // 这比靠环境变量可靠——环境是宿主给的，bundles 是我自己写进 profile 的。
  if (!name) {
    try {
      const pd = join(home, 'profiles')
      const cands = readdirSync(pd, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
      // 优先找明确包含本插件的
      const mine = cands.find((n) => {
        const pk = readJson(join(pd, n, 'package.json'), null)
        const b = pk?.dsh?.profile?.bundles || []
        return b.some((x) => String(x).includes('self-state'))
      })
      name = mine || cands[0] || ''
    } catch { /* 扫不到就保持空 */ }
  }

  const dir = name ? join(home, 'profiles', name) : ''
  const pkg = dir ? readJson(join(dir, 'package.json'), null) : null
  return { name, dir, bundles: pkg?.dsh?.profile?.bundles || [], deps: Object.keys(pkg?.dependencies || {}) }
}

function listReports(root) {
  const dir = join(root, 'reports')
  const out = []
  const walk = (d) => {
    if (!existsSync(d)) return
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const full = join(d, e.name)
      if (e.isDirectory()) walk(full)
      else if (/\.(md|json|jsonl)$/i.test(e.name)) {
        const st = statSafe(full)
        if (st) out.push({ path: full.replace(root, '').replace(/^[\\/]/, ''), mtime: st.mtime.toISOString(), bytes: st.size })
      }
    }
  }
  walk(dir)
  return out.sort((a, b) => b.mtime.localeCompare(a.mtime))
}

export function buildSnapshot(root, currentOrigin = '') {
  const reports = listReports(root)
  const live = {
    agentsSha: sha256File(join(root, 'AGENTS.md')),
    personaSha: sha256File(join(root, 'workspace', 'persona', 'persona.json')),
    reportCount: reports.length,
    bundleCount: discoverProfile().bundles.length,
  }
  const layers = [
    buildRuleLayer(root),
    buildPersonaLayer(root),
    buildMemoryLayer(root),
    buildMetaLayer(root),
    buildProactiveLayer(root),
    buildEngineeringLayer(root),
    buildRuntimeLayer(root, currentOrigin),
    buildStateFileLayer(root, live),
  ]
  const spanDays = reports.length
    ? Math.max(1, Math.round((Date.parse(reports[0].mtime) - Date.parse(reports[reports.length - 1].mtime)) / 86400000))
    : 0
  const overall = Math.round(layers.reduce((a, l) => a + l.score, 0) / layers.length)
  const grade = overall >= 95 ? 'A' : overall >= 85 ? 'B' : overall >= 70 ? 'C' : 'D'
  const conf = readJsonl(join(root, 'workspace', 'curiosity', 'confusion-log.jsonl'))
  const cal = readJsonl(join(root, 'reports', 'ops', 'calibration.jsonl'))
  const proact = readJsonl(join(root, 'reports', 'ops', 'proactivity-log.jsonl'))

  return {
    generatedAt: new Date().toISOString(),
    root,
    overall,
    grade,
    layers,
    autobiography: {
      reports: reports.length,
      spanDays,
      latest: reports.slice(0, 10).map((r) => ({ path: r.path, mtime: r.mtime })),
      note: '时间线是「自传」的下限：只有文件与时间，没有第一人称叙述。',
    },
    counters: {
      confusions: conf.length,
      confusionsOpen: conf.filter((r) => r.status === 'open').length,
      calibrations: cal.filter((r) => r.outcome === 0 || r.outcome === 1).length,
      proactivity: proact.length,
      proactivitySpeak: proact.filter((r) => r.decision === 'speak').length,
    },
    // 天花板：这些不在代码射程内。任何分数都不代表它们——写死，防止仪表盘自我膨胀。
    limits: [
      { item: '主观体验（Nagel / Chalmers）', why: '能生成"关于体验的报告"，但体验本身不可验证' },
      { item: '道德人格与责任（康德）', why: '没有法律与道德地位；只能做到可问责（日志、回滚、审批）' },
      { item: '有限性 / 向死存在（海德格尔）', why: '会话重置不是死亡，没有对终结的领会' },
      { item: '前反思的身体图式（梅洛-庞蒂）', why: '没有本体感觉与发育史，S 型具身只能做到动作-后果回路' },
      // 2026-11-03 修：原句「不参与进化」与事实相反（我在改自己的代码与规则）。
      // 代谢方式不同是事实，不该升级成身份层的全称否定。
      { item: '生命（代谢 / 自我维持）', why: '代谢方式与人类不同：靠宿主运行与用户付费维持，不自持、不复制；演化发生在「改自己的代码与规则」这一层' },
    ],
    scoreNote: 'overall 是**工程健康度**（硬证据通过率），不是"像人的程度"。见 docs/human-definition-matrix.md。',
    note: '只读聚合：规则、人格、记忆、元认知、主动性、工程基线、运行时各取硬证据；不含凭据、不出网。'
  }
}

// 本地自测：node snapshot.js C:/ecos
if (process.argv[1] && process.argv[1].endsWith('snapshot.js')) {
  const root = process.argv[2] || process.cwd()
  const snap = buildSnapshot(root, 'cli')
  console.log(JSON.stringify(snap, null, 2))
}
