// lib/login.mjs —— 登录态看板（只 attach 现有浏览器，不重启、不杀标签页）
//
// 设计原则（2026-11-06）：
//   1. 复用已经在跑的 CDP 浏览器（默认 9334，AIB_BROWSER_PORT 可覆盖）；
//      绝不调用 relaunchWithCdp —— 那个会关掉用户现有标签页。
//   2. 登录态存在浏览器 profile 里，登录一次就长期有效；本模块只负责
//      「开一个站」「探一下现在登没登」，不碰 cookie、不碰密码。
//   3. 探测只看页面自己的信号：URL 像不像登录页 + 有没有可输入框 + 有没有登录墙文案。
import { isAlive, listTargets, openTab, CDPSession } from './cdp.mjs'

export const DEFAULT_PORT = Number(process.env.AIB_BROWSER_PORT || 9334)

/** 看板上的站点清单。id 与 clients/*.client.mjs 对齐。 */
export const SITES = [
  { id: 'kimi-web', label: 'Kimi 网页版', url: 'https://www.kimi.com/', origin: 'kimi.com' },
  { id: 'doubao-web', label: '豆包 网页版', url: 'https://www.doubao.com/chat/', origin: 'doubao.com' },
  { id: 'deepseek-web', label: 'DeepSeek 网页版', url: 'https://chat.deepseek.com/', origin: 'chat.deepseek.com', loginUrl: 'https://chat.deepseek.com/sign_in' },
  { id: 'chatglm-web', label: '智谱清言', url: 'https://chatglm.cn/main/alltoolsdetail', origin: 'chatglm.cn' },
  { id: 'qianwen-web', label: '千问', url: 'https://www.qianwen.com/', origin: 'qianwen.com' },
]

const PROBE = `(() => {
  const txt = (document.body && document.body.innerText || '').slice(0, 4000);
  const hasComposer = !!document.querySelector('textarea, [contenteditable="true"], .ProseMirror, [role="textbox"]');
  const signInPath = /\\/sign[_-]?in|\\/login|\\/signup/i.test(location.href);
  const wall = /手机号码登录|微信扫码登录|发送验证码|立即登录|Sign in|Log in/i.test(txt);
  const qr = /扫码登录/.test(txt) && /验证码|密码/.test(txt);
  return { href: location.href, title: document.title, hasComposer: hasComposer, loginWall: wall || qr, signInPath: signInPath };
})()`

/** 探一个站点：offline / no-tab / need-login / ready / unknown */
export async function checkSite(site, port = DEFAULT_PORT) {
  const base = { id: site.id, label: site.label, url: site.url, port }
  if (!(await isAlive(port))) return { ...base, state: 'offline', detail: `CDP ${port} 没在听（浏览器没带调试端口）` }
  const pages = (await listTargets(port)).filter(
    (t) => t.type === 'page' && t.webSocketDebuggerUrl && String(t.url).includes(site.origin),
  )
  if (!pages.length) return { ...base, state: 'no-tab', detail: '这个站还没打开' }
  const t = pages[0]
  let sess
  try {
    sess = await CDPSession.connect(t.webSocketDebuggerUrl)
    const info = await sess.eval(PROBE)
    let state = 'unknown'
    let detail = ''
    if (info.signInPath) { state = 'need-login'; detail = '停在登录页' }
    else if (info.hasComposer && !info.loginWall) { state = 'ready'; detail = '有输入框，可用' }
    else if (info.loginWall) { state = 'need-login'; detail = '有登录弹窗挡着' }
    else if (info.hasComposer) { state = 'ready'; detail = '有输入框（页面上有登录字样，但不算墙）' }
    else { detail = '没有输入框，也不像登录页' }
    return { ...base, state, detail, title: info.title, href: info.href, targetId: t.id }
  } catch (e) {
    return { ...base, state: 'unknown', detail: String(e?.message || e).slice(0, 120), targetId: t.id }
  } finally {
    try { sess && sess.close() } catch { }
  }
}

/** 一次探完清单 */
export async function checkAll(port = DEFAULT_PORT, sites = SITES) {
  const alive = await isAlive(port)
  const list = []
  for (const s of sites) list.push(await checkSite(s, port))
  return {
    ok: true,
    port,
    alive,
    counts: {
      ready: list.filter((x) => x.state === 'ready').length,
      needLogin: list.filter((x) => x.state === 'need-login').length,
      offline: list.filter((x) => x.state === 'offline').length,
      noTab: list.filter((x) => x.state === 'no-tab').length,
    },
    sites: list,
    generatedAt: new Date().toISOString(),
  }
}

/** 打开一个站（复用现有 CDP，绝不重启浏览器） */
/** 把浏览器窗口提到前台（标签页开在后台窗口里，光看是不会自己跳出来的） */
export async function focusBrowser(proc = 'msedge') {
  const script = "$p = Get-Process " + proc + " -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { try { (New-Object -ComObject WScript.Shell).AppActivate($p.Id) | Out-Null } catch { } }"
  try {
    const { execFile } = await import('node:child_process')
    await new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000 }, () => resolve(true))
    })
    return true
  } catch { return false }
}
/** 打开/聚焦一个站：已有标签就聚焦它（并可按需跳到登录页），没有才新开。绝不动浏览器进程。 */
export async function openSite(siteOrId, port = DEFAULT_PORT, { mode = 'home' } = {}) {
  const site = typeof siteOrId === 'string' ? SITES.find((s) => s.id === siteOrId) : siteOrId
  if (!site) return { ok: false, error: `没有这个站：${siteOrId}` }
  if (!(await isAlive(port))) {
    return {
      ok: false,
      error: `CDP ${port} 没在听。浏览器没带调试端口时，得由你手动带 --remote-debugging-port=${port} 启动（本模块不替你重启浏览器）。`,
    }
  }
  const target = (mode === 'login' && site.loginUrl) ? site.loginUrl : site.url
  const pages = (await listTargets(port)).filter(
    (t) => t.type === 'page' && t.webSocketDebuggerUrl && String(t.url).includes(site.origin),
  )
  let reused = false
  let targetId = ''
  if (pages.length) {
    // 已开过：聚焦现有标签；要登录但它还停在别处，就把它导航到登录页
    targetId = pages[0].id
    reused = true
    let sess
    try {
      sess = await CDPSession.connect(pages[0].webSocketDebuggerUrl)
      await sess.send('Page.bringToFront', {}, 5000).catch(() => { })
      const cur = String(pages[0].url || '')
      const needNav = (mode === 'login' && site.loginUrl && !cur.includes(site.loginUrl.replace(/^https?:\/\//, ''))) ||
        (!cur.includes(site.origin))
      if (needNav) await sess.send('Page.navigate', { url: target }, 15000).catch(() => { })
    } catch { /* 聚焦失败不算失败，下面照样把窗口提起来 */ }
    finally { try { sess && sess.close() } catch { } }
  } else {
    const t = await openTab(port, target)
    if (!t) return { ok: false, error: '开标签页失败（/json/new 没返回）' }
    targetId = t.id
  }
  await focusBrowser()
  return { ok: true, id: site.id, mode, url: target, reused, targetId, focused: true }
}