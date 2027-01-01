# AGENTS.md — 在本仓库工作的 AI / 协作者规则（通用版）

> 本仓库是 **ECOS（外脑）开源版**：给 AI 挂的本地辅助系统。先读 [README.md](README.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
> 本文件是**通用版**规则，不绑定任何个人机器/个人数据；个人化配置请放在你自己的 `.env` 或本地运行态目录里。

## 1. 先归子系统，再动手

| # | 子系统 | 范围 | 主要落点 |
|---|---|---|---|
| A | 记忆 / 知识 | 召回、语料、快照、回链、读写边界 | `plugins/self-state/homeostasis/`、`tools/loops/extbrain/recall-*.mjs` |
| B | 经验 / 规则 | 经验库、规则注入、经验桥 | `plugins/dsh-ecos-bridge`、`plugins/dsh-persona`、`AGENTS.md` |
| C | 质量与验收 | 判分、汇总、验收尺、审计/反例门 | `tools/loops/extbrain/`（eval / judge / audit） |
| D | 长程与流程 | 长程目标、DoD、流程闸门 | `plugins/dsh-longgoal`、`plugins/dsh-sixstep-gate` |
| E | 工具路由 / 数据获取 | 工具选择、账本、门、数据抓取 | `plugins/dsh-circulation`、`tools/gate.mjs`、`plugins/ai-bridge`、抓取类插件 |

## 2. 硬规则

1. **单一真源**：架构口径以 `docs/ARCHITECTURE.md` 为准；同一规则/事实不要在多个文件里各写一份。
2. **不重造模型能力**：不要为「理解框架 / 判断力」新增抽象层，除非有端到端 A/B 证据。
3. **证据与诚实**：结论要能复算/可回退；未验证的写 `unverified`，不要含糊成「已验证」。
4. **改前先读、改后有验证**：至少跑 `node --check <改动文件>`；涉及召回/插件请跑 `node plugins/self-state/homeostasis/homeostasis.test.mjs` 与 `node scripts/preflight.mjs`。
5. **可回退**：较大改动前留备份（如 `*.bak-<date>`，不入库）或使用独立分支/commit；小步提交。
6. **隐私与安全红线**：绝不提交真实 API Key / Token / Cookie / `.env`、个人记忆/语料、数据集金标、数据库、快照、日志、个人计划任务；示例一律用占位符（`__HOME__`、`C:/ecos`）。
7. **不擅自扩权**：不要修改宿主/系统级配置、不要执行破坏性命令（删库/清盘/强推）除非任务明确要求。
8. **路径**：源码里避免写死个人绝对路径；优先 `DSH_*` 环境变量或由模块位置推导的 `ROOT`。用到占位符的写进 `docs/SETUP.md`「换机必改清单」。

## 3. 代码约定

- Node ESM（`.mjs`）或 CommonJS 插件（按所在插件原有风格），根 `package.json` 不设 `type: module`。
- 不引入第三方 npm 依赖（保持「无 `node_modules` 可跑」）；仅使用 Node 内置模块。唯一例外是语义旁路 `tools/loops/extbrain/recall-semantic.mjs` 的可选 `@xenova/transformers`（不进根 `package.json`、不装自动降级 `hash-384`，见 `docs/PLUGINS.md` / README §8）。
- 召回/插件类代码遵循「缺数据不抛错、降级为空」的容错约定。
- 注释用中文，说明「为什么」与边界；对外文档保持与 `docs/ARCHITECTURE.md` v2 口径一致（**ECOS = 外脑**，A–E 五子系统；不要再用旧的两层叫法）。

## 4. 提交前自检

```powershell
node --check <你改的文件>
node scripts/preflight.mjs
node plugins/self-state/homeostasis/homeostasis.test.mjs
git status   # 确认没有 .env / workspace/ / audit/ / 个人数据被带上
```

## 5. 安全披露

发现安全问题请不要在公开 issue 里贴细节或利用方式；按 [.github/SECURITY.md](.github/SECURITY.md) 通过 GitHub 私密安全公告或私下渠道告知维护者。
