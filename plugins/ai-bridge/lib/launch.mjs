// lib/launch.mjs —— 把桌面客户端「带 CDP 端口」重启，让它可被程序驱动
// 关键坑（2026-11-04 实测，别再用别的写法）：
//   1) Start-Process / cmd /c start 启动 Kimi、WorkBuddy 一律「进程 0、ExitCode=0、零日志」= 启动不了；
//      只有 Start-Process explorer.exe -ArgumentList '"<xxx.lnk>"'（等价双击）才真能起来。
//   2) Electron 单实例锁：必须先把所有相关进程收掉，再带 --remote-debugging-port 启动。
//   3) Kimi 会校验并拒绝未知 argv（带开关启动 → 直接退），所以 Kimi 只能无参启动，CDP 走不通。
import fs from 'node:fs';
import path from 'node:path';
import { run, sleep, ensureDir, ROOT, warn } from './util.mjs';
import { isAlive, version } from './cdp.mjs';

const PS = 'powershell.exe';
const LNK_DIR = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'ai-bridge-lnk');

const esc = (s) => String(s).replace(/'/g, "''");

/** 列出某个 exe 路径真正对应的进程（按路径匹配，避免同名误杀） */
export async function findProcs(exePath) {
  const p = String(exePath);
  const cmd = `Get-CimInstance Win32_Process -Filter "Name='${esc(path.basename(p))}'" | Where-Object { $_.ExecutablePath -eq '${esc(p)}' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
  const r = await run(PS, ['-NoProfile', '-NonInteractive', '-Command', `$ProgressPreference='SilentlyContinue'; ${cmd}`], { timeoutMs: 30000 });
  const s = String(r.stdout || '').trim();
  if (!s) return [];
  try {
    const j = JSON.parse(s);
    return Array.isArray(j) ? j : [j];
  } catch { return []; }
}

/** 进程里有没有已经带了调试端口 */
export function hasDebugSwitch(p) {
  return /--remote-debugging-port/.test(String(p.CommandLine || ''));
}

/** 优雅关闭一个进程树 */
export async function killTree(pid, { forceAfterMs = 4000 } = {}) {
  await run('taskkill', ['/PID', String(pid), '/T'], { timeoutMs: 15000 });
  const t0 = Date.now();
  while (Date.now() - t0 < forceAfterMs) {
    const alive = await run('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { timeoutMs: 10000 });
    if (!/\.exe/i.test(String(alive.stdout))) return { ok: true, forced: false };
    await sleep(400);
  }
  await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 15000 });
  await sleep(800);
  return { ok: true, forced: true };
}

/**
 * 用「快捷方式 + explorer」启动一个 exe（唯一在 Kimi / WorkBuddy 上实测有效的办法）。
 * 需要传参时必须走 lnk，因为 explorer 不接受裸参数串。
 */
export async function startViaExplorer(exe, args = [], { label = '', waitMs = 0 } = {}) {
  if (!exe || !fs.existsSync(exe)) return { ok: false, detail: `找不到可执行文件: ${exe}`, pid: 0 };
  ensureDir(LNK_DIR);
  const stamp = Date.now().toString(36);
  const lnk = path.join(LNK_DIR, `${path.basename(exe, '.exe')}-${stamp}.lnk`);
  const argLine = (args || []).join(' ');

  const mk = [
    '$ErrorActionPreference = "Stop"',
    '$ws = New-Object -ComObject WScript.Shell',
    `$s = $ws.CreateShortcut('${esc(lnk)}')`,
    `$s.TargetPath = '${esc(exe)}'`,
    `$s.Arguments = '${esc(argLine)}'`,
    `$s.WorkingDirectory = '${esc(path.dirname(exe))}'`,
    '$s.Save()',
    'Write-Output "ok"',
  ].join('; ');
  const r1 = await run(PS, ['-NoProfile', '-NonInteractive', '-Command', mk], { timeoutMs: 30000 });
  if (!/ok/.test(String(r1.stdout))) {
    return { ok: false, detail: '建快捷方式失败: ' + String(r1.stderr || r1.stdout).slice(0, 200), pid: 0, lnk };
  }

  const r2 = await run(PS, ['-NoProfile', '-NonInteractive', '-Command',
    `Start-Process explorer.exe -ArgumentList '"${lnk}"'`], { timeoutMs: 20000 });
  if (r2.code !== 0) warn('launch', 'explorer 启动返回非 0: ' + String(r2.stderr).slice(0, 160));

  const t0 = Date.now();
  while (Date.now() - t0 < Math.max(waitMs, 2500)) {
    await sleep(500);
    const procs = await findProcs(exe).catch(() => []);
    if (procs.length && Date.now() - t0 >= 2000) break;
  }
  const procs = await findProcs(exe).catch(() => []);
  return {
    ok: procs.length > 0,
    detail: procs.length ? `已启动 ${procs.length} 个进程（经快捷方式）` : 'explorer 已返回但进程没起来',
    pid: procs[0]?.ProcessId || 0,
    lnk,
    args: argLine,
  };
}

/**
 * 带调试端口重启客户端。
 * @returns {Promise<{ok:boolean, port:number, detail:string, steps:string[]}>}
 */
export async function relaunchWithCdp({ exe, port, label = '', waitMs = 45000, dry = false, extraArgs = [], method = 'explorer' }) {
  const steps = [];
  const say = (s) => { steps.push(s); };

  if (!exe || !fs.existsSync(exe)) {
    return { ok: false, port, detail: `找不到可执行文件: ${exe}`, steps };
  }
  if (await isAlive(port)) {
    say(`端口 ${port} 已有 CDP 在跑，无需重启`);
    return { ok: true, port, detail: 'already-alive', steps };
  }
  if (!(await canBindCheck(port))) {
    say(`端口 ${port} 被别的程序占着`);
    return { ok: false, port, detail: `端口 ${port} 被占用，换一个 --port`, steps };
  }

  const procs = await findProcs(exe);
  say(`找到 ${procs.length} 个 ${label || path.basename(exe)} 进程`);
  if (procs.filter(hasDebugSwitch).length) {
    say('已有进程带调试端口（但 /json/version 不通，可能端口不同），先全部收掉');
  }

  const args = [`--remote-debugging-port=${port}`, ...(extraArgs || [])];

  if (dry) {
    say(`[dry] 会关掉上面 ${procs.length} 个进程，然后用 --remote-debugging-port=${port} 重启`);
    say(`[dry] 启动方式: ${method === 'explorer' ? '快捷方式 + explorer（实测唯一有效）' : 'Start-Process'}`);
    return { ok: false, port, detail: 'dry-run', steps };
  }

  for (const p of procs) {
    await killTree(p.ProcessId);
    say(`已关闭 pid ${p.ProcessId}`);
  }
  await sleep(1200);

  let started;
  if (method === 'explorer') {
    started = await startViaExplorer(exe, args, { label });
    say(started.detail + (started.lnk ? `（lnk: ${path.basename(started.lnk)}）` : ''));
  } else {
    const pid = await startWithStartProcess(exe, args);
    started = { ok: !!pid, pid, detail: `Start-Process pid ${pid}` };
    say(started.detail);
  }

  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    if (await isAlive(port)) {
      const v = await version(port);
      say(`CDP 就绪: ${v?.Browser || 'ok'}`);
      return { ok: true, port, detail: v?.Browser || 'ready', steps };
    }
    await sleep(700);
  }
  say(`等待 ${waitMs}ms 端口仍未监听`);
  return {
    ok: false, port, detail: 'CDP 没起来（客户端可能忽略了这个开关，或被安全策略拦）',
    steps,
    hint: '若客户端拒绝未知开关（Kimi 就是），改走网页版通道 web-*',
  };
}

async function canBindCheck(port) {
  const net = await run('netstat', ['-ano', '-p', 'TCP'], { timeoutMs: 20000 });
  const re = new RegExp(`127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING`, 'i');
  return !re.test(String(net.stdout));
}

/** 备选启动方式（对浏览器 OK，对 Kimi/WorkBuddy 无效） */
async function startWithStartProcess(exe, args) {
  const argLine = args.map(a => `'${esc(a)}'`).join(',');
  const cmd = `$p = Start-Process -FilePath '${esc(exe)}' -ArgumentList @(${argLine}) -PassThru; $p.Id`;
  const r = await run(PS, ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeoutMs: 30000 });
  const id = parseInt(String(r.stdout).trim().split(/\s+/).pop(), 10);
  return Number.isFinite(id) ? id : 0;
}

/** 确保端口活着；不活就按配置重启（供 adapter.ensure() 用） */
export async function ensureCdp({ exe, port, label, autoRestart = false, method = 'explorer' }) {
  if (await isAlive(port)) return { ok: true, detail: 'alive', restarted: false };
  if (!autoRestart) return { ok: false, detail: 'not-alive', restarted: false };
  const r = await relaunchWithCdp({ exe, port, label, method });
  return { ok: r.ok, detail: r.detail, restarted: true, steps: r.steps };
}
