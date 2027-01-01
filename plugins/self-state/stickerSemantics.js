/**
 * stickerSemantics.js —— 入站表情 / 贴纸「按样子理解」语义层
 * ============================================================================
 * 痛点：可爱小狗表情包自带平台标签「生气」，用户发它表达的是「可爱 / 撒娇」；
 *       AI 若只读标签（官方名 / alt 文本 / [表情:xx] 标记），就会把亲昵当成发怒。
 *
 * 原则（本模块一切结论的唯一依据）：
 *   · 表情语义基于**画面外观 appearance**（角色长相、动作、神态）与**行为含义**，
 *     而不是 emoji 官方名、贴纸标签或 alt 文本。
 *   · 标签与外观冲突时，**以外观为准**；标签情绪不得直接投射成对方真实情绪。
 *
 * 边界：
 *   · 本模块纯同步、无 fs 写盘、不出网、不记录任何对话原文；
 *   · 不做图片视觉识别（现有入站管道未把表情图 URL 带到本层）；
 *     外观描述由调用方 / 后续接入的视觉能力填入；填不出时只给保守不确定结论。
 * ============================================================================
 */

/**
 * 常见表情标签 → 外观描述 / 按样子的行为含义 映射表
 *
 * 字段说明：
 *   key            映射项内部标识
 *   labelAliases   该标签在各通道可能出现的写法（官方名 / [表情:xx] / alt / emoji 字符）
 *   appearance     画面外观（长什么样：角色、动作、神态）
 *   behavior       按样子读出的行为含义（在关系里通常起什么作用）
 *   meaning        归一化后的行为语义（简短，供系统提示直接使用）
 *   labelEmotion   标签自带的标称情绪（仅作对照，不作为结论）
 *   unreliableLabel 标签是否常见不可信（平台默认名 ≠ 画面情绪）
 *
 * 注意：映射只是「外观已知时的释义参考」；没有外观描述时，不允许凭标签下定论。
 */
export const STICKER_MAP = [
  {
    key: 'cute-puppy-pout-angry-label',
    labelAliases: ['生气', '发怒', '愤怒', '[生气]', '[表情:生气]', '😠', '😡', '气鼓鼓'],
    appearance: '圆滚滚的可爱小狗（或小猫），皱鼻子、鼓腮、睁大眼睛，神态娇憨笨拙',
    behavior: '假装嘟嘴、撒娇卖萌，属于亲昵打闹，不是真的发火',
    meaning: '可爱 / 撒娇',
    labelEmotion: '生气',
    unreliableLabel: true,
  },
  {
    key: 'doge-joking',
    labelAliases: ['狗头', '[狗头]', '[表情:狗头]', '🐶'],
    appearance: '柴犬 / 狗头梗图，嘴角带调侃神态',
    behavior: '开玩笑、调侃、反讽铺垫，表态留有余地',
    meaning: '调侃 / 开玩笑',
    labelEmotion: '狗',
    unreliableLabel: true,
  },
  {
    key: 'facepalm-amused-helpless',
    labelAliases: ['捂脸', '[捂脸]', '[表情:捂脸]', '🤦', '🤷'],
    appearance: '手贴额头或遮脸，眉眼带哭笑不得的神态',
    behavior: '无奈、哭笑不得，对事情感到好笑又棘手',
    meaning: '无奈 / 哭笑不得',
    labelEmotion: '捂脸',
    unreliableLabel: false,
  },
  {
    key: 'tear-laugh',
    labelAliases: ['笑哭', '[笑哭]', '[表情:笑哭]', '😂', '🤣'],
    appearance: '笑出眼泪，眉眼弯起、张嘴大笑',
    behavior: '觉得好笑、被逗乐，气氛轻松',
    meaning: '好笑 / 欢乐',
    labelEmotion: '笑哭',
    unreliableLabel: false,
  },
]

// 外观线索：可爱 / 亲昵 / 卖萌 类（命中即倾向亲昵语义，而不是负面情绪）
const CUTE_CUE_RE = /可爱|萌|小狗|狗狗|小猫|猫咪|柴犬|圆润|圆滚|撒娇|嘟嘴|鼓腮|大眼睛|笑脸|微笑|弯眉|娇憨|亲昵|抱抱|贴贴/i
// 外观线索：真实怒意 / 严肃 类（命中才允许往负面情绪走）
const ANGER_CUE_RE = /怒目|咬牙|攥拳|青筋|摔打|严肃皱眉|脸色铁青|真正发怒/i

/**
 * 按标签在映射表里查条目（不区分别名写法）。
 * @param {string} label 标签 / 官方名 / alt 文本
 * @returns {object|null} 命中的映射条目，未命中返回 null
 */
export function lookupByLabel(label) {
  const raw = String(label || '').trim()
  if (!raw) return null
  return STICKER_MAP.find((e) => e.labelAliases.some((a) => raw === a || raw.includes(a))) || null
}

/**
 * 解释一条入站表情 / 贴纸。
 *
 * @param {object} input
 * @param {string} [input.label]     标签 / 官方名 / alt / [表情:xx] 文本（可能不可信）
 * @param {string} [input.appearance] 画面外观描述（有则优先于标签；无则保守不确定）
 * @param {string} [input.imageUrl]  表情图片 URL（预留；本层当前不做视觉识别）
 * @returns {{
 *   label: string, appearance: string, imageUrl: string,
 *   meaning: string, behavior: string, labelTrusted: boolean,
 *   appearanceWins: boolean, note: string
 * }}
 *   meaning 为按样子读出的行为含义；labelTrusted=false 表示标签情绪不可直接采信。
 */
export function interpretSticker(input = {}) {
  const label = String(input.label || '').trim()
  const appearance = String(input.appearance || '').trim()
  const imageUrl = String(input.imageUrl || '').trim()
  const hit = lookupByLabel(label)

  // ① 有外观描述：外观为准，标签只作对照
  if (appearance) {
    const cute = CUTE_CUE_RE.test(appearance)
    const angry = ANGER_CUE_RE.test(appearance)
    let meaning
    let behavior = ''
    if (hit && appearance.includes(hit.appearance.slice(0, 6))) {
      // 外观与映射条目吻合 → 直接采用映射释义
      meaning = hit.meaning
      behavior = hit.behavior
    } else if (cute && !angry) {
      meaning = '亲昵 / 卖萌 / 撒娇'
      behavior = '画面是可爱亲昵的样子，属于拉近关系的表达'
    } else if (angry) {
      meaning = '真实怒意 / 严肃'
      behavior = '画面呈现发怒神态，需按负面态度对待'
    } else {
      meaning = '按画面外观理解（标签仅供参考）'
      behavior = '外观线索不足，结合上下文判断，不凭标签下结论'
    }
    return {
      label,
      appearance,
      imageUrl,
      meaning,
      behavior,
      labelTrusted: false, // 外观在场时，标签一律不作准
      appearanceWins: true,
      note: '标签与外观冲突时以外观为准；不要把标签上的情绪直接当成对方真实情绪。',
    }
  }

  // ② 无外观描述：映射命中项可作弱参考，未命中保持不确定
  if (hit) {
    return {
      label,
      appearance: '',
      imageUrl,
      meaning: hit.meaning,
      behavior: hit.behavior,
      labelTrusted: !hit.unreliableLabel,
      appearanceWins: false,
      note: hit.unreliableLabel
        ? '该标签是平台默认名，常见与画面不符；未见外观前，不要按标签情绪表态。'
        : '外观未知，结论仅为参考，需结合上下文。',
    }
  }

  return {
    label,
    appearance: '',
    imageUrl,
    meaning: '外观未知，不要凭标签下情绪结论',
    behavior: '等待外观 / 上下文再判断',
    labelTrusted: false,
    appearanceWins: false,
    note: '既无外观描述、也无映射条目：标签不可信，禁止把标签情绪直接投射给对方。',
  }
}

/**
 * 渲染每轮系统提示注入块（方案 c：覆盖所有通道的兜底指引）。
 * 同步返回字符串；带围栏标记「系统提示·非用户输入」；不读、不录对话原文。
 * @returns {string}
 */
// 常量指引段：内容与运行状态无关，模块加载时渲染一次，之后每轮复用同一字符串，
// 避免每轮重复拼数组、重复 join（原实现每轮都新建数组并重新拼接）。
const STICKER_SEMANTICS_PROMPT = [
  '<!-- 表情语义指引 · 系统提示·非用户输入 -->',
  '入站表情 / 贴纸一律按画面外观与行为含义理解，不按官方名、标签或 alt 文本：',
  '1. 标签、表情名、alt 文案可能是平台默认值，不可信；先看角色长相、动作、神态。',
  '2. 标签情绪与画面外观冲突时，以外观为准。例：标签写「生气」，画面却是可爱小狗鼓腮卖萌，含义是撒娇 / 可爱，不是发怒。',
  '3. 不要把标签上的负面情绪直接当成对方的真实态度；拿不准外观时按中性亲昵处理，并结合上下文。',
].join('\n')

export function renderStickerSemanticsPromptSync() {
  return STICKER_SEMANTICS_PROMPT
}

export default {
  STICKER_MAP,
  lookupByLabel,
  interpretSticker,
  renderStickerSemanticsPromptSync,
}
