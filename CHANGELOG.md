# 变更日志（CHANGELOG）

## [v0.1.1] — 2027-01-02

### 修复
- **dsh-circulation / wake-pool**：修复来源归属与注入行不一致——异步升级（recall/skill）追加的命中曾被记到 `evoke`，升级后 `buildLine` 的「来源」仍按升级前生成（出现「正文有 recall 命中但来源写无命中」）。现在升级回调同步更新 `sources`，`event:"upgrade"` 台账行带 `sources`，`buildLine` 用最新 sources 并与实际 hits 对齐；旧快照兼容。
- **dsh-circulation / wake-pool**：recall 升级超时余量 90s → 150s（live 实测墙钟约 90.6s，仅调等待上限，不改检索判据/打分/tier）。
- **self-state / homeostasis 测试**：修复 2 项过期断言（现注册 7 个注入段而非 3；`rest.decay=0` 自 2026-11-11 由 pump 驱动、引擎不拉回），49/51 → 51/51 全绿。
- **dsh-sixstep-gate**：清掉残留的 `C:/ecos` 账本/提示占位路径，改由仓库根（`import.meta.url` 推导，支持 `DSH_ROOT` 与既有 env 覆盖）；offline-test 106/106 绿灯并移入 CI 必过集。

### 新增
- `docs/COST.md` + 只读 `scripts/cost-guard.mjs`：查默认模型、被锁在 Pro 的旧会话、最近用量、常驻 prompt 粗估；三杠杆（模型档/前缀缓存/精简工具面）。
- `README.en.md`：英文概览、架构图、quickstart、开发者报告值免责声明、许可说明。
- `npm run bench`（`scripts/bench.mjs`）：独立合成样例检索冒烟 benchmark，写明口径与局限（不代表开发者报告值）。

## [v0.1.0] — 2027-01-01（pre-alpha 开源初始版）

### 新增
- ECOS 开源版初始发布：`plugins/` 14 个 DeepSeek Harness 插件（核心 A 记忆/知识 recall、B 经验桥、C 评测/判分脚本、D 长程/闸门、E 路由/门/可选数据抓取）。
- `docs/ARCHITECTURE.md`（v2 口径：ECOS = 外脑，A–E 子系统）、`docs/SETUP.md`（快速开始/宿主挂载/换机清单）、`CONTRIBUTING.md`、`AGENTS.md`、`LICENSE`（MIT）。

### 变更（开源整理与评审后修正）
- 纯合成样例数据 `samples/`（语料/题集/金标/裁判格式示例）与 `scripts/demo.mjs`、`npm run demo` / `npm run eval:sample`；`extbrain-eval.mjs` 输出补 `loc` 读数。
- 文档修正：`recall.mjs` 去除残留 STAGING/未 merge 头注；`.env.example` 去除个人偏好措辞；README/SETUP 的 preflight 与 chunks 写死计数改为区间/示例（视环境与文档内容变化）；声明语义旁路可选依赖 `@xenova/transformers`；README §4 注明索引快照读数的时间点与后续漂移；「六源」措辞更新为「旧六源 + 源7（docs/tools/knowledge）」。
- 参数对齐：`tools/loops/extbrain/recall-source.mjs` 冻结参数 `MIN_REL` 0.18 → 0.20（与生产 `recall.mjs` 及评测默认一致；历史 0.18/0.20 读数全同；其余旧对照脚本的 0.18 为历史冻结口径，按原样保留并已在 ARCHITECTURE §6 说明）。
- 低风险健壮性与可移植性：`wake-pool.mjs` 的 `NODE` 默认改 `process.execPath`（`DSH_NODE` 仍可覆盖），缺失 `evoke.mjs`/`skill-recall.mjs` 时显式返回 null 记 `upgrade-unavailable`；`gate.mjs` `--sync` 缺失 `memory-merge.mjs` 时打印跳过、`/caps` 文案纠正；`dsh-longgoal`/`dsh-circulation` 离线测试在外部工具缺失时显式跳过并 exit 0。
- 开源基建：`.github/ISSUE_TEMPLATE/`、PR 模板、`.github/SECURITY.md`、`.github/workflows/ci.yml`、`docs/PLUGINS.md`、`docs/REPRODUCIBILITY.md`、`THIRD_PARTY_NOTICES.md`（`dsh-bili-interactor`：MIT，Copyright (c) 2026 acttk）。

### 说明
- `.env`、`workspace/`、`audit/`、个人语料/题库/快照/数据库不随仓库发布；README §4 数字为开发者本地自报值，标 `unverified`，不因本次整理改为已验证。
