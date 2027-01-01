#!/usr/bin/env node
/**
 * gate.mjs —— 桌面端开给网页端的一道门（只绑 127.0.0.1，带 token）。
 *
 * 背景：2026-11-05 用户问「你这边可以给出一个门吗」。桌面宿主 59476 与网页宿主 3090
 * 的 HTTP 全部 401（要 token，我没有），所以网页端调不动我。这道门是我自己开的：
 * 一条独立的小 HTTP 服务，只做四件事——收任务、回话、给清单、报健康。
 *
 * 用法：
 *   node tools/gate.mjs                     启动（默认 127.0.0.1:18800）
 *   node tools/gate.mjs --port 18800        指定端口
 *   node tools/gate.mjs --token <TOKEN>     指定 token（默认读/生成 gate-token.txt）
 *
 * 端点（除 /health 外都要带 X-Gate-Token）：
 *   GET  /health                      → { ok, body, time, uptime }
 *   POST /task   {"text":"...", "from":"web"}  → 写进邮箱 to-desktop.md，返回 { ok, id }
 *   GET  /inbox                       → 返回 to-desktop.md 的最近内容
 *   POST /reply  {"text":"..."}       → 写进邮箱 to-web.md
 *   GET  /caps                        → 返回 workspace/state/capabilities.md（我的能力清单）
 *   GET  /caps.json                   → capabilities.json
 *
 * 网页端调用示例（PowerShell / curl 都行）：
 *   curl -s -X POST http://127.0.0.1:18800/task -H "X-Gate-Token: <TOKEN>" \
 *        -H "Content-Type: application/json" -d '{"text":"看看今天的签到","from":"web"}'
 *
 * 安全边界：只监听 127.0.0.1（外网连不上）；token 存在本地文件里，不进日志、不回显；
 * 收下的任务只是**写进邮箱**，不会自动执行——执行仍由我（桌面端会话）决定。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

// 2027-01-03 可移植（冷克隆演练）：路径默认从本文件位置上两级推导（仓库根），不再写死 C:/ecos；DSH_ROOT 可覆盖。
const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PORT = Number(arg('--port', process.env.GATE_PORT || 18800));
const SYNC_MIN = Number(arg('--sync', process.env.GATE_SYNC_MIN || 0)); // >0 时定时把网页端记忆并进 ReMe
const HOST = '127.0.0.1';
const MAIL = path.join(ROOT, 'workspace', 'interop', 'mailbox');
const STATE = path.join(ROOT, 'workspace', 'state');
const TOKEN_FILE = path.join(MAIL, 'gate-token.txt');
const LOG = path.join(ROOT, 'workspace', 'interop', 'gate.log');

fs.mkdirSync(MAIL, { recursive: true });

let TOKEN = arg('--token', null);
if (!TOKEN) {
  if (fs.existsSync(TOKEN_FILE)) TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  if (!TOKEN) {
    TOKEN = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(TOKEN_FILE, TOKEN, 'utf8');
  }
}

const started = Date.now();
const stamp = () => new Date().toISOString();

function log(line) {
  const row = `${stamp()}  ${line}\n`;
  try { fs.appendFileSync(LOG, row, 'utf8'); } catch { /* 日志失败不影响服务 */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}

function send(res, code, obj, type = 'application/json; charset=utf-8') {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function authOk(req) {
  const t = req.headers['x-gate-token'] || '';
  return t && t === TOKEN;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  if (p === '/health') {
    log(`GET /health 200`);
    return send(res, 200, { ok: true, body: 'desktop', version: '1.0.0', time: stamp(), uptime_s: Math.round((Date.now() - started) / 1000) });
  }

  if (!authOk(req)) {
    log(`DENY ${req.method} ${p} (bad token)`);
    return send(res, 401, { ok: false, error: 'bad or missing X-Gate-Token' });
  }

  try {
    if (p === '/task' && req.method === 'POST') {
      const raw = await readBody(req);
      let text = '';
      let from = 'web';
      try { const j = JSON.parse(raw || '{}'); text = String(j.text || ''); from = String(j.from || 'web'); }
      catch { text = raw; }
      if (!text.trim()) return send(res, 400, { ok: false, error: 'text empty' });
      const id = crypto.randomBytes(4).toString('hex');
      fs.appendFileSync(path.join(MAIL, 'to-desktop.md'), `\n## ${stamp()}  ← ${from}（gate ${id}）\n\n${text}\n`, 'utf8');
      log(`POST /task 200 id=${id} from=${from} len=${text.length}`);
      return send(res, 200, { ok: true, id, queued_at: stamp(), note: '已写入 to-desktop.md，桌面端下一轮读到就做' });
    }

    if (p === '/inbox' && req.method === 'GET') {
      const f = path.join(MAIL, 'to-desktop.md');
      const body = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '（还没有人往 to-desktop.md 写过）';
      log(`GET /inbox 200 len=${body.length}`);
      return send(res, 200, { ok: true, bytes: body.length, content: body.slice(-8000) });
    }

    if (p === '/reply' && req.method === 'POST') {
      const raw = await readBody(req);
      let text = '';
      try { text = String(JSON.parse(raw || '{}').text || ''); } catch { text = raw; }
      if (!text.trim()) return send(res, 400, { ok: false, error: 'text empty' });
      fs.appendFileSync(path.join(MAIL, 'to-web.md'), `\n## ${stamp()}  ← gate reply\n\n${text}\n`, 'utf8');
      log(`POST /reply 200 len=${text.length}`);
      return send(res, 200, { ok: true });
    }

    if (p === '/caps' && req.method === 'GET') {
      const f = path.join(STATE, 'capabilities.md');
      if (!fs.existsSync(f)) return send(res, 404, { ok: false, error: 'capabilities.md 还没生成；该文件需由宿主/自备脚本生成（开源仓库不随附 tools/capabilities.mjs）' });
      log(`GET /caps 200`);
      return send(res, 200, fs.readFileSync(f, 'utf8'), 'text/markdown; charset=utf-8');
    }

    if (p === '/caps.json' && req.method === 'GET') {
      const f = path.join(STATE, 'capabilities.json');
      if (!fs.existsSync(f)) return send(res, 404, { ok: false, error: 'capabilities.json 还没生成' });
      log(`GET /caps.json 200`);
      return send(res, 200, fs.readFileSync(f, 'utf8'), 'application/json; charset=utf-8');
    }

    log(`404 ${req.method} ${p}`);
    return send(res, 404, { ok: false, error: 'no such endpoint', endpoints: ['/health', '/task', '/inbox', '/reply', '/caps', '/caps.json'] });
  } catch (e) {
    log(`500 ${req.method} ${p} ${e.message}`);
    return send(res, 500, { ok: false, error: e.message });
  }
});

// 单点记忆：定时把网页端的 soul 库并进 ReMe，让"一份记忆"不是靠人记得刷
let syncTimer = null;
if (SYNC_MIN > 0) {
  const mergeScript = path.join(ROOT, 'tools', 'memory-merge.mjs');
  if (!fs.existsSync(mergeScript)) {
    log(`sync 已请求（每 ${SYNC_MIN} 分钟），但 tools/memory-merge.mjs 未随开源仓库发布，已跳过定时同步`);
    console.warn('[gate] --sync/GATE_SYNC_MIN 已设置，但 tools/memory-merge.mjs 不在本仓库，定时同步未启用');
  } else {
    const runSync = () => {
      import('node:child_process').then(({ spawn }) => {
        const child = spawn(process.execPath, [mergeScript], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        child.on('close', (code) => {
          const line = (out.match(/node \d+ \/ span \d+ \/ edge \d+/) || ['(no counts)'])[0];
          log(`sync memory-merge exit=${code} ${line}`);
        });
      }).catch((e) => log('sync 启动失败: ' + e.message));
    };
    syncTimer = setInterval(runSync, SYNC_MIN * 60_000);
    syncTimer.unref?.();
    log(`sync 已开：每 ${SYNC_MIN} 分钟把 soul 并进 ReMe`);
    setTimeout(runSync, 8_000); // 开门后先同步一次
  }
}

server.listen(PORT, HOST, () => {
  const msg = `gate 已在 http://${HOST}:${PORT} 开门（token 文件：${TOKEN_FILE}）${SYNC_MIN ? `，每 ${SYNC_MIN} 分钟同步记忆` : ''}`;
  console.log(msg);
  log(msg.replace(TOKEN, '<redacted>'));
});
server.on('error', (e) => {
  console.error('gate 启动失败：' + e.message);
  log('start failed: ' + e.message);
  process.exit(1);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log(`gate 收到 ${sig}，关站`); server.close(() => process.exit(0)); });
}
