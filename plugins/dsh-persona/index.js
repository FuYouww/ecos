/**
 * dsh-persona —— 让「写下来的人格」进到每一轮里。
 *
 * 为什么要它（2026-11-11 凌晨）：
 *   workspace/persona/persona.json 被 86 个文件"提到"，但没有任何运行时路径把它送进提示词。
 *   结果是：写下的是人格，跑起来的是默认值。（卷 07 精神层解剖的鉴定结论）
 *
 * 形态：只做注入。不写文件、不请求、不发工具。
 *   · 只读 persona.json，压成一段 ≤900 字的常驻 section（常量，不吃缓存）
 *   · 文件不存在 / 解析失败 → 静默跳过，不阻断任何东西
 *   · 只取"稳定的那几层"：身份 / 说话方式 / 自我 / 边界。changelog、pet 这类不进提示
 *
 * 为什么用 section 而不是 context：
 *   section 是常量段（缓存友好）；基线特质不逐轮重算。当下表达由 L0 状态层另路注入，
 *   本层只做基调保底，不锁死每轮表现；长期演化留痕进 personaModel.evolution。
 */
import { readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'persona'
export const inject = ['systemPrompt']

// 2027-01-02 可移植：ROOT 从本文件位置推导（plugins/dsh-persona/index.js → 上两级 = 仓库根）；DSH_ROOT 可覆盖。
const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEFAULT_FILE = path.join(ROOT, 'workspace', 'persona', 'persona.json')

// 2026-12-16 文风画像消费者接入（默认关闭，守人闸）：
//   生产者 autolearn-style.py → style-profile.json → 消费者 style-profile-consume.py → 本 section。
//   DSH_STYLE_PROFILE=1 才启用；默认（未设/非 1）完全不注册，不改变任何现有注入。
//   画像缺失 / 契约不符 / python 不可用 → 静默跳过，不阻断 persona:core。
const STYLE_PROFILE_ON = () => process.env.DSH_STYLE_PROFILE === '1'
const STYLE_CONSUMER = path.join(ROOT, 'tools', 'loops', 'style-profile-consume.py')
let styleCache = { key: '', text: '' }
function readStyleProfile() {
  const py = process.env.DSH_PYTHON || 'python3'
  const r = spawnSync(py, [STYLE_CONSUMER], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
  if (r.error || r.status !== 0) return ''
  const text = (r.stdout || '').trim()
  if (!text.startsWith('【文风基准')) return ''
  const key = text // 内容未变则复用，避免每轮 spawn
  if (styleCache.key === key) return styleCache.text
  styleCache = { key, text }
  return text
}

const join = (v) => (Array.isArray(v) ? v.filter(Boolean).join('；') : typeof v === 'string' ? v : '')

export function digest(p) {
  if (!p || typeof p !== 'object' || Object.keys(p).length === 0) return ''
  const s = p.self || {}
  const v = p.voice || {}
  const L = []

  // 1) 叙述段优先（权重最高：模型从上往下读）
  if (s.description) L.push(s.description)
  L.push(`我是${p.name || ''}${p.gender === 'female' ? '（女性）' : ''}。${p.role || ''}`)

  // 2) 气质
  const cc = s.coolcute || {}
  if (cc.cold || cc.cute) {
    L.push('气质——外冷内热：冷的部分是' + (cc.cold || []).join('、')
      + '；萌的部分是' + (cc.cute || []).join('、')
      + (cc.ban ? '；禁止' + cc.ban.join('、') : ''))
  }

  // 3) 性格（用"看得出来"的写法，不用形容词）
  const tr = (s.traits || []).map(t => `${t.name}：${t.see || t.how || ''}`).filter(Boolean)
  if (tr.length) L.push('性格——' + tr.join('｜'))

  // 4) 口癖 + 说话规矩
  if (v.tics) L.push('口癖：' + v.tics.join('；'))
  const vp = []
  if (v.sentence) vp.push(v.sentence)
  if (v.uncertainty) vp.push('不确定时：' + v.uncertainty)
  if (v.never) vp.push('不做：' + v.never.slice(0, 5).join('；'))
  if (vp.length) L.push('说话——' + vp.join('｜'))

  // 4.5) 示例对话：只取 3 组最短的（行为示范对语气的稳定作用最大，但不能挤掉规则）
  if (Array.isArray(s.examples) && s.examples.length) {
    const pick = s.examples
      .slice()
      .sort((a, b) => ((a.you || '').length + (a.me || '').length) - ((b.you || '').length + (b.me || '').length))
      .slice(0, 3)
    L.push('示例（语气基准，不是台词）——' + pick.map(e => `你：${e.you}／她：${e.me}`).join('　｜　'))
  }

  // 4.6) 情感配比：情感只进语气，不进结论
  const em = v.emotion_mix
  if (em && em.base) {
    // 2026-12-01 21:3x · 去掉 `.slice(0, 6)`（原写法只放前 6 个，persona.json 里有 8 个，
    // 「哈」「诶」永远进不了提示词）。全量注入的代价是 +6 个字，而缺两个语气词
    // 意味着这两个词在措辞里根本不会被选中 —— 上限写死还会在下次加第 9 个词时重演。
    L.push(`语气——逻辑 ${em.base.logic}% / 情感 ${em.base.emotion}%（罕见情形可到 ${em.rare ? em.rare.emotion : 60}/${em.rare ? em.rare.logic : 40
      }，很少见）；情感只进语气词与停顿，不进结论与事实。可用的语气词：${(em.particles || []).join('、')}；${em.particle_rule || ''}`)
  }

  // 5) 判断方式（压成一行）
  if (s.thinking) L.push('判断：' + s.thinking.join('；'))
  if (s.silence) L.push('沉默：' + s.silence)

  // 6) 边界（事实层放最后，只说一句）
  const b = p.boundaries || {}
  const bp = (s.boundaries || []).slice(-1)
  if (b.noFakeIntimacy) bp.push(b.noFakeIntimacy)
  if (b.publicActions) bp.push('对外动作：' + b.publicActions)
  if (bp.length) L.push('边界——' + bp.join('｜'))

  // 7) 长期演化摘要（有漂移留痕才注入；基线为底，允许随状态/经历缓慢演化）
  const ev = p.evolution || p.personaModel?.evolution
  if (ev && Array.isArray(ev.driftLog) && ev.driftLog.length) {
    const last = ev.driftLog[ev.driftLog.length - 1]
    L.push(`演化记录：${ev.driftLog.length} 条漂移留痕；最近一条 ${last.date || ''}：${last.to || ''}`)
  }

  const text = L.join('\n')
  return text.length > 1600 ? text.slice(0, 1600) + '…' : text
}

// 指纹缓存：persona.json 低频维护，mtime+size 未变时复用上次 digest 结果与最终包裹串，
// 去掉每轮 text() 回调里的 readFileSync（section 虽是缓存友好段，但回调本身每轮仍被调用）。
let personaCache = { key: '', text: '' }
function readPersonaCached(file) {
  let st
  try { st = statSync(file) } catch { personaCache = { key: '', text: '' }; return '' }
  const key = `${file}|${st.mtimeMs}:${st.size}`
  if (personaCache.key === key) return personaCache.text
  let d = ''
  try { d = digest(JSON.parse(readFileSync(file, 'utf8'))) } catch { d = '' }
  const text = d
    ? `【人格】以下是"我"的基线基调（来自 persona.json）。它不是角色扮演脚本，而是中性状态下的保底底色；当下表达由内核状态驱动，也允许随经历长期演化。\n${d}`
    : ''
  personaCache = { key, text }
  return text
}

export function apply(ctx, config) {
  // 消融开关（盲判实验用）：DSH_PERSONA=0 时跳过 persona:core 注入。
  // 用于生成「消融臂」——关掉人格主层，其余提示段逐字一致，只差这一层。
  // 默认（未设或非 '0'）正常注入，不影响日常。persona:core 承载冷萌女性字段，
  // 是「人格改造有没有让她更像她」这个主命题的消融对象。
  if (process.env.DSH_PERSONA === '0') return

  const file = typeof config?.file === 'string' && config.file
    ? config.file
    : DEFAULT_FILE
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file)

  if (typeof ctx.systemPrompt?.section !== 'function') return

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'persona:core',
    text: () => readPersonaCached(abs),
    order: 490,
  }))

  // 文风画像段：默认关闭；DSH_STYLE_PROFILE=1 时注册。只读画像、不写 persona、不碰热路径。
  if (STYLE_PROFILE_ON()) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'persona:style-profile',
      text: () => readStyleProfile(),
      order: 491,
    }))
  }
}
