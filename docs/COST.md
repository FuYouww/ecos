# 成本护栏（COST）—— 让日常对话不烧钱

> 适用：DeepSeek Harness（DSH）桌面 profile + ECOS 插件。判分/生成/辅助任务一律 `deepseek-flash`（便宜、够用）。
> 结论先行：**单轮成本的大头是「模型档位 × 常驻前缀体积」，不是 ECOS 注入**（实测注入块只占 1–3%）。

## 三杠杆（按性价比排序）

### 1. 模型档位：日常默认 `deepseek-flash`，难题才临时切 Pro
- 桌面 profile 的默认模型在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `agent-default-model` 段（`provider: deepseek-account` / `model: deepseek-flash`）。
- **坑**：旧会话会把自己的 per-session 选择锁进 `~/.dsh/storages/session_projcache/sessions/<session>.json` 的 `record.rows.modelSelection.val.lastUsed`。一旦某会话用过 `deepseek-v4-pro`，后续每轮都按 Pro 计费（实测同 token 量：Pro 空闲价 ¥0.2911 vs Flash ¥0.0642，贵约 4.5 倍）。
- 自查：`node scripts/cost-guard.mjs` 会列出锁在 Pro 的旧会话。
- 修法：
  - 首选 UI：打开该旧会话 → 顶部模型下拉切到 `deepseek-flash`（新会话无历史包袱，默认就是 flash）。
  - 进阶（可逆）：**退出宿主后**备份该会话 projcache JSON，把 `modelSelection.val.lastUsed.model` 改为 `deepseek-flash`（保留 `provider`），再启动宿主核对。
- **难题才切 Pro**：一次性长推理/难 bug 可在单会话临时切 Pro，用完切回；不要让 Pro 成为默认档。

### 2. 会话前缀稳定，吃满缓存命中
- 计费上「缓存命中输入」约为「未命中输入」的 1/25（Flash 空闲价 0.02 vs 1 元/百万 tokens）。
- 同一会话内不要频繁改系统提示/工具面/人格段：前缀越稳定，后续轮缓存命中越高。
- 开新会话=缓存从零开始；按任务分会话，不要每条消息都新开。
- 长历史会话的每一轮都会重发历史；一个会话聊很长后，换新会话更省。

### 3. 日常 profile 精简工具面
- 每个工具的定义都常驻在 prompt 里：实测 **101 个工具 ≈ 21,834 tokens**（约占一次简单对话未命中输入的 40%）。工具越多，每轮固定开销越大，还会增加误调用。
- 建议做 **「日常 / 创作」双 profile**：
  - `desktop`（日常）：只留文件读写、搜索、终端、ECOS 相关必需插件；禁用非必需工具包：`video`、`douyin`、`diagram`、`see_now`、`schedule`、`image`、`bili` 等（按你实际插件名为准）。
  - 另一个 profile（创作）：再开这些重工具，需要时切换。
- 配置位置：`~/.dsh/profiles/<profile>/`（profile 配置/`cordis.patch.yml` 的插件启用列表）。**本工具不自动改你的工具开关，也不会全局关 `web_search`**；`web_search` 在需要最新信息时仍有用，保留为按需调用。
- 改完用 `node scripts/cost-guard.mjs --tools <新工具数>` 对比常驻估算。

## 自查命令

```powershell
node scripts/cost-guard.mjs            # 只读：默认模型、Pro 旧会话、最近 usage、常驻粗估
node scripts/cost-guard.mjs --json     # 机器可读
node scripts/cost-guard.mjs --tools 60 # 精简工具面后估算
```

只读，不修改任何配置、会话或用量账本。数据来源：`~/.dsh/profiles/<profile>/cordis.patch.yml`、`~/.dsh/storages/session_projcache/sessions/*.json`、`~/.dsh/.dshw-usage.json`（可用 `DSH_HOME`/`DSH_PROFILE` 指向其他位置）。

## 什么不该动
- 不要关掉整个记忆/唤醒池/经验注入来省几分钱：实测注入块只占输入 1–3%，却承担正确性收益。
- 不要全局禁用 `web_search`：需要查实时信息时会答错。
- 不要把辅助任务改到更贵模型：ECOS 的判分/生成/后台辅助一律 `deepseek-flash`。

## 参考价格（DeepSeek 官方 CNY / 百万 tokens，2027-01-02 周六空闲档核对）
| 模型 | 缓存命中输入 | 未命中输入 | 输出 |
|---|---|---|---|
| deepseek-flash | ¥0.02 | ¥1 | ¥4 |
| deepseek-v4-pro | ¥0.15 | ¥4.5 | ¥13.5 |

> 价格随官方调整；以 <https://api-docs.deepseek.com/zh-cn/quick_start/pricing> 为准。高峰档约为空闲档 2 倍。
