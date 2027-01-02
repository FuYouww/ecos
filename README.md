# ECOS — 给 AI 挂的本地外脑

> English overview: [README.en.md](README.en.md) · Cost guard: [docs/COST.md](docs/COST.md) · Benchmark: `npm run bench` (synthetic smoke)

> **ECOS = 外脑**：给 AI 挂的本地辅助系统——让 AI **记得住、有出处、不谎报、跑得久**。
> 它不重造模型「读懂 / 推理 / 生成」的能力，而是在宿主侧、模型之下补一层可审计的本地辅助能力：记忆与知识、经验与规则、质量与验收、长程与流程、工具路由与数据获取。

当前开源版：`main` 分支 · 许可证 [MIT](LICENSE) · 作者 `FuYouww`

> **30 秒试跑**（纯合成样例，不需要宿主、个人数据或 API key）：
> `git clone https://github.com/FuYouww/ecos.git && cd ecos && npm run demo`
>
> ```text
> [S8 old] 题数=5（in_db 4 + not_in_db 1）
> hit@10=1 (4/4)  miss=无
> 假阳数=0
> loc located_ratio=0 file_or_line_ratio=1 states={"located":0,"file-level":4,"unlocatable":0,"missing":0}
> ```
>
> 这是合成样例的**检索级冒烟**，只证明管线可运行，不代表 §4 开发者本地读数（完整首屏输出与说明见 §6，口径见 [docs/REPRODUCIBILITY.md](docs/REPRODUCIBILITY.md)）。

---

## 0. 两个版本（2027-01-02 起）

ECOS 现在有两个形态，按需选用：

| 版本 | 是什么 | 入口 | 文档 |
|---|---|---|---|
| **① DSH 插件版（MVP）** | 挂到 DeepSeek Harness profile 的插件套件：import 5 个核心插件（self-state / dsh-persona / dsh-circulation / dsh-ecos-bridge / dsh-longgoal）+ 2 个规则插件，一条 `onboard --write-profile` 写依赖/bundles/links/官方 `includeHarnessIdentity:false` 配置 | `node scripts/onboard.mjs --write-profile <profile目录>` | [docs/ONBOARDING.md](docs/ONBOARDING.md) §3、§3.5 |
| **② Subject 主体版（MVP 骨架）** | 不依赖 DSH 宿主的独立 CLI 主体：自己的数据目录/身份/人格/记忆召回/唤醒池/经验/持久会话，默认调 `deepseek-flash`，无 key 走明确 mock；离线自检 16 项 | `node subject/index.mjs selftest` / `demo` / `chat` | [docs/SUBJECT.md](docs/SUBJECT.md) |

> 两版共用同一套记忆/经验/人格/唤醒池模块；区别只在「谁提供对话循环与宿主界面」。成型度体检与缺口见开发者审计报告（公开仓只保留可复验命令与设计）。

---

## 1. ECOS 是什么

- **不是另一个模型**：模型仍然负责理解与生成；ECOS 是外挂在宿主侧的一层本地系统，给模型提供**可溯源**的上下文与约束。
- **五个子系统 A–E**：记忆/知识（A）、经验/规则（B）、质量与验收（C）、长程与流程（D）、工具路由/数据获取（E）。
- **核心判据**：挂 ECOS vs 不挂 ECOS 的端到端正确率（同题 / 同模型 / 二值判分），而不是「看起来更谨慎」。
- **工程纪律**：证据可复算、可回退；未验证标 `unverified`；staging 先验 → 备份 → 应用 → 复验。

---

## 2. 顶层位置图

```text
用户 / 任务 / 对话
        │
        ▼
┌────────────────────────────────────────────────────────────┐
│ 宿主（如 DeepSeek Harness 桌面端 / 其他桌面 AI 宿主）          │
│  拼 prompt：规则(AGENTS.md) + 经验建议 + 召回证据块 + 用户消息   │
│  工具调用、定时任务、唤醒                                       │
└──────────────────────┬─────────────────────────────────────┘
                       ▼
                ┌───────────────┐
                │  模型（LLM）    │  无状态前向；只按本轮上下文生成
                └───────┬───────┘
                        ▼
┌────────────────────────────────────────────────────────────┐
│                    ECOS（外脑，本地）                         │
│  A 记忆/知识（读+写）   B 经验/规则管理   C 质量与验收           │
│  D 长程与流程           E 工具路由/数据获取                     │
└────────────────────────────────────────────────────────────┘
   ↕ 编排层（不属于 ECOS）：决定「谁来改 ECOS」的工作方式
   ↕ 外部数据源（旁路）：网页 / 文档抓取等，抓回后喂给 A
```

读图要点：
- ECOS 是外挂在宿主侧、模型之下的**本地系统**，不是模型的一部分。
- 外部数据源是**旁路**：抓回来喂给 A（记忆/知识），不进主链路。
- 编排方式（多智能体分工等）不是 ECOS 的组件。

---

## 3. 五个子系统（A–E）

| # | 子系统 | 回答的问题 | 主要组件 / 落点 | 现状摘要（2027-01-03 读数） |
|---|---|---|---|---|
| **A** | 记忆 / 知识 | 记得什么？出处在哪？ | `plugins/self-state/homeostasis/recall.mjs`（旧六源 + 源7 语料：docs/tools/knowledge + bigram-IDF + MIN_REL 0.20 + 语言分叉）；快照 v5 + 指纹；回链 `loc` 三态；`tools/loops/extbrain/recall-*.mjs`（语料构建 / 检索 / 门 / 对比）；语义旁路 `recall-semantic.mjs`（可选 `@xenova/transformers`） | 主路词法召回可用；**英文召回语言分叉已修**（英文 6 题 5/6=83.3%，rel 不再虚高）；语义可救率未过 30% 门槛 → **向量全文未上、语义臂仅旁路** |
| **B** | 经验 / 规则管理 | 以前学到啥？什么规矩？啥已核实？ | `plugins/dsh-ecos-bridge`（经验/规则桥接 → 建议注入）；`AGENTS.md`（规则唯一权威源）；`plugins/dsh-persona`；规则/事实/经验记录文件（本地运行态，不入库） | 桥接代码在仓库；经验库闭环部分停写/待修（本地数据与内容未复核 = unverified） |
| **C** | 质量与验收 | 对不对？可不可信？ | 7 条判据；50 题 / 15 卷 / 公开基准 / 机械金标；`judge` 统一 deepseek-flash；`tools/loops/extbrain/*` 评测、盲评、审计门与反例门 | **主判据已出**（§4）；验收尺尚未接进插件主链路；同模型自查 ≠ 独立复核（unverified） |
| **D** | 长程与流程 | 干完没？断点续做？ | `plugins/dsh-longgoal`（长程目标 + DoD 硬闸 + 状态合并）；`plugins/dsh-sixstep-gate`（流程闸门）；staging 先验纪律 | 长程插件可用；DoD 只校验 evidence 非空（可被自证绕过）；多角色对抗仅文档模板 |
| **E** | 工具路由 / 数据获取 | 调谁？数据从哪来？ | `plugins/dsh-circulation/wake-pool.mjs`（唤醒池）；`tools/gate.mjs`（本地 127.0.0.1:18800 门，独立进程）；`plugins/ai-bridge`（本机 AI 客户端桥）；外部数据抓取插件 | 门与唤醒池代码在仓库；账本样本少，路由仍在演进 |

---

## 4. 关键数字（证据与边界）

> 以下读数来自开发者的**本地完整数据环境**（含个人记忆语料与本地审计题集）。这些数据**不随开源仓库发布**，因此不能只靠 clone 本仓库复现；数字用于说明机制有效性，引用时请连同边界一起看。完整口径、模型/温度/种子/判分参数、检验公式与不可复现原因见 **[docs/REPRODUCIBILITY.md](docs/REPRODUCIBILITY.md)**。

| 指标 | 读数 | 说明 |
|---|---|---|
| **主判据 P0 v2**（n=36） | 挂 ECOS **77.8%**（28 对 / 3 部分 / 5 错，Wilson CI 61.9–88.3） vs 不挂·开放域 **36.1%**（13/10/13，CI 22.5–52.4） vs 不挂·拒答 25.0%（9/0/27） | 差值 **+41.7pp**；McNemar 精确 **p=0.0007**（b=17, c=2） |
| **英文召回层**（n=6） | 修前 2/6 = 33.3% → 修后 **5/6 = 83.3%**（对 5 / 部分 0 / 错 1）；不挂开放域对照 3/6 = 50.0% | 唯一错题属外部真值口径题（语料外知识该拒答还是用参数知识答，待拍板）；n=6 不做显著性宣称 |
| 中文 50 题回归 | hit@10 **0.98**（49/50，唯一 miss `T01`）、fp **11**、loc **0.724** | 同一口径下不因英文分叉修复而回退 |
| 15 卷回归 | hit@10 **1.00**、fp **11**、loc **0.839** | — |
| 负例拒答 | **6/6** | — |
| 裁判一致性 | J1 == J2 **103/108 = 95.4%** | 同模型（deepseek-flash）自查 ≠ 人工/异模型独立复核（**unverified**） |
| 语义可救率 | strict 2/3 = 66.7%（CI 20.8–93.9）；lenient 6/15 = 40.0%（CI 19.8–64.3）；LoCoMo 3/24 = 12.5%（CI 4.3–31.0） | 所有口径 CI 下界 < 30% → **未批准全量向量化**；语义库覆盖 397/193k = 0.2%，仍是旁路 |
| 召回索引（开发者环境） | 快照 v5：193,494 块 / 575 卡 / fp `5cef682554475d5f` | **2027-01-01 12:02 CST 重建读数**；截至 2027-01-03 开发者本机已漂到 193,891 块（持续入库的正常变化）；开源仓库不含该快照与个体语料，首次用到时按仓库自带内容自动建索引 |

---

## 5. 仓库目录结构

```text
ecos/
├─ README.md                     ← 你在这里
├─ LICENSE                       ← MIT（Copyright (c) 2026 FuYouww）；第三方组件见 THIRD_PARTY_NOTICES.md
├─ THIRD_PARTY_NOTICES.md        ← 第三方署名与许可（dsh-bili-interactor：acttk MIT）
├─ CHANGELOG.md                  ← 版本与变更记录（v0.1.0 pre-alpha）
├─ CONTRIBUTING.md               ← 贡献说明
├─ AGENTS.md                     ← 给在本仓库工作的 AI / 协作者的规则（通用版）
├─ package.json                  ← 仅脚本入口（主路无第三方依赖、不设 type=module）
├─ .env.example                  ← 4 键占位模板（无真实 key）
├─ .gitignore
├─ .github/
│  ├─ ISSUE_TEMPLATE/            ← issue 模板
│  ├─ PULL_REQUEST_TEMPLATE.md   ← PR 模板
│  ├─ SECURITY.md                ← 安全披露渠道
│  └─ workflows/ci.yml           ← CI（Node 22，离线测试 + demo；预存在失败标非阻塞）
├─ docs/
│  ├─ ARCHITECTURE.md            ← 架构（v2 口径：ECOS=外脑 / A–E / 位置图 / 数据流 / 护栏 / 向量对照）
│  ├─ SETUP.md                   ← 快速部署 / 宿主挂载 / 自检 / 换机必改清单 / 限制
│  ├─ PLUGINS.md                 ← 14 个插件：作用 / 宿主要求 / 可选性 / 第三方归属 / 外部依赖
│  └─ REPRODUCIBILITY.md         ← 评测口径 / 模型与检验参数 / 为何 §4 读数不能仅靠 clone 复现
├─ samples/                      ← **纯合成样例**（语料 / 样本题 / 金标 / 裁判格式示例，不含个人数据）
├─ plugins/                      ← DeepSeek Harness 插件源码（14 个目录：self-state、dsh-longgoal、
│                                   dsh-circulation、dsh-sixstep-gate、dsh-ecos-bridge、
│                                   dsh-persona、dsh-reflex、dsh-agency、dsh-gate、dsh-jot、
│                                   ai-bridge、web-artifacts、balance-probe、dsh-bili-interactor）
├─ scripts/
│  ├─ preflight.mjs              ← 只读预检：环境 / 配置 / 数据 / 宿主挂载 / 端口 / 占位路径
│  └─ demo.mjs                   ← 一键合成样例 demo（隔离临时目录；npm run demo）
└─ tools/
   ├─ gate.mjs                   ← 本地 127.0.0.1:18800 门（独立进程，不随宿主重启）
   └─ loops/
      ├─ _root.mjs               ← 路径/解释器推导小工具
      └─ extbrain/               ← 评测 / 检索 / 盲评 / 证据门 / 路由账本等脚本（*.mjs）
```

---

## 6. 五分钟快速开始

```powershell
# ① 前置：Windows 10/11 · Node >= 22.5 · Git（可选：DeepSeek Harness 桌面端）
# ② 拉仓库（公开仓库）
git clone https://github.com/FuYouww/ecos.git
cd ecos
# ③ 依赖：主路无第三方 npm 依赖（纯 Node 内置 + node:sqlite），不需要 npm install
#        语义旁路 recall-semantic.mjs 的 @xenova/transformers 为可选依赖（不装自动降级 hash-384）
# ④ 一键 onboarding：建 .env 占位、导入 --notes 可选、种子人格/状态/技能/经验、建记忆索引
node scripts/onboard.mjs
#    可选：导入你自己的 Markdown 笔记进记忆库 → node scripts/onboard.mjs --notes D:\my-notes
# ⑤ 端到端合成样例 demo（隔离临时目录；记忆命中 + 唤醒池第 1/2/3 次同类升级 + 经验注入 + 人格状态）
npm run demo
# ⑥ 只读自检（onboard + demo 后；exit 0 才过这一步）
npm run selfcheck
# ⑦ 部署只读预检（典型 OK 10–15 / WARN 12–14 / FAIL 0，视是否在 git 仓库/是否装宿主等环境而变）：
node scripts/preflight.mjs
# ⑧ 自测（内存/召回/稳态；期望 49/51，2 项为预存在失败）：
node plugins/self-state/homeostasis/homeostasis.test.mjs
# ⑨ 挂宿主（可选，见 docs/SETUP.md §6）：profile 里加 link: → 重启宿主才生效
```

**`npm run demo` 真实输出**（全新 clone，合成样例；`<repo>` 为你的 clone 路径，Windows 下可能多一行 SQLite ExperimentalWarning）：

```text
[demo] root=<repo>
[demo] corpus=<repo>\samples\corpus（合成样例；已隔离 HOME/记忆/技能/状态）
[S8 old] 题数=5（in_db 4 + not_in_db 1）
索引块数=4 命中块=4
hit@10=1 (4/4)  miss=无
假阳数=0
loc located_ratio=0 file_or_line_ratio=1 states={"located":0,"file-level":4,"unlocatable":0,"missing":0}
RAGAS context_recall=1 context_precision=1
...
[demo] ---- 样例复盘摘要 ----
[demo] hit@10=1 (4/4)  miss=无
[demo] fp_eval=0  false_positive_questions=0
[demo] loc states={"located":0,"file-level":4,"unlocatable":0,"missing":0}  located_ratio=0  file_or_line_ratio=1
[demo] ---- 唤醒池多轮样例 ----
[demo] 第1次同类：seen=1 tier=1 hits=1 line=【唤醒池】tier1。evoke·01-aster-console.md(0.71)…
[demo] 第2次同类：seen=2 tier=2 reused=true …
[demo] recall 升级：status=done hits=1
[demo] 第3次同类：seen=3 tier=3 …
[demo] skill 升级：status=done hits=1
[demo] 不同问题对照：seen=1 tier=1 hits=1（不升级）
[demo] ---- 经验库与注入样例 ----
[demo] ecos:advice 注入文本：adviceId=… chars=118 含前缀=true
[demo] ---- 人格/状态/唤醒池注入样例 ----
[demo] persona digest：586 字，含名字=true，含边界=true
[demo] 说明：这是合成样例端到端冒烟（记忆命中/唤醒池多轮/经验注入/人格状态），不代表 README §4 的开发者本地数据读数。
```

> 该样例的 loc 为 `file-level`（样例语料是 docs 正文块，未做行级定位）；它只证明评测/召回管线可运行，**不代表也不替代 README §4 的个人数据读数**（口径见 [docs/REPRODUCIBILITY.md](docs/REPRODUCIBILITY.md)）。
>
> 首次调用召回会在本地内存中按仓库自带文档自动建索引（实测约 45–80ms / 约 250 块，冷克隆 254 块，随 `docs/` 内容与冷热缓存略变；不联网、不需要 key）；常驻进程空闲约 0.5s 后把快照缓存写到 `workspace/state/recall-index.snapshot`（短命命令可能来不及落盘，不影响召回）。
> **注意**：开源仓库不随附个人语料与运行态数据；若希望召回在你的资料上工作，按 [docs/SETUP.md](docs/SETUP.md) 放入自己的语料或设置 `DSH_*` 环境变量指向你的数据目录。

从 clone 到同款效果的 10 分钟上手/能力清点/复测清单 → **[docs/ONBOARDING.md](docs/ONBOARDING.md)**；完整部署/换机细节 → **[docs/SETUP.md](docs/SETUP.md)**。

---

## 7. 挂到宿主上（简述）

- ECOS 的插件挂在 **DeepSeek Harness 桌面端**的 profile（`~/.dsh/profiles/desktop/` 目录下的 `package.json` + `node_modules`）上：`dependencies` 里用 `link:` 指向本仓库 `plugins/<dir>`，或用 Junction/软链把包链接进 `node_modules`。
- 宿主启动时**一次性 `import()`** 插件代码，常驻 host 进程内存，**没有热重载** → 改完代码必须**重启宿主**才生效。
- 宿主为单实例；`tools/gate.mjs` 是**独立进程**（默认 `127.0.0.1:18800`），不随宿主重启，需要时手动启动：`node tools/gate.mjs`（`GET /health` 免 token 验活）。
- 豆包桌面等其他应用与本仓库没有代码挂载关系；本仓库的插件只挂 DeepSeek Harness 的 desktop profile。
- 14 个插件各自的作用、宿主要求、是否可选、第三方归属与外部依赖见 **[docs/PLUGINS.md](docs/PLUGINS.md)**。其中 `dsh-bili-interactor`（第三方 `acttk` MIT）与 `ai-bridge` 的 14 个网页/桌面客户端 adapter 属**可选数据获取旁路**，不影响主记忆/验收链路。

---

## 8. 安全与隐私说明

- **不入库**：真实 API Key / Token / Cookie / `.env`、`workspace/` 运行态数据、`audit/` 审计与个人复盘、个人记忆语料与题库、`*.sqlite3` / 快照、日志、计划任务 XML。
- 仓库源码中与本机相关的路径已脱敏为占位符：
  - `__HOME__` —— 你的用户目录（Windows 下通常是 `%USERPROFILE%`）；
  - `C:/ecos` —— 你 clone 后的仓库根目录；
  - `C:/ecos-data/reme-workspace` —— 可选的本地记忆工作区。
  在真机使用前按 [docs/SETUP.md](docs/SETUP.md)「换机必改清单」替换或配置 `DSH_*` 环境变量。
- `.env` 已被 `.gitignore` 忽略，仓库里只有 `.env.example` 占位模板；提交前请自查 `git status`，不要把任何凭据或个人数据带进提交。
- 评测题集（50 题等）因含个人记忆引用**未纳入开源仓库**；`tools/loops/extbrain/` 中的脚本作为方法参考与工具链存在，运行需要你自备题库与数据；可先跑 `npm run demo` 用纯合成样例验证管线。
- 第三方组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)（`plugins/dsh-bili-interactor/` 为 `acttk` 的 MIT 作品，Copyright (c) 2026 acttk，保留其 `LICENSE`）；其余代码为 MIT。
- 可选依赖：语义旁路 `tools/loops/extbrain/recall-semantic.mjs` 需要 `@xenova/transformers` + `Xenova/bge-small-zh-v1.5` 模型（默认装到 `workspace/state/extbrain/_semenv`，不随仓库发布）；未安装时自动降级 `hash-384`。主路与 demo 不依赖它。

---

## 9. 已知 unverified 与限制

- **主判据/回归数字来自开发者本地数据环境**（个人语料 + 审计题库），开源仓库无法独立复现 77.8% / 0.98 等读数；引用时应视为「开发者报告值」而非第三方复现结果。
- **裁判独立性**：J1/J2 判分均为同一模型（deepseek-flash）→ 同模型自查 ≠ 人工 / 异模型独立复核（unverified）。
- **英文层 n=6**：样本小；其中 1 题是外部真值口径题（待拍板），不做显著性宣称。
- **语义可救率**：样本小（strict 仅 3 题），CI 下界均 <30% →「未过门槛」为暂定结论；未做全量向量化。
- **宿主端到端**：插件在宿主内的真实加载、重启、注入链路依赖 DeepSeek Harness 桌面端运行环境；未随开源发布自动化端到端测试。
- **多脚本仍含占位路径**：部分插件与 `tools/loops/extbrain` 脚本保留了 `C:/ecos` / `__HOME__` 占位默认值，未逐一改成环境变量推导；用到哪个按 SETUP 清单改哪个即可（`wake-pool.mjs` 的 `NODE` 已改 `process.execPath`/`DSH_NODE`）。
- **公开版新增的通用替代件**：`tools/loops/{evoke,skill-recall}.mjs`、`scripts/reme-semantic.mjs`（公开版轻量词法检索器）、`tools/ecos-lessons.mjs`（JSONL 经验库 + Node 版 advice 同步，替代未随仓库发布的 Python `ecos_adapter`）、`scripts/onboard.mjs` / `scripts/selfcheck.mjs`。仍不在公开仓的：`tools/longgoal/create.mjs` / `status.py`（离线测试显式跳过）、`tools/circ/attention.py`（可选，缺失时如实记不可用）、个人数据/私有审计；详见 [docs/ONBOARDING.md](docs/ONBOARDING.md) 与 [docs/PLUGINS.md](docs/PLUGINS.md)。
- **B / D 子系统**：部分经验闭环与长程闸门只有骨架/部分实现，细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §6。
- **CI / 预存在测试失败**：`homeostasis.test.mjs` 基线 49/51（2 项预存在失败，非本次引入）；`ai-bridge`、`recall-learned-route`、`dsh-sixstep-gate` 的离线测试仍有依赖开发机绝对路径/本机状态的已知失败，CI 中单列为非阻塞已知项（见 `.github/workflows/ci.yml`）。

---

## 10. 文档索引

| 文档 | 说明 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | **ECOS 架构（v2 口径）**：ECOS=外脑、三层位置图、A–E 五子系统、数据流、7 条护栏、向量/更简单做法对照、术语表 |
| [docs/ONBOARDING.md](docs/ONBOARDING.md) | **从 clone 到同款体验**：能力→组件清点表、10 分钟上手、自检清单、宿主复测步骤、局限声明 |
| [docs/SETUP.md](docs/SETUP.md) | **快速部署 / 换机指南**：前置、clone、依赖、`.env`、数据说明、宿主 link 与重启、自检、换机必改清单、常见坑、限制 |
| [docs/PLUGINS.md](docs/PLUGINS.md) | **14 个插件清单**：作用 / 子系 / 宿主要求 / 是否可选 / 第三方归属（bili = acttk MIT）/ 未随仓库发布的外部依赖 |
| [docs/REPRODUCIBILITY.md](docs/REPRODUCIBILITY.md) | **复现性说明**：指标口径、模型/温度/种子/判分参数、Wilson/McNemar 公式、为何 §4 数字不可仅靠 clone 复现 |
| [samples/README.md](samples/README.md) | **纯合成样例数据说明**：4 篇语料、5 道样本题、金标/裁判格式示例，以及合成 persona / 技能 / lessons 样例，配合 `npm run demo` |
| [AGENTS.md](AGENTS.md) | 在本仓库工作的 AI / 协作者规则（通用版）：子系统归属、证据与 `unverified`、隐私红线 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献方式与提交前自检 |
| [CHANGELOG.md](CHANGELOG.md) | 版本与变更记录 |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | 第三方署名与许可声明 |
| [.github/SECURITY.md](.github/SECURITY.md) | 安全漏洞私下披露渠道 |

---

## License

[MIT](LICENSE) © 2026 FuYouww；第三方组件（`plugins/dsh-bili-interactor/`：`acttk` MIT，Copyright (c) 2026 acttk）见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
