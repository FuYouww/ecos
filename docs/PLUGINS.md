# 插件清单（plugins/）

本仓库 `plugins/` 下共有 **14 个** DeepSeek Harness（DSH）插件目录，均为宿主侧 Cordis profile 插件（各自含 `package.json` 与 `cordis.patch.yml`）。**离开 DeepSeek Harness 桌面端宿主时，这些插件无法独立加载**；未装宿主时可以运行的是 `scripts/preflight.mjs`、`plugins/self-state/homeostasis/recall.mjs`（词法召回核心）、`tools/gate.mjs` 的 `/health` 与 `samples/` demo。

> 标记说明：**核心（推荐）** = 理解 ECOS 主链路所需的参考实现；**可选** = 依赖额外宿主能力、外部工具或属于旁路/数据获取，不装不影响主路。

| 插件目录 | 包名 / 版本 | 子系统 | 作用 | 宿主要求 / 外部依赖 | 是否可选 | 第三方归属 |
|---|---|---|---|---|---|---|
| `self-state` | `@dafeiyu/self-state` 0.1.0 | A（记忆/知识） | 自我状态总览；承载召回主路 `homeostasis/recall.mjs`、L0 稳态内核与快照/v5/loc 回链 | DeepSeek Harness 宿主；缺个人语料/DB 时降级只读仓库文档 | **核心（推荐）** | ECOS 原创 |
| `dsh-longgoal` | `dsh-longgoal` 0.1.0 | D（长程/流程） | 长程目标、持久断点、定时唤醒、DoD evidence 硬闸、状态合并 | DeepSeek Harness 宿主；`offline-test.mjs` 的「宿主外入口」段需要 `tools/longgoal/create.mjs` 与 `status.py`（**未随开源仓库发布**，缺失时测试显式跳过） | 可选（核心能力参考） | ECOS 原创 |
| `dsh-circulation` | `dsh-circulation` 0.1.0 | E（工具路由） | 今日状态条注入、注意力租约、唤醒池（三级升级）；`wake-pool.mjs` 默认执行器 | DeepSeek Harness 宿主；异步升级工具 `tools/loops/evoke.mjs`、`tools/loops/skill-recall.mjs` **未随开源仓库发布**（缺失时 `defaultSpawnAsync` 返回 null 记 `upgrade-unavailable`，`offline-test.mjs` 跳过 J 段） | 可选/参考件 | ECOS 原创 |
| `dsh-sixstep-gate` | `dsh-sixstep-gate` 0.1.0 | D（流程闸） | 在 `tools/execute` 钩子上拦 write/edit/subagent（六步流程守卫）与 pwsh 配额 | DeepSeek Harness 宿主；头注提到的 `tools/circ/step.py`、`do_review.py` 为**开发环境外部工具，不在本仓库** | 可选 | ECOS 原创 |
| `dsh-ecos-bridge` | `dsh-ecos-bridge` 0.1.0 | B（经验/规则） | 宿主 ↔ ECOS 经验层运行时桥：读取 advice 注入、记录事件、触发同步；缺 advice 时静默降级 | DeepSeek Harness 宿主；回写半程调用仓外 Python 模块 `python -m ecos_adapter bridge-sync`（**`ecos_adapter` 未随仓库发布**），并需外部 `DSH_ECOS_ROOT`；B 闭环本身在 ARCHITECTURE 中自陈停写/待修 | 可选/实验 | ECOS 原创 |
| `dsh-persona` | `dsh-persona` 0.1.0 | B（规则/人格） | 把 `workspace/persona/persona.json` 压成常驻提示注入 | DeepSeek Harness 宿主；需自备 `DSH_PERSONA_FILE`/默认文件 | 可选 | ECOS 原创 |
| `dsh-reflex` | `dsh-reflex` 0.1.0 | D（流程护栏） | 同一工具同一参数失败/重复调用时喊停并记入候选经验 | DeepSeek Harness 宿主 | 可选 | ECOS 原创 |
| `dsh-agency` | `@dafeiyu/agency` 0.1.0 | D（自驱/长程） | 待发队列 / 自留地 / 预算申请与心跳 | DeepSeek Harness 宿主 | 可选 | ECOS 原创 |
| `dsh-gate` | `gate` 0.1.0 | C/D（记账闸） | 改动前要求写「查过 A/B/C」并记账提醒 | DeepSeek Harness 宿主；注意与独立进程 `tools/gate.mjs` 不是同一个东西 | 可选 | ECOS 原创 |
| `dsh-jot` | `jot` 0.1.0 | C（留痕） | 「留一句」：给判断留下依据与置信来源 | DeepSeek Harness 宿主 | 可选 | ECOS 原创 |
| `web-artifacts` | `@dafeiyu/web-artifacts` 0.5.0 | E（展示/数据） | 本地 Web 成果总览（只读列举报告/产物） | DeepSeek Harness 宿主；无本机报告目录时降级 | 可选 | ECOS 原创 |
| `balance-probe` | `dsh-balance-probe` 0.1.0 | E（状态探针） | 只读暴露宿主官方账号服务余额，落带 `as_of` 的文件 | DeepSeek Harness 宿主；依赖宿主 `~/.dsh/.dshw-usage.json` 等本机文件，不缓存错误 | 可选 | ECOS 原创 |
| `ai-bridge` | `@dafeiyu/ai-bridge` 0.1.0 | E（数据获取旁路） | 本地 AI 客户端桥：把豆包 / WorkBuddy / Kimi / 网页版 AI 收成统一通道；含 **14 个网页/桌面客户端 adapter**（`clients/`）与浏览器/UIA 自动化，供多方评审/签到等旁路使用 | DeepSeek Harness 宿主 + 本机各客户端可执行路径（含 `__HOME__` 占位默认）；非记忆/验收主链 | **可选（参考件，不属 ECOS 主链）** | ECOS 原创（内置各客户端 adapter 仅调用外部服务） |
| `dsh-bili-interactor` | `dsh-bili-interactor` 0.2.0 | E（数据获取旁路） | 让 AI 在 B 站进行点赞/投币/弹幕/评论互动与回复监听，带可视化面板 | DeepSeek Harness 宿主 + Python 3（`py/asr.py`、`py/interact.py`）与已登录 B 站浏览器环境 | **可选（参考件，不属 ECOS 主链）** | **第三方 `acttk`，MIT（Copyright (c) 2026 acttk）**；见 [`plugins/dsh-bili-interactor/LICENSE`](../plugins/dsh-bili-interactor/LICENSE) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) |

## 未随开源仓库发布的外部依赖（常见卡点）

| 外部项 | 被谁引用 | 开源仓库的处理 |
|---|---|---|
| `tools/longgoal/create.mjs`、`tools/longgoal/status.py` | `dsh-longgoal/offline-test.mjs`（宿主外入口自测段） | 未随仓库发布；测试检测到缺失时打印「⏭ 跳过」并 exit 0 |
| `tools/loops/evoke.mjs`、`tools/loops/skill-recall.mjs` | `dsh-circulation/wake-pool.mjs` 默认升级执行器 | 未随仓库发布；`defaultSpawnAsync` 返回 null，记 `upgrade-unavailable`；`offline-test.mjs` 跳过 J 段 |
| `python -m ecos_adapter`, `DSH_ECOS_ROOT` | `dsh-ecos-bridge` 回写 | 未随仓库发布；只读 advice 注入可用，回写需自备外部工程 |
| `tools/memory-merge.mjs` | `tools/gate.mjs --sync` | 未随仓库发布；启动时检测缺失并打印跳过，不 spawn |
| `tools/capabilities.mjs` | `tools/gate.mjs` `/caps` 提示 | 未随仓库发布；`/caps` 缺文件时 404 文案已说明需自备 |
| `tools/circ/step.py`、`do_review.py` | `dsh-sixstep-gate` 文档引用 | 历史外部工具；插件源码不依赖它们即可加载 |
| `@xenova/transformers` + `Xenova/bge-small-zh-v1.5` | `tools/loops/extbrain/recall-semantic.mjs`（语义旁路） | **可选**；不装时自动降级 `hash-384`；安装目录 `workspace/state/extbrain/_semenv`，不影响主路零 npm 依赖 |
