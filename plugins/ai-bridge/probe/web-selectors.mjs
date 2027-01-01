// probe/web-selectors.mjs —— 探测网页 AI 的可复制选择器（只读，不发消息、不消耗 token）
// 用法：node probe/web-selectors.mjs [port]
// 输出：每个标签页的 输入框候选 / 回复容器候选 / 登录墙特征 / 正文长度
import { CDPSession, listTargets } from '../lib/cdp.mjs';

const port = Number(process.argv[2] || process.env.AIB_BROWSER_PORT || 9334);
const HOSTS = [
  'doubao.com', 'kimi.com', 'chatglm.cn', 'chat.deepseek.com',
  'qianwen.com', 'tiangong.cn', 'yuanbao.tencent.com',
];

const PROBE = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 8) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const path = (el) => {
    if (!el) return '';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = String(el.className || '').trim().split(/\\s+/).filter(Boolean).slice(0, 4);
    if (cls.length) s += '.' + cls.join('.');
    return s;
  };
  const inputs = [...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""], input[type="text"]')]
    .filter(vis)
    .map(el => ({
      p: path(el),
      tag: el.tagName,
      ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').slice(0, 40),
      raw: String(el.value != null && el.value !== '' ? el.value : (el.innerText || '')).slice(0, 40),
      y: Math.round(el.getBoundingClientRect().top),
    }));
  const CAND = [
    '[class*="markdown" i]', '[class*="prose" i]', '[class*="answer" i]',
    '[class*="reply" i]', '[class*="response" i]', '[class*="bubble" i]',
    '[data-testid*="message" i]', '[class*="chat-item" i]', '[class*="message" i]',
  ];
  const cands = CAND.map(sel => {
    let els = [];
    try { els = [...document.querySelectorAll(sel)].filter(vis); } catch (e) { }
    const last = els[els.length - 1];
    return {
      sel, n: els.length,
      lastLen: last ? String(last.innerText || '').length : 0,
      head: last ? String(last.innerText || '').replace(/\\s+/g, ' ').slice(0, 70) : '',
    };
  }).filter(c => c.n > 0);
  const body = document.body ? (document.body.innerText || '') : '';
  const loginRe = /微信扫码登录|手机号码登录|发送验证码|扫码登录|立即登录|登录后即可|请先登录/;
  return {
    url: location.href,
    title: document.title,
    bodyLen: body.length,
    login: loginRe.test(body) ? (body.match(loginRe) || [''])[0] : '',
    inputs,
    cands,
  };
})()`;

const targets = (await listTargets(port)).filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
const mine = targets.filter(t => HOSTS.some(h => String(t.url).includes(h)));
if (!mine.length) {
  console.log(`端口 ${port} 上没有 AI 站点标签页（共 ${targets.length} 个 page）`);
  process.exit(0);
}
const out = [];
for (const t of mine) {
  let s;
  try { s = await CDPSession.connect(t.webSocketDebuggerUrl); } catch (e) { out.push({ url: t.url, error: e.message }); continue; }
  try {
    const r = await s.eval(PROBE);
    out.push(r);
  } catch (e) {
    out.push({ url: t.url, error: e.message });
  } finally { s.close(); }
}
console.log(JSON.stringify(out, null, 2));
