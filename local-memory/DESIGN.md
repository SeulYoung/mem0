# local-memory 设计取舍与 mem0 边界

## 运行路径

MCP 和维护 CLI 调用 `memory.mjs`，由已发布的 `mem0ai/oss` 负责向量、实体与历史存储。库文件按用户及仓库标识共享，嵌入和重排默认在本机运行。配置和数据都在 `~/.mem0-local`，详情见 [使用说明](README.md)。

## 记忆语言

默认嵌入模型侧重英文。早期用少量项目记忆比较过不同语言和模型，以英文存储和检索的结果较好。主助手用英文整理记忆，保留命令、路径和中文标识符原样，并为非英文标识符补充英文描述。新版检索效果应以带标准答案的查询验证。

## 会话记忆

MCP 握手只发送简短指导，助手需要时调用 `memory_context`。记忆选择按仓库、类别、近期记录和预算处理。检索当前任务仍应调用 `memory_search`。两条路径都遵守过期过滤，开场预算可以为高证据强度的类别预留名额。

## `kind`：一份自己的类别词表

**mem0 的 OSS 版没有类别字段**（categories 是 Platform 专有功能，而它那份内置词表是消费级的——`personal_details`、`family`、`sports`、`food`……照搬过来这个库里的记忆会整桶落进 `technology`）。mem0 自己的文档也明说：标签是写入时就已知的固定值时用 `metadata`，不必让分类器去猜。所以 `kind` 放在 metadata 里、由调用方填，是 mem0 推荐的那条路。

唯一的差异是**谁定标签**：Platform 用异步分类器推断，我们让 AI 自己填。既然如此判据就必须写给 AI 看，否则这根轴只是七个没定义的词。词表和判据在 `src/memory.mjs` 的 `KIND_GUIDE` 里定义一次，`KINDS` 由它的键派生，MCP 工具描述由它生成——加一个类别却忘了写判据在结构上做不到。

| kind | 判据 |
| --- | --- |
| `preference` | 人的口味，与仓库无关：用什么语言回答、用什么工具、提交信息怎么写。**主语是人** |
| `convention` | 这个仓库要求你怎么做。能自然读成一句祈使句——要这样、别那样 |
| `decision` | 已经定下的选择**加上理由**。说得出它击败了哪个选项 |
| `gotcha` | 会**静默**咬人的行为：不知道它就会写出看着对其实错的代码，而且没有任何报错。要说出症状 |
| `fact` | 量出来的数，或核实过的、你控制不了的外部状态。没有要遵守的，也没有要避开的症状 |
| `context` | 某项工作的来龙去脉：需求本身、涉及哪些文件与资产、什么在范围外、已经想清楚但还没做的设计。**必须带 `expiresAt`** |
| `note` | 以上都不是，但下次会话仍值得知道。兜底项，很少是正确答案 |

两条真会判错的边界（同样写进了工具描述）：像 fact 又像 gotcha 时，**第一次就大声失败的约束是 `fact`**；像 convention 又像 decision 时，**下次动手要照着做的是 `convention`**，解释"为什么现在长这样"的是 `decision`。另有一条不是分类而是准入：**不要存进度**（"X 现在已经完成了"很快就不再成立，却永远读起来像新闻），存它留下的那个成立的事实。

`context` 用于后续会话继续同一任务。`addMemory` 要求填写 `expiresAt`，`memory_update` 按修改后的记录检查这一条件。

**`kind` 同时是一根检索轴**：`memory_search` 和 CLI 的 `search` 都收 kind，在 mem0 的库内部、top-k 截断之前过滤，让专项查询能深入某一类别。开场任务检索不传 kind；操作约定和设计原因的专项查询才显式过滤。

这条路走的是 mem0 的公开 API，没有碰上游文件：`add` 写 payload 时是 `{...metadata, data, textLemmatized, ...}`，metadata 被摊平，所以 `kind` 是 payload 的顶层键；`filterVector` 对非逻辑操作符的键走 `matchFieldCondition(vector.payload, key, value)`，任意 payload 键都能过滤，而且语义那一路和 BM25 那一路共用这个函数；`Memory.search` 构造 `normalizedFilters` 时以 `...config.filters` 开头，三个身份键之外的键原样透传。实体那一路不受影响——mem0 会用 `user_id`/`agent_id`/`run_id` 三个键**重新构造**一个 `entitySearchFilters` 交给实体库，所以 `kind` 不会漏进去把实体加权打成零。因此 `kind` 没有并进 `scopeFilters`：那个函数管的是"这次查询属于哪个仓库"，两件事混在一起会让它的注释说不清自己在做什么。

## 判重的两道

**mem0 自己的判重只存在于抽取路径**——`addToVectorStore` 既拿已有记忆的 `hash` 挡掉完全相同的内容，又把邻近记忆塞进 prompt 让模型只报"新的部分"。而原文写入的 `createMemory` 两样都不做，给什么存什么。缺了这一层，AI 把同一句事实换个说法调两次 `memory_add` 就会存成两条。所以本层补两道，各自对应 mem0 缺的那一半：

| 这一道 | 怎么问 | 命中时 |
| --- | --- | --- |
| 同一份输入又来了 | 把输入哈希下推给 mem0 的过滤器（`getAll({ filters: { …, source_hash } })`，存储层就筛掉了，不需要嵌入） | **静默**返回 0 条。这只说明这份输入已经处理过——重发工具调用或命令——没有需要人判断的东西 |
| 说的是同一件事 | 用 mem0 的 `search()` 取回 10 条，挑其中 `score_details.semanticScore` 最高的那条（≥ `dedupe.similarity`，默认 0.92） | **报错**并点名撞上的那条。只有调用方能决定是改那条还是坚持这是两件事——`force` / `--force` 是后者的出口 |

`source_hash` 使用输入内容，便于在嵌入或提炼前识别重放。仅原文路径使用近似判重，抽取路径由 mem0 比较候选事实。

**第二道不能只看第一名。** mem0 返回的顺序是融合分排的，BM25 和实体加权都会挪动它，所以余弦最高的那条不一定排在最前——只问第一名等于问了另一个问题，真正的近似重复排第二就漏掉了。取 10 条再自己挑余弦最大的那条，而 mem0 无论要几条都至少扫 60 行（`internalLimit = max(topK * 4, 60)`），所以这 10 条不多花任何检索成本。

## 记忆的更新与淘汰

**mem0 v3 从不淘汰记忆。** 新算法是 ADD-only（抽取 prompt 第一句就是 "Your sole operation is ADD"），`decay` 与 `timestamp`/`referenceDate` 在 OSS 版直接抛错（平台版专属），`scoreAndRank` 也没有时间衰减项——旧记忆不会因为旧而降权。后果是：当项目实情和已有记忆冲突时，两条并列存在，谁排前面取决于措辞而不是新旧。所以"让记忆保持正确"必须显式做，本层接了两个 mem0 已有但默认没暴露的能力：

| 手段 | 用什么 | 效果 |
| --- | --- | --- |
| 就地改正 | `memory_update`；`cli update <id> "新正文"` | 保留 id、`createdAt` 和它在注入列表里的位置，只刷新 `updatedAt`。删了重写这两样都会丢 |
| 看出它被改过 | 检索与列表返回里的 `updatedAt`；`cli list/search` 的 `edited=` 列 | 保留原始 `createdAt` 的代价是**改过的记忆看起来比它陈述的事实旧**，而"这是什么时候写的"正是判断它是否过时的主要依据。mem0 在 `search`/`get`/`getAll` 里一直返回 `updatedAt`，只是本层的 `toRecord` 早先没抄过来 |
| 设到期日 | `memory_update` 的 `expiresAt`；`cli add/update --expires` | 过期后 mem0 自己把它从 `search` 和 `getAll` 里滤掉，于是也不再进下一个会话的注入。这是本地唯一真正意义上的自动淘汰 |

### MCP 读取与诊断

`memory_get` 用公开 getAll 的可见记录解析完整或短 ID，复用列表的用户、仓库与过期过滤；一个前缀匹配多条就拒绝。查询范围默认 project，显式 all 才跨仓库。读取与修改共享 ID 匹配规则，但不共享权限：读到别的仓库记录，仍不能在当前仓库改删它。

`memory_history` 复用 `historyMemory()`，在当前仓库内解析 ID，包含过期记录。mem0 的历史行没有仓库身份，因此必须先确认当前记录归属；已删除记录不受此接口支持。MCP 默认 10 条、最多 50 条，返回 truncated；CLI 不传 limit，保持完整输出。历史只描述正文变化，不能当作 metadata 审计。

`memory_search.explain` 透传既有逐路分数，不改变排序或候选池。`scripts/test-mcp-reads.mjs` 使用独立临时库与真实本地嵌入，验证过滤、读取、历史、跨仓库/用户隔离和写权限；测试关闭 LLM 与重排，测的是接口行为，不是新的排名效果。

### 可信度是证据强度，不是第四种检索分

`confidence` 是本层通过 mem0 公开 `metadata` 接入的 `[0, 1]` 数字，但写入者不直接猜小数：它选择离散的 `evidence`，本层确定性映射为 `user_confirmed=1`、`verified=0.9`、`stated=0.7`、`inferred=0.4`、`disputed=0.2`。新记录默认 `stated`；非默认等级必须同时写 `confidence_reason`。原因只说明证据、不重复正文，限一句和 240 字符；它是 metadata，不套用记忆正文的 15–80 词规则。`verified` 和 `user_confirmed` 自动记下 `verified_at`，也可显式传入真实的历史值；为容忍客户端时钟偏差，最多接受比服务端当前时间晚五分钟的值。保持这两个等级时不能清空时间，降级 evidence 会自动清空。接入此模型前的记录已一次性归一为 `stated/0.7`；未评分不是运行时支持的状态，缺少证据元数据会由 `audit` 报为不一致。

它故意不与 `score`、`rerankScore` 或 `score_details.semanticScore` 混合。后三者都回答"这条记忆和当前查询有多相关"，会随查询和候选集变化；`confidence` 回答"写下这件事时的证据有多可靠"，属于记忆本身。把两者相乘会让一条高度相关但待核实的记忆静默消失，也会让一个与查询无关的确定事实因为 `1.0` 被错误抬高。因此当前只落进 metadata、在搜索/列表/ACP 注入中显示，并允许 `memory_update` 在新证据出现时改等级。低于 `0.5` 的记忆不拿 `inject.reserve` 的保底名额，但仍会从时间序进入并标成 `VERIFY`，也始终可以搜索到。

当前没有自动升降、低分过滤或按分清理。被搜到不是被证实，时间变老不是变假，模型重复说一遍也不是独立证据；只有用户确认、代码/测试/配置验证、推断或未解决矛盾这类真实事件能改 `evidence`，并且必须留下原因。`confidence` 也不会取代 `memory_update`：事实被纠正时仍要就地改正文和等级。CLI 的 `audit` 只读报告旧的未评分或字段不一致记录、低于 `0.5`、争议、高可信却没有 `verified_at`、以及验证时间超过指定天数的记忆，不自动修、不自动删。

更新保留正文历史。`memory_history` 和 CLI `history` 从共享的 `history.db` 按时间倒序读取。

已知保质期的事实（量出来的耗时、依赖版本、等 bug 修好就没用的绕法）写入时就该带上到期日。**过期是可逆的**：`resolveMemoryId` 用 mem0 的 `showExpired` 把过期记录一并纳入，CLI 有 `list --expired`、MCP 有 `includeExpired`，`--clear-expiry` 清掉到期日。

**过期只是隐藏，所以还需要一次真删。** mem0 的到期只让记忆从 `search`/`getAll` 里消失，行还在文件里，而**过期的行不是惰性的**：`keywordSearch` 和实体检索都不看到期日，于是一条过期记忆命中 BM25 或实体就会抬高归一化分母，压低可见结果的分数（见[上游已知问题](#上游-mem0-的已知问题)）。所以有 `prune --expired`，和一个每月 1 号跑它的计划任务（`npm run install-sweeper`）。三个决定：

- **留 30 天反悔窗口**（`prune.expiredGraceDays`）。到期当天就删会把上面那句"过期是可逆的"悄悄作废——`list --expired` 还在，但已经没有东西可看了。删的是"过期已满 30 天"的，不是"已过期"的。
- **不挂在 watchdog 那次巡检上**。它每 2 小时跑一次，看着顺手，但 `test-health.mjs` 会真跑那条路的探活——让一个被测试驱动的路径带上删除权限，等于让一次跑测试就能动到真实记忆库。
- **反悔天数在清理时才读**，不写进任务参数（任务跑的是 `prune --expired --yes`，不带 `--days`），所以改配置不用重新注册任务。

清理跑在隐藏窗口里、一个月一次，所以它必须留痕：`last-sweep.json` 记下时间和删除条数，`doctor` 才分得清"扫过了，没有到期的"和"装上之后从没扫过"。同理 `doctor` 的 `expired memories` 那行会先说有几条被隐藏、其中几条已过反悔期——判断"过期"这件事是问 mem0 要的（普通列表丢掉、`showExpired` 又捞回来的那批就是），不是本层自己比日期。`test-cli.mjs` 守着反悔期的边界：昨天到期的不该被删、`--days 0` 才该被删、不加 `--yes` 一条都不动；而真删那一步只在"待删的正好只有测试自己那条"时才执行，否则宁可跳过——不然跑一次测试就可能带走你真正到期的记忆。

**短 id 就够用**：注入和 CLI 列表里每条只印 8 位（`(id: 1223f031)`），这是 AI 平时唯一能拿到的形式，所以 `memory_update` / `memory_delete` 接受任意长度前缀，撞车会报错并列出候选。

**写入一律限定在本仓库，完整 uuid 也不例外。** 读可以跨仓库（`scope: "all"`），而这恰恰是一个仓库拿到另一个仓库完整 uuid 的地方，所以 uuid 不被当作可信凭据，和短前缀走同一套归属校验，点到别人家的记忆会报出属主。否则跨仓库的读权限就等于对整个库的写权限。`test-retrieval.mjs` 有专门用例守着。

**一条记忆归哪个仓库，是写入时定的、之后改不了**：归属现在就是 mem0 的 `agent_id`，而 mem0 的 `update()` 会先 `stripIdentityKeys` 再合并，所以公开 API 根本改不动它（见[仓库标识就是 mem0 的 agent_id](#仓库标识就是-mem0-的-agent_id)）。换 remote 之后的重新归属因此是一次维护操作，不是一条 `update`。

## 检索与重排

启用重排时，适配器向 SDK 请求 `max(topK * 4, reranker.candidates)` 条候选，默认请求 25 条，返回前 6 条。mem0 先从 `max(SDK topK * 4, 60)` 条向量候选生成初排，再用交叉编码器对截断后的候选重排。BM25 和实体分只能给向量候选加权。适配器负责配置、候选数量和结果截断，排序由 npm 官方包完成。当前本地重排支持 MiniLM 和 BGE。重排不可用时使用初排结果，可通过 `doctor` 检查模型状态。

**2026-12-14 官方包回归。** 在包含 1,059 条 HappyArena 记忆和 225 条 mem0 记忆的 SQLite 快照上，使用 `mem0ai@3.3.1`、Node 24.12.0 和 `fast-bge-small-en-v1.5`。34 道有答案题中包含 6 个定向查询，共标注 41 条证据。延迟为预热后的 SDK 调用耗时。

| 策略 | 首条主要目标 | 前 6 主要目标 | 前 6 证据 | 入池证据 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| MiniLM，25 条（窗口对照） | 30/34 | 33/34 | 38/41 | 40/41 | 2.21 秒 |
| MiniLM，40 条 | 30/34 | 33/34 | 38/41 | 41/41 | 2.34 秒 |
| MiniLM，60 条 | 30/34 | 33/34 | 38/41 | 41/41 | 2.76 秒 |
| 关闭重排，请求 6 条 | 25/34 | 32/34 | 38/41 | 38/41 | 2.42 秒 |
| MiniLM，25 条（模型对照） | 30/34 | 33/34 | 38/41 | 40/41 | 2.07 秒 |
| BGE，25 条 | 25/34 | 33/34 | 40/41 | 40/41 | 4.08 秒 |

保留 MiniLM 和 25 条默认窗口。40、60 条窗口补回了一条候选证据，最终覆盖未变。BGE 多找到两条补充证据，首条命中减少且延迟增加。4 道无答案题均返回结果，样本不足以校准拒答阈值。当前无重排分下限，评估阈值时需要标注主要目标、补充证据和无答案案例。用 [带标注的检索基准](README.md#带标注的检索基准) 在同一份快照上比较候选覆盖、最终排名和延迟。

HappyArena 的吸血验证问题直接问用例与运行编号时，报告记忆的 BM25 名次为 37、向量名次为 131，超出默认的 100 条向量窗口。扩大窗口后报告入池，仍未进入前 6。先问「Where is the PIE evidence report for pure damage lifesteal in HappyArena?」可让默认搜索把报告排在第 1，再打开报告读取确切值。另一道纯粹伤害题在固定候选上只去掉重排输入的括号翻译，就让主要目标从第 2 升到第 1。早期离线候选并集和倒数排名融合（RRF）对照没有提高最终证据覆盖，未接入适配器。

官方 SQLite SDK 的 `Memory.getAll` 支持正文的区分大小写子串筛选 `data: { contains: literal }`。在 16 道已提供字面线索的有答案题中，默认搜索和字面筛选的首条命中分别为 13/16、12/16，前 6 主要目标分别为 15/16、16/16，证据覆盖分别为 16/18、17/18。4 道字面筛选题用了原问题之外的线索。两个不存在的文件名在字面筛选时返回空，SDK 调用 p95 约 24 毫秒。它适合用已知的 `vampire_efficiency_l1.json` 等文件名定位记忆，结果按存储读取顺序返回。该能力用于基准，MCP 搜索仍走原有路径。

⚠️ **两个原生 ONNX 运行时不能共存。** fastembed 钉 `onnxruntime-node@1.21.0`，`@huggingface/transformers` 钉 `1.24.3`，装成两份之后同一进程里先加载 fastembed 再加载重排模型会**直接把进程打死**——0xC0000005 访问违例，没有任何 JavaScript 异常，只有一个非零退出码。`package.json` 的 `overrides: { "onnxruntime-node": "1.24.3" }` 把两者压到同一份运行时上（已验证 fastembed 在 1.24.3 上照常工作，向量维度和分数不变）。升级这两个包中任何一个之后，务必重新确认这个 override 仍然成立。

## 失效告警

**这套系统坏掉的时候是不出声的。** MCP server 起不来，模型不会说"我没有记忆工具"，它只会像一个没有记忆的模型那样正常回答——这和"搜了但没搜到"在你眼里完全一样。等你发现，可能已经丢了两周本该被记住的东西。所以有两层主动告警，装一次之后不用管：

| 层 | 在哪儿跑 | 抓什么 | 你会看到 |
| --- | --- | --- | --- |
| 启动自检 | 每个会话的 MCP server 自己 | 服务起来了，但读不到记忆库 | 模型在第一句话里就告诉你"mem0-local 挂了"及原因 |
| 定时巡检 | Windows 计划任务，每 2 小时 + 每次登录后 2 分钟 | 服务**根本起不来** | 系统通知弹窗 + `doctor` 里的结论 |

**巡检按 Codex 的有效配置真起一次 MCP server**、完成真实握手并读取存储统计。`codex mcp list --json` 在上次真实会话的仓库目录运行，交给 Codex 解析 TOML、`CODEX_HOME` 与受信任项目覆盖；没有会话时使用适配层目录。只用注册中的 command、args、env 和 cwd，未指定 cwd 时沿用该仓库目录。启动指导关闭时也会调用只读 `memory_stats`，不会把“服务启动了”误当成“记忆库可读”。

巡检针对 Codex 的有效 MCP 注册，检查启用状态、搜索工具和本地 STDIO 传输。独立宿主的 MCP 与钩子需要分别验证。

**运行时失效仍然要抓。** `better_sqlite3.node` 是按 V8 ABI 编译的原生模块（不是 N-API），运行时的 ABI 号是硬约束。必须测试 Codex 实际配置的启动命令，不能用巡检自身的 node 或另一份 IDE 运行时成功来证明它正常。`heartbeat.json` 保留 node、版本、ABI 和来源；探测不更新真实会话心跳。

Windows 优先使用稳定的 Codex launcher 或 `standalone/current`，避免钉死升级后会消失的版本路径。可以用 `watchdog.codexCommand` 显式指定；配置查询限时 15 秒，握手、工具列表和存储读取共享 `probeTimeoutMs`，所以后续协议请求卡住也能被报告。配置 JSON 只用于内存中的判断，不写入日志或巡检文件，以免保存凭据。

**重启之后不需要做任何事**，两层都是自启的：MCP server 不是常驻服务，Codex 按自己的配置起进程，用完就退；定时巡检由 Windows 拉起，登录后 2 分钟先查一次。任务用 `wscript` 启动，跑在 IDE 之外的独立 node 上，找不到时安装脚本会明确警告。它是**用 XML 注册**而不是 `schtasks` 的命令行开关，因为后者有三个对监控来说是错的默认值（电池、错过的那次直接丢、没有登录触发器），细节在 `scripts/install-watchdog.mjs`。同一个问题在 `watchdog.repeatHours`（默认 12 小时）内只弹一次。现有任务无需重装，下一次运行直接加载修复后的代码。`doctor` 里对应这几行：

```
last session        3m ago  local-memory-65aa6c28  store ok
  ran on            v24.12.0 (ABI 137) via system node
watchdog            all 1 runtime(s) ok 0m ago; scheduled task registered
```

`scripts/test-health.mjs` 检查 Codex 配置查询、指纹、ABI 变更识别、心跳往返、抑制窗口和真实探活；加 `--notify` 可真弹一条通知。`scripts/test-watchdog.mjs` 在独立临时目录中覆盖仅使用 Codex 时不误报、缺失和禁用注册、工具过滤、错误启动路径、配置中的环境与工作目录、指导关闭时仍检测存储损坏。两套测试均纳入隔离 SDK 检查。

**还没覆盖的宿主行为**：本地探活不能证明宿主将 instructions 转发给模型，也不能证明 AI 遵循指导调用了 memory_context。工具描述同样说明使用时机，但主动读取仍不是确定性的自动注入。端到端验证需新建真实宿主会话观察实际工具调用，不能用 MCP 协议测试代替。

## 与 mem0 的边界

本目录是**纯接入层**：不修改上游任何文件，不 monkeypatch，不访问 mem0 的私有字段，只通过公开 API 和官方扩展点接入。**唯一的例外是 `src/payload-store.mjs`**，它直接改 mem0 存下来的 payload，只为了重写归属键——原因和边界见[仓库标识就是 mem0 的 agent_id](#仓库标识就是-mem0-的-agent_id)。

**只调用这些公开 API**：`new Memory(config)`、`memory.add()`、`memory.search()`、`memory.getAll()`、`memory.get()`、`memory.update()`、`memory.delete()`、`memory.history()`。所有配置项（`embedder` / `vectorStore` / `historyStore` / `infer` / `filters` / `metadata` / `showExpired` / `expirationDate`）都是 `MemoryConfig`、`AddMemoryOptions` 与 `UpdateMemoryOptions` 里公开声明的字段。

**通过官方扩展点接入**，而不是改代码：

| 接入点 | 用法 |
| --- | --- |
| `embedder.provider = "langchain"` | mem0 只要求传入对象有 `embedQuery` / `embedDocuments`，于是本地 fastembed 包装成这个形状。逻辑与 mem0 内置的 `FastEmbedEmbedder` 等价，唯一区别是显式指定了模型缓存目录（内置实现会下载到当前工作目录） |
| `vectorStore.provider = "memory"` | 这就是 mem0 自带的 SQLite 向量库实现，没有替换 |
| `historyStore.provider = "sqlite"` | mem0 自带的历史库，只改了文件路径（`~/.mem0-local/history.db`）。一个文件够了：它同时存变更日志和 mem0 回放的 `## Last k Messages`，而后者的 key 里就带着 `agent_id`，仓库之间从构造上互不可见 |
| `customInstructions` | `MemoryConfig` 的公开字段，mem0 会作为 `## Custom Instructions` 拼进抽取 prompt 并声明为最高优先级。本层只用它要求"写成英文、话题前置、标识符原样保留" |

默认写入以 `infer: false` 调用 mem0。可选的 OpenAI 兼容摘要通过 SDK 的原生客户端调用，配置 `llm.enabled` 后可按次请求提炼。抽取调用报错时会保存原文。

**本层只额外附加 8 个 metadata 键**（`project_name` / `kind` / `source` / `source_hash` / `confidence` / `evidence` / `confidence_reason` / `verified_at`），均不与 mem0 的保留键（`data`/`hash`/`createdAt`/`updatedAt`/`textLemmatized`/`user_id`/`agent_id`/`run_id`/`expiration_date`）重名。已确认 `infer: true` 路径下这些键同样完整落库，所以开模型不会破坏项目隔离。`project_name` 只用于显示——每个 clone 的目录名都一样，它不是能用来分仓库的东西。

### 仓库标识就是 mem0 的 agent_id

`scopeFilters` 将仓库标识作为 `agent_id` 传入 mem0。该字段同时限定向量检索、实体索引和摘要会话的消息回放，因此仓库可以共享一个 mem0 实例和一个 `history.db`。`resolveProject` 将标识中的空白换成 `-`，满足 mem0 对身份键的要求。

mem0 的 `update()` 会剥除身份键。Git remote 变化导致标识改变时，`rekey-project.mjs` 调用 `src/payload-store.mjs` 备份并改写归属，保留记忆 ID 和创建时间。关联同一实体的记忆分属多个仓库时，脚本按仓库拆分实体行并复用现有向量。

### 和 mem0 默认值不一样的三处

逻辑一律照 mem0 的走，但有三个**默认值**是本层自己定的。列在这里，因为它们决定了你实际看到多少记忆，而每一处都有一行配置可以调回 mem0 的原值：

| 这一处 | mem0 的默认 | 本层的默认 | 为什么 |
| --- | --- | --- | --- |
| 一次搜索返回几条（`search.topK`） | 20 | 6 | 约束每次搜索的阅读量。相关证据较多时可增加返回上限。 |
| 手动写入是否走抽取（`infer`） | `add()` 默认 `true` | `memory_add` / `cli add` 默认原文直存 | 主助手整理的正文可原样保存。配置摘要端点后可用 `distil: true` / `--infer` 按次提炼。 |
| 列表类读取要几条 | `getAll` 默认 20 | 最多读取 100,000 条，随后在本地排序和截断 | SQLite 列表没有 `ORDER BY`，短窗口无法保证包含较新记录 |

`search.threshold` 不在表里：本层默认不传，用的就是 mem0 自己的 0.1。

`search.topK` 是结果上限。启用重排时，增大它还会扩大候选池，可能改变已有结果的顺序。`search.threshold` 在融合前筛选原始语义分。

### 助手与抽取的提示词

`src/wording.mjs` 为工具和会话指导提供统一的长度、拆分、语言及标识符规则。默认写入由主助手整理，直接保存正文。显式启用抽取时，`llm.customInstructions` 给 mem0 的抽取模型补充语言和标识符规则。上游提示词由 SDK 管理，`test-prompts.mjs` 检查已安装的发布包及助手能看到的实际工具描述。

### 抽取上下文的作用域

mem0 判断"哪些是新事实"的依据不只是你这次的输入，还有它自己捞出来的两份上下文，都拼进抽取 prompt，而它们默认**都不按仓库隔离**：

| mem0 的来源 | 默认作用域 | 不处理会怎样 | 本层怎么做 |
| --- | --- | --- | --- |
| `## Existing Memories` | 只按 `user_id` | 另一个仓库有条等价记忆，模型就判"已经记过了"，本仓库这条事实**永远不会写入** | 写入时也把仓库过滤传给 mem0 的 `filters`，和检索用的是同一套 |
| `## Last k Messages` | `sessionScope`，由 `user_id`/`agent_id`/`run_id` 拼成 | 别的仓库的 prompt 会作为"最近对话"进入本仓库的抽取上下文 | 仓库标识就是 `agent_id`，于是它自动进了这个 key——同一个历史库文件里，两个仓库的消息互相看不见 |

mem0 的抽取 prompt 一共声明了 5 份上下文，剩下两份在 TS 移植里**恒为空**：`## Summary` 写死 `""`，`## Recently Extracted Memories` 写死 `[]`（`prompts/index.ts:837,844`，`generateAdditiveExtractionPrompt` 根本不收这两个入参）。而提示词把后者称作 "your primary deduplication reference"。**于是 `distil` 路径的去重全压在 `## Existing Memories` 一路上**——以整个轮次为查询，按向量余弦相似度取前 10，作用域已由本层收窄。本层自己的近重复检查（0.92 余弦）在这条路上是故意不跑的（`addMemory` 里 `dedupe && !wantInfer`），因为一段材料可能同时包含重复和新增事实。代价是：一个多话题的 turn 里，某条事实的邻居可能挤不进那 10 行，于是跨 session 写出第二份。症状可辨认——`memory_list` 里两条近乎同义、`source_hash` 不同的记录。没有绕法，mem0 的 TS `Memory` 不接受这两份上下文；补一道事后去重要先写入再删除，不值得。

**`AGENT_CONTEXT_SUFFIX` 永远不触发，靠的是 `user_id` 无条件传。** mem0 的判定是 `agent_id` 有而 `user_id` 无（`memory/index.ts:897`），命中就把 `## Entity Context` 追加到系统提示，让每条事实改写成"Agent was informed that ..."。仓库标识走的正是 `agent_id`，所以"既然仓库已经能隔离，`user_id` 是不是多余的"这个看起来无害的简化，会静默改掉整个 store 的人称，还会在每条记忆前加一段恒定前缀、把本层要求的话题前置顶掉。`test-llm.mjs` 对此有一条断言。

前两条都有确定性回归测试：`scripts/test-llm.mjs` 用桩模型录下 mem0 真正构造的 prompt，断言另一个仓库的记忆和消息都不在里面。**两个仓库共用同一个 `Memory` 实例**跑这两个断言，这样测的就是 `agent_id` 本身在隔离，而不是"两个实例各写各的文件"。不花钱、不依赖模型发挥。

v3.1.6 的 `escapeScopeValue`（上游 #6892）把 `sessionScope` 里的 `%&=` 转义掉，避免不同的身份键拼出同一个 key；仓库标识走 `agent_id` 之后，本层正好落在它保护的范围内（`/` 不需要转义，空白由 `resolveProject` 提前折掉）。

仓库过滤一律**下推给 mem0 的 `filters`**，在存储层生效而不是取回后再筛——否则 top-k 截断会让其他仓库的记忆挤掉本仓库的命中。

### 检索的三路信号

mem0 先按向量相似度取候选，再叠加 BM25 关键词分和实体分。`memory_search(explain: true)` 返回各路分数。融合分按本次检索出现的信号归一化，有 BM25 命中时分母加 1，有实体匹配时再加 0.5。部分命中即使最终不可见，也可能影响这次归一化。实体查询保留 `user_id`、`agent_id` 和 `run_id` 身份过滤。

**中文标识符保留原文并加英文描述。** SDK 的 BM25 分词在混合文本中提取 ASCII 词元，无 ASCII 词元时回退到原文并按空白切分。实体抽取也可能识别足够长的带引号字符串。在历史的 45 条 HappyArena 记忆上，只问英文的查询首条命中 4/5，英文加中文标识符的查询为 3/3，只用中文标识符为 1/3。给中文标识符额外加引号时，实体分曾抬高无关结果。保留 `物品表.xlsx` 等原始名称，使用英文描述解释用途即可。

`queryReachWarning` 在查询没有 ASCII 字母或数字时建议用英文再次检索。它只检查输入字符。`test-retrieval.mjs` 验证检索信号和提示条件，MCP 与 CLI 测试分别检查提示出现在返回结果前和 stderr。

**实体链接由提炼写入或正文更新建立。** SDK 的原文写入只建立语义向量与 BM25 索引。历史对照对同一组 45 条正文分别启用和省略实体链接，11 道标注题的排名一致，首条命中均为 8/11。这组数据支持保留原文写入方式。实体匹配仍会为已有链接加分，效果取决于语料和查询。

### 上游 mem0 的已知问题

截至 mem0 v3.3.1，OSS 增删改查全链路仍有以下已知问题。这些都在上游，本层没有绕过；列在这里是为了别把它们当成本层的 bug，也为了将来升级时知道该回头看什么。

本次升级审查见下节。3.2.0 → 3.3.1 的 OSS 生产代码仅修改配置合并、PGVector 和 Turbopuffer；`Memory` 主流程、本地 SQLite store、分词、实体索引、重排和抽取提示词均未改变，所以下列限制仍需保留。表中的历史测量不是本次重新跑过的质量基准。

| 问题 | 影响 |
| --- | --- |
| 抽取是纯 ADD，没有更新与淘汰 | 冲突事实并存，靠 `memory_update` 人工纠正 |
| decay / 时间衰减是平台版专属，OSS 显式抛错 | 排序里没有任何时间项，旧记忆不会自然沉底 |
| 原文写入不建实体索引，改正文却会建 | 原文写入与更新后的记忆可能获得不同的实体分。历史对照中未改变排名 |
| 实体匹配门槛固定为 0.5，未按实体稀有度加权 | 一次历史查询中，45 条记忆均获得 0.32–0.50 的实体分，区分度有限 |
| 最终分数不能跨查询比较 | 归一化分母随本次候选集里出现了哪几路信号而变 |
| BM25 命中只能给向量候选加分 | 命中关键词但未进入向量窗口的条目，融合和重排都看不到 |
| 模型产出的 `linked_memory_ids` 被丢弃 | 抽取 schema 里声明了这个字段，OSS 实现不落库，记忆之间的关联拿不到 |
| 不可见记忆可能参与归一化 | 关键词检索遵循传入的过滤条件，实体检索使用身份键。两路信号在合并到向量候选前未按到期日过滤，因此过期记忆可能改变融合分 |
| 默认 `threshold: 0.1` 允许较弱匹配入池 | 它只筛原始语义分。回归中的 4 道无答案题仍返回结果 |
| BM25 缺少中文分词 | 混合文本通常只保留 ASCII 词元；纯非 ASCII 文本回退原文并按空白切分，可能整句成为一个 token。字面相同内容仍可能命中，不能概括为永不命中 |
| 每次读都是全表扫描 | `search` / `list` / `keywordSearch` 都是 `SELECT * FROM vectors` 再逐行 JSON.parse。万级以内无感 |
| `vectorStore.list` 没有 `ORDER BY`，`getAll` 截断存储返回的顺序 | 列表与 ID 解析读取较宽的窗口后再排序或筛选。按输入哈希判重使用精确过滤和小窗口 |

### SDK 3.3.1 升级审查（2026-09-29）

范围：`8df93aec..a3115596`，即此次合并新增的 26 个非合并上游提交；TypeScript SDK 修改 14 个文件。运行时使用 npm registry 的 `mem0ai@3.3.1`，不链接本仓库的 `mem0-ts/dist`。Python SDK 同时发布 2.2.1，但本层只使用 JavaScript OSS。

| 提交 / 能力 | 对 local-memory 的结论 |
| --- | --- |
| `989c7da0`：非 OpenAI provider 不再被注入 OpenAI 的默认 model/baseURL | 直接随 SDK 升级生效。现有 LangChain 对象桥和显式 OpenAI 配置继续适用，不需改 `config.json`。这没有新增本层支持的 provider，也不意味着可删除 OpenAI 分支的显式参数。 |
| `947ac798`：PGVector 懒加载，`pg`、`@types/pg`、`natural` 改为可选 peer；`@types/jest` 移到开发依赖 | 本地 `memory` store 不再因缺少 PostgreSQL 驱动而无法导入 SDK。此次安装移除了 44 个依赖包，已有 `natural`/`pg` 仍保留为可选依赖，不能声称它们已被全部移除。 |
| `ea9bbcab`：User Profiles v1 | `MemoryClient` 新增 profile 读取、生成、任务查询及设置方法，调用 `/v2/` 托管端点；OSS `Memory` 没有对应方法。不能直接替代本层 `memory_context`，若采用会引入托管平台依赖，本次不接入。 |
| `545306db`、`5fd01d28`：Turbopuffer 完整过滤操作符及欧氏距离分数修复 | 只影响该远端 vector store；本层固定使用 SQLite-backed `memory` provider，当前无收益。不能据此认为 SQLite 的过滤、排序或检索分数问题已修复。 |
| `8c02c425`：agent-plugin 提示词统一、自动召回标题可配置 | 可借鉴“工具描述与实际行为一致”的做法；本层已有 `wording.mjs`、`tools.mjs` 和提示词/行为测试。上游共享插件生命周期不是 OSS SDK 新 API；引入它会改变本层已有注入方式，本次不替换。 |
| `43849c6e`：Hermes 插件；其余 Python provider、context manager、ADD 返回值修复 | 是其他集成或 Python SDK 的改动，不会随 npm 包升级进入本层。 |

**关键词检索的兼容性注意点：** `natural` 可选并不等于 BM25 被移除。3.2.0 和 3.3.1 的发布 ESM bundle 都通过 `__require("natural")` 尝试加载 Porter stemmer，纯 ESM 下失败后使用内置 `simpleStem`；因此不能仅安装 `natural` 就承诺完整 Porter 分词，更不能把此行为视为本次新增回归。保留 SDK 自身 fallback，不注入全局 `require` 或修改内部实现。

**配置结论：** 将依赖下限与锁定安装包更新到 3.3.1；保留 `onnxruntime-node@1.24.3` override，使 fastembed 与 transformers 共用同一份原生运行时。检索阈值、候选数量、英文存储策略、数据库路径和 MCP 配置无需变化。没有新增可直接接入本地 OSS 的用户画像、中文分词、时间衰减或关联记忆 API。

升级验证入口为 `npm run test:sdk`：在临时库中使用真实本地嵌入与重排、stub 抽取，覆盖 MCP 读取/历史/隔离、CLI、健康探测、提示词、注入预算、三路检索、判重及到期日。

本次在 Node 24.12.0、发布包 3.3.1 下整套检查通过，包含 29 项 MCP 读取/隔离检查和 23 项健康检查。检索用例实际得到非零 semantic、BM25、entity 三路分数；重排实际执行，答案与干扰项的 `rerankScore` 分别约为 0.974 和 0.000013。该用例中重排前后的顺序相同，因此它验证接入与分数，不证明本次升级提高了召回质量。模型检查使用独立临时库，避免之前关闭重排的测试配置导致重排检查跳过。

**本层对 mem0 运行时的 4 处外部影响**（均不改变其逻辑）：

1. `console.log/info/debug` 在本层进程内重定向到 stderr —— MCP 用 stdout 传 JSON-RPC。日志不丢，去 stderr
2. 对 mem0 的 SQLite 文件设置 `journal_mode = WAL` —— 正常运行时唯一**不经 mem0 的 API 直接碰它的文件**的地方：`setWal()` 自己开一个 `better-sqlite3` 句柄，只为发一条 pragma，且必须发生在 mem0 打开该文件之前（换 journal mode 需要排他锁）。mem0 没有公开设置 journal mode 的入口，而 pragma 存在文件里、与表结构无关，所以这条越界的代价是"升级后要确认文件路径没变"，不是"升级后行为会变"。整个函数 best-effort，失败只写日志。（另一处是 `src/payload-store.mjs`，只在维护脚本里跑，见[上文](#仓库标识就是-mem0-的-agent_id)）
3. `MEM0_TELEMETRY=false` —— mem0 的遥测与 notice 机制在此开关下直接返回，不产生任何外发请求
4. 把 `@huggingface/transformers` 的 `env.cacheDir` 指到 `~/.mem0-local/models/transformers` —— 这是那个库自己的配置方式（mem0 只是 `await import()` 它，拿到同一个模块实例）。默认目录在它自己的包目录里，会被下一次 `npm install` 抹掉
