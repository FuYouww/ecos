// probe/glm-shape.mjs —— 只读探测 chatglm 页面结构（不发消息、不点按钮、0 token）
// 用途：为 web-chatglm 的 profile 定 inputSel / replySel 精确选择器
import { CDPSession, isAlive, listTargets } from '../lib/cdp.mjs';

const PORT = Number(process.env.AIB_BROWSER_PORT || 9334);

const shape = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 8) return false;
    const cs = getComputedStyle(el);
    return !(cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0');
  };
  const path = (el) => {
    const out = [];
    let n = el, d = 0;
    while (n && n.tagName && d < 4) {
      let s = n.tagName.toLowerCase();
      const c = String(n.className || '').trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.');
      if (c) s += '.' + c;
      out.unshift(s); n = n.parentElement; d++;
    }
    return out.join(' > ');
  };
  const pick = (sel) => [...document.querySelectorAll(sel)].filter(vis).map(e => ({
    cls: String(e.className || '').slice(0, 110),
    path: path(e),
    len: (e.innerText || '').length,
    head: String(e.innerText || '').replace(/\\s+/g, ' ').slice(0, 90),
  })).slice(-6);
  return {
    url: location.href,
    title: document.title,
    bodyLen: (document.body.innerText || '').length,
    login: /登录|扫码|验证码/.test((document.body.innerText || '').slice(0, 600)),
    inputs: pick('textarea, [contenteditable="true"], [contenteditable=""]'),
    answer: pick('[class*="answer"]'),
    markdown: pick('[class*="markdown"]'),
    msg: pick('[class*="message"], [class*="chat-item"], [class*="conversation"]'),
  };
})()`;

const main = async () => {
  if (!(await isAlive(PORT))) { console.log(JSON.stringify({ ok: false, error: `CDP ${PORT} 不在` })); return; }
  const tabs = await listTargets(PORT);
  const page = tabs.find(t => t.type === 'page' && String(t.url).includes('chatglm.cn'));
  if (!page) {
    console.log(JSON.stringify({ ok: false, error: '没有 chatglm.cn 标签页', pages: tabs.filter(t => t.type === 'page').map(t => t.url).slice(0, 20) }));
    return;
  }
  const s = await CDPSession.attach(PORT, { urlIncludes: 'chatglm.cn' });
  try {
    const r = await s.eval(shape);
    console.log(JSON.stringify({ ok: true, ...r }, null, 1));
  } finally { try { s.close(); } catch { } }
};
main().catch(e => console.log(JSON.stringify({ ok: false, error: e.message })));
