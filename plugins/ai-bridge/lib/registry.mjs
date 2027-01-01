// lib/registry.mjs —— 客户端注册表：内置默认 + state/registry.json 覆盖 + adapter 自述合并
import path from 'node:path';
import fs from 'node:fs';
import { ROOT, STATE_DIR, readJson, writeJson, ensureDir, nowISO } from './util.mjs';

export const REGISTRY_PATH = path.join(STATE_DIR, 'registry.json');
export const CLIENTS_DIR = path.join(ROOT, 'clients');

/** 内置默认（adapter 里也可以声明，这里只放用户可改的那部分） */
const DEFAULTS = {
  'doubao-desktop': {
    enabled: true,
    transport: 'uia',
    label: '豆包桌面客户端',
    proc: 'Doubao',
    exe: '',
    match: '^(发消息|发送消息|输入|问点什么|有问题尽管问|How can I help|Message|Send a message)',
  },
  'kimi-desktop': {
    enabled: true,
    transport: 'deskvision',
    label: 'Kimi 桌面客户端（视觉通道）',
    proc: 'Kimi',
    exe: '__HOME__\\AppData\\Local\\Programs\\kimi-desktop\\Kimi.exe',
    port: 9331,
    urlIncludes: '',
    match: '^输入',
  },
  'workbuddy-desktop': {
    enabled: true,
    transport: 'cdp',
    label: 'WorkBuddy 桌面客户端',
    proc: 'WorkBuddy',
    exe: 'E:\\workbudy\\WorkBuddy\\WorkBuddy.exe',
    port: 9332,
    urlIncludes: '',
    match: '',
  },
  'claude-cli': {
    enabled: true,
    transport: 'cli',
    label: 'Claude Code CLI（headless，计费）',
    command: 'claude',
    model: '',
    allowedTools: 'Read,Glob,Grep',
    addDirs: ['C:/ecos\\workspace'],
  },
  'edge-browser': {
    enabled: true,
    transport: 'cdp',
    label: 'Edge 浏览器（CDP）',
    proc: 'msedge',
    exe: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    port: Number(process.env.AIB_BROWSER_PORT || 9335),
  },
};

function readOverrides() {
  return readJson(REGISTRY_PATH, { version: 1, clients: {} });
}

/** 合并后的配置：DEFAULTS <- state/registry.json <- adapter.defaults */
export function configFor(id, adapterDefaults = {}) {
  const ov = readOverrides();
  const base = DEFAULTS[id] || {};
  return { id, ...base, ...adapterDefaults, ...(ov.clients?.[id] || {}) };
}

export function saveOverride(id, patch) {
  const ov = readOverrides();
  ov.version = ov.version || 1;
  ov.updatedAt = nowISO();
  ov.clients = ov.clients || {};
  ov.clients[id] = { ...(ov.clients[id] || {}), ...patch };
  writeJson(REGISTRY_PATH, ov);
  return ov.clients[id];
}

/** 动态加载 clients/*.client.mjs —— 新客户端 = 丢一个文件进来，不用改这里 */
export async function loadAdapters() {
  ensureDir(CLIENTS_DIR);
  const files = fs.readdirSync(CLIENTS_DIR).filter(f => f.endsWith('.client.mjs')).sort();
  const out = [];
  for (const f of files) {
    const full = path.join(CLIENTS_DIR, f);
    try {
      const mod = await import('file://' + full.replace(/\\/g, '/'));
      const a = mod.default;
      if (!a || !a.id) { console.warn(`[registry] 跳过 ${f}：缺 id`); continue; }
      out.push({ ...a, file: full });
    } catch (e) {
      console.warn(`[registry] 加载 ${f} 失败: ${e.message}`);
    }
  }
  return out;
}

/** 拿所有客户端 + 合并配置 + 实时状态 */
export async function resolveClients({ withStatus = false, ids = null } = {}) {
  const adapters = await loadAdapters();
  const list = [];
  for (const a of adapters) {
    if (ids && !ids.includes(a.id)) continue;
    const cfg = configFor(a.id, a.defaults || {});
    const cli = { ...a, cfg };
    if (withStatus) {
      try { cli.state = await a.status(cfg); } catch (e) { cli.state = { ready: false, detail: 'status() 抛错: ' + e.message }; }
    }
    list.push(cli);
  }
  list.sort((x, y) => (x.order ?? 100) - (y.order ?? 100));
  return list;
}

/** 打印一行状态表用的紧凑文本 */
export function shortState(st) {
  if (!st) return '?';
  if (st.ready) return '✅ ' + (st.detail || 'ready');
  return '⛔ ' + (st.detail || 'not ready') + (st.hint ? ` → ${st.hint}` : '');
}
