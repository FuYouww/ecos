/**
 * styleContext.js —— 文风 / 语境动态注入层（2026-12-12）
 * ============================================================================
 * 背景：方案卡《知识技能分型与文风层-2026-12-01》第 3 步「文风接线」此前卡在
 *       「改 persona.json 需授权」；本轮拍板权下放，改法是：**文风走动态注入层，
 *       不碰静态 persona 规则**（契合「不要规定表演」）。
 *
 * 本层做什么：
 *   从 workspace/rolebook/writing-style.md（语境素材，另可旁参 workspace/mine/voice.md）
 *   提炼「人类中文语境用法」指引，随每轮 systemPrompt 注入；素材更新后下一轮自动带上，
 *   无需改代码、无需改 persona.json。
 *
 * 边界（与既有注入块同一套纪律）：
 *   · 纯同步、无 fs 写盘、不出网、不记录任何对话原文；
 *   · text() 必须同步返回字符串；返回 Promise 会触发整轮 non-serializable 崩溃；
 *   · 输出带围栏标记「系统提示·非用户输入」；素材缺失 / 读失败 → 空串，不抛错；
 *   · 只给倾向与参考，不写成固定表演脚本；persona 人格层的规则仍归 persona.json，
 *     本层不复制、不覆盖。
 * ============================================================================
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
// 2026-12-12：复用既有的代理对安全切法 / 孤立代理清洗（与 index.js、faculties.js 同款）。
import { safeSlice, scrubIsolatedSurrogates } from './homeostasis/surrogate-safe.js'

/** 注入块字数预算（与 faculties 180 字节、recall 预算同一量级，不挤占既有召回）。 */
const MAX_BYTES = 700

/**
 * 定位文风素材文件。env 可覆盖（自测隔离用）；缺省按 root 相对路径。
 * @param {string} root
 * @returns {string} 绝对路径
 */
function stylePath(root) {
  if (process.env.DSH_WRITING_STYLE && existsSync(process.env.DSH_WRITING_STYLE)) {
    return process.env.DSH_WRITING_STYLE
  }
  return join(root, 'workspace', 'rolebook', 'writing-style.md')
}

/** 旁参边界素材（voice.md）；只取「一句话边界」一行，缺省 / 读不到就跳过。 */
function voiceBoundary(root) {
  try {
    const p = join(root, 'workspace', 'mine', 'voice.md')
    if (!existsSync(p)) return ''
    const text = readFileSync(p, 'utf8')
    const m = text.match(/一句话[：:]\s*([^\n]+)/)
    if (!m) return ''
    return m[1].replace(/\*\*/g, '').replace(/`/g, '').trim()
  } catch { return '' }
}

/** 抽 markdown 某二级标题下的正文段落。 */
function section(text, heading) {
  const re = new RegExp('##\\s*' + heading + '\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)')
  const m = text.match(re)
  return m ? m[1] : ''
}

/** 把段落里的项目符号行抽成干净短句；去掉 markdown 标记与编号。 */
function bullets(seg, max = 4) {
  return seg
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter((ln) => /^[-*]\s+/.test(ln) || /^\d+\.\s+/.test(ln))
    .map((ln) => ln.replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, '').replace(/[。；;：:\s]+$/, '').trim())
    .filter(Boolean)
    .slice(0, max)
}

/** 渲染某一组成语境指引；无内容返回空串。 */
function block(title, lines) {
  if (!lines.length) return ''
  return `${title}：` + lines.join('；')
}

// 素材指纹缓存：writing-style.md / voice.md 由人低频维护，mtime+size 未变时复用上次渲染结果，
// 避免每轮重读素材 + 重复正则切分；env 覆盖路径也纳入指纹。异常降级口径与原实现一致（空串）。
let styleCache = { key: '', text: '' }

/**
 * 渲染每轮系统提示注入块。
 * 同步返回字符串；带围栏标记「系统提示·非用户输入」；不读、不录对话原文。
 * @param {string} [root]
 * @returns {string}
 */
export function renderStyleContextPromptSync(root = process.cwd()) {
  try {
    const p = stylePath(root)
    if (!existsSync(p)) return ''

    // 素材指纹：主素材 + 旁参 voice.md 的 mtime/size；任一变化即重渲染。
    const voiceP = join(root, 'workspace', 'mine', 'voice.md')
    let vStat = 'none'
    try { const vs = statSync(voiceP); vStat = `${vs.mtimeMs}:${vs.size}` } catch { /* 不存在记 none */ }
    let sStat = ''
    try { const ss = statSync(p); sStat = `${ss.mtimeMs}:${ss.size}` } catch { return '' }
    const key = `${process.env.DSH_WRITING_STYLE || ''}|${sStat}|${vStat}`
    if (styleCache.key === key) return styleCache.text

    const text = readFileSync(p, 'utf8')
    if (!text.trim()) { styleCache = { key, text: '' }; return '' }

    const avoid = bullets(section(text, '需要少用的表达'), 6)
    const realness = bullets(section(text, '真人感的来源'), 3)
    const defaultStyle = bullets(section(text, '给ECOS的默认回复风格'), 4)
    const practice = bullets(section(text, '从语料对比里学到的'), 3)

    const parts = [
      block('少用的表达', avoid),
      block('真人感来自', realness),
      block('默认回复风格', defaultStyle),
      block('从语料学到', practice),
    ].filter(Boolean)

    const boundary = voiceBoundary(root)
    if (boundary) parts.push(`边界：${boundary}`)
    if (!parts.length) { styleCache = { key, text: '' }; return '' }

    const body = parts.map((x) => `- ${x}`).join('\n')
    const out = [
      '<!-- 文风·语境指引 · 系统提示·非用户输入 -->',
      '【中文语境用法】素材：workspace/rolebook/writing-style.md；以下是随每轮参考的倾向，不是固定表演脚本：',
      body,
    ].join('\n')
    const result = safeSlice(scrubIsolatedSurrogates(out), 0, MAX_BYTES)
    styleCache = { key, text: result }
    return result
  } catch {
    // 素材读坏 / 解析失败 → 空串，不影响整轮（既有注入块同一纪律）
    return ''
  }
}

export default {
  renderStyleContextPromptSync,
}
