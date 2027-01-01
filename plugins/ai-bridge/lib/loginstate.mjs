// lib/loginstate.mjs —— 真·登录态校验（2026-11-06 新增）
//
// 为什么需要：老的 checkSite 判据是「有没有输入框 + 页面上有没有『登录』字样」，
// 这两条都不成立：
//   · 有输入框 ≠ 登录（各站未登录也给你一个框，敲字不报错，回车不发送）
//   · 「登录」两个字侧栏到处都有（kimi 写着「登录以同步历史会话」），不能当登录墙
// 现在的判据是**账号痕迹**：localStorage 里非 null 的 token / 带 token|session 的 cookie / 头像昵称。
import { CDPSession, listTargets } from './cdp.mjs';

export const SITES = [
  { id: 'kimi-web', host: 'kimi.com', url: 'https://www.kimi.com/' },
  { id: 'doubao-web', host: 'doubao.com', url: 'https://www.doubao.com/chat/' },
  { id: 'deepseek-web', host: 'deepseek.com', url: 'https://chat.deepseek.com/' },
  { id: 'chatglm-web', host: 'chatglm.cn', url: 'https://chatglm.cn/main/alltoolsdetail' },
  { id: 'qianwen-web', host: 'qianwen.com', url: 'https://www.qianwen.com/' },
  { id: 'yuanbao-web', host: 'yuanbao.tencent.com', url: 'https://yuanbao.tencent.com/chat/' },
  { id: 'tiangong-web', host: 'tiangong.cn', url: 'https://www.tiangong.cn/' },
];

// 探测脚本刻意不用复杂正则：上次栽在转义上（eval 出来报 Unexpected token 'const'）
const PROBE = [
  '(() => {',
  '  const txt = (document.body && document.body.innerText) || "";',
  '  const hasComposer = !!document.querySelector(\'textarea,[contenteditable="true"],[role="textbox"],.ProseMirror\');',
  '  const h = location.href.toLowerCase();',
  '  const signInPath = h.indexOf("/sign_in") >= 0 || h.indexOf("/signin") >= 0 || h.indexOf("/login") >= 0;',
  '  const keys = [];',
  '  try {',
  '    for (let i = 0; i < localStorage.length; i++) {',
  '      const k = localStorage.key(i);',
  '      const v = String(localStorage.getItem(k) || "");',
  '      const kl = k.toLowerCase();',
  '      const NOISE = ["tea_cache","msuuid","slardar","arms","qimei","uuid","csrf","sidebar","entry"];',
  '      let noise = false; for (const n of NOISE) { if (kl.indexOf(n) >= 0) noise = true; }',
  '      if (noise) continue;',
  '      const looksAuth = kl.indexOf("token") >= 0 || kl.indexOf("user") >= 0 || kl.indexOf("uid") >= 0 || kl.indexOf("auth") >= 0 || kl.indexOf("account") >= 0;',
  '      if (!looksAuth || v.length < 8) continue;',
  '      if (v.indexOf("null") >= 0 && v.indexOf("null") < 40) continue;',
  '      keys.push(k);',
  '    }',
  '  } catch (e) {}',
  '  const cookieNames = document.cookie.split(";").map(s => s.split("=")[0].trim()).filter(n => {',
  '    const nl = n.toLowerCase();',
  '    const NOISE2 = ["tea_cache","msuuid","slardar","arms","qimei","uuid","csrf","xsrf","sidebar","entry"];',
  '    for (const q of NOISE2) { if (nl.indexOf(q) >= 0) return false; }',
  '    if (nl.indexOf("token") >= 0 || nl.indexOf("auth") >= 0) return true;',
  '    return nl === "sid" || nl.indexOf("session") === 0 || nl.indexOf("_session") >= 0;',
  '  });',
  '  const avatar = !!document.querySelector(\'[class*="avatar" i],img[class*="avatar" i],[class*="nickname" i]\');',
  '  return {',
  '    href: location.href, title: document.title, bodyLen: txt.length,',
  '    hasComposer: hasComposer, signInPath: signInPath, avatar: avatar,',
  '    tokenKeys: keys.slice(0, 5), cookieNames: cookieNames.slice(0, 5),',
  '    loggedIn: keys.length > 0 || cookieNames.length > 0 || avatar,',
  '  };',
  '})()',
].join('\n');

export async function checkSite(port, site) {
  const pages = (await listTargets(port)).filter(t => t.type === 'page' && t.webSocketDebuggerUrl && String(t.url).includes(site.host));
  if (!pages.length) return { ...site, state: 'no-tab', detail: '这个站没打开' };
  const t = pages.sort((a, b) => String(b.url).length - String(a.url).length)[0];
  const s = await CDPSession.connect(t.webSocketDebuggerUrl);
  try {
    const i = await s.eval(PROBE);
    let state = 'ready', detail = '已登录';
    if (i.signInPath) { state = 'need-login'; detail = '停在登录页'; }
    else if (!i.loggedIn) { state = 'guest'; detail = '页面可开，但没有账号痕迹（发不出去）'; }
    else if (!i.hasComposer) { state = 'no-composer'; detail = '已登录但找不到输入框'; }
    return { ...site, state, detail, ...i, targetId: t.id };
  } catch (e) {
    return { ...site, state: 'unknown', detail: String(e?.message || e).slice(0, 120), targetId: t.id };
  } finally { try { s.close(); } catch { } }
}

export async function checkAll(port, sites = SITES) {
  const out = [];
  for (const s of sites) out.push(await checkSite(port, s));
  return out;
}
