# ONBOARDING — 从 clone 到「同款体验」的可操作路线

> 目标：另一个人 clone 公开仓库后，不依赖开发者的本机目录/个人数据，能跑通：
> **记忆命中 → 人格/状态注入 → 唤醒池多轮升级 → 经验库注入 → 自检**。
> 公开仓库保持 MIT / 无个人数据；开发者的私有审计、个人语料、真实 host 运行态不在公开仓库里。

## 0. 10 分钟上手路径

前置：Node **>= 22.5**（`recall.mjs` 用 `node:sqlite`）、Git；可选 DeepSeek Harness 桌面端（仅「挂进宿主真实对话」需要）。主路零 npm 依赖，不需要 `npm install`。

```powershell
git clone https://github.com/FuYouww/ecos.git
cd ecos

# 1) 一键初始化（可重复运行；不覆盖已有个人文件；不写死本机路径）
node scripts/onboard.mjs
#    想把自己的 Markdown/笔记导入记忆库（可选，可多次 --notes）：
#    node scripts/onboard.mjs --notes D:\my-notes
#    想顺便把 profile 依赖写进宿主 profile（会先备份 package.json / cordis.patch.yml；可选）：
#    node scripts/onboard.mjs --write-profile "$HOME\.dsh\profiles\desktop"
#    它会自动做：dependencies + dsh.profile.bundles + node_modules links + cordis.patch.yml 的
#    system-prompt includeHarnessIdentity:false（官方口子，不修改宿主源码、不用破甲）

# 2) 端到端合成样例（隔离临时目录；记忆命中 + 唤醒池第 1/2/3 次同类升级 + 经验注入 + 人格状态）
npm run demo

# 3) 只读自检（要求先跑过 onboard 与 demo；exit 0 才算这一步过）
npm run selfcheck

# 3.5) 一键便携总自检（preflight + demo + selfcheck + subject selftest）
npm run portable-check

# 4) 部署只读预检（环境/宿主/端口；缺宿主/个人数据都是 WARN，不阻塞本地主路）
npm run preflight

# 5) 版本② 独立主体 MVP（不需要 DSH 宿主；默认 mock，配 .env 后 chat 走 deepseek-flash）
node subject/index.mjs selftest
node subject/index.mjs demo
#    node subject/index.mjs chat --session my-session --message "你是谁？"
```

`onboard.mjs` 会做什么：
1. 检查关键组件与 Node 版本；`.env` 缺失时从 `.env.example` 复制占位模板（不打印/不写入真实 key）。
2. 种子知识：`samples/corpus/*.md` → `workspace/knowledge/samples/`；把 `--notes` 指向的 `.md/.txt/.jsonl/.json/.yaml/.yml` 复制进 `workspace/knowledge/imported/<笔记名>/`。
3. 只补缺失地写入：`workspace/persona/persona.json`（合成示例人格，可自行替换）、`workspace/state/{today.md,boundary.json,feel.json,attention.json}`、`workspace/skills/learned/aster-sample-check.md`、`workspace/state/lessons.jsonl`（示例 lesson）+ `ecos-advice.json`。
4. 用 `recall.mjs --build-index` 在**本仓库 workspace 内**建本地记忆索引快照（隔离掉 `~/.dsh` / 兄弟目录个人数据）。
5. 生成 `workspace/onboarding/profile-links.example.json`（用你 clone 的实际绝对路径）并打印宿主 profile link 示例；不会自动重启宿主。

## 1. 能力 → 组件清点表（公开仓现状）

标记：✅ 已在公开仓可用（离线/合成样例实测）｜⚠️ 在但缺配置/依赖/仅提示层｜❌ 缺失或需自备

| 能力 | 主要组件（公开仓） | 状态 | 怎么开 / 怎么验 |
|---|---|---|---|
| **A 记忆（读）** | `plugins/self-state/homeostasis/recall.mjs`（词法切块 + IDF + 双门槛 + 快照 `workspace/state/recall-index.snapshot`） | ✅ | `node scripts/onboard.mjs --notes <目录>` 导入笔记并建索引；`npm run selfcheck` 会真调 `recallHits('岚星观测站的气象样本多久同步一次？')` 断言 `hits>=1`；也可 `node plugins/self-state/homeostasis/recall.mjs --build-index` 单独重建 |
| **A 记忆（写侧/长期语料）** | `workspace/knowledge/`（本地知识卡）、`--notes` 导入 | ✅（本地文件级） | 直接把资料放进 `workspace/knowledge/` 或再次 `node scripts/onboard.mjs --notes <新目录>` 后重跑 `--build-index`；外部 ReMe 记忆工作区 / `evolve.sqlite` 属可选外部源（`DSH_MEM_WS` / `DSH_SOUL_DB` 可覆盖），公开仓不随附 |
| **B 经验 / 规则** | `tools/ecos-lessons.mjs`（JSONL 经验库 + 原子生成 `ecos-advice.json`）→ `plugins/dsh-ecos-bridge`（`ecos:advice` 注入） | ✅（Node 通用替代；原 `ecos_adapter` Python 模块不在公开仓） | `onboard` 已初始化 2 条示例 lesson；增长经验：`node tools/ecos-lessons.mjs add --state-dir workspace/state --summary "一句话经验" --evidence <路径>`；`demo` 会真跑 add+sync 并断言 `readAdvice()` 含 `【ECOS 经验提示】` |
| **B 经验 / 规则（回写自动同步）** | `plugins/dsh-ecos-bridge` 轮次结束去抖 120s 后台 spawn | ✅（默认 Node 模式）/ ⚠️（实时自动 sync 未在冷克隆宿主里端到端验证） | 默认调用 `tools/ecos-lessons.mjs sync`；要回旧 Python 路径设 `DSH_ECOS_SYNC_MODE=python`（需自备 `ecos_adapter` 与 `DSH_ECOS_ROOT`） |
| **B 规则（长期规矩）** | `plugins/dsh-reflex`、`plugins/dsh-sixstep-gate`、根 `AGENTS.md` | ⚠️ 代码在公开仓，需挂宿主才进真实会话 | 按 `docs/SETUP.md` §6 加 profile link 后重启宿主；离线单测见 `docs/PLUGINS.md` |
| **情感 / 人格层** | `plugins/dsh-persona`（读 `workspace/persona/persona.json` 压成 ≤1600 字 `persona:core` 注入）；`plugins/dsh-circulation`（读 `today.md` / `boundary.json` / `feel.json` 注入状态条/边界/此刻） | ⚠️ 仅提示层 + 本地状态文件；公开仓已补合成示例 `samples/persona/persona.example.json` 且路径改为可移植（`DSH_ROOT`/模块相对推导） | `onboard` 种子 `workspace/persona/persona.json`；`demo` 真调 `dsh-persona.digest` 断言含名字/边界，并 mock `ctx` 调 `dsh-circulation.apply` 断言注入段；真实语气效果取决于宿主里的模型，未在冷克隆做真实轮评测 |
| **学习 / 理解** | `recall` 词法检索 + `tools/loops/skill-recall.mjs`（技能召回）+ `tools/ecos-lessons.mjs`（经验沉淀） | ✅ 组件可用 / ⚠️ 自动从对话蒸馏新技能/经验的生产器未随公开仓提供 | 手动把技能写成 `workspace/skills/learned/<name>.md`（带 `title/trigger` frontmatter），`skill-recall` 可在唤醒池第 3 次同类时召回；经验用 `ecos-lessons add` 累积。自动学习工具链需自备或后续接入 |
| **D 长程 / 自主优化** | `plugins/dsh-longgoal`（`longgoal_create` / `longgoal_status` / `longgoal_update` 三工具都在插件内注册；定时唤醒、断点、DoD evidence 校验） | ✅ 插件内三工具齐全；⚠️ 需宿主；公开版 complete 校验仍是旧口径（自动轮要求非空 evidence；未回迁私有仓更严的 `validateCompletionEvidence`）；宿主外 CLI `tools/longgoal/create.mjs` / `status.py` 未随公开仓发布 | 挂宿主后在会话中调用 `longgoal_*`；离线自测：`node plugins/dsh-longgoal/offline-test.mjs`；宿主外入口测试缺文件时显式跳过 |
| **唤醒池** | `plugins/dsh-circulation/wake-pool.mjs` + `plugins/dsh-circulation/index.js` + `tools/loops/evoke.mjs` + `tools/loops/skill-recall.mjs` + `scripts/reme-semantic.mjs` + `plugins/self-state/homeostasis/recall.mjs` | ✅ 离线/合成样例整链可用（公开版已补齐此前缺的 evoke/skill-recall/reme-semantic，并同步低分门控 0.05、recall 90s 超时、skill exit3=正常无候选、attention `log` 接线） | `npm run demo` 会真跑：第1次同类 `seen1/tier1`（evoke 命中）→ 第2次 `seen2/tier2` + recall 异步升级 `status=done` → 第3次 `seen3/tier3` + skill 异步升级 `status=done`（示例技能命中）→ 不同问题 `seen1/tier1` 不升级；真实宿主轮需重启后复测（见 §3） |
| **经验库 / 经验包** | `workspace/state/lessons.jsonl` + `workspace/state/ecos-advice.json` + `samples/lessons/lessons.example.jsonl` | ✅ | `node tools/ecos-lessons.mjs list --state-dir workspace/state --json` 查看；`add` 后自动 `sync`；`--selftest` 含空库/去重/反例断言 |
| **工具路由 / 数据获取** | `tools/gate.mjs`（本地门，手动起）；`plugins/ai-bridge` 等可选旁路 | ⚠️ 可选；不影响本地上手主路 | `node tools/gate.mjs`；`GET http://127.0.0.1:18800/health` |

## 2. 自检清单（怎么确认「这台有记忆了 / 唤醒池在跑 / 经验池会长」）

| 想知道 | 命令 / 看哪里 | 期望 |
|---|---|---|
| 初始化是否就绪 | `npm run selfcheck` | `PASS`、exit 0；含「人格层」「状态层注入」「经验注入」「记忆召回命中」「demo 唤醒池多轮」「demo 唤醒池升级」全绿 |
| 记忆是否有内容且能命中 | `npm run selfcheck` 的「本地记忆快照存在」「记忆召回命中」；或手动 `node tools/loops/evoke.mjs "岚星观测站气象样本多久同步一次？" --json` | 快照存在；`chunks>=1`；query 命中（示例种子语料 `hits>=1`） |
| 唤醒池是否在跑 | `npm run demo` 输出的「唤醒池多轮样例」；或看 `workspace/state/wake-use.jsonl`、`workspace/state/wake-pool.json`（真实宿主轮产生） | demo：tier `1→2→3`，不同问题回到 `1`，`recall:done` / `skill:done`；真实宿主：每次真实用户消息后多一条 `event:"query"` 行（含 `raw_hits/min_score/tier1_hits`），低分不再写入 `line` |
| 经验池是否会长 | `node tools/ecos-lessons.mjs add --state-dir workspace/state --summary "测试经验：先查日志再下结论"` 然后 `cat workspace/state/ecos-advice.json`（PowerShell `Get-Content`） | `lessons.jsonl` 多一行；`ecos-advice.json` 的 `text` 包含新经验且 `adviceId` 变化；`dsh-ecos-bridge.readAdvice()` 能读到 |
| 人格/状态是否进提示 | `npm run selfcheck` 的人格/状态层检查；宿主里看系统提示是否出现 `【人格】`、`【状态条】`、`【边界】`、`【此刻】`、`【刚才】`、`【唤醒池】` | 离线 mock 已断言；宿主真实轮属于 §3 复测 |
| 经验库工具自身反例 | `node tools/ecos-lessons.mjs --selftest` | `8 passed / 0 failed`（空库、去重、空 summary 被拒） |

## 3. 挂宿主后的真实复测（换机/首次挂载必做；本仓库离线自检不替代）

1. 按 `onboard` 打印的 `profile-links.example.json`，把 `link:<你的clone路径>/plugins/<目录>` **同时**合并进 profile `package.json` 的 `dependencies` 与 `dsh.profile.bundles`（两处缺一不可：DSH 只按 `bundles` 挂载插件，只写 `dependencies` 宿主不会加载）；推荐直接跑 `node scripts/onboard.mjs --write-profile <profile目录>`：它会备份并写 `dependencies` + `dsh.profile.bundles`、补建 `node_modules` junction，并在 `cordis.patch.yml` 写入官方 `system-prompt` 配置（`includeHarnessIdentity: false`、`personaPrefix/personaSuffix` 为空；已有 system-prompt 配置则跳过不改）。**不修改宿主源码、不用破甲**。确认 profile 的 `node_modules` 里能看到对应插件（pnpm/宿主怎么做以宿主版本文档为准）。
   - **卸载**：把 `package.json` / `cordis.patch.yml` 用 `onboard` 生成的 `.bak-*` 覆盖回去（或手动从 `dependencies` 与 `dsh.profile.bundles` 移除这 7 个包、把 `cordis.patch.yml` 的 `system-prompt` 块删掉），再完全退出并重启宿主即可；仓库本身的文件不受影响。
   - **自检**：`npm run demo` + `npm run selfcheck` 验本地管线；重启宿主后按本节 3–7 步验 live 注入与台账。
2. **完全退出并重启宿主**（插件只在启动时 import，常驻内存，没有热重载）。
3. 在宿主中先发 1 次：`岚星观测站的气象样本多久同步一次？`
   - 看 `workspace/state/wake-use.jsonl` 是否新增 `event:"query"` 行（`seen:1 tier:1`，带 `raw_hits/min_score`）；
   - 看系统提示/日志里 `【唤醒池】` 行内容是否出现 `evoke·aster-sample-check` 等真实命中；无命中时必须是「本批检索没找到（不是没记）」而不是低分噪声文件名；
   - 若配置了 attention（需要 `tools/circ/attention.py`，公开仓未随附）：`logs/attention-hook.log` 应出现 `acquire`/`wake`/`park` 行；缺该文件时日志会如实写 `attention.py not installed (optional)`。
4. 第 2 次发同一问题：`seen:2 tier:2`；`wake-use.jsonl` 出现 `event:"upgrade" kind:"recall" status:"done"`（超时上限 150s）；`wake-pool.json` 的 `line` 出现 `recall·` 命中/或如实无命中。
5. 第 3 次发同一问题：`seen:3 tier:3`；出现 `kind:"skill" status:"done"`（`skill-recall` exit 3 = 无候选也记 done，不是 failed）。
6. 换一个不同问题：`seen:1 tier:1`，不应升级。
7. 查看 `workspace/state/ecos-events.jsonl` 是否记录 `advice_served`（说明 `ecos:advice` 注入文本非空、桥接读到了经验）；`workspace/state/ecos-bridge.log` 可看后台 sync（默认 Node `tools/ecos-lessons.mjs sync`）是否 `sync done`。

> 冷克隆环境没有 DeepSeek Harness 时，第 3 步只能由你在装好宿主的机器上完成：**「offline demo/selfcheck 通过」不等于「宿主真实 UI 轮已验证」**。

## 3.5 人格与宿主默认提示（不修改宿主源码，不用破甲）

DSH 官方本身提供人格覆盖口子（本机 DSH 0.2.2-rc.1 实测）：

1. **关全局默认身份**：在 profile `cordis.patch.yml` 的 `system-prompt` 行设置 `includeHarnessIdentity: false`（原版默认 true 时是 `harness:identity` 段，order -1000，一句话 `You are an AI agent powered by DeepSeek Harness.`）。
2. **覆盖预设的 scoped persona**：官方内置 agent preset（standard/cordis/ptc/minimal）各自挂了 `@deepseek-ai/dsh-persona`，默认 `prefix` 是 `You are a coding agent powered by the {{model}} model.`（minimal 是 `You are a helpful software engineer assistant.`）。按官方 `dsh-agent-preset-registry` README：覆盖已发布 preset 必须整份替换该 preset 行的 `plugins` 列表（profile patch 里 `- id: preset-cordis ... config.plugins: ...`），把里面 persona 的 `prefix` 置空（或改成你自己的人格），人格交给全局 `dsh-persona` 的 `persona:core`（system section，order 490）。
3. **压缩不会吃掉人格主层**：`dsh-compaction-basic` 保留 surface 节点 0 的 `system/message`，只压缩其后的消息；动态 `runtime-context` 每步重算并在旧快照被替换后重新追加。人格放 system section、动态状态放 runtime context 是正确分层。
4. **不要用改宿主文件/去安全护栏的破甲补丁**：那类补丁会改 `@deepseek-ai/*` 产物、把审批放行/拒答/不可信数据边界一起洗掉，DSH 升级易失效且安全风险高；人格化诉求用上面官方配置即可。

边界：模型预训练/对齐自带的行为倾向不是 prompt 能 100% 消除的；**内置 agent preset 的 scoped `deployment:persona-prefix`（`You are a coding agent powered by the {{model}} model.` 等）不受全局 `includeHarnessIdentity` 控制**——若选中了某个内置 preset 仍会排在 `persona:core` 前，需按 DSH 官方 `dsh-agent-preset-registry` README 在 profile `cordis.patch.yml` 里按 row id 整份覆盖该 preset 的 `plugins` 列表、把 `persona.prefix` 置空（本机桌面 profile 已按此处理 `cordis`；新机的默认 preset 以宿主实际选择为准）。第三方 `dsh-raw-html-v2` 的 VCP 段若启用会以 order 200 排在 persona 前（固定硬编码，是否保留看是否使用视觉卡片）。详见私有仓同主题调研与落地报告（公开仓库仅保留脱敏做法）。

## 4. 怎么感知它在用 + 怎么判断效果好

### 4.1 可观察信号（每个都能落到文件/输出，不靠感觉）

| 信号 | 看哪里 | 期望看到 |
|---|---|---|
| 注入段 | 宿主 prompt 探测 / `subject/index.mjs demo` 的 `prompt sections:`；DSH 可用 `docs/ONBOARDING.md §3` 的 section 探测 | `persona:core`、`ecos:advice`、`circulation:status`、`circulation:recent` 都在；`subject` 输出显示 `【人格】【ECOS 经验提示】【记忆召回】【唤醒池】【边界】` |
| 唤醒台账 | `workspace/state/wake-use.jsonl`（DSH）或 `subject/.data/state/wake-use.jsonl`（Subject） | 每次提问新增 `event:"query"` 行（tier、hits、sources）；第 2/3 次同类问题出现 `event:"upgrade"` 行（recall/skill status=done） |
| 经验台账 | `workspace/state/ecos-events.jsonl`（DSH）或 `subject/.data/state/ecos-events.jsonl` | 每次注入新增 `{"type":"advice_served","adviceId":...,"chars":...}` |
| 注意力钩子 | `logs/attention-hook.log`（DSH 干净安装首次提问会自动创建） | acquire/wake/park 行；缺可选 `attention.py` 时会如实写 `FAIL attention.py not installed (optional)`，不影响唤醒池 |
| **ECOS 回执** | `subject/index.mjs chat` / `demo` 每轮末尾，以及 `npm run receipt` | 一行 `[ECOS回执] 记忆x条 · 经验x条 · 唤醒池tierN(命中/无命中) · 耗时Xms`；`receipt` 再汇总最近一轮 + 台账最近 query/upgrade/advice 行 |

> 不伪造原则：没命中就写 `无命中`；mock 回复明确带 `[mock]`；live 失败标 `mock-fallback`。回执里的数字全部来自本轮实际 `recallHits()`、`ecos-advice.json`、`produceWakePool()` 与本地台账。

### 4.2 5 分钟自测脚本（照做就能看见「用了」且判断「好不好」）

1. 准备一条只属于你的测试事实，写进临时笔记目录，例如 `my-notes\test.md`：
   `北极星项目的巡检码是 QX-2749，巡检周期是每周三。`
2. 导入并建索引：`node scripts/onboard.mjs --notes <my-notes目录>`（看到导入文件/块数与索引重建成功）。
3. 跑冒烟与自检：`npm run demo`、`npm run selfcheck`（exit 0）。
4. 版本② 离线/真模型验证回执：
   - `node subject/index.mjs chat --session mytest --message "北极星项目的巡检码是什么？"` 
   - 说明：`subject` 每次启动会自动导入 `workspace/knowledge/imported`（即上一步 `onboard --notes` 的产物）并重建自己的索引；也可直接 `node subject/index.mjs init --notes <我的笔记目录>`。
   - 再问一次同一句（或同类问题），观察回执从 `tier1` 升到 `tier2`，再 `npm run receipt` 看最近一轮 + 最近 upgrade 行。
   - 有真实 key（`.env` 配 `LLM_API_KEY`，默认 `deepseek-flash`）时看回复是否答出 `QX-2749` 且带来源记忆；没有 key 时回复是 `[mock]`，但回执里应看到 `记忆1条`（或更多）且 prompt sections 含 `【记忆召回】`——证明链路已经取到。
5. 版本① DSH 路径（可选）：重启宿主后连发同一问题 2 次，看注入行 `【唤醒池】tier1… → tier2…`，并检查 `workspace/state/wake-use.jsonl` 新增 query/upgrade 行、`ecos-events.jsonl` 新增 `advice_served`。
6. **判断效果好**（按正确性，不按「更保守」）：① 自己写进笔记的事实能被召回并答对（可复核原文/来源）；② 第 2/3 次同类问题 tier 升级、来源归属与正文命中一致；③ 回复里有可追溯的记忆/经验而不是编造；④ 对比不挂 ECOS 的同题答案，事实错误减少才算收益。

---

## 5. 局限声明（按事实写，不冒充）

- **宿主依赖**：`dsh-circulation` / `dsh-persona` / `dsh-ecos-bridge` / `dsh-longgoal` / `dsh-reflex` / `dsh-sixstep-gate` 的真实每轮注入、事件钩子、定时唤醒都依赖 DeepSeek Harness 桌面端与 profile link；公开仓库的离线 demo/selfcheck 不能替代宿主真实端到端验证。
- **情感只到提示层**：`dsh-persona` 注入的是人格/语气基线；`feel.json` / `today.md` / `boundary.json` 是本地状态文本；没有独立情感模型或真实情绪体验，合成 persona 可自由替换。
- **数据要自备**：公开仓库只带 `samples/` 合成语料与 4 篇合成知识；个人记忆/语料需 `--notes` 导入或设置 `DSH_*` 指向自己的目录；ReMe 工作区、`evolve.sqlite`、语义模型缓存（bge-small-zh ONNX）、私有审计均不随公开仓发布。
- **`ecos_adapter` 替代**：公开仓不含 Python 模块 `ecos_adapter`；`dsh-ecos-bridge` 默认走 Node 的 `tools/ecos-lessons.mjs sync` 生成 advice；旧 Python 回写路径仅在 `DSH_ECOS_SYNC_MODE=python` 且自备外部模块时可用（未在公开仓验证）。
- **自动学习工具缺口**：公开仓提供技能目录 + `skill-recall` + `ecos-lessons` 手工/脚本沉淀；从真实对话自动蒸馏技能/经验并晋升、以及私有仓的长期审计/自动复盘流水线未随公开仓提供，需自备或后续接入。
- **attention 可选**：`tools/circ/attention.py` 与注意力租约服务未随公开仓发布；`dsh-circulation` 在缺文件时会如实记不可用，不阻塞唤醒池与状态注入。
- **唤醒池参数**：公开版默认 `DSH_WAKE_MIN_SCORE=0.05`、recall 异步超时 150s、skill 20s；`evoke.mjs` / `reme-semantic.mjs` 是轻量词法检索（非 PageRank/非向量模型），分数只在同一 query 内可比；要接自有检索器可替换脚本并保持 JSON/行计数输出契约。
- **longgoal 校验差异**：公开版 `dsh-longgoal` 的 complete 仍只强制自动轮 evidence 非空；私有仓更严格的「完成门五要素」校验器未回迁公开版，二者行为不同。
- **规则类插件的路径**：`dsh-reflex` 日志、`dsh-longgoal` 默认根目录与 `dsh-sixstep-gate` 账本/提示路径（v0.1.1 起）均随仓库位置推导，可被 `DSH_ROOT` / 既有 `SIXSTEP_*` 环境变量覆盖，不再写死 `C:/ecos`。它不是记忆/人格/唤醒池/经验库的前置。
- **已知测试状态**：v0.1.1 起 `homeostasis.test.mjs` 已修至 51/51、`dsh-sixstep-gate` 106/106 并移入 CI 必过集；`ai-bridge` 离线测试与旧开发机路径测试仍为历史/非阻塞项（见 `.github/workflows/ci.yml` 与 `docs/SETUP.md` §10）。冷克隆 onboarding 流程以 `onboard/demo/selfcheck` 与 CI 必过集验收。
- **未验证边界（含已验证记录）**：2027-01-02 在全新隔离目录冷克隆 `main`（commit `401af26`）实测：`node scripts/onboard.mjs --notes <2 篇合成笔记>` exit 0（导入 2 文件、341 块索引）、`npm run demo` exit 0、`npm run selfcheck` 21 passed / 0 failed exit 0、`node scripts/preflight.mjs` OK 17 / WARN 10 / FAIL 0 exit 0、CI 绿色集合 11 个离线测试全 exit 0、`git status --short` 干净、tracked 文件敏感串扫描 0 命中。2027-01-02 另在隔离 `DSH_HOME` + 独立 `web` profile（不覆盖 desktop profile、不改用户主会话）实测：`--write-profile` 自动写入 `dependencies` + `dsh.profile.bundles` 并建立 7 个插件 junction 后，宿主 18765 端口启动成功，inspector 确认 `dsh-circulation` / `dsh-persona` / `dsh-ecos-bridge` / `dsh-longgoal` 均加载（state=2），`sessionController.create+prompt` 发一条真实新会话消息后：`workspace/state/wake-use.jsonl` 新增 query 行（`raw_hits/min_score/tier1_hits` 齐全）、`wake-pool.json` 生成对应命中、live prompt 实际含 `persona:core` / `ecos:advice` / `circulation:status` / `circulation:recent`，`ecos-events.jsonl` 记录 `advice_served`。**仍属未验证**：手动 UI 键入轮（本验证走宿主 `sessionController`，非 GUI 点击）、需要真实模型账户凭据的完整生成链路（隔离 `DSH_HOME` 无凭据只验证到 prompt 组装/钩子落盘）、`--notes` 大目录/非 Markdown 格式、Node/OS 跨平台（非 Windows）、`dsh-sixstep-gate` 的 C:/ecos 账本路径——按 §3 复测。
