#!/usr/bin/env node
// ai-bridge · 统一入口
// 用法：node C:/ecos\plugins\ai-bridge\cli.mjs <命令> [参数]
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE_DIR, parseArgs, readText, ensureDir, clip, nowISO, readJson } from './lib/util.mjs';
import { resolveClients, shortState, saveOverride, REGISTRY_PATH } from './lib/registry.mjs';
import { isAlive, listTargets, version } from './lib/cdp.mjs';
import { UIA_PS1, ps1Exists } from './lib/uia.mjs';
import { runReview, listRuns } from './review/review.mjs';
import { LENSES } from './review/prompts.mjs';
import { loadSites, addSite, setEnabled, removeSite } from './checkin/plans.mjs';
import { runCheckin, probeSite } from './checkin/checkin.mjs';
import * as browser from './lib/browser.mjs';
import { checkAll as checkLogin } from './lib/loginstate.mjs';

const ARGV = process.argv.slice(2);
const CMD = ARGV[0];
const A = parseArgs(ARGV.slice(1));

const pad = (s, n) => String(s).padEnd(n);
const die = (msg, code = 1) => { console.error('⛔ ' + msg); process.exit(code); };

function readMaterial() {
  if (A.text) return String(A.text);
  if (A.file) {
    const f = path.resolve(String(A.file));
    if (!fs.existsSync(f)) die(`找不到文件 ${f}`);
    const st = fs.statSync(f);
    if (st.isDirectory()) {
      const files = fs.readdirSync(f).filter(x => /\.(md|txt|json|mjs|js|ts|ps1|py)$/i.test(x)).sort();
      return files.map(x => `\n\n=== ${x} ===\n` + readText(path.join(f, x))).join('').trim();
    }
    return readText(f);
  }
  if (!process.stdin.isTTY) return readText('/dev/stdin', '');
  die('缺材料：用 --file <路径> 或 --text "..."');
}

async function cmdStatus() {
  const list = await resolveClients({ withStatus: true });
  if (A.json) { console.log(JSON.stringify(list.map(c => ({ id: c.id, order: c.order, transport: c.transport, label: c.label, state: c.state, capabilities: c.capabilities })), null, 2)); return; }
  console.log('\n客户端通道');
  console.log('─'.repeat(78));
  for (const c of list) {
    const cap = [
      c.capabilities?.review ? '评审' : '',
      c.capabilities?.checkin ? '签到' : '',
      c.capabilities?.metered ? '计费' : '免费',
    ].filter(Boolean).join('/');
    console.log(`${pad(c.id, 11)} ${pad(c.label, 26)} ${pad(c.transport, 4)} ${pad(cap, 16)} ${shortState(c.state)}`);
  }
  console.log('─'.repeat(78));
  const cdpPorts = [...new Set(list.filter(c => c.state?.port).map(c => Number(c.state.port)))];
  for (const p of cdpPorts) {
    const alive = await isAlive(p);
    if (alive) {
      const v = await version(p);
      const t = await listTargets(p);
      console.log(`CDP ${p}: ${v?.Browser || 'ok'}｜${t.filter(x => x.type === 'page').length} 个页面`);
    }
  }
  console.log(`\n状态文件：${REGISTRY_PATH}`);
}

async function cmdApps() {
  const list = await resolveClients({ withStatus: false });
  console.log(JSON.stringify(list.map(c => ({ id: c.id, order: c.order, label: c.label, transport: c.transport, capabilities: c.capabilities, defaults: { ...c.cfg, ...{} } })), null, 2));
}

async function cmdAsk() {
  const id = String(A.app || '');
  if (!id) die('缺 --app（先跑 status 看有哪些）');
  // --verify <暗号>：把暗号塞进提问，并要求原样回出来；回不出就判假成功（exit 2）
  // __VERIFY_RAND__：暗号必须每轮不同，否则上一次的答案会被当成本轮的（2026-11-06 实测踩过）
  const verifyBase = A.verify ? String(A.verify) : '';
  const verify = verifyBase ? verifyBase + '-' + Math.random().toString(36).slice(2, 6).toUpperCase() : '';
  let prompt = readMaterial();
  if (verify) prompt = prompt + '\n\n只回这一串，不要别的内容：' + verify;
  const [c] = await resolveClients({ withStatus: false, ids: [id] });
  if (!c) die(`没有这个客户端：${id}`);
  const r = await c.ask(c.cfg, prompt, {
    timeoutSec: Number(A.timeout || 240),
    waitReply: Number(A.timeout || 240),
    newChat: !!A['new-chat'],
    stableSec: 3,
  });
  if (A.out) { fs.writeFileSync(path.resolve(String(A.out)), r.text || '', 'utf8'); }
  if (A.json) { console.log(JSON.stringify(r, null, 2)); return; }
  console.log(`\n[${id}] ${r.ok ? '✅' : '⛔ ' + (r.error || '')}  ${(r.meta?.seconds || 0)}s  ${(r.text || '').length} 字  usd=${r.meta?.usd ?? 0}`);
  console.log('─'.repeat(78));
  // 2026-11-26 根因（实测三次才钉住）：暗号闸原先写在 image 分支**后面**，
  // 而视觉通道（WorkBuddy/Kimi 桌面版）在 image 分支里就 return 了 —— 闸有代码、永远走不到，
  // 于是「✅ 20s 0 字」会被当成"通了"，那天第一次其实根本没发出去。
  // 现在：核验先算，两个出口各自打结论；未核验给独立退出码 3，调用方不可能只看见绿。
  const vHit = verify ? (String(r.text || '').includes(verify) ? true : (r.image ? null : false)) : null;
  const vSay = () => {
    if (!verify) return;
    if (vHit === true) { console.log('\n✅ 暗号命中：' + verify); }
    else if (vHit === null) { console.log('\n⚠️ 暗号未核验：通道只回图片，必须看图才作数（exit 3）'); process.exitCode = 3; }
    else { console.log('\n⛔ 没回出暗号「' + verify + '」→ 假成功（exit 2）'); process.exitCode = 2; }
  };
  if (r.image) {
    // 视觉通道：文字是空的，答案在这张图里
    console.log(`（${r.meta?.transport || 'vision'} 通道返回图片，${r.meta?.shots || '?'} 帧采样）`);
    console.log(`看图：${r.image}`);
    vSay();
    return;
  }
  console.log(r.text || '(空)');
  vSay();
}

async function cmdReview() {
  const material = readMaterial();
  const apps = A.apps ? String(A.apps).split(',').map(s => s.trim()).filter(Boolean) : null;
  if (apps && apps.some(a => a === 'claude-cli' || a === 'claude')) console.log('⚠️  包含 claude：按 token 计费（一次约 $0.05）');
  const r = await runReview({
    text: material,
    question: String(A.question || ''),
    lens: String(A.lens || 'harsh'),
    apps,
    round2: !!A.round2,
    summarizeWith: A.summary ? String(A.summary === true ? (apps?.[0] || 'doubao-desktop') : A.summary) : null,
    timeoutSec: Number(A.timeout || 240),
    newChat: !A['keep-chat'],
    title: String(A.title || (A.file ? path.basename(String(A.file)) : '')),
    // 2026-11-30：先把现场读数取回来，再让评审员核「自述 vs 读数」的差。
    evidence: A.evidence ? readText(path.resolve(String(A.evidence))) : '',
  });
  console.log(`\n${r.ok ? '✅' : '⛔'} 评审落盘：${r.dir}`);
  console.log(`   报告：${path.join(r.dir, 'review.md')}`);
  if (A.json) console.log(JSON.stringify(r.meta, null, 2));
}

async function cmdActivate() {
  const id = String(A.app || '');
  if (!id) die('缺 --app');
  const [c] = await resolveClients({ withStatus: false, ids: [id] });
  if (!c) die(`没有这个客户端：${id}`);
  if (typeof c.activate !== 'function') die(`${id} 不支持 activate`);
  const r = await c.activate(c.cfg, { dry: !!A.dry });
  console.log(`\n[activate ${id}] ${r.ok ? '✅' : '⛔'} ${r.detail || ''}`);
  for (const s of (r.steps || [])) console.log('   · ' + s);
  if (!r.ok) console.log('   提示：桌面客户端带调试端口重启 = 先全关再带 --remote-debugging-port 启动（Electron 单实例锁）');
}

async function cmdCheckin() {
  const sub = String(A._[0] || 'list');
  if (sub === 'list') {
    const sites = loadSites();
    console.log('\n签到站点（enabled 才会被 run 执行）');
    console.log('─'.repeat(96));
    for (const s of sites) {
      console.log(`${s.enabled ? '☑' : '☐'} ${pad(s.id, 12)} ${pad(s.name, 20)} ${pad(s.verified ? '已实测' : '未实测', 8)} ${s.url}`);
      if (s.note) console.log(`  ${' '.repeat(12)}${clip(s.note, 90)}`);
    }
    console.log('─'.repeat(96));
    return;
  }
  if (sub === 'add') {
    const s = addSite({
      id: A.id, name: A.name, url: A.url,
      doneRe: A['done-re'], labelRe: A['label-re'],
      enabled: !!A.enabled, verified: !!A.verified, note: A.note,
    });
    console.log('✅ 已写入 ' + s.id);
    return;
  }
  if (sub === 'on' || sub === 'off') {
    const s = setEnabled(String(A.id || A._[1] || ''), sub === 'on');
    console.log(`${sub === 'on' ? '☑' : '☐'} ${s.id} enabled=${s.enabled}`);
    return;
  }
  if (sub === 'rm') {
    removeSite(String(A.id || A._[1] || ''));
    console.log('已删除');
    return;
  }
  if (sub === 'probe') {
    const url = String(A.url || '');
    if (!url) die('缺 --url');
    const site = {
      url,
      doneRe: String(A['done-re'] || '今日已签|已签到|已领取|明天再来'),
      labelRe: String(A['label-re'] || '^签到$|^立即签到$|^打卡$|^领取$|^每日签到$'),
    };
    const r = await probeSite(site, { port: Number(A.port || process.env.AIB_BROWSER_PORT || browser.DEFAULT_PORT) });
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (sub === 'run') {
    const port = Number(A.port || process.env.AIB_BROWSER_PORT || browser.DEFAULT_PORT);
    let sites = loadSites();
    if (A.site) sites = sites.map(s => ({ ...s, enabled: s.id === A.site }));
    if (!sites.some(s => s.enabled)) die('没有启用的站点：先 checkin add --enabled 或 checkin on --id <id>');
    const r = await runCheckin({ sites, doIt: !!A.do, port });
    console.log('\n' + (r.ok ? '✅' : '⛔') + ` ${{...r}.seconds || 0}s → ${r.dir || ''}`);
    if (r.hint) console.log('   ' + r.hint);
    for (const row of (r.rows || [])) console.log(`   ${row.ok ? '✅' : '⛔'} ${pad(row.id, 12)} ${row.action} ${row.error || ''}`);
    return;
  }
  die(`未知子命令 checkin ${sub}`);
}

async function cmdRuns() {
  const rows = listRuns(Number(A.limit || 20));
  if (!rows.length) { console.log('还没有评审记录'); return; }
  console.log('\n最近的评审');
  console.log('─'.repeat(96));
  for (const r of rows) {
    console.log(`${pad(r.stamp, 16)} ${r.ok}/${r.total} 成功  $${r.usd}  ${clip(r.question || '(无追问)', 50)}`);
    console.log(`  ${r.dir}`);
  }
}

async function cmdDoctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  add('Node ≥ 22（内置 WebSocket）', Number(process.versions.node.split('.')[0]) >= 22, process.version);
  add('UIA 桥脚本', ps1Exists(), UIA_PS1);
  add('插件可写', (() => { try { ensureDir(path.join(STATE_DIR, 'tmp')); return true; } catch { return false; } })(), STATE_DIR);
  const list = await resolveClients({ withStatus: true });
  for (const c of list) add(`客户端 ${c.id}`, !!c.state?.ready, c.state?.detail || '');
  const led = readJson(path.join(STATE_DIR, 'cost-ledger.json'), { totalUsd: 0, entries: [] });
  add('累计计费', true, `$${led.totalUsd}（${led.entries.length} 次调用）`);
  console.log('\n自检');
  console.log('─'.repeat(78));
  for (const c of checks) console.log(`${c.ok ? '✅' : '⛔'} ${pad(c.name, 30)} ${clip(c.detail, 40)}`);
  console.log('─'.repeat(78));
}

function cmdConfig() {
  if (A.id && (A.set || A.port || A.match || A.enabled !== undefined)) {
    const patch = {};
    if (A.port) patch.port = Number(A.port);
    if (A.set) { const [k, v] = String(A.set).split('='); patch[k] = v; }
    if (A.enabled !== undefined) patch.enabled = String(A.enabled) !== 'false';
    const cur = saveOverride(String(A.id), patch);
    console.log('✅ ' + JSON.stringify(cur, null, 2));
    return;
  }
  console.log(readText(REGISTRY_PATH, '（还没有覆盖配置）'));
}

const HELP = `
ai-bridge —— 把桌面 AI 客户端接成可编排的通道

  status [--json]                     各通道状态（谁可用、谁缺一次重启）
  apps                                列出客户端能力
  ask --app <id> --file <f>|--text    单个客户端问一次
      [--new-chat] [--timeout 240] [--out 文件] [--json]
  review --file <f>|--text            多方评审（核心功能）
      [--apps doubao,kimi] [--question "..."] [--lens harsh|fair|build|external]
      [--round2] [--summary <id>] [--title "..."] [--new-chat]
      [--evidence <file>]                独立取证包（E# 编号；评审员核自述与读数的差）
  runs [--limit 20]                   最近的评审记录
  activate --app <id> [--dry]         带调试端口重启客户端（会关掉现有窗口）
  checkin list                        站点表
  checkin add --id X --url U [--name N] [--done-re RE] [--label-re RE] [--enabled]
  checkin on|off --id X               启用/停用
  checkin rm --id X
  checkin probe --url U [--port 9333] 只探一个页面：有没有签到入口
  checkin run [--site X] [--do] [--port 9333]   默认只探，--do 才真点
  config --id X [--port N] [--set k=v] 改某个客户端的覆盖配置
  browser [--status] [--open <url> ...]  ai-bridge 自己的浏览器（有头，看得见，能扫码）
  login [--port N] [--open]           三家/五家的**真实登录态**（看 token/cookie，不看输入框）
  doctor                              自检

环境变量
  AI_BRIDGE_UIA_PS1   UIA 桥脚本路径（默认 C:/ecos\\tools\\desktop-ai-bridge.ps1）
  AIB_BROWSER_PORT    ai-bridge 浏览器的调试端口（默认 9335；9334 是抖音插件的无头浏览器，别借）
  AIB_BROWSER_PROFILE 浏览器 profile 目录（默认 ~/.dsh/cdp-bridge-profile）
`;

async function cmdBrowser() {
  const port = Number(A.port || browser.DEFAULT_PORT);
  const profile = String(A.profile || 'own');
  const open = [];
  for (const k of ['open', 'o']) if (A[k]) open.push(String(A[k]));
  if (A.status || (!open.length && !A.ensure)) {
    const st = await browser.status(port);
    if (A.json) { console.log(JSON.stringify({ ...st, profileChoice: profile }, null, 2)); return; }
    console.log(`\n浏览器：${st.alive ? '✅ 在跑' : '⛔ 没起'}  port=${st.port}`);
    console.log(`profile：${st.profile}${profile === 'main' ? '（--profile main 时会是主 Edge 的 profile）' : ''}`);
    console.log(`标签页：${st.tabs}`);
    for (const p of (st.pages || []).slice(0, 10)) console.log(`  · ${p.title} — ${String(p.url).slice(0, 70)}`);
    if (!st.alive) console.log('\n起一台：node cli.mjs browser --open https://www.kimi.com/');
    return;
  }
  const r = await browser.ensure({ port, open, profile });
  console.log(`\n[browser] ${r.ok ? '✅' : '⛔'} ${r.detail}`);
  for (const u of (r.opened || [])) console.log('   · 已开 ' + u);
}

async function cmdLogin() {
  const port = Number(A.port || browser.DEFAULT_PORT);
  const st = await browser.status(port);
  if (!st.alive) {
    const e = await browser.ensure({ port });
    if (!e.ok) die(e.detail);
    console.log(`\n[browser] ${e.detail}`);
  }
  let rows = await checkLogin(port);
  if (A.open) {
    const missing = rows.filter(r => r.state !== 'ready' && r.state !== 'no-tab').concat(rows.filter(r => r.state === 'no-tab'));
    const urls = missing.map(r => r.url).filter(Boolean);
    if (urls.length) {
      const o = await browser.openTabs(urls, port);
      console.log(`\n[browser] 已为 ${urls.length} 个没登录的站开标签页，去窗口里扫码：`);
      for (const u of urls) console.log('   · ' + u);
      await new Promise(r => setTimeout(r, 4000)); // 等页面加载再判一次
      rows = await checkLogin(port);
    }
  }
  if (A.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  console.log(`\n登录态（port ${port} · 判据：非空 token / auth cookie / 头像）`);
  console.log('─'.repeat(78));
  for (const r of rows) {
    const mark = r.state === 'ready' ? '✅' : r.state === 'need-login' ? '⛔' : r.state === 'guest' ? '⚠️ ' : '·';
    const ev = (r.tokenKeys || []).concat(r.cookieNames || []).slice(0, 2).join(', ');
    console.log(`${String(r.id).padEnd(13)} ${mark} ${String(r.state).padEnd(11)} ${String(r.detail || '').slice(0, 30).padEnd(32)} ${ev}`);
  }
  console.log('\n⚠️ token 判据只是预警：唯一可靠的验收是发一次看回不回（ask --app <id>）。');
}

async function main() {
  switch (CMD) {
    case 'status': return cmdStatus();
    case 'browser': return cmdBrowser();
    case 'login': return cmdLogin();
    case 'apps': return cmdApps();
    case 'ask': return cmdAsk();
    case 'review': return cmdReview();
    case 'activate': return cmdActivate();
    case 'checkin': return cmdCheckin();
    case 'runs': return cmdRuns();
    case 'doctor': return cmdDoctor();
    case 'config': return cmdConfig();
    case 'lenses': console.log(Object.entries(LENSES).map(([k, v]) => `${k}\t${v.label}`).join('\n')); return;
    case undefined:
    case '-h':
    case '--help':
    case 'help': console.log(HELP); return;
    default: console.log(HELP); process.exit(2);
  }
}

main().catch(e => { console.error('⛔ ' + (e?.stack || e?.message || e)); process.exit(1); });
