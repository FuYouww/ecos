// lib/uia.mjs —— 封装 desktop-ai-bridge.ps1（Windows UIA + 剪贴板，零 token 操控）
import path from 'node:path';
import fs from 'node:fs';
import { run, readText, ensureDir, ROOT, warn, stripUiNoise } from './util.mjs';

export const UIA_PS1 = process.env.AI_BRIDGE_UIA_PS1 || 'C:/ecos\\tools\\desktop-ai-bridge.ps1';
const PS = 'powershell.exe';

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/** 把 {sw:'Ask'} / {kv:['Proc','Kimi']} 序列化成 PS 参数 */
function psArgs(list) {
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') out.push('-' + item);
    else if (item && item.kv) out.push(`-${item.kv[0]} ${psQuote(item.kv[1])}`);
  }
  return out.join(' ');
}

function buildCommand(list, { json = true } = {}) {
  const body = `& { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; & ${psQuote(UIA_PS1)} ${psArgs(list)}${json ? ' -Json' : ''} }`;
  return body;
}

function parseJsonLoose(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l.startsWith('{') && l.endsWith('}')) {
      try { return JSON.parse(l); } catch { }
    }
  }
  return null;
}

async function invoke(list, { json = true, timeoutMs = 300000 } = {}) {
  const cmd = buildCommand(list, { json });
  const r = await run(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { timeoutMs });
  if (r.timedOut) {
    return { ok: false, error: `UIA 桥超时（${Math.round(timeoutMs / 1000)}s）`, stdout: r.stdout, stderr: r.stderr };
  }
  const obj = json ? parseJsonLoose(r.stdout) : null;
  return { ok: r.code === 0, code: r.code, obj, stdout: r.stdout, stderr: r.stderr };
}

export function ps1Exists() { return fs.existsSync(UIA_PS1); }

/** 结构探测（不发送任何东西） */
export async function probe(proc, { timeoutMs = 60000 } = {}) {
  return invoke(['Probe', { kv: ['Proc', proc] }], { json: false, timeoutMs });
}

/** 读当前会话尾部 */
export async function readTail(proc, { tail = 40, timeoutMs = 60000 } = {}) {
  return invoke(['Read', { kv: ['Tail', String(tail)] }, { kv: ['Proc', proc] }], { json: true, timeoutMs });
}

/**
 * 提问并等回复。
 * @returns {Promise<{ok:boolean, text:string, seconds:number, chars:number, strategy:string, error?:string}>}
 */
export async function ask(proc, prompt, {
  waitReply = 240,
  match = '',
  newChat = false,
  stableSec = 4,
  strategy = 'auto',
  outFile = null,
  timeoutMs = null,
} = {}) {
  if (!ps1Exists()) return { ok: false, text: '', error: `UIA 桥脚本不存在: ${UIA_PS1}` };

  let promptFile = path.join(ROOT, 'state', 'tmp', `prompt-${Date.now()}.txt`);
  ensureDir(path.dirname(promptFile));
  fs.writeFileSync(promptFile, prompt, 'utf8');

  const outPath = outFile || path.join(ROOT, 'state', 'tmp', `reply-${Date.now()}.txt`);
  ensureDir(path.dirname(outPath));

  const list = [
    'Ask',
    { kv: ['File', promptFile] },
    { kv: ['Proc', proc] },
    { kv: ['WaitReply', String(waitReply)] },
    { kv: ['StableSec', String(stableSec)] },
    { kv: ['Strategy', strategy] },
    { kv: ['Out', outPath] },
  ];
  if (match) list.push({ kv: ['Match', match] });
  if (newChat) list.push('NewChat');

  const tmo = timeoutMs ?? (waitReply * 1000 + 90000);
  const r = await invoke(list, { json: true, timeoutMs: tmo });

  let text = r.obj?.text ?? '';
  if (!text && fs.existsSync(outPath)) text = readText(outPath, '');
  // 清理临时 prompt
  try { fs.unlinkSync(promptFile); } catch { }

  if (r.obj?.ok && text) {
    // UIA 读回的是无障碍树文本，开头必然带界面垃圾（「AI 生成可能有误 请核实」「规则：」「展开全部」）
    const cleaned = stripUiNoise(text);
    return { ok: true, text: cleaned.text, seconds: r.obj.seconds ?? 0, chars: cleaned.text.length, strategy: r.obj.strategy || '', uiNoise: cleaned.removed, raw: r.obj };
  }
  const why = r.obj ? '未读到增量回复（可能没发出去或回复为空）' : (r.timedOut ? '超时' : `桥返回码 ${r.code}`);
  if (r.stderr) warn('uia', r.stderr.slice(0, 600));
  return { ok: false, text, seconds: r.obj?.seconds ?? 0, chars: text.length, strategy: r.obj?.strategy || '', error: why, raw: r.obj };
}

/** 只发送不等待（签到那种点一下就完的用不上，留作扩展） */
export async function send(proc, text, { timeoutMs = 90000 } = {}) {
  const f = path.join(ROOT, 'state', 'tmp', `send-${Date.now()}.txt`);
  ensureDir(path.dirname(f));
  fs.writeFileSync(f, text, 'utf8');
  const r = await invoke(['Send', { kv: ['File', f] }, { kv: ['Proc', proc] }], { json: true, timeoutMs });
  try { fs.unlinkSync(f); } catch { }
  return { ok: r.ok, raw: r.obj, stderr: r.stderr };
}

/** 进程在不在 */
export async function procRunning(proc) {
  const r = await run(PS, ['-NoProfile', '-NonInteractive', '-Command',
    `$p = Get-Process -Name ${psQuote(proc)} -ErrorAction SilentlyContinue; if ($p) { ($p | Measure-Object).Count } else { 0 }`], { timeoutMs: 20000 });
  const n = parseInt(String(r.stdout).trim(), 10);
  return Number.isFinite(n) ? n : 0;
}
