# 贡献指南

感谢关注 ECOS（外脑）开源版！本仓库采用 [MIT 许可证](LICENSE)。

## 怎么参与

1. **先开 issue 讨论**：Bug、用法问题、想法都欢迎；涉及新子系统/新抽象层的改动，请先对齐 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 的 A–E 口径与「不重造模型能力」原则。
2. **Fork / 分支开发**：从 `main` 拉分支（如 `fix/...`、`feat/...`），一个 PR 只做一件事，说明改了什么 / 为什么 / 怎么验 / 怎么回滚。
3. **提交前自检**（PowerShell / 任意 shell，在仓库根运行）：
   ```powershell
   node --check <你改动的 .js/.mjs>
   node scripts/preflight.mjs
   npm run demo                                              # 合成样例冒烟，期望 exit 0
   node plugins/self-state/homeostasis/homeostasis.test.mjs   # 期望 49/51，2 项为预存在失败
   git status                                                # 确认无 .env / 运行态 / 个人数据
   ```
4. **不要提交**：`.env`、真实 key/token/cookie、`workspace/` 运行态数据、`audit/` 个人审计与题库、`*.sqlite3`/快照/日志/备份/个人计划任务。
5. **路径**：不要写死个人绝对路径；优先环境变量 `DSH_*` 或由模块位置推导路径。新增占位符请更新 `docs/SETUP.md`「换机必改清单」。

## 代码风格

- Node 内置模块优先；不新增第三方依赖（保持 clone 即可跑）。例外：语义旁路 `recall-semantic.mjs` 的可选 `@xenova/transformers` 仅作文档声明的 opt-in 依赖，不写入根依赖、不装自动降级 `hash-384`。
- 遵循所在目录原有风格（ESM `.mjs` / 插件 CJS）；注释用中文，写清「为什么」与边界。
- 缺数据/缺依赖时尽量降级为空而不是抛错（召回主路约定）。
- 文档口径：**ECOS = 外脑**，内部按 A–E 五子系统；引用数字请注明来源与 `unverified` 边界。

## 可以贡献的方向

- 把占位路径（`C:/ecos`、`__HOME__`）改成 `DSH_*` 环境变量 / 模块位置推导（小步 PR）。
- 让 `tools/loops/extbrain` 的评测/检索脚本支持用户自备题集（不包含任何个人数据）。
- 跨平台（macOS / Linux）兼容与文档补充。
- 更多关于 A–E 子系统的**可复现**评测与失败归因；请把数据与题集留在你自己的仓库，不要提交个人语料。

## 行为准则

- 尊重、就事论事；不人身攻击、不泄露他人隐私。
- 安全漏洞请勿在公开 issue 贴利用细节；按 [.github/SECURITY.md](.github/SECURITY.md) 走 GitHub 私密安全公告或私下联系维护者。
