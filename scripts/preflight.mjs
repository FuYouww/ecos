#!/usr/bin/env node
// preflight.mjs —— ECOS 部署只读预检（2027-01-03 · docs 收尾·跨机可迁移）
//
// 性质：**只查不写**（不建目录、不改文件、不起进程、不打印任何密钥值；.env 只报键名）。
// 用法：node scripts/preflight.mjs        （Windows / Linux / macOS 通用；Node >= 22.5，因 recall.mjs 用 node:sqlite）
// 退出码：0 = 无 FAIL；1 = 有 FAIL（按提示补数据 / 改 env / 配宿主 link 后重跑）
//
// 检查项：
//   [A] 运行环境：Node 版本、git、python（可选：channels_check.py 需要）
//   [B] 仓库与配置：仓库根、.env（只报键名）、.runtime/ports.json
//   [C] 运行时数据（未入库，需另拷或首次生成）：recall 快照 / 记忆工作区 / evolve.sqlite / learned / knowledge / docs / tools
//   [D] 宿主挂载：DeepSeek Harness exe、profile/package.json、profile link 是否指向本仓库 plugins/
//   [E] 服务端口：gate 18800 / reme 2333 / mindsea 2345（只探连，不启动）
//   [F] 已知硬编码清单（信息级）：哪些文件还写着绝对路径，换机要手改或设 env

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DSH_ROOT || path.join(HERE, '..'));
const HOME = process.env.DSH_HOME || os.homedir();

const rows = [];
const add = (level, area, name, detail) => rows.push({ level, area, name, detail });
const ok = (a, n, d = '') => add('OK', a, n, d);
const warn = (a, n, d = '') => add('WARN', a, n, d);
const fail = (a, n, d = '') => add('FAIL', a, n, d);

const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
const sizeStr = (n) => n >= 1 << 30 ? (n / (1 << 30)).toFixed(2) + ' GB' : n >= 1 << 20 ? (n / (1 << 20)).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
const dirInfo = (p) => { const s = statOf(p); return s ? `存在（mtime ${s.mtime.toISOString().slice(0, 16).replace('T', ' ')}Z）` : '不存在'; };

// ---------- [A] 运行环境 ----------
{
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number(process.versions.node.split('.')[1]);
  if (major > 22 || (major === 22 && minor >= 5)) ok('A', 'node', `${process.version}（>=22.5，node:sqlite 可用）· ${process.execPath}`);
  else fail('A', 'node', `${process.version} 太旧：recall.mjs 用 node:sqlite（DatabaseSync），需 Node >= 22.5`);
  if (process.env.ELECTRON_RUN_AS_NODE) warn('A', 'env', 'ELECTRON_RUN_AS_NODE 已设置：起宿主 GUI 前要清掉（restart-all.ps1 的 Normalize-Env 会处理）');

  try {
    const v = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
    ok('A', 'git', v);
    try {
      const br = execFileSync('git', ['-C', ROOT, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim();
      if (br === 'main') ok('A', 'git branch', 'main');
      else warn('A', 'git branch', `当前分支 = ${br}（开源版默认分支为 main）`);
    } catch { /* ignore */ }
  } catch { warn('A', 'git', '找不到 git（可选：只影响拉取/更新）'); }

  // python：channels_check.py / 部分 tools 需要
  let py = process.env.DSH_PYTHON || (process.platform === 'win32' ? 'C:/Python313/python.exe' : 'python3');
  if (!exists(py) && process.env.DSH_PYTHON) { warn('A', 'python', `DSH_PYTHON=${py} 不存在`); py = null; }
  if (py && exists(py)) ok('A', 'python', `${py}（channels_check.py 用；可用 DSH_PYTHON 覆盖）`);
  else warn('A', 'python', `默认 python 不在 ${py}（可选；跑 tools/loops/channels_check.py 时才需要，设 DSH_PYTHON 指过去）`);
}

// ---------- [B] 仓库与配置 ----------
{
  if (exists(path.join(ROOT, 'plugins', 'self-state', 'homeostasis', 'recall.mjs')) && exists(path.join(ROOT, 'tools', 'loops', '_root.mjs'))) {
    ok('B', 'repo root', ROOT);
  } else fail('B', 'repo root', `${ROOT} 看起来不是仓库根（缺 plugins/self-state/homeostasis/recall.mjs）；可设 DSH_ROOT`);

  const envFile = path.join(ROOT, '.env');
  const envEx = path.join(ROOT, '.env.example');
  const needKeys = ['LLM_BACKEND', 'LLM_MODEL_NAME', 'LLM_BASE_URL', 'LLM_API_KEY'];
  if (exists(envFile)) {
    // 只读键名，绝不打印值
    const keys = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).filter((l) => /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=/.test(l)).map((l) => l.split('=')[0].trim());
    const missing = needKeys.filter((k) => !keys.includes(k));
    const placeholder = /^LLM_API_KEY\s*=\s*(sk-your-key-here)?\s*$/m.test(fs.readFileSync(envFile, 'utf8'));
    if (missing.length) warn('B', '.env', `缺键：${missing.join(', ')}（只报键名；模板见 .env.example）`);
    else if (placeholder) warn('B', '.env', 'LLM_API_KEY 仍是占位值（请填 deepseek 的 key；不入库）');
    else ok('B', '.env', `存在，4 键齐全：${keys.length} 个键；判分/生成统一 deepseek-flash（LLM_MODEL_NAME）`);
  } else {
    warn('B', '.env', `不存在：复制 .env.example → .env 并填 LLM_API_KEY（${exists(envEx) ? '.env.example 在' : '.env.example 也缺'}）`);
  }

  const ports = path.join(ROOT, '.runtime', 'ports.json');
  if (exists(ports)) ok('B', '.runtime/ports.json', '存在（端口单一真源：web 3080 / cdp 9335 / mindsea 2345 / reme 2333 / gate 18800）');
  else warn('B', '.runtime/ports.json', '不存在（未入库；restart-all.ps1 会读它 → 从旧机拷或按 docs/SETUP.md 重建）');
}

// ---------- [C] 运行时数据（未入库） ----------
{
  const STATE_WS = process.env.DSH_STATE_WS || path.join(ROOT, 'workspace', 'state');
  const MEM_WS = process.env.DSH_MEM_WS || path.join(path.dirname(ROOT), 'deepseek-memory', 'reme-workspace');
  const SOUL_DB = process.env.DSH_SOUL_DB || path.join(HOME, '.dsh', 'dsh-soul', 'shared', 'evolve.sqlite');
  const snap = path.join(STATE_WS, 'recall-index.snapshot');
  const s = statOf(snap);
  if (s) {
    const ageH = (Date.now() - s.mtimeMs) / 3600000;
    const lvl = ageH > 24 * 14 ? warn : ok;
    lvl('C', 'recall 快照', `${sizeStr(s.size)} · ${ageH.toFixed(1)} 小时前重建（${snap}）；超龄会在下次召回时重建（冷 ~6–9s）`);
  } else warn('C', 'recall 快照', `未生成（${snap}）：首次召回会自动全量重建，或从旧机拷；新机冷启一轮即可`);
  const ledger = path.join(STATE_WS, 'recall-injection.jsonl');
  if (exists(ledger)) ok('C', '注入台账', `存在（${sizeStr((statOf(ledger) || { size: 0 }).size)}）；看 lang/字段验证召回是否在跑`);
  else warn('C', '注入台账', '不存在：还没发生过注入（正常，宿主重启后出现）');

  for (const [label, p, hint] of [
    ['记忆工作区 (ReMe)', MEM_WS, 'digest / 卡 / 语料（仓库外，需另拷或重建）；DSH_MEM_WS 可覆盖'],
    ['evolve.sqlite', SOUL_DB, 'dsh-soul 共享库（~/.dsh/dsh-soul/shared/）；缺它 recall 的 span 源为空；DSH_SOUL_DB 可覆盖'],
    ['learned 技能', process.env.DSH_SKILL_WS || path.join(ROOT, 'workspace', 'skills', 'learned'), '源 6（已入库部分为 seed）'],
    ['knowledge', process.env.DSH_KNOWLEDGE_WS || path.join(ROOT, 'workspace', 'knowledge'), '知识卡目录（已入库 seed）'],
    ['docs', process.env.DSH_DOCS_WS || path.join(ROOT, 'docs'), '源 7（入库）'],
    ['tools', process.env.DSH_TOOLS_WS || path.join(ROOT, 'tools'), '源 7（入库）'],
  ]) {
    if (exists(p)) ok('C', label, dirInfo(p)); else warn('C', label, `不存在（${p}）—— ${hint}`);
  }
  const ecosB = process.env.DSH_ECOS_ROOT || path.join(HOME, 'Documents', 'ecos-b');
  if (exists(ecosB)) ok('C', 'ECOS-B 旧工程', `存在（${ecosB}，仓库外；dsh-ecos-bridge 用）`);
  else warn('C', 'ECOS-B 旧工程', `不存在（${ecosB}）：dsh-ecos-bridge 会退化为只注入静态 advice；DSH_ECOS_ROOT 可覆盖`);
  const sem = path.join(STATE_WS, 'extbrain', '_semenv');
  if (exists(sem)) ok('C', '语义旁路模型缓存', `存在（${sem}；bge-small-zh-v1.5，ONNX，未入库；主路不依赖）`);
  else warn('C', '语义旁路模型缓存', '不存在（仅语义旁路 bge-small-zh 用；主路词法 recall 不需要，未过 30% 门槛未上向量）');
  if (exists(path.join(ROOT, 'audit'))) ok('C', 'audit/（本地审计）', '存在（未入库：主判据/复核表/staging 证据/唯一事实源总纲）');
  else warn('C', 'audit/（本地审计）', '不存在（未入库；主判据报告与 staging 证据只在原机）');
}

// ---------- [D] 宿主挂载 ----------
{
  const exe = process.env.DSH_HOST_EXE || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe') : '');
  if (exe && exists(exe)) ok('D', '宿主 exe', exe);
  else warn('D', '宿主 exe', `未找到（${exe || '仅 Windows 默认路径已知'}）：没装 DeepSeek Harness 桌面端时 ECOS 插件无处挂；装好后设 DSH_HOST_EXE 或确认默认路径`);

  const prof = process.env.DSH_PROFILE_DIR || path.join(HOME, '.dsh', 'profiles', 'desktop');
  const pj = path.join(prof, 'package.json');
  if (exists(pj)) {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(pj, 'utf8')); } catch { j = null; }
    if (!j) warn('D', 'profile package.json', `${pj} 解析失败`);
    else {
      const deps = j.dependencies || {};
      const bundles = (j.dsh && j.dsh.profile && j.dsh.profile.bundles) || [];
      const localDirs = fs.existsSync(path.join(ROOT, 'plugins')) ? fs.readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true }).filter((d) => d.isDirectory() && exists(path.join(ROOT, 'plugins', d.name, 'package.json'))).map((d) => path.join(ROOT, 'plugins', d.name)) : [];
      const linked = Object.entries(deps).filter(([, v]) => typeof v === 'string' && v.startsWith('link:'));
      const rootPlugins = path.resolve(ROOT, 'plugins').toLowerCase();
      const isToRepo = (v) => { try { const t = path.resolve(v.slice(5)).toLowerCase(); return t === rootPlugins || t.startsWith(rootPlugins + path.sep); } catch { return false; } };
      const linkedToRepo = linked.filter(([, v]) => isToRepo(v));
      if (linked.length === 0) warn('D', 'profile link', `profile 里没有任何 link: 依赖 —— ECOS 插件还没挂上（见 docs/SETUP.md §S5）`);
      else if (linkedToRepo.length === linked.length) ok('D', 'profile link', `${linked.length} 个 link: 依赖全部指向本仓库 plugins/（${linkedToRepo.map(([k]) => k).slice(0, 6).join(', ')}…）`);
      else warn('D', 'profile link', `${linked.length} 个 link: 中只有 ${linkedToRepo.length} 个指向本仓库；其余指向别处：${linked.filter(([, v]) => !isToRepo(v)).map(([k, v]) => k + '→' + v).slice(0, 6).join(', ')}`);
      const need = ['@dafeiyu/self-state'];
      const miss = need.filter((n) => !(n in deps));
      if (miss.length) warn('D', '关键插件', `profile 缺依赖声明：${miss.join(', ')}（self-state 承载 recall 注入）`);
      const nm = path.join(prof, 'node_modules');
      if (exists(nm)) ok('D', 'profile node_modules', dirInfo(nm));
      else warn('D', 'profile node_modules', '不存在（需在 profile 目录 pnpm install，或手动建 Junction，见 SETUP §S5）');
      if (bundles.length) ok('D', 'profile bundles', `${bundles.length} 个 bundle 已启用（dsh.profile.bundles）`);
    }
  } else warn('D', 'profile package.json', `不存在（${pj}）：宿主尚未初始化过 desktop profile（先装并开一次宿主）`);

  const nodePath = process.env.DSH_NODE || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe') : '');
  if (nodePath && exists(nodePath)) ok('D', '宿主内置 node', nodePath);
  else warn('D', '宿主内置 node', `未找到（${nodePath || '-'}）：wake-pool 异步升级层需要它（DSH_NODE 可覆盖；缺失只降级不崩）`);
}

// ---------- [E] 端口探活（只探连，不启动） ----------
await (async () => {
  let ports = { gate: 18800, reme: 2333, mindsea: 2345 };
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(ROOT, '.runtime', 'ports.json'), 'utf8'));
    if (doc && doc.ports) ports = doc.ports;
  } catch { /* use defaults */ }
  const probe = (port, host = '127.0.0.1', ms = 700) => new Promise((res) => {
    const s = net.connect({ port, host });
    const done = (v) => { try { s.destroy(); } catch { } res(v); };
    s.setTimeout(ms, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
  for (const [name, port, lvl] of [['gate', 18800, 'warn'], ['reme', ports.reme, 'warn'], ['mindsea', ports.mindsea, 'warn']]) {
    const p = Number(port);
    if (!Number.isFinite(p)) continue;
    const up = await probe(p);
    if (up) ok('E', `${name} :${p}`, '在听');
    else (lvl === 'warn' ? warn : fail)('E', `${name} :${p}`, name === 'gate' ? '没在听：gate 是独立进程，不随宿主重启，需手动 `node tools/gate.mjs`（GET /health 免 token）' : '没在听（可选服务；对应 skill/脚本用到时再起）');
  }
})();

// ---------- [F] 占位路径 / 换机必改清单（信息级，不判 FAIL） ----------
{
  const scan = [
    ['plugins/dsh-circulation/index.js', /__HOME__|C:[\\/]+ecos|Python313/],
    ['plugins/dsh-circulation/wake-pool.mjs', /__HOME__|DeepSeek Harness/],
    ['plugins/self-state/homeostasis/recall.mjs', /__HOME__|C:[\\/]+ecos/],
    ['plugins/dsh-ecos-bridge/index.js', /__HOME__|C:[\\/]+ecos|workbuddy/],
    ['plugins/dsh-sixstep-gate/index.js', /__HOME__|C:[\\/]+ecos/],
    ['plugins/dsh-persona/index.js', /__HOME__|C:[\\/]+ecos/],
    ['plugins/dsh-reflex/index.js', /__HOME__|C:[\\/]+ecos/],
    ['plugins/dsh-agency/index.js', /C:[\\/]+ecos/],
    ['plugins/dsh-longgoal/lib/engine.mjs', /C:[\\/]+ecos/],
    ['plugins/ai-bridge/index.js', /__HOME__|C:[\\/]+ecos/],
    ['tools/loops/_root.mjs', /Python313/],
  ];
  const hits = [];
  for (const [rel, re] of scan) {
    const f = path.join(ROOT, rel);
    if (!exists(f)) continue;
    try {
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
      const n = lines.filter((l) => re.test(l)).length;
      if (n > 0) hits.push(`${rel}(${n})`);
    } catch { /* ignore */ }
  }
  if (hits.length === 0) ok('F', '占位路径', '已知清单内文件没有占位路径字样');
  else warn('F', '占位路径 / 换机必改（信息级）', `仍含占位路径 __HOME__ / C:/ecos / 本机路径：${hits.join(' ')} → 按 docs/SETUP.md「换机必改清单」替换成你的路径（多数可用 DSH_* 环境变量覆盖）`);
}

// ---------- 输出 ----------
const order = { FAIL: 0, WARN: 1, OK: 2 };
rows.sort((a, b) => order[a.level] - order[b.level] || a.area.localeCompare(b.area));
console.log(`\nECOS preflight（只读）· ${new Date().toISOString()} · ROOT=${ROOT}`);
console.log('─'.repeat(96));
for (const r of rows) console.log(`[${r.level}] ${r.area} · ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
const c = { OK: 0, WARN: 0, FAIL: 0 };
for (const r of rows) c[r.level]++;
console.log('─'.repeat(96));
console.log(`合计: OK ${c.OK} / WARN ${c.WARN} / FAIL ${c.FAIL}${c.FAIL === 0 ? ' → 结构就绪；WARN 项按 docs/SETUP.md 补齐即可（不阻塞内存主路）' : ' → 有 FAIL，先修 FAIL 再起宿主'}`);
process.exit(c.FAIL === 0 ? 0 : 1);
