// lib/deskvision.mjs —— 桌面「视觉 + 键鼠」通道（DPI 感知）
//
// 为什么存在：Kimi / WorkBuddy 是 Electron 且没开渲染进程无障碍——
//   · UIA 全盲（Kimi 14 个控件、WorkBuddy 3 个，0 个 Document 节点）；
//   · CDP 被 argv 校验封死（加 --remote-debugging-port 进程直接 0）。
// 所以只能「看见 + 点中」。判读答案交给读图的人（模型），这里不做 OCR、不假装拿到文字。
//
// 2026-11-06 实测踩坑（写之前先读）：
//   1. PowerShell 默认不是 DPI-aware。SetCursorPos 收到的是逻辑坐标，系统再乘缩放系数 →
//      点偏一个固定比例，界面毫无反应。必须先 SetProcessDpiAwarenessContext(PerMonitorV2=-4)。
//      本机：屏幕物理 2880x1800，Kimi 窗口 2626x1612。
//   2. 快捷键只对前台窗口生效。点之前先 ShowWindow + SetForegroundWindow，并核对
//      GetForegroundWindow() 是否真的是它。
//   3. 坐标用**窗口内相对比例**（0..1）存，别存绝对像素——窗口一挪就全废。
//   4. 用剪贴板 + Ctrl+V 打字，别用 SendKeys 逐字敲中文。
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { run, ensureDir, ROOT, warn } from './util.mjs';

const PS = 'powershell.exe';

const PRELUDE = String.raw`$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class DV {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public struct RECT { public int L,T,R,B; }
}
'@
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
[void][DV]::SetProcessDpiAwarenessContext([IntPtr](-4))
`;

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

async function ps(script, { timeoutMs = 90000 } = {}) {
  const r = await run(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PRELUDE + script], { timeoutMs });
  return r;
}

const FOCUS = (proc) => `
$p = Get-Process -Name ${psQuote(proc)} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output 'NO_WINDOW'; exit 2 }
$h = $p.MainWindowHandle
[void][DV]::ShowWindow($h, 9)
[void][DV]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 420
$fg = [DV]::GetForegroundWindow()
$r = New-Object DV+RECT
[void][DV]::GetWindowRect($h, [ref]$r)
Write-Output ("RECT {0},{1},{2},{3} FG={4} HWND={5}" -f $r.L, $r.T, ($r.R-$r.L), ($r.B-$r.T), ($fg.ToInt64() -eq $h.ToInt64()), $h)
`;

/** 找窗口、提到前台、拿窗口矩形的物理像素 */
export async function focusWindow(proc) {
  const r = await ps(FOCUS(proc), { timeoutMs: 30000 });
  const out = String(r.stdout || '');
  const m = out.match(/RECT (-?\d+),(-?\d+),(\d+),(\d+) FG=(\w+) HWND=(-?\d+)/);
  if (!m) return { ok: false, error: out.includes('NO_WINDOW') ? `${proc} 没在运行（找不到主窗口）` : `找不到窗口: ${out.trim().slice(0, 200)}` };
  const [, L, T, W, H, fg, hwnd] = m;
  return { ok: true, left: +L, top: +T, width: +W, height: +H, foreground: fg === 'True', hwnd: +hwnd };
}

/** 已拿到窗口矩形后直接截（不再重复找窗口——每次 spawn 一个 powershell 要 1~2 秒） */
export async function captureAt(win, { region = null, out = null, tag = 'shot' } = {}) {
  const rx = region ? Math.round(win.width * region.x) : 0;
  const ry = region ? Math.round(win.height * region.y) : 0;
  const rw = region ? Math.round(win.width * (region.w ?? 1)) : win.width;
  const rh = region ? Math.round(win.height * (region.h ?? 1)) : win.height;
  const outPath = out || path.join(ROOT, 'state', 'tmp', `${tag}-${Date.now()}.png`);
  ensureDir(path.dirname(outPath));
  const script = `
$bmp = New-Object System.Drawing.Bitmap ${rw},${rh}
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${win.left + rx},${win.top + ry},0,0,(New-Object System.Drawing.Size ${rw},${rh}))
$bmp.Save(${psQuote(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output "SAVED"
`;
  const r = await ps(script, { timeoutMs: 30000 });
  if (!String(r.stdout || '').includes('SAVED')) return { ok: false, error: `截图失败: ${String(r.stderr || '').slice(0, 300)}` };
  return { ok: true, path: outPath, bytes: fs.statSync(outPath).size, width: rw, height: rh };
}

/** 截窗口（可选裁剪区域，全部用窗口内相对比例 0..1） */
export async function capture(proc, { region = null, out = null } = {}) {
  const win = await focusWindow(proc);
  if (!win.ok) return { ok: false, error: win.error };

  const rx = region ? Math.round(win.width * region.x) : 0;
  const ry = region ? Math.round(win.height * region.y) : 0;
  const rw = region ? Math.round(win.width * (region.w ?? 1)) : win.width;
  const rh = region ? Math.round(win.height * (region.h ?? 1)) : win.height;
  const outPath = out || path.join(ROOT, 'state', 'tmp', `shot-${proc}-${Date.now()}.png`);
  ensureDir(path.dirname(outPath));

  const script = `
$bmp = New-Object System.Drawing.Bitmap ${rw},${rh}
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${win.left + rx},${win.top + ry},0,0,(New-Object System.Drawing.Size ${rw},${rh}))
$bmp.Save(${psQuote(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output "SAVED"
`;
  const r = await ps(script, { timeoutMs: 30000 });
  if (!String(r.stdout || '').includes('SAVED')) return { ok: false, error: `截图失败: ${String(r.stderr || '').slice(0, 300)}` };
  const bytes = fs.statSync(outPath).size;
  return { ok: true, path: outPath, bytes, width: rw, height: rh, win };
}

/** 在窗口内相对比例处点击（已拿到 win 时用这个，省一次找窗口） */
export async function clickAt(win, fx, fy) {
  const x = win.left + Math.round(win.width * fx);
  const y = win.top + Math.round(win.height * fy);
  const script = `
[void][DV]::SetCursorPos(${x},${y})
Start-Sleep -Milliseconds 160
[void][DV]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
Start-Sleep -Milliseconds 90
[void][DV]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
Write-Output ("CLICK {0},{1}" -f ${x},${y})
`;
  const r = await ps(script, { timeoutMs: 30000 });
  return { ok: String(r.stdout || '').includes('CLICK'), x, y, error: String(r.stderr || '').slice(0, 200) };
}

/** 在窗口内相对比例处点击（按进程名，内部先找窗口） */
export async function click(proc, fx, fy) {
  const win = await focusWindow(proc);
  if (!win.ok) return { ok: false, error: win.error };
  const r = await clickAt(win, fx, fy);
  return { ...r, win };
}

/** 覆盖输入框内容（先全选删除，再剪贴板粘贴）并回车提交 */
export async function typeAndSend(proc, text, { enter = true } = {}) {
  ensureDir(path.join(ROOT, 'state', 'tmp'));
  const script = `
Start-Sleep -Milliseconds 120
[System.Windows.Forms.SendKeys]::SendWait("^a")
Start-Sleep -Milliseconds 150
[System.Windows.Forms.SendKeys]::SendWait("{DEL}")
Start-Sleep -Milliseconds 200
Set-Clipboard -Value ${psQuote(text)}
Start-Sleep -Milliseconds 120
[System.Windows.Forms.SendKeys]::SendWait("^v")
Start-Sleep -Milliseconds 600
${enter ? '[System.Windows.Forms.SendKeys]::SendWait("{ENTER}")' : ''}
Write-Output "TYPED"
`;
  const r = await ps(script, { timeoutMs: 45000 });
  return { ok: String(r.stdout || '').includes('TYPED'), error: String(r.stderr || '').slice(0, 300) };
}

/**
 * 填输入框并发送，**带自证**：靠「输入框那一条」的像素变化判断文字真的进去了。
 *
 * 为什么必须自证 + 为什么有两个候选点：2026-11-06 实测过三次「以为发出去了、其实点歪了」——
 *   有对话时输入框沉在底部（fy≈0.86），空会话时浮在屏幕中间（fy≈0.55）。
 *   点歪时 ^a 会选中整页、^v 什么也不发生，而旧对话还挂在屏幕上，看上去像成功。
 * 所以：先试底部，不行再试中间；每个候选点自带自己的取样条。
 */
async function fillAndSendLegacy(win, profile, text, { enter = true } = {}) {
  const defaultCands = [
    { fx: 0.588, fy: 0.552, strip: { x: 0.2, y: 0.44, w: 0.75, h: 0.22 } },  // 空会话：输入框在中间
    { fx: 0.588, fy: 0.86, strip: { x: 0.2, y: 0.78, w: 0.75, h: 0.16 } },   // 有对话：输入框沉到底部
  ];
  const cands = (profile.composerCandidates || defaultCands).map(c => {
    const strip = c.strip || { x: 0.2, y: c.fy - 0.08, w: 0.75, h: 0.16 };
    return [
      win.left + Math.round(win.width * c.fx),
      win.top + Math.round(win.height * c.fy),
      win.left + Math.round(win.width * strip.x),
      win.top + Math.round(win.height * strip.y),
      Math.round(win.width * strip.w),
      Math.round(win.height * strip.h),
    ];
  });
  const candPS = cands.map(c => `@(${c.join(',')})`).join(', ');

  const script = `
function Get-StripDiff($x,$y,$w,$h,$prevBmp) {
  $b = New-Object System.Drawing.Bitmap $w,$h
  $gg = [System.Drawing.Graphics]::FromImage($b)
  $gg.CopyFromScreen($x,$y,0,0,(New-Object System.Drawing.Size $w,$h))
  $gg.Dispose()
  if ($null -eq $prevBmp) { return @($b, 0) }
  $d = 0
  for ($yy = 0; $yy -lt $h; $yy += 9) {
    for ($xx = 0; $xx -lt $w; $xx += 9) {
      $c1 = $b.GetPixel($xx,$yy); $c2 = $prevBmp.GetPixel($xx,$yy)
      if (([Math]::Abs($c1.R-$c2.R)+[Math]::Abs($c1.G-$c2.G)+[Math]::Abs($c1.B-$c2.B)) -gt 40) { $d++ }
    }
  }
  return @($b, $d)
}
$cands = @(${candPS})
$ok = $false
$used = -1
$diffLast = 0
foreach ($c in $cands) {
  $cx = $c[0]; $cy = $c[1]; $sx = $c[2]; $sy = $c[3]; $sw = $c[4]; $sh = $c[5]
  $used++
  [void][DV]::SetCursorPos($cx,$cy)
  Start-Sleep -Milliseconds 200
  [void][DV]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 90
  [void][DV]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 400
  # 先清空，再拍「之前」——否则 ^a 选中整页造成的高亮会被当成「文字进去了」（假阳性，2026-11-06 踩过）
  [System.Windows.Forms.SendKeys]::SendWait("^a")
  Start-Sleep -Milliseconds 100
  [System.Windows.Forms.SendKeys]::SendWait("{DEL}")
  Start-Sleep -Milliseconds 250
  $r0 = Get-StripDiff $sx $sy $sw $sh $null
  $before = $r0[0]
  Set-Clipboard -Value ${psQuote(text)}
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait("^v")
  $hit = $false
  for ($t = 0; $t -lt 10; $t++) {
    Start-Sleep -Milliseconds 250
    $r1 = Get-StripDiff $sx $sy $sw $sh $before
    $after = $r1[0]
    $diffLast = $r1[1]
    $before.Dispose()
    $before = $after
    if ($diffLast -gt 30) { $hit = $true; break }
  }
  $before.Dispose()
  if ($hit) { $ok = $true; break }
}
Write-Output ("FILL ok={0} cand={1} diff={2}" -f $ok, $used, $diffLast)
`;
  const r = await ps(script, { timeoutMs: 90000 });
  const m = String(r.stdout || '').match(/FILL ok=(\w+) cand=(-?\d+) diff=(\d+)/);
  const ok = m && m[1] === 'True';
  if (!ok) return { ok: false, error: `文字没进输入框（两个布局都试了，最大差异 ${m ? m[3] : '?'} 点）｜PS: ${String(r.stderr || r.stdout || '').replace(/\s+/g, ' ').slice(0, 300)}` };

  if (enter) {
    const r2 = await ps(`[System.Windows.Forms.SendKeys]::SendWait("{ENTER}"); Write-Output SENT`, { timeoutMs: 20000 });
    if (!String(r2.stdout || '').includes('SENT')) return { ok: false, error: '回车没发出去：' + String(r2.stderr || '').slice(0, 200) };
  }
  return { ok: true, candidate: m ? +m[2] : -1 };
}

/**
 * 填输入框并发送 —— v2（2026-11-06 复测后重写）
 *
 * 这一版解决三件事：
 *  1. **长材料会变附件卡**：粘贴 2700 字后 Kimi 把内容转成「TXT 7.88 KB」卡片，**回车不发送**。
 *     → 回车后必须验证草稿清空；没清空就去找那颗发送按钮点它。
 *  2. **残留草稿污染**：上一轮没发出去的卡片会留在输入框里。
 *     → 每次先 ^a + DEL 清空，再拍基线；清不干净就不发、直接报错。
 *  3. **假阳性**：^a 选中整页会让像素变化，被当成"文字进去了"。
 *     → 基线必须在 ^a/DEL **之后**拍。
 *
 * 判据用「墨量」（输入框那条里暗像素的个数）：空输入框≈个位数，有字/有卡片→几十上百，发出去后又回落。
 */
/** 量一块区域的「墨量」（暗像素个数）：空输入框≈个位数，有字/有附件卡→几十上百 */
export async function countInk(win, region) {
  const x = win.left + Math.round(win.width * region.x);
  const y = win.top + Math.round(win.height * region.y);
  const w = Math.round(win.width * region.w);
  const h = Math.round(win.height * region.h);
  const r = await ps(`
$b = New-Object System.Drawing.Bitmap ${w},${h}
$g = [System.Drawing.Graphics]::FromImage($b)
$g.CopyFromScreen(${x},${y},0,0,(New-Object System.Drawing.Size ${w},${h}))
$g.Dispose()
$n = 0
for ($yy = 0; $yy -lt ${h}; $yy += 6) { for ($xx = 0; $xx -lt ${w}; $xx += 6) { $p = $b.GetPixel($xx,$yy); if (($p.R+$p.G+$p.B) -lt 300) { $n++ } } }
$b.Dispose()
Write-Output ("INK {0}" -f $n)
`, { timeoutMs: 30000 });
  const m = String(r.stdout || '').match(/INK (\d+)/);
  return m ? +m[1] : -1;
}

export async function fillAndSendV2(win, profile, text, { enter = true } = {}) {
  const defaultCands = [
    { fx: 0.588, fy: 0.552, strip: { x: 0.2, y: 0.44, w: 0.75, h: 0.22 } },  // 空会话：输入框在中间
    { fx: 0.588, fy: 0.86, strip: { x: 0.2, y: 0.78, w: 0.75, h: 0.16 } },   // 有对话：输入框沉到底部
  ];
  const cands = (profile.composerCandidates || defaultCands).map(c => {
    const strip = c.strip || { x: 0.2, y: c.fy - 0.08, w: 0.75, h: 0.16 };
    return [
      win.left + Math.round(win.width * c.fx),
      win.top + Math.round(win.height * c.fy),
      win.left + Math.round(win.width * strip.x),
      win.top + Math.round(win.height * strip.y),
      Math.round(win.width * strip.w),
      Math.round(win.height * strip.h),
    ];
  });
  // 用 JSON 传参数组：PowerShell 里 @(@(1,2),@(3,4)) 会被拍平成一串标量，
  // $c[0] 就成了标量本身 —— 点击坐标全错、Get-Ink 量到 0（2026-11-06 卡了很久就是这个）
  const candPS = psQuote(JSON.stringify(cands));

  const script = `
function Get-Ink($x,$y,$w,$h) {
  $b = New-Object System.Drawing.Bitmap $w,$h
  $gg = [System.Drawing.Graphics]::FromImage($b)
  $gg.CopyFromScreen($x,$y,0,0,(New-Object System.Drawing.Size $w,$h))
  $gg.Dispose()
  $n = 0
  for ($yy = 0; $yy -lt $h; $yy += 6) {
    for ($xx = 0; $xx -lt $w; $xx += 6) {
      $p = $b.GetPixel($xx,$yy)
      if (($p.R + $p.G + $p.B) -lt 300) { $n++ }
    }
  }
  $b.Dispose()
  return $n
}
function Find-Send($x,$y,$w,$h) {
  $b = New-Object System.Drawing.Bitmap $w,$h
  $gg = [System.Drawing.Graphics]::FromImage($b)
  $gg.CopyFromScreen($x,$y,0,0,(New-Object System.Drawing.Size $w,$h))
  $gg.Dispose()
  $sx = 0.0; $sy = 0.0; $n = 0
  for ($yy = 0; $yy -lt $h; $yy += 3) {
    for ($xx = [int]($w * 0.62); $xx -lt $w; $xx += 3) {
      $p = $b.GetPixel($xx,$yy)
      if (($p.R + $p.G + $p.B) -lt 200) { $sx += $xx; $sy += $yy; $n++ }
    }
  }
  $b.Dispose()
  if ($n -lt 25) { return $null }
  return @(($x + [int]($sx / $n)), ($y + [int]($sy / $n)), $n)
}
$cands = ${candPS} | ConvertFrom-Json
$ok = $false
$cand = -1
$sent = '-'
$inkBase = 0; $inkIn = 0; $inkAfter = 0; $btnHits = 0
foreach ($c in $cands) {
  $cx = $c[0]; $cy = $c[1]; $sx = $c[2]; $sy = $c[3]; $sw = $c[4]; $sh = $c[5]
  $cand++
  [void][DV]::SetCursorPos($cx,$cy)
  Start-Sleep -Milliseconds 200
  [void][DV]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 90
  [void][DV]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 350
  # 清空残留草稿（含上一轮的附件卡），再拍基线
  [System.Windows.Forms.SendKeys]::SendWait("^a")
  Start-Sleep -Milliseconds 120
  [System.Windows.Forms.SendKeys]::SendWait("{DEL}")
  Start-Sleep -Milliseconds 300
  $inkBase = Get-Ink $sx $sy $sw $sh
  if ($inkBase -gt 60) { continue }   # 清不干净就别发，换下一个布局
  Set-Clipboard -Value ${psQuote(text)}
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait("^v")
  $inkIn = $inkBase
  for ($t = 0; $t -lt 12; $t++) {
    Start-Sleep -Milliseconds 250
    $inkIn = Get-Ink $sx $sy $sw $sh
    if ($inkIn -gt ($inkBase + 25)) { break }
  }
  if ($inkIn -le ($inkBase + 25)) { continue }   # 字没进去，换下一个布局
  # 先按回车
  [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
  Start-Sleep -Milliseconds 900
  $inkAfter = Get-Ink $sx $sy $sw $sh
  if ($inkAfter -le ($inkBase + 15)) { $ok = $true; $sent = 'enter'; break }
  # 回车没发出去（长材料变附件卡）→ 找发送按钮点它
  for ($k = 0; $k -lt 2; $k++) {
    $pos = Find-Send $sx $sy $sw $sh
    if ($null -eq $pos) { break }
    $btnHits += $pos[2]
    [void][DV]::SetCursorPos($pos[0], $pos[1])
    Start-Sleep -Milliseconds 160
    [void][DV]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 90
    [void][DV]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 900
    $inkAfter = Get-Ink $sx $sy $sw $sh
    if ($inkAfter -le ($inkBase + 15)) { $ok = $true; $sent = 'button'; break }
  }
  if ($ok) { break }
}
Write-Output ("FILL ok={0} cand={1} sent={2} base={3} in={4} after={5} btn={6}" -f $ok, $cand, $sent, $inkBase, $inkIn, $inkAfter, $btnHits)
`;
  const r = await ps(script, { timeoutMs: 120000 });
  const out = String(r.stdout || '');
  const m = out.match(/FILL ok=(\w+) cand=(-?\d+) sent=(\S+) base=(\d+) in=(\d+) after=(\d+) btn=(\d+)/);
  const ok = m && m[1] === 'True';
  if (!ok) {
    const detail = m ? `基线墨量 ${m[4]} / 放入后 ${m[5]} / 发送后 ${m[6]}` : out.replace(/\s+/g, ' ').slice(0, 200);
    return { ok: false, error: `没发出去（${detail}）｜PS: ${String(r.stderr || '').replace(/\s+/g, ' ').slice(0, 300)}` };
  }

  return { ok: true, candidate: m ? +m[2] : -1, sentBy: m ? m[3] : '-', ink: { base: +m[4], in: +m[5], after: +m[6] } };
}

/**
 * 把一句话送进输入框并发出 —— v3，**不用数组、不做 JSON 往返**，一个候选点一段脚本。
 *
 * 为什么 v2 不行：把多候选塞进 PowerShell 数组再取 $c[0] 一直出岔子（值全成 0、点击坐标准全错），
 * 排查比重写贵。v3 把坐标直接烘进脚本字面量，机器简单。
 *
 * 判据仍然是**墨量**：清空后拍基线 → 粘贴后墨量必须上升 → 发送后墨量必须回落。
 * 回落有两种路径：回车（普通消息），或点发送按钮（长材料会变成附件卡，回车不发送）。
 */
export async function fillAndSend(win, profile, text, { enter = true } = {}) {
  const cands = profile.composerCandidates || [
    { fx: 0.588, fy: 0.552, strip: { x: 0.2, y: 0.44, w: 0.75, h: 0.22 } },
    { fx: 0.588, fy: 0.86, strip: { x: 0.2, y: 0.78, w: 0.75, h: 0.16 } },
  ];

  const attempts = [];
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const strip = c.strip || { x: 0.2, y: c.fy - 0.08, w: 0.75, h: 0.16 };
    const cx = win.left + Math.round(win.width * c.fx);
    const cy = win.top + Math.round(win.height * c.fy);
    const sx = win.left + Math.round(win.width * strip.x);
    const sy = win.top + Math.round(win.height * strip.y);
    const sw = Math.round(win.width * strip.w);
    const sh = Math.round(win.height * strip.h);

    const script = `
function Get-Ink($x,$y,$w,$h) {
  $b = New-Object System.Drawing.Bitmap $w,$h
  $g = [System.Drawing.Graphics]::FromImage($b)
  $g.CopyFromScreen($x,$y,0,0,(New-Object System.Drawing.Size $w,$h))
  $g.Dispose()
  $n = 0
  for ($yy = 0; $yy -lt $h; $yy += 6) { for ($xx = 0; $xx -lt $w; $xx += 6) { $p = $b.GetPixel($xx,$yy); if (($p.R+$p.G+$p.B) -lt 300) { $n++ } } }
  $b.Dispose()
  return $n
}
$sx = ${sx}; $sy = ${sy}; $sw = ${sw}; $sh = ${sh}
[void][DV]::SetCursorPos(${cx},${cy})
Start-Sleep -Milliseconds 250
[void][DV]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
Start-Sleep -Milliseconds 100
[void][DV]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
Start-Sleep -Milliseconds 400
[System.Windows.Forms.SendKeys]::SendWait("^a")
Start-Sleep -Milliseconds 120
[System.Windows.Forms.SendKeys]::SendWait("{DEL}")
Start-Sleep -Milliseconds 350
$base = Get-Ink $sx $sy $sw $sh
Set-Clipboard -Value ${psQuote(text)}
Start-Sleep -Milliseconds 150
[System.Windows.Forms.SendKeys]::SendWait("^v")
$ink = $base
for ($t = 0; $t -lt 12; $t++) {
  Start-Sleep -Milliseconds 250
  $ink = Get-Ink $sx $sy $sw $sh
  if ($ink -gt ($base + 20)) { break }
}
if ($ink -le ($base + 20)) { Write-Output ("R base={0} ink={1} sent=none" -f $base, $ink); exit 0 }
[System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
Start-Sleep -Milliseconds 1000
$out = Get-Ink $sx $sy $sw $sh
if ($out -le ($base + 20)) { Write-Output ("R base={0} ink={1} out={2} sent=enter" -f $base, $ink, $out); exit 0 }
# 回车没发出去（长材料变附件卡）→ 在输入框右侧找那颗深色圆按钮点它
$b2 = New-Object System.Drawing.Bitmap $sw,$sh
$g2 = [System.Drawing.Graphics]::FromImage($b2)
$g2.CopyFromScreen($sx,$sy,0,0,(New-Object System.Drawing.Size $sw,$sh))
$g2.Dispose()
$ax = 0.0; $ay = 0.0; $an = 0
for ($yy = 0; $yy -lt $sh; $yy += 3) { for ($xx = [int]($sw * 0.62); $xx -lt $sw; $xx += 3) { $p = $b2.GetPixel($xx,$yy); if (($p.R+$p.G+$p.B) -lt 200) { $ax += $xx; $ay += $yy; $an++ } } }
$b2.Dispose()
if ($an -ge 20) {
  [void][DV]::SetCursorPos(($sx + [int]($ax / $an)), ($sy + [int]($ay / $an)))
  Start-Sleep -Milliseconds 200
  [void][DV]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 100
  [void][DV]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 1000
  $out2 = Get-Ink $sx $sy $sw $sh
  if ($out2 -le ($base + 20)) { Write-Output ("R base={0} ink={1} out={2} sent=button" -f $base, $ink, $out2); exit 0 }
  Write-Output ("R base={0} ink={1} out={2} sent=none btn={3}" -f $base, $ink, $out2, $an); exit 0
}
Write-Output ("R base={0} ink={1} out={2} sent=none nobtn" -f $base, $ink, $out); exit 0
`;
    const r = await ps(script, { timeoutMs: 90000 });
    const line = (String(r.stdout || '').match(/R .*/) || [''])[0];
    const m = line.match(/base=(\d+) ink=(\d+)(?: out=(\d+))? sent=(\S+)/);
    const att = { cand: i, base: m ? +m[1] : -1, ink: m ? +m[2] : -1, out: m && m[3] ? +m[3] : null, sent: m ? m[4] : '?', raw: line, stderr: String(r.stderr || '').slice(0, 200) };
    attempts.push(att);
    if (att.sent === 'enter' || att.sent === 'button') {
      return { ok: true, candidate: i, sentBy: att.sent, ink: att };
    }
  }

  return {
    ok: false,
    error: '没发出去：' + attempts.map(a => `[cand${a.cand}] base=${a.base} ink=${a.ink} out=${a.out} sent=${a.sent}`).join(' ; ') + (attempts[0]?.stderr ? ' | ' + attempts[0].stderr : ''),
    attempts,
  };
}

export async function fillAndSendV2_DEAD() {}


function SetClipboardSafe() { /* 有意留空，见 typeAndSend */ }

function hashFile(p) {
  try { return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'); } catch { return ''; }
}

/**
 * 一轮完整问答：点输入框 → 清空 → 粘贴 → 回车 → 等画面稳定 → 截图
 * 返回的 text 永远是空串：这条通道只负责「看见」，答案在那张图里，由读图的人判。
 */
export async function ask(proc, prompt, {
  profile = {},
  waitReply = 180,
  stableSec = 4,
  newChat = false,
} = {}) {
  const t0 = Date.now();
  const composer = profile.composer || { fx: 0.59, fy: 0.55 };
  // 只截消息区：**必须排除输入框**，否则输入框里闪烁的光标会让每一帧都不一样，永远等不到「稳定」
  const answerRegion = profile.answerRegion || { x: 0.2, y: 0.06, w: 0.75, h: 0.42 };
  const meta0 = { transport: 'deskvision', proc, usd: 0, needVision: true };

  const win = await focusWindow(proc);
  if (!win.ok) return { ok: false, text: '', error: win.error, meta: meta0 };

  if (profile.tab) {
    const c = await clickAt(win, profile.tab.fx, profile.tab.fy);
    if (!c.ok) warn('deskvision', '切页签失败：' + c.error);
    await sleep(900);
  }
  if (newChat && profile.newChatKey) {
    await ps(`[System.Windows.Forms.SendKeys]::SendWait("${profile.newChatKey}"); Write-Output OK`, { timeoutMs: 20000 });
    await sleep(1800);
  }

  const typed = await fillAndSend(win, profile, prompt, { enter: true });
  if (!typed.ok) {
    // 兜底：v3 的墨量判据在某些布局下会误判（底栏混进消息列表），退回最朴素的一条路——点输入框 + 粘贴 + 回车，
    // 由外层看截图判断对错。宁可「不知道发没发」，也不要「报了成功其实没发」。
    await clickAt(win, profile.composer.fx, profile.composer.fy);
    await sleep(500);
    const fb = await typeAndSend(proc, prompt, { enter: true });
    if (!fb.ok) return { ok: false, text: '', error: typed.error + '｜兜底也失败：' + fb.error, meta: meta0 };
  }

  // 等画面稳定：**整个等待循环只在 PowerShell 里跑一次**。
  // 之前每帧 spawn 一个 powershell（还要编译 Add-Type）要 2 秒，27 帧 = 99 秒；现在 1 次进程内循环。
  const rx = Math.round(win.width * answerRegion.x);
  const ry = Math.round(win.height * answerRegion.y);
  const rw = Math.round(win.width * (answerRegion.w ?? 1));
  const rh = Math.round(win.height * (answerRegion.h ?? 1));
  const outPath = path.join(ROOT, 'state', 'tmp', `shot-${proc}-${Date.now()}.png`);
  const tmpPath = outPath.replace(/\.png$/, '.tmp.png');
  ensureDir(path.dirname(outPath));

  const script = `
$out = ${psQuote(outPath)}
$prev = $null
$stableSince = $null
$i = 0
$blanks = 0
$best = $null
$sw = [System.Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalMilliseconds -lt ${Math.round(waitReply * 1000)}) {
  Start-Sleep -Milliseconds 1200
  $bmp = New-Object System.Drawing.Bitmap ${rw},${rh}
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen(${win.left + rx},${win.top + ry},0,0,(New-Object System.Drawing.Size ${rw},${rh}))
  $g.Dispose()
  $i++
  # 内容检查：如果截到的是「一片纯色」（窗口被别的窗口挡住 / 屏保 / 最小化），
  # 旧实现会把它当成「画面稳定」直接返回，看上去成功——这是假成功，必须挡掉。
  $colors = @{}
  for ($yy = 0; $yy -lt ${rh}; $yy += 17) { for ($xx = 0; $xx -lt ${rw}; $xx += 17) { $px = $bmp.GetPixel($xx, $yy); $colors["$($px.R),$($px.G),$($px.B)"] = 1 } }
  $blank = ($colors.Count -lt 8)
  if ($blank) {
    $blanks++
    [void][DV]::SetForegroundWindow(${win.hwnd})   # 被挡了就再顶一次
    if ($blanks -ge 4) { if ($null -ne $prev) { $prev.Dispose(); $prev = $null }; $bmp.Dispose(); Write-Output ("BLANK frames={0}" -f $i); exit 3 }
    $bmp.Dispose(); continue
  }
  if ($null -ne $prev) {
    # 逐点比，允许少量抖动（输入框光标/打字动画），不算「还在变」
    $diff = 0
    for ($y = 0; $y -lt ${rh}; $y += 11) {
      for ($x = 0; $x -lt ${rw}; $x += 11) {
        $c1 = $bmp.GetPixel($x, $y); $c2 = $prev.GetPixel($x, $y)
        if (([Math]::Abs($c1.R - $c2.R) + [Math]::Abs($c1.G - $c2.G) + [Math]::Abs($c1.B - $c2.B)) -gt 30) { $diff++ }
      }
    }
    $tolerance = [Math]::Max(12, [Math]::Floor((${rw} / 11) * (${rh} / 11) * 0.001))
    if ($sw.Elapsed.TotalMilliseconds -gt 6000 -and $diff -le $tolerance) {
      if ($null -eq $stableSince) { $stableSince = $sw.Elapsed.TotalSeconds }
      if (($sw.Elapsed.TotalSeconds - $stableSince) -ge ${stableSec}) { if ($null -ne $prev) { $prev.Dispose() }; $prev = $null; $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose(); break }
    } else {
      $stableSince = $null
    }
  }
  if ($null -ne $prev) { $prev.Dispose() }
  $prev = $bmp
  if ($null -eq $best) { $best = $i }
}
if (-not (Test-Path $out) -and $null -ne $prev) { $prev.Save($out, [System.Drawing.Imaging.ImageFormat]::Png) }
if ($null -ne $prev) { $prev.Dispose() }
Write-Output ("DONE frames={0} seconds={1:N0}" -f $i, $sw.Elapsed.TotalSeconds)
`;
  const r = await ps(script, { timeoutMs: (waitReply + 60) * 1000 });
  const out = String(r.stdout || '');
  const blank = out.includes('BLANK');
  const m = out.match(/DONE frames=(\d+) seconds=(\d+)/);
  const frames = m ? +m[1] : (out.match(/BLANK frames=(\d+)/) ? +out.match(/BLANK frames=(\d+)/)[1] : 0);
  const waited = m ? +m[2] : 0;
  const have = fs.existsSync(outPath) && !blank;

  return {
    ok: have,
    text: '',
    image: have ? outPath : null,
    error: have ? undefined : (blank ? '画面是空的/被别的窗口挡住了（已重顶窗口 4 次仍无内容）' : `没截到画面（${out.slice(0, 200)}）`),
    meta: { ...meta0, seconds: Math.round((Date.now() - t0) / 1000), waited, shots: frames, blank },
  };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
