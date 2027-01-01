// clients/_webai.mjs —— 「网页版 AI」通道工厂（Edge CDP 驱动任意 AI 网页）
// 为什么需要这一族：桌面客户端不一定给你调试端口（Kimi 就是这样），但网页版永远能被 CDP 驱动。
// 加一个新 AI = 新建 web-xxx.client.mjs，写 4 行；不用改任何引擎代码。
import { isAlive, listTargets, openTab, closeTab } from '../lib/cdp.mjs';
import { askInWebChat, readPage } from '../lib/webchat.mjs';

/** 找 Edge/aib 浏览器该连哪个端口：环境变量 AIB_BROWSER_PORT > cfg.port > 默认 */
function browserPort(cfg) {
  return Number(process.env.AIB_BROWSER_PORT || cfg.browserPort || 9335);
}

/** 确保目标站点的标签页存在，返回它的 ws url */
async function ensureTab(port, url, { reopen = true } = {}) {
  const host = new URL(url).host.replace(/^www\./, '');
  let targets = await listTargets(port);
  let pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
  let hit = pages.find(t => String(t.url).includes(host));
  if (hit) return { tab: hit, created: false };
  if (!reopen) return { tab: null, created: false };
  const tab = await openTab(port, url);
  return { tab, created: !!tab };
}

/**
 * @param {object} o
 * @param {string} o.id      通道 id，如 'web-kimi'
 * @param {string} o.label   显示名
 * @param {string} o.url     AI 网页地址
 * @param {string} o.host    用于匹配标签页的 host 片段（默认从 url 推）
 * @param {object} o.profile webchat profile（选择器 / 判据）
 */
export function makeWebAi({ id, label, url, host = '', order = 90, profile = {}, notes = '', capabilities = {} }) {
  const matchHost = host || new URL(url).host.replace(/^www\./, '');

  return {
    id,
    label,
    order,
    transport: 'web',
    notes,
    defaults: { url, urlIncludes: matchHost, browserPort: 0 },
    profile,

    capabilities: {
      review: true,
      checkin: true,
      readReply: true,
      newChat: true,
      metered: false,
      needsLogin: true,
      note: '浏览器 CDP 驱动网页版；需该站点已登录（登录态在 Edge profile 里）',
      ...capabilities,
    },

    async status(cfg) {
      const p = browserPort(cfg);
      if (!(await isAlive(p))) {
        return {
          ready: false, transport: 'web', port: p,
          detail: `浏览器没有 CDP（端口 ${p}）`,
          hint: 'node cli.mjs activate --app edge  （会关掉现有标签页，或手动带 --remote-debugging-port 启动）',
        };
      }
      const tabs = await listTargets(p);
      const page = tabs.find(t => t.type === 'page' && String(t.url).includes(matchHost));
      if (page) return { ready: true, transport: 'web', port: p, detail: `标签页已打开：${String(page.title).slice(0, 30)}` };
      return {
        ready: true, transport: 'web', port: p, needsOpen: true,
        detail: '浏览器在，标签页没开（ask 时会自动打开）',
      };
    },

    async activate(cfg) {
      const p = browserPort(cfg);
      if (!(await isAlive(p))) return { ok: false, detail: `浏览器没有 CDP（端口 ${p}）`, steps: [] };
      const { tab, created } = await ensureTab(p, cfg.url || url);
      return { ok: !!tab, detail: tab ? (created ? '已打开标签页' : '标签页已在') : '打开失败', steps: [] };
    },

    async ask(cfg, prompt, { waitReply = 240, newChat = false, stableSec = 3, keepTab = true } = {}) {
      const p = browserPort(cfg);
      const target = cfg.url || url;
      if (!(await isAlive(p))) {
        return { ok: false, text: '', error: `浏览器没有 CDP（端口 ${p}）`, meta: { transport: 'web', usd: 0 } };
      }
      const { tab, created } = await ensureTab(p, target);
      if (!tab?.webSocketDebuggerUrl) {
        return { ok: false, text: '', error: '打不开标签页', meta: { transport: 'web', usd: 0 } };
      }
      if (newChat) await new Promise(r => setTimeout(r, 1200));
      const r = await askInWebChat(p, prompt, {
        urlIncludes: matchHost,
        newChat,
        waitReply,
        stableSec,
        inputWaitMs: 45000,
        profile,
      });
      try { tab.id && !keepTab && await closeTab(p, tab.id); } catch { }
      const out = {
        ok: r.ok, text: r.text || '', error: r.error,
        meta: { transport: 'web', port: p, url: target, created, usd: 0, ...(r.meta || {}) },
      };
      if (!out.ok && /找不到可编辑输入框|登录/.test(String(out.error))) {
        out.hint = `先在浏览器里登录 ${matchHost} 一次（登录态会留在 Edge profile 里）`;
      }
      return out;
    },

    async read(cfg) {
      return readPage(browserPort(cfg), { urlIncludes: matchHost, sel: profile.messageSel || '' });
    },

    async checkin() {
      return { ok: false, detail: '签到在 checkin/checkin.mjs，走站点计划表' };
    },
  };
}
