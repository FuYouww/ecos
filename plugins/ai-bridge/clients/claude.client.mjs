// clients/claude.client.mjs —— Claude Code CLI headless（计费，按 token 记账）
import fs from 'node:fs';
import path from 'node:path';
import { run, ensureDir, ROOT, stamp, costAdd } from '../lib/util.mjs';

const KNOWN = [
  '__HOME__\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe',
  '__HOME__\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.cmd',
];

function resolveCmd(cfg) {
  const c = cfg.command || 'claude';
  if (c.includes('\\') && fs.existsSync(c)) return { cmd: c, shell: false };
  for (const k of KNOWN) if (fs.existsSync(k)) return { cmd: k, shell: k.endsWith('.cmd') };
  return { cmd: c, shell: true };
}

function parseJsonLoose(s) {
  const t = String(s || '').trim();
  try { return JSON.parse(t); } catch { }
  const i = t.indexOf('{');
  const j = t.lastIndexOf('}');
  if (i >= 0 && j > i) { try { return JSON.parse(t.slice(i, j + 1)); } catch { } }
  return null;
}

export default {
  id: 'claude-cli',
  label: 'Claude Code CLI（headless，计费）',
  order: 90,
  transport: 'cli',
  defaults: {
    command: 'claude',
    allowedTools: 'Read,Glob,Grep',
    addDirs: ['C:/ecos\\workspace'],
    timeoutSec: 600,
  },

  capabilities: {
    review: true,
    checkin: false,
    readReply: true,
    newChat: true,
    metered: true,
    note: '按 token 计费，实测最小 ping ≈ $0.008，一次文件评审 ≈ $0.05',
  },

  async status(cfg) {
    const { cmd } = resolveCmd(cfg);
    const r = await run(cmd, ['--version'], { timeoutMs: 30000 });
    const v = (String(r.stdout) + String(r.stderr)).trim().split(/\r?\n/)[0];
    if (r.code === 0 || /claude/i.test(v)) {
      return { ready: true, detail: `${v.slice(0, 60)}（计费）`, transport: 'cli', metered: true };
    }
    return { ready: false, detail: '找不到 claude CLI', hint: 'winget install Anthropic.ClaudeCode 或改 state/registry.json 里的 command' };
  },

  async activate() {
    return { ok: false, detail: 'CLI 无需激活' };
  },

  async ask(cfg, prompt, { timeoutSec = null, cwd = null } = {}) {
    const { cmd, shell } = resolveCmd(cfg);
    const tmo = (timeoutSec || cfg.timeoutSec || 600) * 1000;

    let p = prompt;
    let usedFile = null;
    if (prompt.length > 6000) {
      const dir = ensureDir(path.join(ROOT, 'state', 'tmp'));
      usedFile = path.join(dir, `claude-prompt-${stamp()}.txt`);
      fs.writeFileSync(usedFile, prompt, 'utf8');
      p = `请先用 Read 工具读取文件 ${usedFile}，文件里是一份完整的评审任务（材料 + 要求）。严格按文件里的要求完成评审，直接输出评审结论，不要复述任务说明。`;
    }

    const args = ['-p', p, '--output-format', 'json'];
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.allowedTools) args.push('--allowedTools', cfg.allowedTools);
    for (const d of (cfg.addDirs || [])) args.push('--add-dir', d);

    const r = await run(cmd, args, {
      timeoutMs: tmo,
      cwd: cwd || undefined,
      shell,
      env: { CLAUDE_CODE_SIMPLE: '1' },
    });

    const j = parseJsonLoose(r.stdout);
    const text = (j && (j.result || j.text)) || (j ? '' : String(r.stdout || '').trim());
    const usd = Number(j?.total_cost_usd || 0);
    if (usd > 0) {
      try {
        costAdd({ usd, client: 'claude', turns: j?.num_turns, chars: String(text).length, promptChars: prompt.length });
      } catch { }
    }
    const ok = !!String(text || '').trim();
    return {
      ok,
      text: String(text || ''),
      error: ok ? undefined : (r.timedOut ? '超时' : `claude 返回码 ${r.code}: ${String(r.stderr || '').slice(0, 300)}`),
      meta: {
        transport: 'cli',
        usd,
        turns: j?.num_turns,
        seconds: j?.duration_ms ? Math.round(j.duration_ms / 1000) : undefined,
        sessionId: j?.session_id,
        promptFile: usedFile,
        models: j?.modelUsage ? Object.keys(j.modelUsage).slice(0, 3) : undefined,
      },
    };
  },

  async checkin() {
    return { ok: false, detail: 'CLI 无签到' };
  },
};
