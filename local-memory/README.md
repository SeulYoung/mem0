# local-memory — AI 编程助手的本地记忆

mem0-local 通过 MCP 为 Codex、JetBrains 等宿主提供按仓库管理的记忆。主助手主动保存值得复用的事实、约定和决策。默认原文写入，嵌入、重排和 SQLite 存储都在本机。首次使用会下载模型。启用额外摘要或远程嵌入时，相应输入会发往配置的模型端点。

## 安装

在 `local-memory/` 运行 `npm ci`。依赖 Node.js 20 或以上。已有 Codex 的 `mem0-local` 注册可直接沿用。新装时将下列启动脚本路径换成你的实际路径。

```powershell
codex mcp add mem0-local --env MEM0_TELEMETRY=false -- node E:/GitHub/mem0/local-memory/src/mcp-server.mjs
node scripts/install-watchdog.mjs
node src/cli.mjs watch --no-notify
```

Codex 会按有效配置启动服务。巡检在上次真实会话的仓库目录解析该配置并进行只读探活。自定义 Codex 启动器可通过 `watchdog.codexCommand` 指定。

## 日常使用

- 缺少历史上下文时调用 `memory_context`，再按当前任务调用 `memory_search`。仓库操作可另查 `convention`；检索分类是严格过滤。
- 让助手写入可复用的约定、已核实的事实或决策。发现错误时按记录 ID 更新正文与证据，临时上下文须设到期日。
- 记忆正文和查询用英文，文件名、路径、命令和标识符保持原样，非英文标识符可加英文说明。助手可以照常用中文回复。
- 仓库标识优先取 Git 的 `origin` remote。同一 remote 的克隆共享记忆。没有适用 remote 时使用目录名和路径哈希；嵌套仓库以宿主传入的工作目录决定归属。

### 检索与维护接口

开场先对当前任务的一个具体问题做不限类别的搜索；涉及构建、测试、编辑、提交等仓库操作时，并行检索该操作的 `convention`。需要设计原因时再查 `decision`。`kind` 始终是严格过滤，不自动回退；结果没有回答问题时，每次只改变一个因素再查，例如拆分问题、补充标识符、省略 kind 或扩大 topK。返回非空不等于已经找到有用答案。

查运行编号、测试用例名或报告里的数值时，先用已知的函数名、用例主题或文件路径定位证据，再打开源文件核实。英文查询里保留真正的代码和资产标识符。对同一个概念的括号翻译可省略。

| 工具 | 参数与返回 |
| --- | --- |
| `memory_context` | 无参数，`content[0].text` 直接返回 Markdown，不返回 `structuredContent`。当前仓库的近期精选记忆和可选完整指导；每次调用重新读取，受 recent、maxChars、kinds、reserve 和 includeProtocol 配置约束 |
| `memory_get` | `id` 必填，支持完整 ID 或无歧义前缀；`scope` 默认 project，可显式 all；`includeExpired` 默认 false。直接返回当前记录，不做语义搜索 |
| `memory_history` | `id` 必填；`limit` 默认 10，范围 1–50。返回 `{record, truncated, entries}`，正文历史从新到旧；更多历史使用 CLI `history <id>` |
| `memory_search` 的 `explain` | 默认 false；true 时各结果增加 `scoreDetails`，展示语义、BM25 和实体贡献，不改变排序 |

缺少历史背景时以 `{}` 调用 `memory_context`。复用已有结果，需要刷新或压缩后丢失时再调用。MCP 握手发送简短指导，任务检索使用 `memory_search`。

上下文正文包含完整项目 ID、实际选择条数、独立的记忆和指导标题。每条记忆先列类别、证据等级与短 ID，低可信条目的 `VERIFY` 放在正文前；条目以空行分隔，原文中的段落、引号、路径和字面量 `\n` 保持不变。正文只出现在 `content[0].text` 一处。MCP 传输仍使用 JSON，日志面板可能显示转义；解析 MCP 响应后，正文自身已包含真实换行，不需要再次解析 JSON。

客户端直接读取 `memory_context` 的 Markdown。

```js
const response = await client.callTool({ name: "memory_context", arguments: {} });
if (response.isError) throw new Error(response.content[0].text);
const markdown = response.content[0].text;
```

例如调用 `memory_search` 时传入：

```json
{"query":"dsdebug _build_argv DS launch flags","topK":3,"explain":true}
```

搜索返回完整正文和元数据，可直接审查并用于修改；近期完整的 search/list/get/history 记录可以复用。仅在记录缺失、不完整或可能过时时按 ID 调用 `memory_get`，不逐条回读搜索命中。跨仓库读取需显式传 `scope: "all"`，仍受当前用户隔离，不授予修改权限。短 ID 在请求可见范围内有多个匹配时会报错，需提供更多字符；找不到记录也会报错，默认隐藏过期记录。

历史只允许本仓库，可读取过期记录，但不能通过工具读取已删除记录的历史；它保留正文变化，不是完整 metadata 审计。update 已回读持久化记录，直接检查返回值；记录不完整或可能过时时才需再次 get。get 确认存储内容，事实正确性需核对当前证据；需要检查召回质量时，可分别用一个标识符问题和一个自然语言问题回查。普通写入无需额外搜索，逐路分数也不证明精确标识符命中或事实正确。

隔离回归测试：在本目录运行 `node scripts/test-mcp-reads.mjs`，自动创建临时数据目录并复制已有英文模型缓存，完成后清理。可传模型缓存目录作为第一个参数；加 `--compat` 会在另一份临时库运行现有 MCP 和 CLI 测试。测试不调用 LLM，不开启重排，也不修改生产记忆库。

### 命令行维护

写记忆时该用哪个 `kind`、注入凭什么挑那几条，见 [DESIGN.md](DESIGN.md#kind一份自己的类别词表)。想手动管理时用 CLI：

```powershell
node src/cli.mjs doctor                              # 健康检查（存储、嵌入和 Codex 接线）
node src/cli.mjs add "The user prefers commit messages in Chinese." --kind preference
node src/cli.mjs add "Integration tests must use a temporary database." --kind convention --evidence user_confirmed --reason "User explicitly confirmed it"
node src/cli.mjs add "This applies only to version 5.4." --expires 2026-12-31   # 到期自动淘汰
node src/cli.mjs add "Scope for the pending release." --kind context --expires 2026-12-31   # context 不给 --expires 会被拒
node src/cli.mjs search "how to write a commit message" --top 5   # 不给 --top 就用 search.topK；加 --all 搜索所有仓库
node src/cli.mjs search "how to run the tests" --kind convention  # 只在一个类别里搜，缩小发生在截断之前
node src/cli.mjs search "10.BuildPC.bat" --explain   # 打印三路信号各贡献了多少
node src/cli.mjs search "build script" --no-rerank   # 只看三路融合排序，对比重排效果
node src/cli.mjs search "构建脚本"                   # 建议改为英文查询；此查询会在 stderr 上提示语言风险
node src/cli.mjs list --limit 20                     # 加 --expired 连过期的一起列
node src/cli.mjs stats
node src/cli.mjs audit                              # 只读报告元数据不一致、低可信、争议和验证过旧的记忆
node src/cli.mjs update 1223f031 "Run integration tests through pytest."       # 8 位短 id 就够；保留 id 与 createdAt
node src/cli.mjs update 1223f031 --evidence verified --reason "Confirmed by test X"   # 派生 0.9，服务端自动填写当前 verifiedAt
node src/cli.mjs update 1223f031 --expires 2026-12-31
node src/cli.mjs update 1223f031 --clear-expiry
node src/cli.mjs history 1223f031                    # 这条记忆被改过几次、改之前写的是什么
node src/cli.mjs delete <id>                         # 只能删本仓库的记忆
node src/cli.mjs prune --kind context --days 30       # 预览仍未过期、写入已满 30 天的 context 记忆
node src/cli.mjs prune --expired                     # 看每月清理这次会删哪些（不加 --yes 只列出）
node src/cli.mjs prune --expired --yes                # 立刻清理过期满 30 天的记忆
node src/cli.mjs watch                               # 立刻巡检一次（加 --no-notify 不弹窗）
```


## 配置

MCP 启动或运行 `doctor` 时会在数据目录首次生成 `config.json`，默认路径为 `~/.mem0-local/config.json`。文件中的值覆盖代码默认值。修改后重新连接 MCP 或开启新会话。

**每个字段的含义、取值范围和选它的理由都写在 `src/config.mjs` 的注释里**，那份是唯一权威，这里只列有哪些块：

| 块 | 管什么 |
| --- | --- |
| `userId` | 记忆归属者，所有记录挂在它下面。默认取本机账号名 |
| `embedder.*` | 嵌入模型（本地 fastembed 或任何 OpenAI 兼容端点）与维度缓存 |
| `llm.*` | 可选的 OpenAI 兼容摘要端点、模型、凭据及抽取提示。默认关闭 |
| `reranker.*` | 重排开关、提供者、模型和候选窗口下限 |
| `search.topK` | 搜索结果上限，默认 6。`memory_search` 的 `topK` 和 CLI 的 `--top` 可按次覆盖，启用重排时也可能改变候选窗口 |
| `search.threshold` | 融合前的原始语义分下限。`null` 使用 SDK 默认值 0.1，CLI 的 `search --threshold` 可按次覆盖 |
| `dedupe.similarity` | 判为"说的是同一件事"的余弦阈值，默认 0.92 |
| `prune.*` | 每月清理：`expiredGraceDays`（过期后再留多久才真删，默认 30）、`dayOfMonth`。前者在清理时才读，改了不用重新注册任务 |
| `inject.*` | `enabled` 和 `mcpInstructions` 控制握手指导。`recent`、`maxChars`、`kinds`、`reserve` 控制 `memory_context` 的条目选择与预算。`includeProtocol` 控制是否附带完整指导。 |
| `watchdog.*` | Codex 失效告警：开关、CLI 路径 codexCommand、巡检间隔、重复弹窗间隔、探活超时、是否弹窗 |
| `telemetry` | 默认 `false`，已关闭 mem0 的匿名遥测 |

环境变量（临时覆盖，不改文件）：`MEM0_LOCAL_NO_LLM=1` 关掉总结模型，`MEM0_LOCAL_NO_RERANK=1` 关掉重排，`MEM0_LOCAL_USER_ID` 换归属者，`MEM0_LOCAL_HOME` 换数据目录。

普通写入按原文保存。启用摘要后，MCP 的 `distil: true` 或 CLI 的 `--infer` 可按次请求提炼。

**接本地 Ollama 或公司内网网关**（可分别配置嵌入和摘要）：

```json
{
  "embedder": { "provider": "openai", "baseURL": "http://localhost:11434/v1", "model": "bge-m3", "apiKey": "ollama", "dimension": null },
  "llm": { "enabled": true, "provider": "openai", "baseURL": "http://localhost:11434/v1", "apiKey": "ollama", "model": "qwen2.5:7b" }
}
```

> **换嵌入模型 = 换向量空间。** 维度缓存会自动作废，但旧的 `vectors.db`/`vectors_entities.db` 必须归档或删除——不同嵌入模型的向量不能混用。老记忆要保留就先 `node src/cli.mjs list --all` 导出，重建后再写回。历史库（`history.db`）不受影响。

## 维护

- **备份**：整个 `~/.mem0-local` 目录复制走即可（`models/` 可以不备份，会自动重新下载）
- **日志**：`~/.mem0-local/logs/mem0-local.log`，记录服务启动、写入和失败原因
- **失效告警**：`watchdog.json` 是上次 Codex 巡检结论，`heartbeat.json` 是上次真实会话的环境指纹。缺失或禁用注册、禁用搜索工具、启动失败、存储不可读都会告警。现有计划任务直接读取更新后的脚本，无需重新注册。计划任务叫 `mem0-local watchdog`（`schtasks /Query /TN "mem0-local watchdog"` 查，`install-watchdog.mjs --uninstall` 摘）。它为什么要主动起一次服务、以及它到底在防什么，见 [DESIGN.md 的「失效告警」](DESIGN.md#失效告警)
- **过期清理**：`last-sweep.json` 是上次清理的时间与删除条数，`doctor` 里对应 `expired memories` 和 `monthly sweep` 两行。计划任务叫 `mem0-local sweep`，每月 1 号 03:30 跑 `prune --expired --yes`（`install-sweeper.mjs --uninstall` 摘掉，摘掉只是不再清理，不删任何东西）。为什么要清、为什么留 30 天反悔窗口，见 [DESIGN.md 的「记忆的更新与淘汰」](DESIGN.md#记忆的更新与淘汰)
- **历史库文件** `history.db` 保存正文变更。用 `cli history <id>` 或 MCP `memory_history` 读取本仓库仍存在的记忆的历史。MCP 默认返回 10 条，最多 50 条。
- **仓库重绑定备份** `rekey-project.mjs --yes` 在改写数据库前生成 `*.bak-<时间戳>`。

`npm run test:sdk` 在临时库运行整套回归。单独运行写入类测试时，请设置独立的 `MEM0_LOCAL_HOME`。

```powershell
node scripts/smoke-test.mjs       # 配置→嵌入→写入→检索→统计 全链路
node scripts/test-mcp.mjs         # 真实 MCP 握手驱动全部工具；判重、短 id 改正、仓库归属、过期与恢复
node scripts/test-retrieval.mjs   # 三路信号、重排、判重两道、到期日、实体链接、跨仓库读写边界
node scripts/test-cli.mjs         # 真起 CLI 进程：参数解析、--explain、短 id 改正、变更历史、到期日与清理
node scripts/test-injection.mjs   # 上下文条目、预算、保底名额和配置持久化
node scripts/test-health.mjs      # 失效告警：环境指纹、心跳、抑制窗口、真实探活（--notify 真弹一条）

node scripts/test-llm.mjs         # 用桩模型验证抽取上下文与仓库隔离
node scripts/bench-embedding.mjs     # 嵌入模型/语言方案的召回对比（不花钱；不给参数会跑全部 10 种，含 2GB 的 e5）
node scripts/bench-embedding.mjs en-bge-en   # 只跑当前在用的那种，几秒钟
node scripts/bench-retrieval.mjs     # 中文标识符 + 英文注解那条规则端到端还成不成立（会断言，退化非零退出）；附重排分数曲线
$env:MEM0_LOCAL_BENCH_ROOT="D:\path\to\repo"; node scripts/bench-retrieval.mjs   # 分数曲线换一个仓库的库来看
```

### 带标注的检索基准

基准使用官方 SDK、本地模型缓存和 SQLite 临时快照。默认比较重排窗口 25、40、60，另录关闭重排的结果和 25 条窗口的初排顺序。`--default-window` 省略 40 和 60 的窗口。`--json` 输出每题的排名、候选覆盖和延迟。可加 `--bge-cache=<目录>`，从该目录的 `Xenova/bge-reranker-base` 子目录读取已下载的模型，用同一快照和 25 条窗口对比当前配置的模型（默认 MiniLM）与 BGE。

```powershell
node scripts/bench-labeled-retrieval.mjs retrieval-labels.local.json --json | Out-File -Encoding utf8 retrieval-results.local.json
node scripts/bench-labeled-retrieval.mjs retrieval-labels.local.json --default-window --check
```

标注用 UTF-8 JSON 文件传入，以保留查询中的中文原文。每组包含仓库 ID、模块名和查询。`relevant` 列出已审核的记忆 ID 或无歧义前缀，主要目标放在首位。经人工核实的无答案题使用空数组。可用 `literal` 单独测试已知标识符或文件名的字面筛选。`--check` 用 `expect` 检查主要目标在指定策略和阶段的名次。

```json
[
  {
    "project": "owner/repo",
    "module": "build",
    "cases": [
      {
        "query": "Which script builds the editor in DebugGame?",
        "relevant": ["4a1b2c3d"],
        "expect": { "strategy": "sdk:25", "stage": "results", "maxRank": 6 }
      }
    ]
  }
]
```

## 升级指南

本目录通过 npm 使用已发布的 mem0 SDK，可以独立部署。目录移动后，更新 MCP 注册中的脚本路径。需要重装依赖时运行 `npm ci`。配置和记忆保存在数据目录。

**给仓库加了、换了或删了 git remote 之后**：仓库标识会跟着变（有 remote 用 `owner/repo`，没有则用目录名加路径哈希），已有记忆仍带着旧标识，在新标识下搜不到也不会注入。用一次性脚本把它们迁过去，默认只报告不改动：

```powershell
node scripts/rekey-project.mjs                                 # 列出库里所有仓库标识及条数
node scripts/rekey-project.mjs --from <旧标识>                  # 先看会动哪些
node scripts/rekey-project.mjs --from <旧标识> --yes            # 确认后执行
```

重绑定会更新记忆和关联实体的 `agent_id`，保留记忆 ID、正文和时间。可以用 `--to` 指定目标标识。省略时从当前带 Git remote 的仓库根目录解析目标。

**升级 mem0 记忆引擎本身**（与本仓库无关，走 npm）：

```powershell
npm install mem0ai@^3.3.1      # 本次审查的版本；后续升级先指定目标版本
npm run test:sdk              # 临时库验证 MCP、CLI、检索、重排和 stub 抽取
```

`package.json` 里声明的是 `mem0ai@^3.3.1`，锁文件固定安装 3.3.1。2026-09-29 的升级从 3.2.0 到 3.3.1，不需要迁移数据库或修改现有 `config.json`，也不需要重建向量。更新安装包后重新连接 MCP 或开启新会话，让新进程加载新版；已经运行的进程仍持有旧模块。

`test:sdk` 使用临时 `MEM0_LOCAL_HOME`，复制本机的英文嵌入和重排模型缓存，禁用真实 LLM；不会写入正式记忆库。默认缓存来自 `~/.mem0-local/models/`；也可运行 `node scripts/test-mcp-reads.mjs <英文模型缓存目录> --sdk`，其同级须有 `transformers/`。升级前保留依赖声明和锁文件；需要回退本次升级时，将 `mem0ai` 恢复到 3.2.0 并重新运行同一套检查。

跨大版本升级前先看上游 migration guide，尤其注意存储格式与 `search`/`getAll` 的参数约定，以及 [DESIGN.md 的「上游 mem0 的已知问题」](DESIGN.md#上游-mem0-的已知问题)那张表里还成不成立。本次提交审查与可利用功能见 [SDK 3.3.1 升级审查](DESIGN.md#sdk-331-升级审查2026-09-29)。

**升级 `fastembed` 或 `@huggingface/transformers` 后，确认两者仍共享同一个 `onnxruntime-node`。** 两个原生运行时曾导致进程崩溃，见 [检索与重排](DESIGN.md#检索与重排)。

```powershell
npm ls onnxruntime-node --all      # 期望只有一个版本
node scripts/test-retrieval.mjs    # 同一进程里先嵌入再重排；崩溃会体现为非零退出码
```

**卸载**：

```powershell
codex mcp remove mem0-local
node scripts/install-watchdog.mjs --uninstall # 摘掉定时巡检的计划任务
node scripts/install-sweeper.mjs --uninstall  # 摘掉每月清理的计划任务
Remove-Item -Recurse $env:USERPROFILE\.mem0-local   # 如果连数据一起删
```

## 已知限制

- 项目隔离以仓库为单位。跨仓库读取需显式使用 `scope: "all"`，写入和修改以当前仓库为准。
- MCP 开场指导由宿主交给助手，主动召回仍取决于助手发起工具调用。巡检能验证 MCP 和存储可用性。
- 向量检索在本机做全表余弦扫描。判重是尽力而为；高并发下可能出现近似重复。详情见 [判重设计](DESIGN.md#判重的两道)。
