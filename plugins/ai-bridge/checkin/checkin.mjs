// checkin/checkin.mjs —— 浏览器 CDP 驱动签到（Edge/Chrome 的调试端口）
// 默认只探测不动手；--do 才真点（点击前会先在页面里 scrollIntoView 到按钮）。
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR, ensureDir, writeJson, writeText, stamp, nowISO, log, warn, sleep } from '../lib/util.mjs';
import { isAlive, openTab, closeTab, CDPSession } from '../lib/cdp.mjs';

const PROBE_JS = `(() => {
  const txt = (document.body && document.body.innerText || '').slice(0, 20000);
  const out = [];
  const els = document.querySelectorAll('button,a,[role="button"],[class*="sign"],[class*="check"],[class*="task"],span,div');
  for (const el of els) {
    const t = (el.innerText || '').trim();
    if (!t || t.length > 12) continue;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 10 || r.height < 10) continue;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) < 0.2) continue;
    if (r.bottom < 0 || r.top > innerHeight * 3) continue;
    out.push({ t, w: Math.round(r.width), h: Math.round(r.height) });
    if (out.length > 300) break;
  }
  return { title: document.title, url: location.href, ready: document.readyState, text: txt, labels: [...new Set(out.map(o => o.t))] };
})()`;

const LOCATE_JS = (label) => `(() => {
  const want = ${JSON.stringify(label)};
  const els = [...document.querySelectorAll('button,a,[role="button"],div,span')];
  const hits = els.filter(el => (el.innerText || '').trim() === want);
  if (!hits.length) return null;
  hits.sort((a, b) => { const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); return y.width * y.height - x.width * x.height; });
  const el = hits[0];
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), tag: el.tagName };
})()`;

function reHit(pattern, text) {
  try { return new RegExp(pattern, 'm').test(text || ''); } catch { return false; }
}

/** 找一个文本匹配 labelRe 的候选按钮名 */
function pickLabel(labels, labelRe) {
  for (const t of labels) if (reHit(labelRe, t)) return t;
  return null;
}

async function attachTo(port, target, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { return await CDPSession.connect(target.webSocketDebuggerUrl); } catch { await sleep(400); }
  }
  throw new Error('连不上新标签页的 CDP WebSocket');
}

async function waitReady(s, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await s.eval('document.readyState');
      if (r === 'complete' || r === 'interactive') return true;
    } catch { }
    await sleep(500);
  }
  return false;
}

async function shot(s, file) {
  try {
    const r = await s.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 20000);
    if (r?.data) { fs.writeFileSync(file, Buffer.from(r.data, 'base64')); return true; }
  } catch (e) { warn('checkin', '截图失败: ' + e.message); }
  return false;
}

/**
 * 探一个签到页：不点击，只报告「有没有签到入口 / 是不是已签」
 * @returns {{url,title,ready,already:boolean,button:string|null,hitText:string,labels:string[]}}
 */
// 浏览器 CDP 端口：优先环境变量，其次 9334（本机 Edge 实测在 9334，不是 9333）
const BROWSER_PORT = Number(process.env.AIB_BROWSER_PORT || 9334);

export async function probeSite(site, { port = BROWSER_PORT, settleMs = 2500 } = {}) {
  if (!(await isAlive(port))) throw new Error(`端口 ${port} 上没有 CDP（先用 cli.mjs activate --app edge）`);
  const tab = await openTab(port, site.url);
  if (!tab?.webSocketDebuggerUrl) throw new Error('开标签页失败');
  const s = await attachTo(port, tab);
  try {
    await s.send('Page.enable').catch(() => { });
    await waitReady(s);
    await sleep(settleMs);
    const info = await s.eval(PROBE_JS, { timeoutMs: 25000 });
    const already = reHit(site.doneRe, info.text);
    const button = already ? null : pickLabel(info.labels, site.labelRe);
    const hit = (info.text.match(new RegExp(site.doneRe, 'm')) || [])[0] || '';
    return { url: info.url, title: info.title, ready: info.ready, already, button, hitText: hit, labels: info.labels.slice(0, 60) };
  } finally {
    s.close();
    if (tab?.id) await closeTab(port, tab.id).catch(() => { });
  }
}

/**
 * 跑一轮签到
 * @param {object} o
 * @param {Array} o.sites     站点表（plans.loadSites()）
 * @param {boolean} o.doIt    true 才真点
 * @param {number} o.port     CDP 端口（默认读 AIB_BROWSER_PORT，回退 9334）
 * @param {string} o.outDir   证据目录（截图 + result.json）
 */
export async function runCheckin({ sites, doIt = false, port = BROWSER_PORT, outDir = null, settleMs = 2500 } = {}) {
  const list = (sites || []).filter(s => s.enabled);
  const dir = outDir || path.join(STATE_DIR, 'checkin', 'runs', stamp());
  ensureDir(dir);
  const t0 = Date.now();
  const rows = [];

  if (!(await isAlive(port))) {
    return { ok: false, error: `端口 ${port} 上没有 CDP`, hint: 'node cli.mjs activate --app edge', dir, rows: [] };
  }
  if (!list.length) {
    warn('checkin', '没有启用的站点（先 checkin add / checkin on）');
    return { ok: true, rows: [], dir, note: '没有启用的站点' };
  }

  for (const site of list) {
    log('checkin', `${site.name} → ${site.url}${doIt ? '（真点）' : '（只探）'}`);
    const row = { id: site.id, name: site.name, url: site.url, at: nowISO(), ok: false, action: 'none' };
    let s = null;
    let tab = null;
    try {
      tab = await openTab(port, site.url);
      if (!tab?.webSocketDebuggerUrl) throw new Error('开标签页失败');
      s = await attachTo(port, tab);
      await s.send('Page.enable').catch(() => { });
      await waitReady(s);
      await sleep(settleMs);

      const before = await s.eval(PROBE_JS, { timeoutMs: 25000 });
      row.title = before.title;
      row.alreadyBefore = reHit(site.doneRe, before.text);
      row.buttonBefore = row.alreadyBefore ? null : pickLabel(before.labels, site.labelRe);

      if (row.alreadyBefore) {
        row.action = 'already';
        row.ok = true;
      } else if (!row.buttonBefore) {
        row.action = 'no-button';
        row.ok = false;
        row.error = '页面上找不到匹配的签到按钮（改 doneRe/labelRe 或 checkin probe 看实际文案）';
      } else if (!doIt) {
        row.action = 'would-click';
        row.ok = true;
        row.button = row.buttonBefore;
      } else {
        const box = await s.eval(LOCATE_JS(row.buttonBefore), { timeoutMs: 15000 });
        if (!box) throw new Error('定位按钮失败');
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await s.send('Input.dispatchMouseEvent', {
            type, x: box.x, y: box.y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0,
          }, 10000);
          await sleep(80);
        }
        await sleep(3500);
        const after = await s.eval(PROBE_JS, { timeoutMs: 25000 });
        row.alreadyAfter = reHit(site.doneRe, after.text);
        row.button = row.buttonBefore;
        if (row.alreadyAfter) {
          row.action = 'clicked-ok';
          row.ok = true;
        } else if (!pickLabel(after.labels, site.labelRe)) {
          // 按钮消失也算成功（有些站点了就直接把按钮收起来）
          row.action = 'clicked-button-gone';
          row.ok = true;
        } else {
          row.action = 'clicked-unconfirmed';
          row.ok = false;
          row.error = '点了但没看到「已签」特征，也不确定按钮是否还在';
        }
      }
      row.chars = (before.text || '').length;
      const png = path.join(dir, `${site.id}.png`);
      if (await shot(s, png)) row.screenshot = png;
    } catch (e) {
      row.error = e.message;
      row.action = 'error';
    } finally {
      if (s) s.close();
      if (tab?.id) await closeTab(port, tab.id).catch(() => { });
    }
    rows.push(row);
    log('checkin', `  → ${row.action}${row.error ? ' : ' + row.error : ''}`);
  }

  const result = { at: nowISO(), doIt, port, seconds: Math.round((Date.now() - t0) / 1000), rows, dir };
  writeJson(path.join(dir, 'result.json'), result);
  writeText(path.join(dir, 'result.md'), renderCheckin(result));
  log('checkin', `完成 ${result.seconds}s → ${dir}`);
  return { ok: rows.every(r => r.ok || r.action === 'would-click'), ...result };
}

export function renderCheckin(res) {
  const L = [`# 签到 ${res.at}`, '', `模式：${res.doIt ? '真点' : '只探（--do 才点）'}｜端口 ${res.port}｜耗时 ${res.seconds}s`, '', '| 站点 | 结果 | 说明 | 截图 |', '|---|---|---|---|'];
  for (const r of res.rows) {
    L.push(`| ${r.name} | ${r.ok ? '✅' : '⛔'} ${r.action} | ${r.error || r.button || ''} | ${r.screenshot ? path.basename(r.screenshot) : '-'} |`);
  }
  return L.join('\n');
}
