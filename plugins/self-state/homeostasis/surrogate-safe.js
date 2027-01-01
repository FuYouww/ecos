// self-state/homeostasis/surrogate-safe.js —— UTF-16 代理对安全的切片工具
//
// 起因（2026-12-09 生产故障）：DSH 调模型时服务端报
//   Failed to parse the request body as JSON: messages[380].content[1].text:
//   lone leading surrogate in hex escape
// 取证：会话里出现孤立低位代理 U+DEC0 —— 正是 🫀(U+1FAC0 = D83E + DEC0) 的低位码元。
// 根因：String.prototype.slice / substring / substr 按 **UTF-16 码元**切，不是按 Unicode 码点切。
//   只要切点落在代理对中间（高位 D800–DBFF 与低位 DC00–DFFF 之间），切出来的那一半就成了
//   孤立代理；JSON 序列化时变成 \udec0，服务端拒绝整条请求。
//
// 修法（通解，不是「过滤掉 U+DEC0」那种单点补丁）：
//   切之前看边界有没有落在代理对中间，落在就退到配对的那一侧之外。
//     · start 落在低位代理上（它的高位在 start-1，被切出去了）→ start+1，把这半截丢掉；
//     · end   落在高位代理上（它的低位在 end，被切出去了）   → end-1，截到它之前。
//   两个方向都是**缩短**，所以 safeSlice 的结果长度永远 ≤ 请求长度，不会突破字节预算。
//
// 硬约束（V1 文本基线依赖）：
//   ① 对纯 BMP 输入（无代理对），输出与 slice/substring **逐字相同** —— 边界检查在
//      非代理码元上什么都不做；
//   ② 绝不 Array.from(str) 转码点数组再切再 join —— 那会改内存/性能特征（recall 每轮
//      33109 块都在跑），也偏离「只在边界上纠偏」的最小改动原则；
//   ③ 不做全串扫描：只查两个边界码元，O(1)。
//
// 用法：
//   safeSlice(str, 0, 500)   ≈ str.slice(0, 500)   但不切半
//   safeTail(str, n)         ≈ str.slice(-n)       但不切半

/** 是否高位代理（lead）D800–DBFF */
export function isHighSurrogate(code) { return code >= 0xD800 && code <= 0xDBFF; }
/** 是否低位代理（trail）DC00–DFFF */
export function isLowSurrogate(code) { return code >= 0xDC00 && code <= 0xDFFF; }

/**
 * 代理对安全的 slice。语义对齐 String.prototype.slice（负数从尾部数、越界钳制），
 * 唯一区别是边界不落在代理对中间。
 * @param {string} str
 * @param {number} [start=0]
 * @param {number} [end=str.length]
 * @returns {string}
 */
export function safeSlice(str, start, end) {
  const s = String(str);
  const n = s.length;
  let a = start === undefined || start === null ? 0 : (Math.trunc(Number(start)) || 0);
  let b = end === undefined || end === null ? n : (Math.trunc(Number(end)) || 0);
  // 与 slice 同款钳制：负数从尾部数，越界收到 [0, n]
  if (a < 0) a = Math.max(n + a, 0); else if (a > n) a = n;
  if (b < 0) b = Math.max(n + b, 0); else if (b > n) b = n;
  if (a >= b) return '';
  // 边界 ①：起点落在低位代理上 → 高位在 a-1 已被切走，这半截必须丢
  if (a > 0 && a < n && isLowSurrogate(s.charCodeAt(a))) a++;
  // 边界 ②：终点前一位是高位代理 → 它的低位在 b 被切走，截到它之前
  if (b > 0 && b < n && isHighSurrogate(s.charCodeAt(b - 1))) b--;
  if (a >= b) return '';
  return s.slice(a, b);
}

/**
 * 代理对安全的「取尾部 n 个码元」，语义对齐 str.slice(-n)。
 * n >= str.length 时返回整串（与 slice 一致）。
 * @param {string} str
 * @param {number} n
 * @returns {string}
 */
export function safeTail(str, n) {
  const s = String(str);
  const k = Math.max(0, Math.trunc(Number(n)) || 0);
  if (k === 0) return '';
  if (k >= s.length) return s;
  return safeSlice(s, s.length - k, s.length);
}

/**
 * 清洗字符串中已存在的孤立代理（未配对的高位/低位），替换为 U+FFFD。
 * 与 safeSlice 互补：safeSlice 防「切出」新的孤立代理；scrub 处理源文本里
 * 「本来就带」的孤立代理（如 DM 原文携带的半个 emoji，2026-12-11 复发事故）。
 * 只替换孤立码元，完整代理对（正常 emoji）原样保留。
 * @param {string} s
 * @returns {string}
 */
export function scrubIsolatedSurrogates(s) {
  const str = String(s ?? '');
  return str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/**
 * 校验：字符串里是否存在孤立代理（未配对的高位或低位）。
 * 判卷/自测用，不在生产路径上。
 * @param {string} s
 * @returns {boolean}
 */
export function hasLoneSurrogate(s) {
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (isHighSurrogate(c)) {
      const nx = str.charCodeAt(i + 1);
      if (!isLowSurrogate(nx)) return true;
      i++;
    } else if (isLowSurrogate(c)) {
      return true;
    }
  }
  return false;
}
