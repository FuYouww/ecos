# 快速部署 / 换机指南（开源版）

> 目标：在一台新机器上把 ECOS 开源版 clone 下来，**先能跑只读预检 + 召回自测 + 宿主挂载**，再按需接自己的语料与数据。
> 当前开源版：`main` 分支 · 仓库 `https://github.com/FuYouww/ecos.git` · 许可证 MIT。

---

## 0. 五分钟快速开始

```powershell
# ① 前置：Windows 10/11 · Node >= 22.5（node:sqlite）· Git（可选：DeepSeek Harness 桌面端）
# ② 拉仓库（公开）
git clone https://github.com/FuYouww/ecos.git
cd ecos
# ③ 依赖：无第三方 npm 依赖（纯 Node 内置 + node:sqlite），不需要 npm install
# ④ 配置：复制 .env.example → .env，按需填 LLM_API_KEY（仅模型生成/判分脚本需要；自检不需要）
Copy-Item .env.example .env
# ⑤ 只读预检（期望 FAIL 0；缺数据/宿主多为 WARN）
node scripts/preflight.mjs
# ⑥ 自测（稳态/召回）：期望 49/51（2 项预存在失败）
node plugins/self-state/homeostasis/homeostasis.test.mjs
# ⑦ 召回调一次（自动从仓库自带 docs 建内存索引，不联网）
node --input-type=module -e "import('./plugins/self-state/homeostasis/recall.mjs').then(m=>{const r=m.recallHits('ECOS 是什么',{top:5});console.log(r.stats.lang,r.hits.length,r.stats.chunks)})"
# ⑧ 可选：起本地门（独立进程，默认 127.0.0.1:18800）
node tools/gate.mjs
```

**实测（开源版工作区，2027-01-03，Windows / Node v22.19.0）**：
- `node scripts/preflight.mjs` → **OK 15 / WARN 12 / FAIL 0**（在 `main` 分支 git 仓库内；首次 `git init` 之前为 OK 10 / WARN 14 / FAIL 0；WARN 为缺 `.env`、`.runtime/ports.json`、个人数据目录、宿主挂载等，属正常）；
- `recallHits` 冷启动：`lang=zh`、`hits=1`、`rel=0.7305`、`chunks=145`（仅 `doc-doc`：仓库内 5 个 `docs/*.md`/根目录文档切成 145 块；`doc-tool` 源只收 `.md/.txt/.jsonl/.yaml/.yml/.json`，故 `tools/*.mjs` 不被收；`knowledge`/`learned`/记忆卡/span 等个体源不在仓库里）——**不崩溃、无 0.77–0.84 虚高误召回**，首次约 45 ms；英文问 `lang=en`、命中 1（文档自引用，rel=1）；
- `homeostasis.test.mjs` → **49/51**（2 项失败为插件入口三段与 A 其余 drives，与开发环境基线一致，属预存在）。

---

## 1. 前置

| 项 | 要求 | 说明 |
|---|---|---|
| OS | Windows 10/11 | 代码与脚本以 Windows 为先（PowerShell / 盘符路径）；跨平台未验证 |
| Node | **>= 22.5**（建议 22 LTS 或 24） | 召回用到内置 `node:sqlite`；不带 `node_modules` |
| Git | 任意较新版本 | 只用于 clone / 贡献 |
| DeepSeek Harness 桌面端 | 可选 | 只有「把插件挂进宿主」才需要；只跑预检/召回自测/门不需要 |
| Python | 可选（3.10+） | 仅部分旁路脚本/插件（如 B 站互动）使用；`DSH_PYTHON` 可指定 |
| 代理 | 可选 | 仅访问 GitHub 或外部 API 时需要 |

---

## 2. 拉仓库（公开仓库）

```powershell
git clone https://github.com/FuYouww/ecos.git
cd ecos
```

- 公开仓库不需要认证；如果直连 GitHub 失败，设置代理：
  ```powershell
  $env:HTTPS_PROXY='http://127.0.0.1:7897'; $env:HTTP_PROXY='http://127.0.0.1:7897'
  ```
- 若在代理下 `git clone` 报 `schannel: failed to receive handshake, SSL/TLS connection failed`（Windows 默认 TLS 后端问题），换 OpenSSL 后端：
  ```powershell
  git -c http.sslBackend=openssl clone https://github.com/FuYouww/ecos.git
  ```

---

## 3. 依赖与入口

- **没有第三方 npm 依赖**：根 `package.json` 只列脚本，不需要 `npm install`。
- 可用入口（`package.json` scripts）：
  ```powershell
  npm run preflight            # node scripts/preflight.mjs（只读预检）
  npm run selftest:self-state  # node plugins/self-state/homeostasis/homeostasis.test.mjs
  npm run gate                 # node tools/gate.mjs（默认 127.0.0.1:18800）
  ```
  没有 `npm` 也可直接用 `node <path>` 调。

---

## 4. 配置（`.env`，只在本机，不入库）

```powershell
Copy-Item .env.example .env
# 编辑 .env，把 LLM_API_KEY 换成你的 key
```

模板只有 4 个键（只写占位值，仓库里没有真实 key）：

| 键 | 示例 | 说明 |
|---|---|---|
| `LLM_BACKEND` | `openai` | OpenAI 兼容接口 |
| `LLM_MODEL_NAME` | `deepseek-flash` | 判分 / 生成统一用 `deepseek-flash` |
| `LLM_BASE_URL` | `https://api.deepseek.com` | 可换你的兼容端点 |
| `LLM_API_KEY` | `sk-your-key-here` | 只写本机 `.env`，永不入库 |

- `.env` 已被 `.gitignore` 忽略；只留占位值时 `preflight` 报 `WARN`（不 FAIL）。
- 读 `.env` 的脚本按「当前工作目录」查找 → **在仓库根目录运行脚本**。
- 只跑词法召回 / `homeostasis.test.mjs` / `preflight` **不需要** key；跑模型生成/判分脚本才需要。

---

## 5. 数据：仓库不带什么，自己怎么接

### 5.1 仓库里有什么 / 没有什么

- **随仓库发布**：插件源码 `plugins/**`、评测/检索脚本 `tools/loops/extbrain/**/*.mjs`、`tools/gate.mjs`、`scripts/preflight.mjs`、文档与模板。
- **不随仓库发布**（个人运行态，按隐私与体积排除）：
  - `workspace/` 整个目录（召回快照、卡片、经验/规则记录、台账、索引、知识/技能语料等）；
  - `audit/`（审计记录、评测题集与个人复盘）、`reports/`；
  - `*.sqlite3` / `*.db`（包括经验库、个人旧工程数据库）、ReMe 记忆工作区、语义模型缓存（`bge-small-zh-v1.5` ONNX）；
  - `.env`、日志、`.runtime/`、备份 `*.bak-*`、计划任务脚本/XML。

### 5.2 首次运行会发生什么

- `recall.mjs` **缺数据时不报错**：各源按目录存在与否降级为空；会在 `workspace/state/` 下按需生成 `recall-injection.jsonl`（注入台账）与 `recall-index.snapshot` 快照缓存（空闲重建定时器 0.5s，且 `unref`，短命 `node -e` 进程可能来不及落盘——不影响召回；常驻进程或调 `rebuildIndexNow()` 会落盘）。
- 开源版仓库自带内容首次建索引实测：`chunks=145`（仅 `docs/*.md`，5 个 md 文档）；加自己的文档进 `docs/`、或按 `DSH_*` 环境变量指向原有数据目录后块数随之增长。

### 5.3 接入自己的语料 / 数据（可选）

按需把自己的资料放进下列位置（都在仓库根下，已 `.gitignore` 忽略，不会误提交）：

| 源 | 默认位置 | 环境变量覆盖 | 说明 |
|---|---|---|---|
| 文档 | `docs/` | `DSH_DOCS_WS` | `.md/.txt/.jsonl/.yaml/.yml/.json` 会被切块 |
| 工具说明 | `tools/`（同上格式） | `DSH_TOOLS_WS` | 脚本本身（`.mjs`）不会被收，放说明类文档即可 |
| 知识 | `workspace/knowledge/` | `DSH_KNOWLEDGE_WS` | 同上 |
| 记忆/状态工作区 | `workspace/state/` | `DSH_STATE_WS` | 召回快照、注入台账、经验/事实等落在这里 |
| 经验/规则库 | 见各插件环境变量 | `DSH_ECOS_STATE_DIR` 等 | `plugins/dsh-ecos-bridge` 等使用 |
| 个人记忆工作区 | `<仓库上级>/deepseek-memory/reme-workspace`（默认推导） | `DSH_MEM_WS` | ReMe 语料；不存在时自动为空 |
| 旧经验库 SQLite | `~/.dsh/dsh-soul/shared/evolve.sqlite`（宿主） | `DSH_SOUL_DB` | 不存在时自动降级跳过 |
| 技能语料 | `workspace/skills/learned/` | `DSH_SKILL_WS` | 学习沉淀 |
| 根 / 家目录 / Python | 模块位置上两级 / 系统 home | `DSH_ROOT` / `DSH_HOME` / `DSH_PYTHON` | 路径与解释器覆盖 |

> **不要**把个人数据、key、数据库放进 git 提交；`.gitignore` 已覆盖上述目录，提交前仍请 `git status` 自查。

---

## 6. 挂到宿主上（DeepSeek Harness 桌面端，可选）

ECOS 的插件挂在 DeepSeek Harness 的 desktop profile 上：

1. profile 目录一般在 `~/.dsh/profiles/desktop/`（含 `package.json`、`node_modules/`、`cordis.patch.yml` 等；不同版本可能略有差异）。
2. 在 profile 的 `package.json` 里，把本仓库的插件用 `link:` 加进 `dependencies`（示例，把 `<REPO>` 换成你 clone 的绝对路径，正斜杠）：
   ```json
   {
     "dependencies": {
       "@dafeiyu/self-state": "link:<REPO>/plugins/self-state",
       "dsh-longgoal": "link:<REPO>/plugins/dsh-longgoal",
       "dsh-circulation": "link:<REPO>/plugins/dsh-circulation",
       "dsh-sixstep-gate": "link:<REPO>/plugins/dsh-sixstep-gate",
       "dsh-ecos-bridge": "link:<REPO>/plugins/dsh-ecos-bridge"
     }
   }
   ```
   并确认 `dsh.profile.bundles` 里启用了对应 bundle（按宿主版本文档/已有列表加）。
3. 若宿主/包管理器不处理 `link:` 依赖，也可用 **Junction / 软链** 把 `plugins/<dir>` 链到 `profile/node_modules/<包名>`（Windows: `New-Item -ItemType Junction -Path <profile>\node_modules\<包名> -Target <REPO>\plugins\<dir>`）。
4. **重启宿主**：宿主在启动时一次性 `import()` 插件代码，常驻内存，**没有热重载**；改完插件代码或首次配置 link 后必须完全退出并重启宿主才生效。宿主为单实例。
5. **本地门 `gate` 是独立进程**（默认 `127.0.0.1:18800`），不随宿主重启：
   ```powershell
   Start-Process -WindowStyle Hidden node -ArgumentList 'tools/gate.mjs'
   # 验活（免 token）：GET http://127.0.0.1:18800/health
   ```
   其它接口要 `X-Gate-Token`，token 文件在 `workspace/interop/mailbox/gate-token.txt`（首次启动自动生成/需本地保存）。
6. 宿主/插件均有本机路径与可选配置（`cordis.patch.yml`）。本仓库提供的是通用源码；宿主升级后若插件 ID/接口变化，以宿主版本为准。

---

## 7. 验收自检

| 检查 | 命令 | 期望 |
|---|---|---|
| 只读预检 | `node scripts/preflight.mjs` | `FAIL 0`；`WARN` 按提示补（缺数据/宿主都是 WARN 不阻塞） |
| 自测（稳态/召回） | `node plugins/self-state/homeostasis/homeostasis.test.mjs` | `49/51`（2 项预存在失败，与开发环境基线一致） |
| 召回（中文） | 见 §0 ⑦ | `lang=zh`，有命中/合理 rel；首次在 `docs/*.md` 上约 145 块（45ms 级） |
| 召回（英文） | `recallHits('what is the bottleneck on the memory read side')` | `lang=en`（语言分叉走英文词法路），不出现 0.77–0.84 的虚高无关块（开源文档若引用了测试句可能自命中，rel=1 属自引用） |
| 本地门 | `node tools/gate.mjs --port 18800`；访问 `/health` | 200 `{ok:true,...}` |
| 评测集（50 题等） | `node tools/loops/extbrain/eval/extbrain-eval.mjs --source old --top 10` | **仓库未随附题库/金标**（含个人记忆引用，已排除）；需自备题集并放到对应路径后才能跑，故开源版无法直接复现 77.8% / 0.98 等读数 |

> 提示：评测脚本里的路径（`audit/...`、旧题库位置）是开发环境约定，开源仓库未包含这些本地数据，属正常缺省。

---

## 8. 换机必改清单

仓库源码里把个人机器路径统一替换成了占位符，**不是能直接跑的生产路径**；按需替换即可（只影响用到对应功能的模块，不影响 `preflight` / 自测 / 词法召回核心）：

| 占位符 / 机器相关默认值 | 含义 / 改法 |
|---|---|
| `__HOME__` | 你的用户目录。把 `__HOME__` 换成你的用户主目录（Windows 下即 `%USERPROFILE%`，如 `__HOME__\\AppData\\Local\\...`） |
| `C:/ecos` | 你 clone 后的仓库根目录（如 `D:/code/ecos`）；也可以不改，直接用 `DSH_ROOT` 等 env 覆盖 |
| `C:/ecos-data/reme-workspace` | 你的 ReMe 记忆工作区（可不存在；用 `DSH_MEM_WS` 覆盖） |
| `C:/Python313/python.exe` | 你的 Python 解释器（用 `DSH_PYTHON` 覆盖） |
| 各平台客户端路径（如 `__HOME__\\AppData\\Local\\...\\kimi.exe`、`C:\\workbudy\\...`） | `plugins/ai-bridge` 的桌面客户端探测路径；只用已装的客户端就改成实际路径 |
| `DeepSeek Harness` 默认安装路径 / 内置 node | `plugins/dsh-circulation/wake-pool.mjs` 等；用 `DSH_NODE` / `DSH_HOST_EXE` 覆盖 |
| `.runtime/ports.json` | 部分脚本/重启脚本会读它；缺则按需自建（`{"ports":{"gate":18800,"reme":2333,"mindsea":2345,"web":3080,"cdp":9335}}`） |

**自查占位符分布的 PowerShell 命令**（在仓库根运行）：

```powershell
Get-ChildItem -Recurse -File | Where-Object { $_.Extension -in '.js','.mjs','.json','.yml','.md','.ps1' } |
  Select-String -Pattern '__HOME__|C:/ecos|Python313' | Group-Object Path |
  Sort-Object Count -Descending | Select-Object -First 30 Count,Name

# 查疑似凭据 / 个人联系方式（应无命中）
Get-ChildItem -Recurse -File | Select-String -Pattern 'sk-[A-Za-z0-9]{8,}','[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}'
```

> 说明：`__HOME__` 与 `C:/ecos` 等是**故意保留的占位符**，不是泄漏；它们集中在 `plugins/ai-bridge/clients/*`、`plugins/dsh-circulation/*`、`plugins/dsh-sixstep-gate/*`、`plugins/dsh-ecos-bridge/*`、`plugins/self-state/*`、`tools/loops/extbrain/*` 等默认值里。多数可用 `DSH_*` 环境变量覆盖，不必逐个改源码。

---

## 9. 安全与隐私

- 仓库**不含**：真实密钥/Token/Cookie、`.env`、`workspace/` 运行态、`audit/` 审计与个人复盘、个人语料/记忆库、评测题集与金标、`*.sqlite3`、快照、日志、计划任务、`.runtime/`、备份文件。
- 发布前已做全仓扫描：真实 API key、邮箱、手机号、旧机器用户目录、旧仓库地址与分支名、个人称呼等均 0 命中（作者署名仅 `LICENSE`）。
- 源码中统一占位符：`__HOME__`、`C:/ecos`、`C:/ecos-data/reme-workspace`；这些不是可用的真实路径，请按 §8 换成你的。
- 本仓库以 MIT 许可证开源；引用外部产品/服务名称仅为说明兼容性，不代表其官方认可。

---

## 10. 已知限制 / unverified

1. **评测读数不可从本仓库直接复现**：50 题/15 卷等题库与个人记忆语料、索引快照、旧经验库、语义模型缓存均未随仓库发布 → 77.8% / 0.98 / 英文 5/6 等数字只能作为开发者报告值引用；开源版 `extbrain-eval.mjs` 需自备题集/数据。
2. **宿主挂载/重启端到端**：未随仓库提供自动化测试；依赖 DeepSeek Harness 桌面端实际版本，换机后需按 §6 手动验证。
3. **白机（全新 OS / 无 Node / 无宿主）**：未做发布前的多机实机验证；本仓库仅在 Windows + Node v22.19.0 环境做过预检/自测/召回冷启动验证。
4. **大量占位路径未改成 env 推导**：部分插件与 `tools/loops/extbrain` 脚本仍保留 `C:/ecos` / `__HOME__` 默认值，用到哪个按 §8 处理。
5. **语义召回 / 向量全文**：`recall-semantic.mjs` 仅旁路参考，需自备 ONNX 模型与依赖；语义可救率未过 30% 门槛，**未启用向量全文**。
6. **裁判独立性**：主判据/回归读数中 J1/J2 均用 deepseek-flash（同模型自查）；人工/异模型独立复核仍属 `unverified`。

---

## 11. 贡献与许可

- 欢迎 issue / PR，先读 [CONTRIBUTING.md](../CONTRIBUTING.md) 与 [AGENTS.md](../AGENTS.md)。
- MIT License，见 [LICENSE](../LICENSE)。架构见 [docs/ARCHITECTURE.md](ARCHITECTURE.md)，总览见 [README.md](../README.md)。
