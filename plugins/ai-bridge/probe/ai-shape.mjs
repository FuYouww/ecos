// probe/ai-shape.mjs —— 只读探测所有 AI 网页的结构（不发消息、不点按钮、0 token）
// 用法：node probe/ai-shape.mjs            探全部
//       node probe/ai-shape.mjs chatglm    只探一个（host 片段）
// 目的：为每个 web-* 通道定 inputSel / replySel，别再用「整页 delta」瞎猜。
import { CDPSession, isAlive, listTargets } from '../lib/cdp.mjs';

const PORT = Number(process.env.AIB_BROWSER_PORT || 9334);
const HOSTS = ['doubao.com', 'kimi.com', 'chatglm.cn', 'chat.deepseek.com', 'qianwen.com', 'tiangong.cn', 'yuanbao.tencent.com'];
const only = String(process.argv[2] || '').trim();

const shape = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 8) return false;
    const cs = getComputedStyle(el);
    return !(cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0');
  };
  const cls = (el) => String(el.className || '').trim().split(/\\s+/).filter(Boolean).slice(0, 4).join('.');
  const pick = (sel, tail) => [...document.querySelectorAll(sel)].filter(vis).map(e => ({
    cls: String(e.className || '').slice(0, 110),
    len: (e.innerText || '').length,
    head: String(e.innerText || '').replace(/\\s+/g, ' ').slice(0, 70),
  })).slice(-(tail || 5));
  return {
    bodyLen: (document.body.innerText || '').length,
    // 登录墙特征（组合判定比单词可靠）
    wall: ['登录', '扫码', '验证码', '手机号码登录', '微信扫码登录'].filter(k => (document.body.innerText || '').includes(k)),
    inputs: pick('textarea, [contenteditable="true"], [contenteditable=""]'),
    md: pick('[class*="markdown"], [class*="prose"], [class*="answer-content"]'),
    ans: pick('[class*="answer"], [class*="reply"], [class*="response"]'),
    bubble: pick('[class*="bubble"], [class*="message"], [class*="chat-item"]'),
  };
})()`;

const main = async () => {
  if (!(await isAlive(PORT))) { console.log(JSON.stringify({ ok: false, error: `CDP ${PORT} 不在` })); return; }
  const tabs = await listTargets(PORT);
  const pages = tabs.filter(t => t.type === 'page');
  const rows = [];
  for (const h of HOSTS) {
    if (only && !h.includes(only) && !only.includes(h.split('.')[0])) continue;
    const page = pages.find(t => String(t.url).includes(h));
    if (!page) { rows.push({ host: h, ok: false, why: '标签页没开' }); continue; }
    const s = await CDPSession.attach(PORT, { urlIncludes: h }).catch(() => null);
    if (!s) { rows.push({ host: h, ok: false, why: 'attach 失败' }); continue; }
    try {
      const r = await s.eval(shape);
      rows.push({ host: h, ok: true, url: String(page.url).slice(0, 80), title: String(page.title).slice(0, 40), ...r });
    } catch (e) {
      rows.push({ host: h, ok: false, why: e.message });
    } finally { try { s.close(); } catch { } }
  }
  console.log(JSON.stringify({ ok: true, port: PORT, rows }, null, 1));
};
main().catch(e => console.log(JSON.stringify({ ok: false, error: e.message })));
