---
description: "Host 与 Client 会话控制：创建、恢复、提示、跟随历史并投影实时会话状态。"
kind: "package-reference"
---
# Session Controller

[English](README.md) | 中文

桌面埋点遵循[产品采集策略](../../client/product-analytics/README.zh.md)及其启动时开关，不包含 Web 使用情况。

## 概述

`@deepseek-ai/dsh-api-session-controller` 拥有 Host 的 `ctx.sessionController` 服务，以及生成的 Client `session`、`skills` 和 `fileReferences` Remote namespace。它提供 Session 生命周期与历史、Host generation 模型目录、人工后台任务终止、工作区路径打开、用户可调用 skill（技能）发现和 Agent（智能体）范围的文件引用。当 Client 需要按 Session 寻址的操作时，请通过 API Gateway 使用它。

## 目录

- [使用本包](#use-this-package)
- [Client 引用](#client-references)
- [会话媒体引用](#session-media-references)
- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

fork 保留包含截点的 `atSeq` 请求字段，并默认选择已完成轮次的截点。命令把观察到的历史作为 fork 来源传递：截至 `persistedEventCount` 的已存储父前缀，其后是子会话的标记和冷读取修复事件。工厂用实时父会话的 log 替换该前缀，共享前缀的后端在引用前先排空父写者；父会话已存储历史短于截点时不会创建子会话。创建参数见 [fork 升级指南](../../../docs/upgrade-guide/v0.2.2-rc.3/session-fork-source/guide.zh.md)。

提示重试按首次已提交入队记录中的请求标识去重，消息被领取或删除后仍然有效。异步附件准备结束后再次检查，因此并发重试只接受一条输入。接受确认入队，不代表执行或完成。

控制器通过可选服务方法 `agentPresets.presetForSession(session)` 读取 Session 已记录的预设。null 结果表示未记录预设；服务缺席表示控制器无法获知预设身份。

历史页与 follow opening 快照为每个持久 Session 事件携带一条 `{ type: 'event', event: SessionWireEvent }` record。Client 把每条已接受 record 保留为一个持久 `SessionEventLikeEntry`；Assistant token 边界保留在 `assistant/message` 或 `assistant/attempt` 的紧凑流内。工具参数、结果内容、失败信息和 `tool/result.data.meta` 原样通过；控制器不解析工具定义、不运行展示转换器，也不附加 UI 数据。

`events`、`page` 或 `follow` 下发的每条 `turn/end` record 还在未修改的持久事件之外携带 `turnUsage`。[token-meter 折叠器](../../llm/token-meter/README.zh.md#turn-accounting) 计算截至该结束事件的完整轮次 token、已记录费用和未计价调用数，包含重试尝试。结果不依赖步骤详情模式，也不要求轮次起点位于当前页内；记账无效或不完整时返回 `null`，不提供部分总量。分页与精确区间读取只使用请求截止点之前的日志，仅在下发的结束记录上附带汇总。Follow 从 opening observation 初始化同一个折叠器，此后每个已接受的实时事件恰好推进一次。纯 `observeEvent` 订阅不读取前缀，因此不带该字段。这些汇总既不要求读取隐藏步骤，也不在传输中携带整个会话的汇总表。

`events`、`page` 与 `follow` 都接受 `stepDetail`。在 `collapsed` 下，既非本轮最高步骤、也不携带本轮收尾 assistant 文本、也不是中途引导进本轮的人工 `user/message` 之前最后一个 assistant 步骤或含文本步骤的 step，只保留其 `step/start`、`step/end` 记录及一条 `StepDigest`；注入的上下文不保留任何步骤（[引导回复](../../../.agents/notes/implemented/bug-fix/2026-10-02-steered-reply-collapse.zh.md)）。保留规则根据截止点之前的整份日志判定。嵌套 PTC 记录继承其根调用的 step。每条保留记录的 `covers` 声明其代表的闭区间 seq 范围，使整页覆盖保持连续；折叠后会变空的页整页下发（[决策](../../../.agents/notes/implemented/architecture/2026-09-01-collapsed-step-digest-paging.zh.md)）。

Digest 记录完整 step 的模型调用数、根级与嵌套的已落定工具调用数、去重后的已记录 `filePaths`、行量、墙钟时间及计费 token。只有 `elided` 描述该页省略的事件数。文件指标通过共享 `appliedFileDiffs` 读取已记录的调用头、结果状态与元数据；成功的 write 若没有可用 hunk，保留根据参数构造的整文件回退表示。同一步骤的多个分页片段只保留一份 step 账目，仅合并省略事件计数。

`expandSteps` 读回一个轮次在客户端窗口头部及之后省略的事件。向 `events` 或 `page` 提供 `fromSeq` 则按完整详情精确读取截至切点的闭区间，且不激活 Agent。这一区间模式拒绝 `beforeSeq`、消息预算、轮次窗口或折叠详情，而不会悄悄截短请求的数据。

Client journal 在发布 follow 快照、live entry 或历史页之前验证当前 Session 事件 envelope。它复用浏览器安全的 Session validator，检查必需的 surface marker、精确的 replacement endpoint、更早且唯一的 source seq、内嵌 Assistant 提供方元数据、request header 可选字段的省略规则以及工具错误一致性。无效 record 直接失败，不删除字段或归一化；范围成员与来源存在性仍由 Host 的持久日志检查。

每个 endpoint 都声明自己的激活策略。浏览器可以为普通 Session 的日志保留一份经过校验的本地副本，并通过 `ClientSessions.registerHistorySource` 安装；同一时刻只允许一个注册——注册占用一个受守卫的槽位（`sessions/history-source-slot.ts`，与测试支持运行时共享，因此第二次安装在两侧同样失败）——之后被持有的 Session 会优先读取它，而子代理地址的 Session 永远不读。持有副本的 Session 直接从副本打开最新窗口并从此继续 follow、请求存储行：窗口在首个远端 follow 开启帧到达之前以 `unconfirmed` 发布，resumed 开启只追加事件而不替换窗口，替换窗口的快照会向副本上报分歧以便修复。更早的翻页、步骤展开与全量区间读取先读副本，副本未覆盖或读取失败时原样回退到 Host；每条历史流只记录其第一次副本读取失败。Client 把每个 `api-session/head` 通告交给已注册副本的 `advanced`，副本据此下载它缺少的事件；没有注册副本时该通告被丢弃，两种情况下都不触碰 Session 列表。

本地记录可能带有被截断到首 token 前缀的流式记录，并标记 `stripped`，直到 `requireFullHistory` 以完整细节重读窗口的整个区间并一次性替换窗口为止；翻页、展开与区间读取还会在 `request/header` 记录上标记 `headerKey`，Session 按内容保留一个共享的 header 对象，因此一个窗口中每种不同的 header 只持有一份。

每个 endpoint 都声明自己的激活策略。对冷 Session，列表只读取持久化 header 与 projection cache row，绝不调用逐 Session stat 或打开冷 Session body。已接入 Session 从其内存日志生成摘要。当前格式 cache identity 可以提供全部列表 hint；生命周期匹配的 predecessor cache 只能提供版本兼容的 title，作为可能过时的展示事实，绝不能作为权威 fold seed。搜索、历史页、日志跟随、skill 发现和工作区路径打开可以在不激活 Agent 的情况下检查 persistence；`canOpenWorkspacePath()` 无需指定 Session 即可报告原生打开能力。取消要求 live 状态；queue 变更、模型、重命名、prompt 和文件引用操作可以解析或恢复普通 Session。提示词会在解析 Agent 或追加 Session 事件前，拒绝既没有非空白文本也没有附件的 content；queue edit 只接受非空文本 content。prompt 准入从注入的 [`fileUploads`](../../client/file-upload/README.zh.md) Host 服务取得不透明凭证，在把完整有序内容列表交给 `ctx.attachments` 前解析每个属于同一 Agent 的凭证。凭证指向一个暂存文件或一张暂存图片；图片凭证与编码图片一样要经过图片输入检查。`requestId` 已进入 queue 或日志时，prompt 重试直接返回原来的接受结果，不会重复插入消息。只有 create 与 fork 会直接创建新 Agent。该服务把同一套感知 preset 的恢复策略和由 `origin: 'subagent'` 确定的 subagent ownership fence 同时用于自身方法，以及其他 Remote namespace 使用的 Typert Agent 与 Session lookup。Queue 变更只有一个狭窄例外：当前 projection identity 为 continuable 且来自自身非 seed suffix 的在线 child，可以在两个 inbox 目标上使用普通 Edit、Remove 与 QueueDock Steer action。One-shot、缺失、未知、损坏、仅含 seed identity 或冷 child 继续被拒绝，且不会恢复。skill 目录优先使用已有 live Agent 的有效工作目录与限定范围内的注册表。冷态列表使用投影中的当前目录，依次回退到记录的起始目录与配置的默认目录。它保留 preset 常驻 scope，不会激活 Agent。经过鉴权的文件交付路由通过 `workspaceDesktop()` 获取提供服务的 Host 名称和文件管理器行为。`openWorkspacePath({ path, action: "reveal" })` 将文件管理器导航委托给原生适配器；省略 `action` 时按文件类型关联打开，包括 HTML 和 SVG。两种操作都要求当前文件系统将请求的 Host 路径映射到同一个规范进程路径；无法映射的远端路径会在执行原生命令之前被拒绝。 `session.projections` 正常读取准确基线，包括当前格式的冷日志，返回 `kind: sequenced`。只有需要迁移时才返回不带 `asOfSeq` 的 `kind: migration-required` 提示，缺少的键保持缺席。Session 不存在时返回 null。Fork 调用者可设置 `allowMigration: false`，在源历史需要迁移时收到 `session/migration-required`；省略则保持自动迁移。Fork 调用方也可以设置 `origin: 'side'`，把子 Session header 记录为侧边对话；Client 占位行带有相同的 origin。Client 通过 `projectionsBySession` 暴露共享值和显式读取状态，由领域选择自身的 key。Session 列表摘要携带 `agentAvailable`，通过已有摘要与状态事件更新，与持久化 projection 相互独立。有序读取与实时 projection 帧使用相同的序号排序规则；缓存读取只补充提示，不替换有序值。

每个 Remote 端点都受访问控制：principal 不是 owner 的 Peer 只有在本次调用访问的每个资源上，该 principal kind 在 [`dsh-api-remote-access`](../remote-access/README.zh.md) 中的 policy 都有某个 binding 授予列出该 action 的 role 时，才能调用该端点（[Peer 身份属性 Agent Note](../../../.agents/notes/implemented/architecture/2026-10-12-peer-principal-and-remote-access.zh.md)）。控制器注入 `remoteAccess`，并经 `typert.resources` 为 `session` 资源种类登记默认 resolver。它读取具名 `sessionId` 参数，否则读取第一个对象参数的 `sessionId` 或 `address`；无关字符串参数不指明 Session。对象同时包含 `sessionId` 和 `address` 时无效，即使两者指向同一 Session。`session/events`、已弃用的 `session/page`、`session/expandSteps`、`session/observeEvent` 与 `session/follow` 使用该 resolver：对普通 Session 地址读 `address.sessionId`，对 subagent 地址读 `address.childSessionId`；父会话的访问权是否覆盖其子会话由 policy 决定。`session/projections`、`session/observeProjections`、`session/state`、`session/observeState` 与 `session/wait` 从 `request.sessionId` 读取会话资源，因此每次调用与订阅都只点名它可读的会话。`session/list`、`session/search` 与 `session/control` 不读取资源，其调用访问 `global` 资源，需要 `global` role；对非 owner 调用方，`session/list` 只返回其 Session 被 `ctx.remoteAccess.allows()` 按同一 action 允许的行，`session/search` 只返回这类 Session 的命中，`session/control` 也只返回这类 Session 的 baseline 投影、保留的 Session 身份以及 `projection` 帧，因此该 action 也要列在 `session` role 中；owner 的结果不过滤。`session/prompt` 在其 Remote 方法内构造持久的 `user-rpc` 消息 source，且只为非 owner 调用方记录经 `principalOf(this.ctx.invocation)` 读取的 `principal`；不带 `principal` 的 source 属于 owner。

`events` 从一个持久切点读取一页时间正序的记录，返回记录、`hasMore` 和包含末项的 `cursor`；省略 `throughSeq` 时选取观察到的日志末尾，兼容的 `page` 方法提供同样的读取，但入口已弃用。`events`、`expandSteps`、`observeEvent` 和 `follow` 接收 Address，投影和状态操作接收 Session ID。分页读取、步骤展开与 Follow 开场会校验传入的 Address。纯 `observeEvent` 和 `observeProjections` 订阅既不获取 Observation，也不确认实体存在：其 `ready` 帧不携带快照游标。

列表行在状态可用时携带 `formatStatus`，Client 无需请求其投影即可识别需要迁移的 Session。

`latestTurn` 投影从 `turn/start` 起为 `open`，直到对应的 `turn/end`，之后为该结束原因的种类，`aborted` 时另带取消原因；首个 turn 之前为 null。冷列表行把缓存中的 `open` turn 报告为 `interrupted`，即冷读取与下次恢复会追加的收尾，因此 Client 无需加载日志即可找出最后一个 turn 被中断的 Session。

Host 仅在配置的工作时间片耗尽时，于完整条目之间让出事件循环；剩余工作较少时直接返回，不强制让出。每行及每次让出之后检查请求取消，取消时拒绝返回部分结果。每行同步计算；列表不承诺跨 Session 的统一快照。已经进入冷态队列的 Session 若在让出期间接入，仍返回缓存行：Client 对进行中请求的变更重放会纠正其可用性，带序号的投影会覆盖缓存提示。已接入 Session 的摘要通过[`sessionQuery.getListMetadata`](../../session-query/session-query/README.zh.md#session-list-metadata)读取是否为空和最后一次提示词的最近活动时间，其投影提示携带通过 `snapshot` 计算的每个摘要 key。已接入 Session 的首次摘要在其完整内存日志上计算这些投影，之后的摘要增量推进；这次计算在单行的同步工作内进行，`listWorkSliceMs` 无法切分它。

`sessions.setStepDetail` 修改阅读偏好，但不丢弃已加载事件。消费者的 `requireFullHistory()` 要求在该 Session 对象的生命周期内优先，通过精确区间读取恢复已加载窗口。恢复保留活动 assistant 的流式内容与已有分页，拒绝过期窗口响应，并通过 `loadingStepDetail`、`stepDetailError` 报告状态；调用方可以重试失败的读取。这一策略由[完整历史读取决策](../../../.agents/notes/implemented/bug-fix/2026-09-10-consumer-required-full-history.zh.md)拥有。

Client 列表行和驻留 Session 使用当前 `sessionListMetadata` 投影纠正过期的空白会话提示；最近活动时间取摘要时间戳与投影中最后一次用户提示词时间的较晚值。当 SessionManager 在列表行到达前创建实例时，会使用已保留的该 Session 元数据对账空白状态。因此，即使旧列表响应仍将已有对话标为空白，新会话操作也不会复用已经打开过的对话。

`session.create` 返回一个用于新对话的 Session，响应指明实际使用的 Session。请求指明的 `sessionId` 在满足以下条件时被复用：仍为空白（尚未开始任何轮次）、属于请求的目录、是请求的工作区中未归档的成员，且未被其他写者占用；活动 Session 原地复用，持久化 Session 被恢复并持续持有其写锁。被复用的 Session 运行请求的 `agentPreset`，请求未指明时运行配置的默认 preset：不解析它记录的 preset，变更在 Agent 发布前记录为 `agent-preset/selected`。指明的 Session 若已开始、不满足工作区归属，或被其他写者占用，则保持不变，改为新建 Session。没有对应已存储 Session 的 `sessionId` 成为新 Session 的标识。指明其他目录中的 Session 返回 `session/conflict`，指明由 subagent 路由拥有的 Session 返回 `session/agent-busy`；这两项检查先于 preset 解析。记录目录的符号链接写法指向同一目录。指明同一标识的创建请求按到达顺序执行，preset 解析也包含在内，每个响应报告其自身请求完成时该 Session 运行的 preset。`session.list` 根据缓存元数据列出持久化空白会话，不打开冷日志正文。

Client 列表刷新保留未变化的行对象，并在顺序和值均相同时复用条目数组。每行的 `retainedBy` 包含正数的本地引用来源计数，Host 元数据刷新不能覆盖它们。缓存成员检查使用每次刷新构建的 ID 集合，因此对账成本随当前列表和保留缓存的规模线性增长。 Host 摘要更新会替换运行状态与 Agent 可用性；本地 create/fork 响应只补充已有行缺失的元数据。普通 Session 被移除后，仅在目录仍有子项时保留其投影 store。

后台 job 的名册行与观测流属于 [`dsh-api-job-controller`](../job-controller/README.zh.md)；控制流只承载投影。

投影读取独立于其值保留加载与失败状态。重连会放弃上一连接的读取，刷新列表与父级投影，并保留新 control baseline 所保留的值；实时成员更新通过 control stream 到达。每个 Session 的 Client store 保留一个版本，即它持有全部值的带 link 的 cut（`asOfSeq` 与 Session log chain link）：携带 link 的 control block、follow opening 或 `session/projections` 应答会设置它，不带 link 的则清除它；携带 link 的变更 frame 把已有版本向前移动，但从不创建版本；新的 Host generation 保留它。Client 在每次 control opening 和它打开的每个 follow 上报告该版本。splice 条目只作用于由 Host sequenced、长度与所述一致且 seq 不低于该条目的 `base` 的数组，seq 不高于该行的条目被忽略；block 的 `retained` 键保留其值并升至该 block 的 cut。当 splice 无法应用，或 block 保留了 store 没有 sequenced 值的键时，store 丢弃其版本，manager 放弃该 Session 正在进行的投影读取并重新读取 `session/projections`；该应答不声明任何已持有的值，因此它完整地为 store 播种，不会再次报告 store 不完整。若这次读取失败，加载状态报告该失败，store 保持没有版本，因此下一次 control baseline 和 follow opening 携带完整的值。父 Agent 可用性来自 Host 摘要，在收到对应摘要或成功的列表 baseline 前保持未知。地址查找直接解析投影中的子项，不会选择它们或创建 scope。

已受理的提示词与已观察到的运行，会使客户端展示转换跨列表刷新、重连及 Session 对象替换保留。Manager 按 Session id 保留这些观察；它们不证明持久历史已经产生。草稿、投影存储和侧边栏展示规则保留原有行为。[blank 回退修复决策](../../../.agents/notes/implemented/bug-fix/2026-09-15-client-session-blank-reconciliation.zh.md) 定义保留期限及迟到响应处理。

主机不可达期间，以及主机再次应答会话列表之前，`ctx.sessions.runningKnown` 为 false。由 Gateway 离线记录应答的 generation 会清除列表行与 Session 快照中的所有 `running` 值，已记录的列表也不会设置它：记录表明的是记录当时在运行什么。主机报告的运行状态变化会立即生效。这些值等待列表期间，失败的列表请求每 5 秒重试一次。

Client 适配器提供 `SessionEventStream`，即绑定到一个普通 Session 或 direct subagent address 的 Gateway `RemoteJournalStream`。它在读取首个 page 前打开 follow，只发布连续的 `replace`、`prepend`、`append`、`splice` 与 `settle-assistant` 变更，并通过 tail page 修复重连或 seq 缺口。向后分页有两个动词：`loadOlder()` 拉一页按轮次开头对齐的历史，而 `loadThrough(seq)`——轮次跳转加载器——按轮次开头对齐页面循环拉取直到窗口覆盖目标 seq，重复调用会下调共享目标，遇到无进展的页即停止，忙碌状态复用同一个 `loadingOlder` 快照位。Web 适配器显式选择接收无 cursor 的 Assistant frame：每个 opening 携带活跃 attempt 的 `startedAfterSeq`、`nextIndex` 与紧凑 stream，每个 stream member 都成为排在持久 cursor 之间的 Client-only `assistant/live-chunk` 条目。Host 会随该 baseline 捕获 follower 本地到达序号，并抑制该 cut 及之前的 buffered frame；replacement Agent 可以从 revision 一重新开始。活跃 opening 之后到达的持久 `assistant/message` 或 `assistant/attempt` 只有在其 seq 晚于 `startedAfterSeq` 且轮次与步骤匹配时才会保持暂存；匹配的 end type、seq 与 index 会发布持久条目。成功消息的瞬态 row 保留到所属 `step/end`，让待派发工具的身份持续可用；失败或中断的 settlement 立即移除对应 row，同一步骤中更早的 retry 仍然保留。已知 attempt 的 revision、密集 index 或 settlement 缺口会重新打开 follow；若 controller 错过 start，则忽略 unknown-attempt frame，并正常发布其持久 settlement。Abandoned end 会发布不含持久条目的 settlement delta，使瞬态 row 立即退出。持久缺口修复 page 不携带 Assistant baseline，因此 held notification 会重新打开 follow 一次，以取得配对的 page 与 baseline。完整详情的历史 record 只覆盖自身的事件 seq；折叠分页 record 的 `covers` 还涵盖其旁边被省略的事件。业务、persistence 或无法恢复的连续性错误会终止 stream，只有物理载体断开才触发自动恢复。`SessionControlStream` 是 Gateway `RemoteSnapshotStream`；每次 opening 都设置 `delta`，并以 `known` 条目（`asOfSeq` 与该 Session 的 Session log chain link，取自每个 store 的版本，无论何种来源为之播种）声明 Client 已持有的 Session。Host 的 baseline 会为自检查点以来新增或变化的每个活 Session 提供完整 block，并带上该 Session log chain 的 `link`；未变化者在 `retained` 中按身份列出，Host 已不再活跃的 Session 则被省略。baseline 之后才变为活跃的 Session（例如被 follow 激活的 Session）随后以其 cut 处列出全部键的一个 projection frame 的形式到达，因此该 stream 陈述每个活 Session 的全部值，包括之后没有事件会改变的键。发布 Host generation 时会放弃未完成的投影读取、刷新列表与父级查询，并把每个 Session 的值标记为等待新一代确认而不清除它们；Gateway 在新 socket 上自行重新打开 control stream，因此每代只打开一次。新 baseline 中的 block 替换该 Session 的值，`retained` 中的身份则在其 cut 处确认这些值。baseline 未提及的 Session 保留其值，因为重启后的 Host 在有东西激活该 Session 之前什么都不持有：新一代对它的第一条陈述会替换这些值，无论是实时 frame、follow opening、`session/projections` 读取还是 list block；从持久化检查点看出来的 `cached` list block 会替换上一代为其所含键 sequenced 的值。列表摘要不包含的键（`summary: false`，例如 `sessionStats`、`turnOutline` 与 `todos`）只会经由实时 frame、follow opening 或投影读取改变。同一 generation 内，延迟到达的 control baseline 不能覆盖或清除较新的 sequenced 值，无论它们来自活 Session 的 list block、history page 还是 frame；冷 Session 从 projection cache 看出来的 cached list block 则不论水位都让位于建连 Session 的 baseline。持久 `inbox` 投影通过与其他投影相同的冷读取和重连路径传输两份待处理列表；当 follow 开场把 `inbox` 列为 retained 时，Session 依据其 store 所持的值（按该行的 seq）核对提交回显。Client Agent 上下文提供独立 [`fileUpload`](../../client/file-upload/README.zh.md) 服务使用的身份；Session 对象提供生命周期、prompt、queue 与历史操作，不提供文件传输。

重连的 follow 以 `resume` 提交它持有的窗口：`afterSeq`，即其最新 record 代表的最后 seq，以及 `link`，即 Host 随该 record 发送的会话日志链链接值。当 Host 为日志保留链时，`follow`、`page` 与 `events` 的每条 record 以及每个 live 事件帧都携带 `link`，即其事件的[会话日志链链接值](../../session/session-persistence/README.zh.md#the-session-log-chain)；代表被省略事件的 record 携带最后一个事件的链接值。若 Host 在 `afterSeq` 处的链接值等于 `link`，且其后最多有 `followResumeEvents` 个事件，它以 `resumed` 开场应答，只携带 `afterSeq` 之后的完整详情事件，以及当前 header、projection baseline 与 Assistant baseline。若快照开场正好结束在所提交的 seq、且携带所提交的链接值，它同样会续接所持窗口。否则 Host 发送完整 `snapshot`，即使其 cursor 落后于所持窗口也会替换窗口，因此窗口永远不会接续存储字节不同的日志，例如崩溃丢失了所持事件或发生格式迁移之后。跨过晋升（promotion）仍保持打开的 follow 会在其第一个 live 事件处核对一次：live 日志在开场 cursor 处的链接值是否仍与开场时相同；若不同就结束该 generation，让 Client 重连并获得快照。续接的重连保留更早的页面、step digest 与已展开的轮次；它从新的 baseline 重建 live Assistant 行，并补入期间已结束的 attempt 所暂存的持久 settlement。每次首次开场都使用快照，最新 record 没有 `link` 的重连同样使用快照（[决策](../../../.agents/notes/implemented/architecture/2026-11-03-resumable-session-follow.zh.md)）。

在 follow 请求上设置 `lines: true` 后，`resumed` 开场的每条 record 与每个 live 事件帧都以 `{ type: 'line', seq, line, link }` 条目发送：`line` 是该事件的存储 JSONL 行（不含换行符），`link` 是这些字节的[会话日志链链接值](../../session/session-persistence/README.zh.md#the-session-log-chain)；`turn/end` 的行条目与解码 record 携带相同的整轮核算。若 Host 无法针对链核对某事件的存储行，或日志没有链，该 record 保持为解码的事件 record；快照开场始终携带解码 record。行条目解码后正是 Host 在未设置该标记时发送的解码事件，因此 Client journal 对它应用既有的范围展开与验证；浏览器本地副本设置该标记，把已核对的行追加进自己的存储副本。

Host 以 `(asOfSeq, link)` 标识一个 Session 的投影值版本：即链在 `asOfSeq` 处的链接值为 `link` 的日志在该 seq 处的值。当 Host 为日志保留链时，control baseline、follow 开场与 `session/projections` 应答中的每个 projections block 都携带其 cut 处的链接值。请求方通过 follow 请求的 `projections` 或 control 请求的 `known` 条目声明它持有的版本；只有 Host 自己的链在该 seq 处有相同链接值、且该 seq 不超过 block 的 cut 时，Host 才使用它。在同一 cut 处每个 key 都被保留：follow 开场发送 `values: {}`，并把每个 key 列入 `retained`；control baseline 把该 Session 列入自己的 `retained`，不发送 block。低于 cut 时，follow 开场以及以 `delta` 打开的 control baseline 只保留本 Host 进程在 live Session 中观察到其最后一次变更不晚于所持 seq 的 key，其余的值全部发送；本进程未观察到变更的 key（包括非 live Session 的每个 key）整体发送。Host 按 live Session 与 key 保存这份记录，只由投影变更通知写入，并在 Session 离开 Host 时丢弃其条目。在以 `delta` 打开的 control 流上，数组值的变更若保留了 Host 上次观察到的值的至少一个前导元素，就以该事件变更帧中的一个 splice 条目到达，其中给出 `base`（上一次变更的 seq）、之前的 `length`、第一个不同的下标 `start` 以及替换用的 `items`；其他变更，以及未带 `delta` 的流上的每次变更，都以整值条目到达。Host 为同一个 Session 事件发送的帧中只有最后一帧携带 `link`，它在该帧离开流的队列时读取，且仅当产生该帧的 Session 仍为 live 时才携带，因此带链接值的帧表示 Client 持有截至其 seq 的全部变更。非 owner 的 control 流在扣下某个 Session 的 block、身份或帧之后，不再为该 Session 发送帧的链接值。

Session 对象还承载本地提交回显：`session.beginSubmission` 在调用方序列化与发送提示词之前登记一条回显，Host 接收该提示词后，Session 才把它公开在 `SessionSnapshot.pendingSubmissions` 中；`prompt` 的回执和带有该请求 id 的 `inbox` 行都能表明已接收，以先到者为准。因此会话 UI 从接收起显示消息，直到它的持久条目渲染出来，Chat 和 QueueDock 也从对应的 Inbox 行到达起就把它排除。新会话从空白进入 engaging 也发生在这次接收时。回显按顺序存放图片预览与持久文件引用。Session 根据当前运行状态与请求的投递模式推导其 `transcript`、`queued` 或 `steering` 位置，并保留该位置直到展示接管。提示词的 `requestId` 是关联标识：Host 把它回显为 durable user source 的 `rpcId`，`inbox` 投影中的待处理消息也保留同一 source。排队回显在队列接受后延迟一个动画帧退休；Chat 回显遵循下述入档规则。尚未入档的回显在带标识的提示词失败或被放弃时立即退休。销毁时保留已观察到的入档结果，其余未结算提交按 failed 退休。接收时触发一次 `onAccept`，与公开回显处于同一次更新，让发送方与回显同时结算输入框。每次退休恰好触发一次 `onRetire`；observed 退休还会携带有序的持久附件引用，让发送方释放或移交已发送的附件。回显只存在于 Client 内存；刷新与重连只从持久事件重建会话。


正常在线时，transcript 与 steering 回显在 Inbox 接受与领取期间留在 Chat，直到持久消息到达。本地 Chat 消息入档后，其身份保留到 Inbox 水位覆盖 next-turn 或 next-step 领取序号：Chat 已显示真实 Node，而 Chat 与 QueueDock 排除匹配的旧 Inbox 行。其他排队消息照常显示。新的 follow 基线会将已有接收回执的回显按 observed 撤去，使用已接受的附件引用完成结算；尚未确认接收的提交继续保留。待处理或已入档的消息随后由 Host 数据呈现。在领取与入档之间重连时，气泡可能短暂消失；撤去回显只确认接收，不代表执行或失败。

面向用户调用的 `skills/list` 元数据包含胜出提供方可选的指令文件 `path`。输入框可据此预览文件，无需加载每个 skill 的正文或激活冷态 Agent。

Fork 将 `atSeq` 选定的含边界事件前缀（包括开放轮次内的截点）复制到独立 Session；只有 `side` 子会话把源会话记录为 `parentSession`，其客户端占位项带有对应的 `parentSessionId`。列表缩进仅适用于 subagent 来源的行，side 子会话和保留父 ID 的历史普通 fork 都不缩进。工作区绑定及可选标题递增使用本次操作选定的源会话；递增时会跳过其他由 Host 列出的标题已使用的编号。子会话在合成的 fork 结果和结束事件之前记录继承标记。省略 `atSeq` 时选择最近已结束轮次及其独立尾部，在下一轮次或排队输入之前停止；不存在的事件会被拒绝。聊天操作选择已结束轮次。

恢复会话时若已有写句柄占用，返回 `session/writer-held`，并携带会话 id；其他恢复失败仍返回 `gateway/internal`。

`loadThrough(seq)` 在共享目标被覆盖或加载结束前私下保留较早页面，随后把成功取得的页面按顺序作为一次前插发布。历史加载期间实时事件仍然可见。后续页面失败时保留已成功取得的部分；历史窗口被替换时丢弃被替换窗口的暂存页面。普通 `loadOlder()` 准备并消费 Host 选取的一页；传入 `{ deferConsumption: true }` 时保留这一页，直到 `consumeOlder()` 同步发布。暂存页阻止重复普通请求，但不阻止实时事件。`historyLoadStatus` 区分 `idle`、`loading`、`pendingConsumption` 和 `error`；`loadingOlder` 从 `loading` 派生，包含 Turn 跳转。失败和无进展页面允许明确重试，不伪装成历史耗尽。`historyWasPartial` 在客户端 Session 生命周期内记住可见窗口曾不完整，重连保留，但不持久化呈现状态。

Client 的首次 `follow`、Host 以快照应答的重连首屏与 `loadOlder()` 至少请求 50 条以 append 方式追加的 `user/message` 和 `assistant/message` 事件，并向前跨过至少两个 `turn/start`，其中包含已加载窗口开头尚未补齐的轮次。Host 在首次同时满足两个下限的轮次开头停止；若先达到 500 条计数消息或历史已耗尽，则立即返回。Steering 不增加轮次分界。区间内的其他事件随页返回，但不计入消息预算。分页和 follow 请求可选的 `turnWindow` 在 `maxMessages` 上限内指定这两个下限。折叠步骤细节下，Client 在同一上限内把消息数下限提高到 300，因为折叠页每条消息携带的字节更少。`loadThrough()` 复用相同规则，仅将每页消息数下限设为 200；500 条上限不限制整次跳转。不带 `turnWindow` 的请求保留按消息对齐的分页方式。

队列编辑仅允许用非空文本替换待处理内容。

`session.attachment` 接收 `{ sessionId, attachment: ImageAttachmentRef }`，并把完整引用交给 `AttachmentStore.readImage()`，不读取或遍历 Session 历史。Client 通过 `session.readAttachment(ref)` 传入消息中的引用。连接身份认证和 Gateway 权限检查仍然适用；`sessionId` 为该接口的权限检查指定 Session 资源。授权通过后，处理函数不检查该 Session 是否存在，也不会仅因其不存在而返回 `session/not-found`。获准调用的身份可以读取同一存储中的任意图片，包括仅被其他 Session 引用或未被任何 Session 引用的图片。响应在把 ID、媒体类型、字节数、宽度和高度与存储字节校验后，保留传入的引用。可选的 `name` 和 `originalDimensions` 作为调用方提交的显示信息原样返回，不根据文件校验。对象缺失或无效时返回明确的附件失败。Client 的历史图片缓存按 Session 和附件 ID 保留一份结果与浏览器 URL。

本控制器通过 `ctx.plugin` 组合 `ArchivedSessionGate`：在 Agent 注册表、Session store 与 Workspace 注册表就绪后加载，随控制器一起释放。它的 `agent/pre-step` 监听器会拒绝为已归档会话或其子代理子孙——沿可用的 Session header 读取，从不包括 fork——提出的步骤，因此迟到的唤醒投递会让该回合以 `blocked` 收口而不发出模型请求；取消归档即为整条血缘解除门禁。Subagent runtime 另行检查保留的创建祖先，覆盖中间创建者已离线的托管后代。已归档会话仍在跑的工作由各自的 owner 通过 Workspace 注册表的归档准入（[接缝](../../workspace/workspace/README.zh.md)）报告与停止：运行中的回合由 [Agent 注册表](../../core/agent/README.zh.md)负责，所属任务由[任务注册表接缝](../../jobs/jobs/README.zh.md)负责，子代理子孙由 [Subagent](../../subagent/subagent/README.zh.md) runtime 负责，提醒由 [Schedule](../../schedule/schedule/README.zh.md) 插件负责；本控制器自己不报告任何内容。

<a id="client-references"></a>
## Client 引用

`sessions.retain(target, { source, connection?, facets?, signal? })` 立即获取一个精确 Client generation 的引用，并启动其共享的首次历史打开。目标是已知 Session id 或持久的直接父子 subagent 地址；Host 在打开历史时校验显式地址。返回引用支持幂等的 `release()` 和 `Symbol.dispose`；其 `ready` Promise 跟随共享的 `Session.open()` 结果，并在该次尝试结算时解析为确切 binding，包括 Remote failure 以 `openState: 'error'` 表示的情况。仅当 `Session.open()` 拒绝、等待方取消或引用提前释放时，`ready` 才拒绝。取消一个等待方不会取消其他 owner 的打开。`sessions.using(target, options, operation)` 等待该次结算，持有引用直到回调结束，并传播被拒绝的就绪与回调失败。

引用保活本地会话数据、作用域 Context 和历史流，不保活 Host Agent。普通 Session 不因保留引用而添加目录行。已保留且具有明确直接父子地址的 subagent 即使尚未收到父目录，也会保留兜底行并通知列表读取方；这些行不加入 Host 列表成员集合。Fork 标题设置直接发送 rename 并应用返回的标题投影，不 retain 子会话，也不打开其历史。最后一个引用释放时，generation 先退出可访问映射，再执行清理；后续获取可以为同一 id 创建新 generation。`binding(id)` 和 `scope(id)` 只借用已有 generation。`retainInfo(id)` 独立于目录成员关系观察稳定的只读来源计数，不执行历史 I/O。消费方来源键可通过声明合并扩展；导航和完成确认属于 UI 消费方，不属于本控制器。每个引用都保活 Session 对象及其作用域。`connection` 默认为 `true`，同时保活 Session 自己的事件连接及其维持最新的事件窗口；没有引用保留连接时，Session 断开连接、清空窗口并保留发送回显等本地状态，下一个保留连接的引用按首次打开的流程重新连接。`connection: false` 的引用在 binding 建好时即就绪。`facets` 指明由 owner 声明、基于这些数据的计算，例如 `conversation`。连接仍在而最后一个子要素被释放时，Session 只让按 Turn 对齐的最后一页可见，更早的条目由其事件流留在内存里，读页时先从本地返回、不发请求，用完后再走 Host 分页。owner 通过声明合并扩展 `SessionRetainFacetMap`；只有值为 `true` 的键才被保留，该集合在引用生命周期内固定，`retainInfo(id)` 在 `retainedFacets` 中报告各子要素的正计数，在 `connectionCount` 中报告保留连接的引用数，为零时字段不存在。控制器只计数，不解释子要素含义或其依赖。所有权与清理规则见 [Client 会话引用](../../../.agents/notes/implemented/architecture/2026-09-15-client-session-references.zh.md)。 模式未知的子代理地址允许读取历史，但仍校验直接父级的一致性；访问权单独按子 Session 检查。成功恢复 descriptor 后确定展示模式；失败只影响该子会话。控制请求仅携带目标 id，由 Host 检查是否支持继续执行。Client 快照仅保留子代理地址；是否能接收续接输入由运行时校验。

在注册本地副本历史源时，普通、已打开且最后一个引用释放的 Session 照常销毁这一代的 scope 及其全部 binding 自有 UI 状态，但 Session 对象不再立即销毁，而是放进 warm 池保留展示窗口；经过宽限期（注册来源选项中的 `warmFollowGraceMs`，默认 30 秒）后停止 follow。follow 停止期间，warm 窗口跟随副本。Client 监听已注册的副本（`watch`）；副本每次为一个没有 follow 的 warm Session 存入事件时，该 Session 向副本的 `tail` 请求它将提交给 Host 的 resume 点（最新持有 record 代表的最后 seq 及该 record 的链链接值）之后的全部事件；只有其后的事件不超过注册来源选项中的 `tailEvents`（默认 1000）时副本才作答。返回的事件按 `resumed` 开场 record 的同一方式追加，窗口在下一次 Host 开场到达之前为 `unconfirmed`（此后若有快照替换它，则上报分歧），Session 保持暂停，其 resume 点位于副本头部：不打开 follow，也没有绑定的一代，因此没有任何渲染作用于这个增长中的窗口；下文的设备级预算像对待其他窗口一样统计它。每个 Session 同时只有一次副本读取；副本在读取期间上报新的推进时，若读取结果低于所报头部，则再读一次。副本无法续接该窗口、没有更新的事件或读取被拒绝（记录为 `[session-controller] local tail failed:`）时，窗口不变；最新 record 没有链链接值的窗口从不读副本。被持有的 Session 不会以这种方式追平，因为它的 follow 负责供给该窗口。之后的 `retain` 为这个 warm Session 绑定新的一代，因此窗口和历史保留，`ready` 立即 resolve；被暂停的 follow 随即重新打开，以最新持有 record 为 resume 点提交给 Host（窗口跟随过副本时即副本头部），因此回到一个线程只追加一次 resumed 开场而不是整个快照。返回时不读副本：仍在进行的副本读取被取消，其结果被丢弃，这些事件由 Host 的开场送达。在副本读取期间重建窗口或销毁该 Session 同样会取消它。未注册本地副本时，释放行为与从前一致。

一个设备级预算约束所有在用的 Session 持有的正文文本（注册来源选项中的 `memoryBudgetBytes`，桌面默认 100 MiB，手机默认 25 MiB）。每次窗口变化后的空闲回合统计各 Session 的页字节，超出预算时每次淘汰一个 Session 最旧的一页：先淘汰 warm Session 最旧的页（最后一页淘汰会经 manager 销毁它），再到被引用 Session 中整体位于其最近上报视口之前的最旧页，每组按该页上次查看时间排序（从未查看的页算作最旧，相同时取先结束的页）。较新的页绝不先于它前面的页被淘汰；与视口相交或在其之后的页、以及从未上报视口的被引用 Session 的一切都不会被淘汰。读者自己的「加载更早」或回合跳转加入的页保留注册来源选项中的 `readerLoadGraceMs`（默认 30 秒），它与视口之间的页也一并保留，因此向第一条消息的加载不会被撤销；在保护结束、预算再次运行之前，总量可以超出预算，超出部分至多是这些页。只有在没有更早历史加载、步骤展开或完整历史重载进行时，淘汰才把窗口头部向前裁剪（`hasMore` 变为 true，被移除回合的 digest 一并丢弃），下一次加载会从本地副本或 Host 重新读取被裁剪的页。每轮实际淘汰会输出一行 `[local-copy] memory <held>/<budget> bytes after evicting <n> pages` 调试日志。

`@deepseek-ai/dsh-api-session-controller/client/directories` 导出无运行时导入的目录读取函数，客户端插件内联它们而不是导入本插件的 bundle：`selectSessionDirectory(state, sessionId)` 从列表快照选出 Session 的目录（投影的 `workingDirectory`，否则为该行的 header 目录），供 `useSessions` 选择器使用；`sessionDirectory(sessions, sessionId)` 在手势发生时先读已连接 Session 的投影面、再读列表快照。文件视图、地址基准、在应用中打开操作和相对路径都使用这个目录。

<a id="session-media-references"></a>
## 会话媒体引用

当 `connection`、`fs` 与 `attachments` 均被组合时，`SessionMediaReferences` 在鉴权 `connection.fetch` 通道上挂载 `GET|HEAD /api/file?path=<绝对路径>`。它通过 `ctx.fs` 读取普通文件，包括已注册工作区之外的临时路径与远程提供方中的文件。目录包含关系与 MIME 类别均不限制访问；`mime-types` 提供响应类型，未知扩展名使用 `application/octet-stream`。GET 复用 `readBytes` 执行读取前及读取中的字节限制；HEAD 只读取元数据。所有文件均使用 `ctx.attachments.imageLimits.maxImageBytes`（通常为 50 MiB）；超过此上限返回 413。`v` 参数与文件当前 `ctx.fs` 版本不同（包括没有该参数）的请求，会收到 `private, no-store` 的 302，跳转到只含 `path` 与当前 `v` 的同一路由；版本化响应为 `private, max-age=31536000, immutable`，因此浏览器在文件变化前复用缓存内容，私有文件内容可能进入浏览器磁盘缓存。响应包含完整文件，忽略 Range，并携带 `nosniff` 与沙箱 CSP，使直接打开的 HTML/SVG 无法以 API 源身份执行脚本。客户端重写位于 `ui-chat`（`AssistantMarkdown`）；音视频文件响应已可用，Markdown 音视频播放器节点仍是独立工作。

`SessionLinesRoute` 在 `connection` 与 `sessionQuery` 均被组合时，把 `GET /api/session/lines?sessionId=<id>` 挂载到与 `/api/file` 相同的鉴权 `connection.fetch` 通道上，适用相同的访问规则，且没有配置面：其字节与检查点上限都是协议值。响应体是一行 `SessionLinesHead` JSON，说明 `start`、`through`、`cursor`、`through` 处的链 `link`，以及从首字节开始时的存储 `header` 与 `headerLink`，其后是每条所请求的存储行，各自以 `\n` 结束。`have` 携带至多 32 个 `seq:link` 检查点，seq 从高到低；`start` 是链接值与该处链条链接值一致的最好检查点之后一位，因此到该 seq 为止一致的副本从下一个字节续传，而无一致检查点时从 header 开始服务整个日志。`maxBytes`（4,096–8,388,608，默认 1,048,576）限制本次响应的行字节加换行符总量，但只要有到期行就至少服务一条，因此超限的单行会单独占据一次响应。链条无法核对的第一条到期行以 `409 {"code":"session/line-unverifiable","seq":<seq>}` 应答，而不是发送未核对的字节；没有链、保留 header 行或存储行读取能力的日志以 `409 {"code":"session/lines-unavailable"}` 应答。请求观察 Session 但不激活 Agent，也不计算投影；Session 不存在或没有工作目录时返回 404，subagent Session（副本不存储）返回 400；响应为 `text/plain; charset=utf-8`、`private, no-store` 与 `nosniff`。

GUI 模型选择要求确切提供方／模型对出现在可用目录中；不可用的选择以 `session/model-unavailable` 拒绝。提示词准入保留已保存的路由，不按目录可用性阻断发送，由请求执行报告凭据缺失或模型不可用。`initializeDefaultModel()` 在账号登录后、其他提供方均未配置 API key 时，将第一个可用账号模型保存为默认模型，已保存的默认模型若是账号目录仍列出的模型，则连同其推理强度一并保留；凭据检查使用已配置的引用，不依赖模型是否可用。提供方没有可用模型时，初始化以 `session/provider-models-unavailable` 拒绝。可用性变化不会替换模型或改写会话选择。

`selectModel` 成功返回表示会话模型选择已记录，不等待默认 profile 设置保存。循环注册该投影；变更从下一个步骤开始生效，已准备的步骤保留捕获的选择。默认设置在后台按提交顺序保存；保存失败会记录警告，并保留会话选择。尚未记录选择或请求的会话通过 `AgentOptions` 的动态访问器读取最近一次成功保存的默认值。显式选择即使与默认值相同也会记录。省略推理强度会清除显式强度，让每次请求使用适配器默认值。

-----

<a id="configuration"></a>
## 配置

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `nativeOpen` | 平台探测 | 是否能把 Session 工作区路径交给原生桌面打开器 |
| `listWorkSliceMs` | `16` | 列表工作时间片，单位为毫秒，取正整数；在完整条目之间检查 |
| `followResumeEvents` | `1000` | 续接的 `follow` 开场最多携带的事件数；落后更多的续接点以快照开场，`0` 表示禁用续接 |
| `headAnnounceMs` | `250` | 从普通 Session 的第一个尚未通告的事件，到携带其最新 seq 的 `api-session/head` 通告之间的时间，单位为毫秒，取正整数；其间追加的事件共用这次通告，subagent Session 从不通告 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-api-session-controller)是所有受支持字段及其 JSDoc 的完整来源。

-----

Blockquote 作为普通 prompt 文本传递，不携带 quote 元数据。本地提交回显与持久消息使用同一文本渲染规则；队列编辑替换 content，同时保留 prompt 关联信息。

空的 `prompt.content` 数组仅在普通 Session 空闲、最新失败符合继续条件且使用 queue 模式时请求新轮次。待消费的用户输入阻止准入，非唤醒的注入上下文保留。`conversationContinuation` 提供共用的六码手动策略，独立于提供方重试配置。输入遵循普通 inbox 和 Loop 准入，记录带 `source.kind: 'retry'` 的空 `user/message`；输入身份与调用方元数据用于去重和恢复。仅含空白的文本块仍无效。

<a id="model-experience"></a>
## 模型体验

无；任何模型可见效果都由被调用的 Agent 命令负责。

#### KV Cache 影响

无直接影响；模型请求仍由 Agent 和 LLM（大语言模型）包拥有。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 单个摘要、查询提供方自身的枚举、最终排序和响应序列化都可能超出列表时间片目标；它不是 Host 延迟的硬上限。
- 图片字节上限不校验解码后的尺寸或像素数。
- follow 恢复失败会对调用方可见，而不会无限重试。
- resumed 重连在暂存了落库结算、持有瞬态 Assistant 行或开启帧携带活跃 attempt 时仍会整体替换持有的窗口；其余情况只追加新增事件。没有本地副本时重新打开 Session 仍会收到快照。
- 请求方未声明投影版本、或其版本 Host 无法使用时，开场仍携带完整的 projection baseline；其中的 `turnOutline` 每轮约增加 200 字节。自其 Session 变为 live 以来 Host 尚未观察到变更的 key，在 cut 超过请求方版本的每个 block 中都整体发送。
- 离线回放不再记录 `session/follow`：Host 不可达期间，新打开的 Session 从浏览器本地副本渲染窗口，其携带恢复点的 follow 保持打开但不推送条目，直到 Host 恢复；没有副本窗口的线程在此之前以载体故障打开失败。
- 浏览器原始字节上传使用一次不带断点续传偏移的流式 HTTP 请求；重试会从第零字节重新传输整个文件。
- Fork 标题递增会在 Host 规范化候选标题之前，先将其与客户端列表比较：同一来源的并发 Fork，或被 Host 按字节上限截断的标题，仍可能产生重复标题。
- 文件引用补全使用共享 Agent lookup，因此可能恢复冷 Session；`skills/list` 目录是不激活 Agent 的 skill 元数据读取路径。
- 受理/运行的展示记忆只存在于客户端内存，页面重载后即丢失。
- 该记忆不在 tab 之间共享：同一会话可能在一个 tab 中已转正，在另一个 tab 中仍显示为 `New Session`。
- 冷列表行只有在注册了 `latestTurn` 的 Host 为该会话写过检查点后才报告该值；此后未再活动的较旧会话不报告它。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
