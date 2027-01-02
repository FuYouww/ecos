# 版本②：ECOS Subject（独立主体主干 MVP）

> 状态：**MVP 骨架可运行**（2027-01-02）。它和版本①（DeepSeek Harness 插件套件）是两种形态：
> - **版本① DSH 插件版**：ECOS 挂到 DeepSeek Harness 的 profile 上，由宿主提供对话循环与 UI。
> - **版本② Subject 主体版**：不依赖 DSH 宿主，自己起进程、读自己的配置/人格/记忆/经验/唤醒池/会话，自己调模型（默认 `deepseek-flash`）。

## 1. 它有什么

| 能力 | 落点 | 复用/实现 |
|---|---|---|
| 独立进程入口 | `subject/index.mjs` | Node CLI（零 npm 依赖，Node >= 22.5） |
| 独立数据目录 | 默认 `subject/.data/`（已 gitignore）；`--data` / `ECOS_SUBJECT_DIR` 覆盖 | persona / state / knowledge / skills / sessions / identity.json |
| 身份与人格版本 | `data/identity.json` + `data/persona/persona.json` | 复用 `plugins/dsh-persona` 的 `digest()`；首次 `init` 写 `personaVersion: 1` |
| 记忆召回 | `recallHits()`（`plugins/self-state/homeostasis/recall.mjs`） | 复用公开仓词法检索 + 本地索引快照 |
| 唤醒池 | `plugins/dsh-circulation/wake-pool.mjs` | 复用 tier1/2/3 与外部台账 `wake-use.jsonl`、`wake-pool.json`、`wake-shape-index.jsonl` |
| 经验注入 | `data/state/lessons.jsonl` + `ecos-advice.json` | 复用 `tools/ecos-lessons.mjs sync`，system 里注入 `【ECOS 经验提示】` |
| 会话循环 | `subject/index.mjs chat` | 多轮持久会话 `data/sessions/<id>.jsonl`；对话写侧追加 `data/knowledge/dialogue/` |
| 模型调用 | 默认 `deepseek-flash`（OpenAI 兼容 `/chat/completions`） | 读 `--env` / 仓库根 `.env` / `data/.env`；无真实 key 或 `--offline` 时明确回退 mock |
| 离线自检 | `node subject/index.mjs selftest` | 临时目录隔离，断言人格/召回/经验/唤醒池 1→2→3/多轮会话/写侧记忆/ECOS回执 |
| 可感知回执 | `chat`/`demo` 每轮末行 + `subject/index.mjs receipt` | `[ECOS回执] 记忆x条 · 经验x条 · 唤醒池tierN(命中/无命中) · 耗时Xms`；`receipt` 汇总最近台账；无命中如实写无命中 |

## 2. 快速开始

```powershell
# 在仓库根执行（无需 npm install）
node subject/index.mjs init --data .\subject\.data
node subject/index.mjs init --notes D:\my-notes      # 可选：导入你的 Markdown 笔记（也会自动接上 workspace/knowledge/imported）
node subject/index.mjs demo --data .\subject\.data        # 默认 mock，展示完整 prompt 管线
node subject/index.mjs selftest                           # 离线自检：16 passed / 0 failed 才算过

# 配置真实模型（把 .env.example 复制成 .env，填 LLM_API_KEY；默认 deepseek-flash）
node subject/index.mjs chat --data .\subject\.data --session my-session --message "你是谁？"
# 或指定 key 文件（不要把 key 写进仓库）
node subject/index.mjs chat --data .\subject\.data --env D:\private\.env --session s1 --message "帮我回忆一下……"

# 每轮末尾会打印：
# [ECOS回执] 记忆x条 · 经验x条 · 唤醒池tierN(命中/无命中) · 耗时Xms
node subject/index.mjs receipt                            # 汇总最近一轮回执 + 最近唤醒/经验台账
或 npm run receipt
# 一键总自检（preflight + demo + selfcheck + subject selftest）：npm run portable-check
```

### 交互/多轮

```powershell
node subject/index.mjs chat --data .\subject\.data --session my-session
# 输入消息回车；/exit 退出。历史保存在 subject/.data/sessions/my-session.jsonl
```

### 每轮 prompt 组成（system）

1. `【人格】`：`persona.json` 经 `digest()` 压成的稳定人格段（≤1600 字）
2. `【ECOS 经验提示】`：`lessons.jsonl` 生成的经验建议（复用经验库）
3. `【记忆召回】`：`recallHits()` top3（词法，带 rel，不是向量）
4. `【唤醒池】`：`produceWakePool()` 的 tier 行（第 1/2/3 次同类升级，落外部台账）
5. `【边界】`：`boundary.json` 的硬边界

动态的唤醒池/记忆每轮重算；人格/经验是相对稳定层。以后若再挂回 DSH，可把同一套 prompt 段落映射回 system section / runtime context。

## 3. 数据与隐私边界

- `subject/.data/` 已在 `.gitignore` 中，**绝不入库**；里面有 persona、会话原文、对话记忆、台账与索引。
- 公开仓只带 `samples/` 合成人格/语料/经验；不要把个人 `.env`、真实记忆目录提交到 git。
- 模型默认 `deepseek-flash`；`LLM_API_KEY` 只从本地环境/`.env` 读取，不打印、不写入产物。
- 没有真实 key / 断网 / 传 `--offline` 时：回复明确带 `[mock]` 或 `[live 失败，回退 mock]`，不冒充真实模型输出。

## 4. 已知边界（MVP 不做/未验证）

- **不是完整 WhaleLife 级主体**：目前没有本地 Web 控制台、后台主动性调度、多模态身体、独立插件市场；它是可运行的最小主干（对话循环 + 记忆 + 人格 + 唤醒池 + 经验 + 持久会话）。
- 记忆写侧只把对话追加到 `data/knowledge/dialogue/`，不会每轮自动重建索引；后续轮 recall 可能要等索引重建/TTL 后才会命中新对话（`init` 会重建一次）。
- 真实 API 已用 `deepseek-flash` 跑过两轮多轮冒烟（见构建机隔离验证记录）；多轮真实模型质量/成本对照未评测。
- 尚无守护进程/定时主动唤醒；目前由人发起 `chat`/`demo`/`selftest`。
