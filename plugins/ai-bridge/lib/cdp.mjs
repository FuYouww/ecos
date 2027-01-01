// lib/cdp.mjs —— 零依赖 Chrome DevTools Protocol 客户端（Node 22 内置 WebSocket）
import { warn } from './util.mjs';

async function httpJson(port, p, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function version(port) { return httpJson(port, '/json/version'); }
export async function listTargets(port) { return (await httpJson(port, '/json/list')) || []; }

/** 端口上有没有活的 CDP */
export async function isAlive(port, timeoutMs = 1200) {
  const v = await version(port);
  return !!(v && v.webSocketDebuggerUrl);
}

export class CDPSession {
  constructor(ws, meta = {}) {
    this.ws = ws;
    this.meta = meta;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
  }

  static async connect(wsUrl, { timeoutMs = 5000 } = {}) {
    if (typeof WebSocket !== 'function') throw new Error('当前 Node 没有内置 WebSocket（需 >= 22）');
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error('CDP WebSocket 连接失败: ' + (e?.message || 'error'))); }, { once: true });
    });
    const s = new CDPSession(ws);
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id != null && s.pending.has(msg.id)) {
        const { resolve, reject, timer } = s.pending.get(msg.id);
        s.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`CDP ${msg.error.message || 'error'}`));
        else resolve(msg.result);
      }
    });
    ws.addEventListener('close', () => {
      s.closed = true;
      for (const [, v] of s.pending) { clearTimeout(v.timer); v.reject(new Error('CDP 连接已关闭')); }
      s.pending.clear();
    });
    return s;
  }

  /** 找一个页面 target 并连上它 */
  static async attach(port, { urlIncludes = null, titleIncludes = null, preferVisible = true, timeoutMs = 8000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = [];
    while (Date.now() < deadline) {
      const targets = await listTargets(port);
      last = targets;
      const pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
      let pick = pages;
      if (urlIncludes) pick = pick.filter(t => String(t.url).includes(urlIncludes));
      if (titleIncludes) pick = pick.filter(t => String(t.title).includes(titleIncludes));
      if (!pick.length && !urlIncludes && !titleIncludes) pick = pages;
      if (pick.length) {
        // 选可见的那个（Electron 会有隐藏的 __hidden 页面）
        const sorted = pick.slice().sort((a, b) => {
          const av = String(a.url).includes('__hidden') ? 1 : 0;
          const bv = String(b.url).includes('__hidden') ? 1 : 0;
          return av - bv;
        });
        const t = preferVisible ? sorted[0] : pick[0];
        const s = await CDPSession.connect(t.webSocketDebuggerUrl);
        s.meta = { port, target: t };
        return s;
      }
      await new Promise(r => setTimeout(r, 400));
    }
    const brief = last.slice(0, 6).map(t => `${t.type}:${String(t.title).slice(0, 24)}`).join(' | ') || '无 target';
    throw new Error(`端口 ${port} 上没有匹配的页面 target（现有: ${brief}）`);
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时 ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  /** 在当前页执行 JS，返回可序列化值 */
  async eval(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 20000 } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('页面 JS 异常: ' + (d.exception?.description || d.text || 'unknown'));
    }
    return r.result?.value;
  }

  /** 轮询直到 fn 返回真值 */
  async waitUntil(fn, { timeoutMs = 30000, intervalMs = 500, label = '条件' } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      let v = null;
      try { v = await fn(); } catch (e) { warn('cdp', String(e.message)); }
      if (v) return v;
      await new Promise(r => setTimeout(r, intervalMs));
    }
    throw new Error(`等待${label}超时（${timeoutMs}ms）`);
  }

  close() {
    try { this.ws.close(); } catch { }
    this.closed = true;
  }
}

/** 打开一个新的标签页（用于签到这种要跳页的场景） */
export async function openTab(port, url) {
  const r = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).catch(() => null);
  if (r && r.ok) return r.json();
  return null;
}

export async function closeTab(port, id) {
  await fetch(`http://127.0.0.1:${port}/json/close/${id}`).catch(() => null);
}
