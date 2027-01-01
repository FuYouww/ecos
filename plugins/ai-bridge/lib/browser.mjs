// lib/browser.mjs —— ai-bridge 自己的浏览器（2026-11-06 新增）
//
// 为什么要自己有：之前 web-* 通道借的是**抖音插件的无头 Edge**（9334 / douyin-duty\chrome-profile）。
// 无头 = 没有窗口 = 人看不见二维码 = 登录永远做不成；而且两家 profile 不通，登录态也不会共享。
// 所以：给 ai-bridge 一台**有头**的 Edge，独立端口 + 独立 profile，窗口看得见，扫码能扫。
//
// 端口：AIB_BROWSER_PORT > 9335（原来 9334 是抖音的，别再借）
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { ROOT } from './util.mjs';
import { isAlive, listTargets, openTab } from './cdp.mjs';

/** 用户日常用的 Edge profile（登录态在这）——只在 Edge 全关时才能带端口起它 */
export const MAIN_PROFILE_DIR = process.env.AIB_MAIN_EDGE_PROFILE
  || path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data');

export function profileDirOf(name) {
  return String(name).toLowerCase() === 'main' ? MAIN_PROFILE_DIR : PROFILE_DIR;
}

/** Edge 在不在跑（用来拦「同一 profile 起第二个实例」这件事） */
export async function edgeRunning() {
  try {
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "(Get-Process msedge -ErrorAction SilentlyContinue | Measure-Object).Count"], { encoding: 'utf8', timeout: 15000 });
    return Number(String(out).trim()) || 0;
  } catch { return -1; }
}


/** 专属 profile：和用户日常浏览器、抖音插件都不共用，登录一次长期有效 */
export const PROFILE_DIR = process.env.AIB_BROWSER_PROFILE || path.join(os.homedir(), '.dsh', 'cdp-bridge-profile');

export const DEFAULT_PORT = Number(process.env.AIB_BROWSER_PORT || 9335);

const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find(p => fs.existsSync(p)) || 'msedge.exe';

export async function status(port = DEFAULT_PORT) {
  const alive = await isAlive(port);
  if (!alive) return { ok: false, port, profile: PROFILE_DIR, alive: false, tabs: 0, detail: `CDP ${port} 没在听` };
  const tabs = (await listTargets(port)).filter(t => t.type === 'page');
  return { ok: true, port, profile: PROFILE_DIR, alive: true, tabs: tabs.length, pages: tabs.slice(0, 20).map(t => ({ title: t.title, url: t.url })) };
}

/**
 * 确保自己的浏览器在跑：活着就复用；没起就**有头**启动（看得见窗口，能扫码）。
 * @param {object} o
 * @param {number} [o.port]
 * @param {string[]} [o.open]  启动后要打开的页面
 * @param {boolean} [o.headless] 只用于无人值守场景，默认 false（有头）
 */
export async function ensure({ port = DEFAULT_PORT, open = [], headless = false, profile = 'own' } = {}) {
  const dir = profileDirOf(profile);
  if (String(profile).toLowerCase() === 'main') {
    // 2026-11-06 实测：Edge 已经在跑时，对同一个 user-data-dir 再起一个带端口的实例，
    // 会得到一个**空的"新设备"实例**（只有 edge://welcome-new-device），并不继承登录态，
    // 而且两个实例同时占用同一个 profile 有损坏风险。所以这里直接拒绝，不替人关浏览器。
    const n = await edgeRunning();
    if (n > 0) {
      return {
        ok: false, port, profile: dir, started: false,
        detail: `主 profile 正被 ${n} 个 Edge 进程占用。要复用你日常的登录态，必须**先自己把 Edge 全部关掉**，再跑这条命令——我不会替你关浏览器。`,
      };
    }
  }
  if (await isAlive(port)) {
    const tabs = [];
    for (const u of open) { try { await openTab(port, u); tabs.push(u); } catch { } }
    return { ok: true, port, started: false, detail: `复用已在跑的浏览器（${port}）`, opened: tabs };
  }
  fs.mkdirSync(dir, { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1500,1000',
    // 2026-11-07：这个 profile 被浏览器 Sync 同步进了 IDM 扩展，而本机没装 IDM，
    // 于是每次启动都会弹出 "Cannot launch IDM" 的整页错误把屏幕挡住（还点不掉）。
    // 对 agent 而言浏览器扩展全是噪音，直接禁用；需要某个扩展时再显式 --load-extension。
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
  ];
  if (headless) args.unshift('--headless=new');
  if (open.length) args.push(...open);
  const child = spawn(EDGE, args, { detached: true, stdio: 'ignore' });
  child.unref();

  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (await isAlive(port)) {
      const tabs = [];
      for (const u of open) { try { await openTab(port, u); tabs.push(u); } catch { } }
      return { ok: true, port, started: true, headless, detail: `已启动（${headless ? '无头' : '有头'}）: ${port} · profile ${PROFILE_DIR}`, opened: tabs };
    }
  }
  return { ok: false, port, started: false, detail: `启动失败：15 秒内 CDP ${port} 没起来（${EDGE}）` };
}

/** 把一批 URL 打开成标签页（用已在跑的浏览器） */
export async function openTabs(urls, port = DEFAULT_PORT) {
  if (!(await isAlive(port))) return { ok: false, detail: `CDP ${port} 没在听，先跑 browser` };
  const out = [];
  for (const u of urls) {
    try { const t = await openTab(port, u); out.push({ url: u, ok: true, id: t?.id }); }
    catch (e) { out.push({ url: u, ok: false, error: String(e?.message || e) }); }
  }
  return { ok: true, port, opened: out };
}
