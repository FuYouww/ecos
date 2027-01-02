#!/usr/bin/env node
// onboard.mjs —— ECOS 开源版从 clone 到可用的一键初始化（向导式、可重复运行、不覆盖已有个人文件）
//
// 用法：
//   node scripts/onboard.mjs [--notes <你的Markdown/笔记目录>]... [--write-profile <宿主profile目录>] [--force]
//
// 做什么（全部路径相对本仓库根，不写死任何本机目录）：
//   1. 确认 Node >= 22.5 与关键组件存在；.env 缺失时从 .env.example 复制占位模板（不打印/不写入 key）；
//   2. 初始化 workspace/：种子知识 samples/corpus → workspace/knowledge/samples/；可选把 --notes 的笔记导入 memory；
//      种子人格 workspace/persona/persona.json（仅缺失时）；种子 today/boundary/feel 状态文件与示例技能；
//   3. 用 tools/ecos-lessons.mjs 初始化经验库 + 示例 lesson，并生成 ecos-advice.json（给 dsh-ecos-bridge 注入）；
//   4. 用 recall.mjs --build-index 建本地记忆索引快照（隔离到本仓库 workspace，不读用户主目录数据）；
//   5. 打印宿主 profile link 通用示例（可用 --write-profile <dir> 选择写入依赖 + 备份；不会自动重启宿主）；
//   6. 打印下一步：npm run demo → npm run selfcheck → 重启宿主/发问验证。
//
// 边界：本脚本不生成真实密钥、不改公共/私有仓库、不调用外部模型；LLM_API_KEY 仍是占位值也能完成本地记忆/唤醒池/经验注入自检。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
function parseArgs(argv) {
  const out = { notes: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--notes') { if (argv[i + 1]) { out.notes.push(argv[++i]) } }
    else if (a === '--write-profile') { out.writeProfile = argv[++i] }
    else if (a === '--root') { out.root = argv[++i] }
    else if (a === '--no-harness-config') out.noHarnessConfig = true
    else if (a === '--force') out.force = true
  }
  return out
}
const cli = parseArgs(args)
const ROOT = path.resolve(cli.root || path.join(HERE, '..'))
const STATE = path.join(ROOT, 'workspace', 'state')
const HOME_ISO = path.join(ROOT, 'workspace', 'home')
const toPosix = (p) => p.replace(/\\/g, '/')
const ensureDir = (d) => fs.mkdirSync(d, { recursive: true })
const copyIfMissing = (src, dst, force = false) => {
  if (!fs.existsSync(src)) return 'missing-src'
  if (fs.existsSync(dst) && !force) return 'kept'
  ensureDir(path.dirname(dst))
  fs.copyFileSync(src, dst)
  return 'written'
}
const rel = (p) => toPosix(path.relative(ROOT, p))

console.log(`[onboard] ECOS 开源版初始化 · root=${ROOT}`)
const major = Number(process.versions.node.split('.')[0])
const minor = Number(process.versions.node.split('.')[1])
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(`[onboard] FAIL Node ${process.version} 过旧：recall.mjs 需要 node:sqlite（Node >= 22.5）`)
  process.exit(1)
}
const required = [
  'plugins/self-state/homeostasis/recall.mjs',
  'plugins/dsh-circulation/wake-pool.mjs',
  'plugins/dsh-persona/index.js',
  'plugins/dsh-ecos-bridge/index.js',
  'tools/loops/evoke.mjs',
  'tools/loops/skill-recall.mjs',
  'scripts/reme-semantic.mjs',
  'tools/ecos-lessons.mjs',
]
const missing = required.filter((r) => !fs.existsSync(path.join(ROOT, r)))
if (missing.length) {
  console.error(`[onboard] FAIL 仓库缺少关键文件：${missing.join(', ')}`)
  process.exit(1)
}

// 1) .env 占位确认（只读键名，不打印值）
const envFile = path.join(ROOT, '.env')
const envEx = path.join(ROOT, '.env.example')
let envState = 'exists'
if (!fs.existsSync(envFile)) {
  if (fs.existsSync(envEx)) { fs.copyFileSync(envEx, envFile); envState = 'copied-from-example' }
  else { envState = 'missing-example' }
} else {
  const txt = fs.readFileSync(envFile, 'utf8')
  const keys = txt.split(/\r?\n/).filter((l) => /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=/.test(l)).map((l) => l.split('=')[0].trim())
  const need = ['LLM_BACKEND', 'LLM_MODEL_NAME', 'LLM_BASE_URL', 'LLM_API_KEY']
  const lack = need.filter((k) => !keys.includes(k))
  envState = lack.length ? `exists-missing-keys:${lack.join(',')}` : (/^LLM_API_KEY\s*=\s*(sk-your-key-here)?\s*$/m.test(txt) ? 'exists-placeholder-key' : 'exists-configured')
}
console.log(`[onboard] .env: ${envState}（不打印任何值；本地记忆/唤醒池/自检不需要真实 key）`)

// 2) workspace 种子
ensureDir(STATE)
ensureDir(path.join(ROOT, 'workspace', 'knowledge'))
ensureDir(path.join(ROOT, 'workspace', 'knowledge', 'samples'))
ensureDir(path.join(ROOT, 'workspace', 'persona'))
ensureDir(path.join(ROOT, 'workspace', 'skills', 'learned'))
ensureDir(path.join(ROOT, 'workspace', 'notes'))

const seedCorpus = path.join(ROOT, 'samples', 'corpus')
let seededCorpus = 0
if (fs.existsSync(seedCorpus)) {
  for (const name of fs.readdirSync(seedCorpus).filter((n) => n.toLowerCase().endsWith('.md'))) {
    const r = copyIfMissing(path.join(seedCorpus, name), path.join(ROOT, 'workspace', 'knowledge', 'samples', name), !!cli.force)
    if (r === 'written') seededCorpus++
  }
}
console.log(`[onboard] 种子知识：samples/corpus → workspace/knowledge/samples/（新增 ${seededCorpus} 篇）`)

// 2b) 导入用户笔记（Markdown/文本/jsonl 等）
const ALLOW = new Set(['.md', '.markdown', '.txt', '.jsonl', '.json', '.yaml', '.yml'])
let importedNotes = 0, skippedNotes = 0
function importNoteFile(srcFile, baseDir, targetRoot) {
  try {
    const st = fs.statSync(srcFile)
    if (!st.isFile() || st.size > 5_000_000) { skippedNotes++; return }
    const relPath = path.relative(baseDir, srcFile)
    const dst = path.join(targetRoot, relPath)
    if (fs.existsSync(dst) && !cli.force) { skippedNotes++; return }
    ensureDir(path.dirname(dst))
    fs.copyFileSync(srcFile, dst)
    importedNotes++
  } catch { skippedNotes++ }
}
function importDir(dir, baseDir, targetRoot) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of ents) {
    if (['node_modules', '.git', '.runtime', 'audit', 'backups', '.obsidian'].includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) importDir(p, baseDir, targetRoot)
    else if (e.isFile() && ALLOW.has(path.extname(e.name).toLowerCase())) importNoteFile(p, baseDir, targetRoot)
  }
}
const importRoot = path.join(ROOT, 'workspace', 'knowledge', 'imported')
for (const raw of cli.notes) {
  const src = path.resolve(raw)
  if (!fs.existsSync(src)) { console.warn(`[onboard] WARN --notes 不存在，跳过：${raw}`); continue }
  const st = fs.statSync(src)
  const baseName = path.basename(src).replace(/[^\w.-]+/g, '_') || 'notes'
  const target = path.join(importRoot, baseName)
  ensureDir(target)
  if (st.isDirectory()) importDir(src, src, target)
  else if (st.isFile() && ALLOW.has(path.extname(src).toLowerCase())) importNoteFile(src, path.dirname(src), target)
}
console.log(`[onboard] 用户笔记导入：${importedNotes} 个文件${skippedNotes ? `（跳过已存在/超限 ${skippedNotes} 个）` : ''}${cli.notes.length ? '' : '；未传 --notes（可选：node scripts/onboard.mjs --notes <你的笔记目录>）'}`)

// 2c) 人格 / 状态 / 示例技能（只补缺失，不覆盖已有）
const personaDst = path.join(ROOT, 'workspace', 'persona', 'persona.json')
const personaRes = copyIfMissing(path.join(ROOT, 'samples', 'persona', 'persona.example.json'), personaDst, !!cli.force)
const seeds = {
  [path.join(STATE, 'today.md')]: '# 状态条\n- 这是一个刚 onboard 的 ECOS 示例工作区。\n- 用你自己的记录替换 workspace/state/today.md。\n',
  [path.join(STATE, 'boundary.json')]: JSON.stringify({ rules: ['先核实事实与来源，再执行动作', '读不清/没权限的文件标 readonly', '对外发送、删除、发布前先确认', '不把未验证说成完成'] }, null, 2) + '\n',
  [path.join(STATE, 'feel.json')]: JSON.stringify({ mood: '平静', intensity: 2, shown_intensity: 1, inertia: ['平静', '专注', '平静'], debt: 0, express_budget: 2 }, null, 2) + '\n',
  [path.join(STATE, 'attention.json')]: JSON.stringify({ parked: null }, null, 2) + '\n',
}
let seedStateWritten = 0
for (const [file, content] of Object.entries(seeds)) {
  if (!fs.existsSync(file) || cli.force) { ensureDir(path.dirname(file)); fs.writeFileSync(file, content, 'utf8'); seedStateWritten++ }
}
const skillSrc = path.join(ROOT, 'samples', 'skills', 'aster-sample-check.md')
const skillDst = path.join(ROOT, 'workspace', 'skills', 'learned', 'aster-sample-check.md')
const skillRes = copyIfMissing(skillSrc, skillDst, !!cli.force)
console.log(`[onboard] 人格种子=${personaRes}（${rel(personaDst)}）；状态文件新增/覆盖=${seedStateWritten}；示例技能=${skillRes}`)

// 3) 经验库：示例 lessons + 同步 advice
const lessonsFile = path.join(STATE, 'lessons.jsonl')
const sampleLessons = path.join(ROOT, 'samples', 'lessons', 'lessons.example.jsonl')
if (!fs.existsSync(lessonsFile) || cli.force) {
  ensureDir(STATE)
  if (fs.existsSync(sampleLessons)) fs.copyFileSync(sampleLessons, lessonsFile)
  else fs.writeFileSync(lessonsFile, '', 'utf8')
}
const lessonsRun = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'ecos-lessons.mjs'), 'sync', '--state-dir', STATE], { cwd: ROOT, env: { ...process.env, DSH_ROOT: ROOT }, encoding: 'utf8' })
if (lessonsRun.status !== 0) {
  console.error(`[onboard] FAIL ecos-lessons sync exit=${lessonsRun.status}: ${(lessonsRun.stderr || lessonsRun.stdout || '').trim().slice(0, 400)}`)
  process.exit(1)
}
const advice = JSON.parse(fs.readFileSync(path.join(STATE, 'ecos-advice.json'), 'utf8'))
const adviceChars = String(advice.text || '').length
console.log(`[onboard] 经验库：lessons=${advice.count} 条 → ecos-advice.json（${adviceChars} 字，adviceId=${advice.adviceId}）`)

// 4) 建记忆索引快照（隔离环境，不读 ~/.dsh / 兄弟目录个人数据）
const isoEnv = {
  ...process.env,
  DSH_ROOT: ROOT,
  DSH_HOME: HOME_ISO,
  DSH_SOUL_DB: path.join(HOME_ISO, 'none.sqlite'),
  DSH_MEM_WS: path.join(ROOT, 'workspace', 'none-reme'),
  DSH_STATE_WS: STATE,
  DSH_SKILL_WS: path.join(ROOT, 'workspace', 'skills', 'learned'),
  DSH_KNOWLEDGE_WS: path.join(ROOT, 'workspace', 'knowledge'),
  DSH_DOCS_WS: path.join(ROOT, 'docs'),
  DSH_TOOLS_WS: path.join(ROOT, 'tools'),
  DSH_EVIDENCE_DB: path.join(ROOT, 'workspace', 'none-evidence.db'),
  DSH_KB_DIR: path.join(ROOT, 'workspace', 'none-kb'),
  DSH_INJECT_LEDGER: path.join(STATE, 'recall-injection.jsonl'),
  DSH_EVIDENCE_LEDGER: path.join(STATE, 'evidence-injection.jsonl'),
  DSH_USE_LEDGER: path.join(STATE, 'card-usage.jsonl'),
}
const build = spawnSync(process.execPath, [path.join(ROOT, 'plugins', 'self-state', 'homeostasis', 'recall.mjs'), '--build-index'], { cwd: ROOT, env: isoEnv, encoding: 'utf8' })
let chunks = null
if (build.status === 0) {
  try { chunks = JSON.parse(String(build.stdout || '').trim().split(/\r?\n/).pop()).chunks } catch { chunks = null }
}
if (build.status !== 0 || !chunks) {
  console.error(`[onboard] FAIL 建索引失败 exit=${build.status}: ${(build.stderr || build.stdout || '').trim().slice(0, 500)}`)
  process.exit(1)
}
console.log(`[onboard] 本地记忆索引已建：${chunks} 块（workspace/state/recall-index.snapshot；来源 docs + workspace/knowledge）`)

// 5) 宿主 profile link 通用示例（路径用当前 clone 的实际绝对路径，不写死任何本机）
const corePlugins = ['@dafeiyu/self-state', 'dsh-circulation', 'dsh-persona', 'dsh-ecos-bridge', 'dsh-longgoal', 'dsh-sixstep-gate', 'dsh-reflex']
const depMap = {}
const dirByPkg = { '@dafeiyu/self-state': 'self-state' }
for (const pkg of corePlugins) {
  const dir = dirByPkg[pkg] || pkg
  if (fs.existsSync(path.join(ROOT, 'plugins', dir, 'package.json'))) depMap[pkg] = `link:${toPosix(path.join(ROOT, 'plugins', dir))}`
}
const profileBundleNames = Object.keys(depMap)
const snippet = {
  dependencies: depMap,
  dsh: { profile: { bundles: profileBundleNames } },
}
ensureDir(path.join(ROOT, 'workspace', 'onboarding'))
const snippetFile = path.join(ROOT, 'workspace', 'onboarding', 'profile-links.example.json')
fs.writeFileSync(snippetFile, JSON.stringify(snippet, null, 2) + '\n', 'utf8')
console.log('[onboard] 宿主 profile link 通用示例（合并到 profile/package.json 的 dependencies 与 dsh.profile.bundles；或直接 --write-profile <profile目录> 自动写入；重启宿主后生效）：')
console.log(JSON.stringify(snippet, null, 2))

if (cli.writeProfile) {
  const prof = path.resolve(cli.writeProfile)
  const pkgFile = path.join(prof, 'package.json')
  if (!fs.existsSync(pkgFile)) {
    console.warn(`[onboard] WARN --write-profile 目标缺 package.json，跳过写入：${pkgFile}`)
  } else {
    const raw = fs.readFileSync(pkgFile, 'utf8')
    const pkg = JSON.parse(raw)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const backup = `${pkgFile}.bak-${stamp}`
    fs.copyFileSync(pkgFile, backup)
    pkg.dependencies = { ...(pkg.dependencies || {}), ...depMap }
    // DSH 新 profile 不会仅凭 dependencies 自动挂载插件：必须同时加入 dsh.profile.bundles（bundles 漏写是独立 profile 挂载失败的根因）。
    pkg.dsh = pkg.dsh || {}
    pkg.dsh.profile = pkg.dsh.profile || {}
    const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
    for (const pkgName of Object.keys(depMap)) {
      if (!bundles.includes(pkgName)) bundles.push(pkgName)
    }
    pkg.dsh.profile.bundles = bundles
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    console.log(`[onboard] 已写入 profile dependencies + dsh.profile.bundles（原文件备份：${backup}）`)
    const nm = path.join(prof, 'node_modules')
    ensureDir(nm)
    {
      let linked = 0
      for (const [pkgName, linkVal] of Object.entries(depMap)) {
        const target = linkVal.replace(/^link:/, '')
        const dst = path.join(nm, ...pkgName.split('/'))
        if (fs.existsSync(dst)) continue
        try {
          ensureDir(path.dirname(dst))
          fs.symlinkSync(target, dst, process.platform === 'win32' ? 'junction' : 'dir')
          linked++
        } catch (e) { console.warn(`[onboard] WARN 无法建 link ${pkgName}: ${e.message}`) }
      }
      console.log(`[onboard] profile node_modules 补建链接：${linked} 个（若宿主用 pnpm，仍建议在 profile 目录跑一次安装/按宿主文档刷新）`)
    }

    // 7) DSH 官方人格口子：在 profile 的 cordis.patch.yml 写入 system-prompt 的 includeHarnessIdentity:false
    //    （不修改宿主源码、不用破甲；只补这一条官方配置，不覆盖已有 system-prompt 自定义行）
    let harnessPatch = 'skipped(--no-harness-config)'
    if (!cli.noHarnessConfig) {
      const patchFile = path.join(prof, 'cordis.patch.yml')
      const block = [
        '- id: system-prompt',
        '  name: "@deepseek-ai/dsh-system-prompt"',
        '  config:',
        '    includeHarnessIdentity: false',
        '    personaPrefix: ""',
        '    personaSuffix: ""',
      ].join('\n') + '\n'
      let raw = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : ''
      if (/^\s*-\s*id:\s*system-prompt\b/m.test(raw) || /^\s*includeHarnessIdentity\s*:/m.test(raw)) {
        harnessPatch = 'existing-skip'
        console.log('[onboard] cordis.patch.yml 已有 system-prompt/includeHarnessIdentity 配置，保持不变（请确认 includeHarnessIdentity: false）')
      } else {
        if (fs.existsSync(patchFile)) {
          const pbackup = `${patchFile}.bak-${stamp}`
          fs.copyFileSync(patchFile, pbackup)
          harnessPatch = `written(backup=${pbackup})`
        } else {
          harnessPatch = 'created'
        }
        let next
        if (!raw.trim()) next = block
        else if (/^\s*\[\]\s*$/m.test(raw)) next = raw.replace(/^\s*\[\]\s*$/m, block.trimEnd())
        else next = raw.replace(/\s*$/, '\n') + '\n' + block
        fs.writeFileSync(patchFile, next, 'utf8')
        console.log(`[onboard] cordis.patch.yml: ${harnessPatch}（system-prompt includeHarnessIdentity:false；官方口子，不改宿主源码）`)
      }
    }
  }
}

// 6) 记录结果 + 下一步
const result = {
  at: new Date().toISOString(), root: ROOT, envState, seededCorpus, importedNotes,
  persona: personaRes, skill: skillRes, lessons: advice.count, adviceId: advice.adviceId,
  adviceChars, chunks, profileSnippet: rel(snippetFile),
}
fs.writeFileSync(path.join(STATE, 'onboard-result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8')
console.log('\n[onboard] 下一步：')
console.log('  1) npm run demo        # 合成样例端到端：记忆命中 + 唤醒池多轮升级 + 经验注入')
console.log('  2) npm run selfcheck   # 只读自检（触发条件：onboard 与 demo 均已跑过）')
console.log('  3) 把上面的 profile link 合并进你的宿主 profile（或确认 DSH_PROFILE_DIR），完全退出并重启宿主')
console.log('  4) 在宿主里发 1 次同类问题 → 再发第 2/3 次，查看 prompt【唤醒池】行与 workspace/state/wake-*.jsonl')
console.log('     示例问题：岚星观测站的气象样本多久同步一次？')
console.log('[onboard] 说明：LLM_API_KEY 仍是占位值时，本地记忆/唤醒池/经验注入/自检仍可跑；需要模型生成或判分时才填真实 key。')
process.exit(0)
