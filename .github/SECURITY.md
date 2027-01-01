# 安全披露渠道（Security Policy）

如果你发现 ECOS 仓库中的安全问题（例如本地服务鉴权绕过、路径穿越、凭据泄漏、依赖投毒风险等），请**不要**在公开 issue 中贴利用细节、个人路径、记忆内容或 API Key。

## 如何私下报告

优先使用 GitHub 的私密安全公告：

1. 打开仓库页面：<https://github.com/FuYouww/ecos/security>
2. 点击 **Report a vulnerability**（或直接访问 <https://github.com/FuYouww/ecos/security/advisories/new>）
3. 附上：受影响的文件/版本（commit 或 tag）、最小复现步骤、影响说明（无需附带真实凭据/个人数据）。

如果安全公告入口不可用，可先创建一个只写「请求私下安全渠道」的 issue（不写漏洞细节），维护者会补充私下联系方式。

## 范围与预期

- 本项目为 **pre-alpha 个人研究型开源项目**，许多插件需要 DeepSeek Harness 宿主或外部工具；`tools/gate.mjs` 是本地 loopback 服务（默认 `127.0.0.1`），设计上假定本机可信，**不要暴露到公网**。
- `ai-bridge` / `dsh-bili-interactor` 属于可选数据获取旁路，可能调用第三方服务；请自行评估账号与合规风险，相关问题不属于核心安全承诺。
- 我们会在确认后尽力修复并在 CHANGELOG / Release 注明；不承诺固定 SLA。
