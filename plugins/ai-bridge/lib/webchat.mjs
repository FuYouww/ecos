// lib/webchat.mjs —— 通用「网页聊天」驱动（CDP）：找输入框 → 原生插入文本 → 发送 → 读回复
// 设计：默认零配置（任意站点靠结构启发式）；难搞的站点用 profile 覆盖选择器与判据。
// profile 支持的字段：
//   inputSel       输入框选择器（默认 textarea/contenteditable，取最靠下的）
//   messageSel     消息容器选择器（默认 document.body）
//   replySel       「AI 回复气泡」选择器：只读最后一条，最稳（网页版推荐，优先于 messageSel）
//   newChatText    新建会话按钮的正则文本
//   doneRe         出现在消息区即「这轮结束」的标记（如 WorkBuddy 的「已完成 10s」）
//   junkRe         元信息行的正则（逐行过滤，如「共消耗」「DeepSeek-V4.1-Flash」）
//   sendStrategy   'enter' | 'button' | 'auto'
//   placeholderRe  占位提示被写成真实 DOM 文本的站点（WorkBuddy/Kimi），用它把"看起来有字"还原成空
import { CDPSession, isAlive, listTargets } from './cdp.mjs';

/** 页面里找最靠下的可编辑框并聚焦 */
const findInputJs = (sel) => `(() => {
  const sel = ${JSON.stringify(sel || '')};
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 10) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
    return true;
  };
  const pool = sel
    ? [...document.querySelectorAll(sel)]
    : [...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""], input[type="text"]')];
  const cands = pool.filter(el => !el.disabled && !el.readOnly && vis(el));
  if (!cands.length) return null;
  cands.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
  const el = cands[0];
  try { el.scrollIntoView({ block: 'center' }); } catch {}
  try { el.focus(); } catch {}
  const r = el.getBoundingClientRect();
  return {
    tag: el.tagName,
    cls: String(el.className || '').slice(0, 100),
    ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').slice(0, 80),
    rect: { w: Math.round(r.width), h: Math.round(r.height), cy: Math.round(r.y + r.height / 2) }
  };
})()`;

/** 输入框当前内容（用于判断是否已发出 / 是否为空）
 *  phRe：有些站（WorkBuddy、Kimi）把占位提示写成真实 DOM 文本节点而不是 placeholder 属性，
 *        innerText 永远非空 → 必须按正则把它当成"空"。 */
const readInputJs = (sel, phRe) => `(() => {
  const sel = ${JSON.stringify(sel || '')};
  const phRe = ${JSON.stringify(phRe || '')};
  const el = (sel && document.querySelector(sel)) || document.activeElement;
  if (!el) return '';
  let v;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') v = el.value || '';
  else v = el.innerText || '';
  if (phRe && v) { try { if (new RegExp(phRe).test(v.trim()) && v.trim().length < 120) return ''; } catch {} }
  return v;
})()`;

const readMsg = (sel) => `(() => {
  const el = ${JSON.stringify(sel || '')} ? document.querySelector(${JSON.stringify(sel || '')}) : document.body;
  const t = el ? (el.innerText || '') : '';
  return { t, len: t.length };
})()`;

/** 只读「最后一条 AI 回复」：比整页 delta 稳，不受侧栏重排干扰（网页版实测必需）
 *  返回 { n: 回复气泡个数, last: 最后一条的文本 } */
const readReplyJs = (sel) => `(() => {
  const els = [...document.querySelectorAll(${JSON.stringify(sel || '')})];
  const arr = [];
  for (const e of els) {
    const r = e.getBoundingClientRect();
    if (r.width < 20 || r.height < 8) continue;
    const t = (e.innerText || '').trim();
    if (t) arr.push(t);
  }
  return { n: arr.length, last: arr.length ? arr[arr.length - 1] : '', len: arr.length ? arr[arr.length - 1].length : 0 };
})()`;

const HAS_STOP = `(() => {
  const b = [...document.querySelectorAll('button, [role="button"]')];
  return b.some(x => /停止|中止|Stop|停止生成/i.test((x.innerText || x.getAttribute('aria-label') || '').slice(0, 20)));
})()`;

// 登录墙：未登录时站点会弹登录框，文字照样能"发出去"但被吞掉。
// 用「组合特征」判断，避免把页面上常驻的"登录"字样误判成弹窗。
const LOGIN_WALL = `(() => {
  const t = (document.body ? document.body.innerText : '') || '';
  const strong = /微信扫码登录|手机号码登录|发送验证码|立即登录|Sign in|Log in|注册\\/登录|扫码登录/i;
  const modal  = /企业 SSO 登录|SSO 登录|Continue with|使用手机号|Password|密码登录/i;
  if (/手机号码登录/.test(t) && /发送验证码/.test(t)) return 'login-modal';
  if (/微信扫码登录/.test(t) && (modal.test(t) || strong.test(t))) return 'login-modal';
  if (/扫码登录/.test(t) && /验证码|密码/.test(t)) return 'login-modal';
  return '';
})()`;

const DEFAULT_JUNK = /^(复制|重试|重新生成|追问|分享|赞|踩|收起|展开|停止生成|深度思考|正在生成.*|编辑|删除|好的|收到)$/;

/**
 * looksIncomplete —— 文本是否明显「话没说完」。
 * 实测：豆包在「问题清单（按可信度从低到高）：」之后会停顿 3 秒以上再吐正文，
 * 只按「稳定 N 秒」判完成会收在半句话上，评审变成残篇。
 */
function looksIncomplete(text) {
  const s = String(text || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!s) return true;
  if (/[:：]\s*$/.test(s)) return true;           // 停在冒号
  if (/[（(【\[]\s*$/.test(s)) return true;        // 停在左括号
  const tail = s.slice(-40);
  if (/(如下|清单|排序|列出|包括|分别|第[一二三四五]条|要点)\s*[:：]?\s*$/.test(tail)) return true;
  return false;
}

function cleanLines(text, prompt, junkRe, doneRe) {
  const pn = String(prompt).replace(/\s+/g, '').toLowerCase();
  const junk = junkRe ? new RegExp(junkRe, 'i') : null;
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const t = raw.replace(/\s+$/, '');
    const s = t.trim();
    if (!s) { out.push(''); continue; }
    if (DEFAULT_JUNK.test(s)) continue;
    if (junk && junk.test(s)) continue;
    if (doneRe) { try { if (new RegExp(doneRe, 'i').test(s)) continue; } catch { } }
    if (s.replace(/\s+/g, '').toLowerCase() === pn) continue;      // 回显的提问
    if (/^\d{2}:\d{2}(:\d{2})?$/.test(s)) continue;                 // 纯时间戳
    if (/^[\d.]+$/.test(s)) continue;                               // 纯数字（消耗量）
    out.push(t);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 在某个 CDP 端口上开一个网页聊天回合。
 */
export async function askInWebChat(port, prompt, {
  urlIncludes = '',
  newChat = false,
  waitReply = 240,
  stableSec = 3,
  attachTimeoutMs = 10000,
  inputWaitMs = 25000,
  profile = {},
} = {}) {
  const P = profile || {};
  if (!(await isAlive(port))) {
    return { ok: false, text: '', error: `端口 ${port} 没有 CDP 服务（客户端需带 --remote-debugging-port 启动）` };
  }

  let sess;
  try {
    sess = await CDPSession.attach(port, { urlIncludes: urlIncludes || null, timeoutMs: attachTimeoutMs });
  } catch (e) {
    return { ok: false, text: '', error: e.message };
  }

  const out = { ok: false, text: '', meta: { transport: 'cdp', port } };
  try {
    await sess.send('Runtime.enable').catch(() => { });
    await sess.send('Page.enable').catch(() => { });
    await sess.send('Page.bringToFront').catch(() => { });

    if (newChat) {
      const re = P.newChatText || '新对话|新建对话|新会话|新建会话|新建任务|New chat|New session|New task';
      const clicked = await sess.eval(`(() => {
        const re = new RegExp(${JSON.stringify(re)}, 'i');
        const b = [...document.querySelectorAll('button, a, [role="button"], div[class*="new" i], div[class*="create" i]')];
        const hit = b.find(x => re.test((((x.innerText || '') + ' ' + (x.getAttribute('aria-label') || '')).trim()).slice(0, 40)));
        if (hit) { hit.click(); return true; }
        return false;
      })()`).catch(() => false);
      out.meta.newChat = clicked;
      if (clicked) await new Promise(r => setTimeout(r, 1600));
    }

    // 新开的标签页要等 SPA 渲染：轮询到出现输入框为止（默认 25s）
    let input = null;
    const inputDeadline = Date.now() + (inputWaitMs || 25000);
    while (Date.now() < inputDeadline) {
      input = await sess.eval(findInputJs(P.inputSel)).catch(() => null);
      if (input) break;
      await new Promise(r => setTimeout(r, 700));
    }
    if (!input) {
      out.error = '页面里找不到可编辑输入框（可能要登录，或当前不在对话页）';
      out.meta.waitedMs = inputWaitMs || 25000;
      return out;
    }
    out.meta.input = input;

    // 基线：优先用「最后一条回复」判据（replySel，网页版实测最稳），否则退回整容器 delta
    const useReply = !!P.replySel;
    let base = '';
    let baseN = 0;
    let baseLast = '';
    if (useReply) {
      const b = await sess.eval(readReplyJs(P.replySel)).catch(() => ({ n: 0, last: '' }));
      baseN = Number(b?.n || 0);
      baseLast = String(b?.last || '');
      out.meta.replySel = P.replySel;
      out.meta.baseReplies = baseN;
    } else {
      const baseRead = await sess.eval(readMsg(P.messageSel)).catch(() => ({ t: '', len: 0 }));
      base = String(baseRead?.t || '');
    }
    // 2026-11-06 子代理诊断：7 个网页通道只有 chatglm 声明了 replySel，其余走 body-delta，
    // 而 body-delta 在侧栏变化时会混进侧栏文本（BLUE-7-WHALE 其实是侧栏里的会话标题）。
    // 不改变任何通道行为，只让"降级读法"可见——污染的 ok:true 不再隐身。
    out.meta.readMode = useReply ? 'reply-sel' : 'body-delta';

    // 原生插入文本（触发真实 input 事件）
    await sess.eval(findInputJs(P.inputSel));
    await sess.send('Input.insertText', { text: prompt }).catch(async () => {
      await sess.eval(`(() => {
        const el = (${JSON.stringify(P.inputSel || '')} ? document.querySelector(${JSON.stringify(P.inputSel || '')}) : null) || document.activeElement;
        if (!el) return false;
        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
          el.value = ${JSON.stringify(prompt)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }
        el.focus();
        return document.execCommand('insertText', false, ${JSON.stringify(prompt)});
      })()`);
    });

    await new Promise(r => setTimeout(r, 300));
    const typed = await sess.eval(readInputJs(P.inputSel, P.placeholderRe)).catch(() => '');
    if (!String(typed || '').trim()) {
      out.error = '文本没进输入框（焦点被抢 / 输入框只读）';
      return out;
    }

    // ---- 发送 ----
    let sent = false;
    const strategy = P.sendStrategy || 'auto';
    const tryEnter = async (mods = 0) => {
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: mods,
      }).catch(() => { });
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: mods,
      }).catch(() => { });
    };
    const clickSend = async () => {
      const ok = await sess.eval(`(() => {
        const b = [...document.querySelectorAll('button, [role="button"], div[class*="send" i]')]
          .filter(x => !x.disabled && x.getBoundingClientRect().width > 10);
        const hit = b.find(x => /发送|Send|提交/i.test((x.innerText || '') + ' ' + (x.getAttribute('aria-label') || '') + ' ' + (x.getAttribute('title') || '')));
        if (hit) { hit.click(); return true; }
        return false;
      })()`).catch(() => false);
      await new Promise(r => setTimeout(r, 800));
      return ok;
    };

    if (strategy === 'enter') { await tryEnter(0); await new Promise(r => setTimeout(r, 800)); }
    else if (strategy === 'button') { await clickSend(); }
    else {
      await tryEnter(0);
      await new Promise(r => setTimeout(r, 700));
      if (String(await sess.eval(readInputJs(P.inputSel, P.placeholderRe)).catch(() => '')).trim()) {
        if (await clickSend()) { /* clicked */ }
      }
      if (String(await sess.eval(readInputJs(P.inputSel, P.placeholderRe)).catch(() => '')).trim()) {
        await tryEnter(2);
        await new Promise(r => setTimeout(r, 700));
      }
    }
    sent = !String(await sess.eval(readInputJs(P.inputSel, P.placeholderRe)).catch(() => '') || '').trim();
    out.meta.strategy = sent ? strategy : '';
    if (!sent) {
      out.error = '没能发出（输入框没被清空）';
      return out;
    }

    // ---- 等回复 ----
    // 判据优先级：doneRe 出现（站方自己的完成标记）→ 增量稳定 stableSec 秒（最少 6s）
    // 中途若冒出登录弹窗 → 立刻判 needsLogin（文字发出去了但被吞了，别假装成功）
    const t0 = Date.now();
    const deadline = t0 + waitReply * 1000;
    let best = '';
    let prev = '';
    let stable = 0;
    let sawDone = false;
    let loginWall = '';
    let appeared = false;
    let tick = 0;
    while (Date.now() < deadline) {
      tick += 1;
      if (tick % 4 === 1) {
        loginWall = String(await sess.eval(LOGIN_WALL).catch(() => '') || '');
        if (loginWall) break;
      }
      let cur = null;
      if (useReply) {
        const rr = await sess.eval(readReplyJs(P.replySel)).catch(() => null);
        if (rr && (Number(rr.n) > baseN || String(rr.last || '') !== baseLast)) appeared = true;
        cur = appeared ? String(rr?.last || '') : '';
      } else {
        const r = await sess.eval(readMsg(P.messageSel)).catch(() => null);
        if (r) {
          const c = String(r.t || '');
          let delta = c;
          if (base && c.startsWith(base)) delta = c.slice(base.length);
          else if (base) {
            // 页面重排：取最长公共前缀之后的部分
            let i = 0; const n = Math.min(base.length, c.length);
            while (i < n && base[i] === c[i]) i++;
            delta = c.slice(i);
          }
          cur = delta;
        }
      }
      if (cur !== null) {
        const text = cleanLines(cur, prompt, P.junkRe, P.doneRe);
        if (text) best = text;
        if (P.doneRe) {
          // 只在「本轮新增内容」里找完成标记：整容器里往往还留着上一轮的「已完成 10s」，
          // 拿它判完成会在 1 秒内误判（WorkBuddy 实测踩过）。
          try { if (new RegExp(P.doneRe, 'i').test(text)) sawDone = true; } catch { }
        }
        if (cur === prev) {
          stable += 1;
          const stop = await sess.eval(HAS_STOP).catch(() => false);
          // 有 doneRe 的站：只认 doneRe（页面上一轮的旧标记不会进 delta，所以看到就是本轮的）
          // 没 doneRe 的站：增量稳定够久（≥12s）且没有停止按钮
          const enough = P.doneRe ? sawDone : (!stop && stable * 0.5 >= Math.max(stableSec, 12));
          // 结尾停在冒号 / 列举引子上 = 还在往下写，别急着收工（实测豆包在「问题清单：」后停顿 3s+）
          if (best.length >= 2 && enough && !looksIncomplete(best)) break;
        } else {
          stable = 0; prev = cur;
        }
      }
      await new Promise(r => setTimeout(r, 500));
    }

    out.meta.seconds = Math.round((Date.now() - t0) / 1000);
    out.meta.chars = best.length;
    out.meta.baseLen = base.length;
    out.meta.sawDone = sawDone;
    if (loginWall) {
      out.meta.loginWall = loginWall;
      out.meta.needsLogin = true;
      out.text = '';
      out.ok = false;
      out.error = `站点要求登录（检测到登录弹窗：${loginWall}），文字发出去了但被吞掉。先在浏览器里登录一次。`;
      return out;
    }
    out.text = best;
    out.ok = best.length > 0;
    if (!out.ok) out.error = '没读到回复增量';
    return out;
  } catch (e) {
    out.error = e.message;
    return out;
  } finally {
    try { sess.close(); } catch { }
  }
}

/** 只读当前页面可见文本（不发送） */
export async function readPage(port, { urlIncludes = '', sel = '' } = {}) {
  if (!(await isAlive(port))) return { ok: false, text: '', error: `端口 ${port} 无 CDP` };
  let s;
  try { s = await CDPSession.attach(port, { urlIncludes: urlIncludes || null }); }
  catch (e) { return { ok: false, text: '', error: e.message }; }
  try {
    const text = await s.eval(sel ? `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? el.innerText : ''; })()` : 'document.body ? document.body.innerText : ""');
    const title = await s.eval('document.title');
    const url = await s.eval('location.href');
    return { ok: true, text: text || '', meta: { title, url } };
  } catch (e) {
    return { ok: false, text: '', error: e.message };
  } finally { try { s.close(); } catch { } }
}

export { listTargets };
