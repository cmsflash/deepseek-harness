---
description: "面向已安装 Web 应用的会话 Web Push 通知：决策、回答、失败、提问和审批，通过通知按钮作答、进度通知，以及按设备的设置。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-web-push

[English](README.md) | 中文

## 概述

会话提出决策、回答用户的问题、执行失败、向用户提问或需要审批时，宿主会向每个已订阅的浏览器发送一条 Web Push 通知，即使应用关闭或手机锁屏也能收到。正常完成的轮次只通知开启了该项的浏览器。在通知能显示按钮的浏览器上（Android 和桌面版 Chrome），按钮可直接回答提问和审批，运行中的会话保留一条原地更新的静默通知。在 iPhone 或 iPad 的主屏幕应用上，点按即可打开对应会话。在“设置 → 通知”中可开启通知并选择通知类型。

## 目录

- [使用本包](#use-this-package)
- [哪些事件会通知](#which-events-notify)
- [各设备上的通知](#notifications-on-each-device)
- [通过通知作答](#answering-from-a-notification)
- [存储与投递](#storage-and-delivery)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

Web 套件以 `web-push` 行挂载本插件。其宿主端需要 `storageDomain`，并在组合中存在时读取可选的 `decisions`、`sessions`、`sessionTitle`、`sessionStatus`、`workspaceRegistry`、`agents` 和 `jobs` 服务。其客户端在设置中添加“通知”分区，并打开通知所指的会话。桌面窗口没有 Service Worker，不显示该分区。

浏览器只能在安全上下文中订阅：HTTPS 地址（例如 `tailscale serve` 前端）或 `localhost`。iPhone 和 iPad 上的 Safari 只能在主屏幕应用内订阅；在 Safari 标签页中，该分区会提示用户先将应用添加到主屏幕。开启通知时会请求浏览器权限、在宿主上登记订阅并发送一条测试通知。每个浏览器各自保存通知类型：

| 类型 | 开启后默认 | 何时发送 |
|---|---|---|
| 决策 | 开 | 会话提出决策，或某项决策重新轮到用户处理 |
| 回答 | 开 | 会话回答了在其问答或决策视图中提出的问题或追问 |
| 提问 | 开 | 会话通过 `ask_user_question` 提问 |
| 审批 | 开 | 工具调用需要审批 |
| 失败 | 开 | 轮次因错误或达到输出上限而结束 |
| 完成 | 关 | 轮次正常结束 |
| 进度 | 仅限通知能显示按钮的浏览器 | 轮次运行超过 `progressDelayMs` |

只有通知能显示按钮的浏览器才提供进度，因为只有这些浏览器会原地替换通知。只有宿主具备决策存储时才提供“决策”和“回答”。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `scope` | `waiting` | 哪些会话的轮次结束和进度会通知：`waiting` 在顶层会话不再有任何工作进行时通知，`top-level` 通知顶层会话的每次轮次结束，`all` 通知所有会话 |
| `quietMs` | 60000 | 轮次结束后多少毫秒发送与该轮次有关的通知 |
| `interactionDelayMs` | 3000 | 提问或审批出现后多少毫秒发送通知 |
| `progressDelayMs` | 60000 | 轮次运行多少毫秒后发送第一条进度通知 |
| `progressIntervalMs` | 30000 | 对同一运行中轮次检查进度的间隔毫秒数 |
| `alertTtlSeconds` | 86400 | 推送服务为暂时无法送达的设备保留通知的秒数 |
| `subject` | 应用的源 | 发送给推送服务的 VAPID 联系方式，`mailto:` 地址或 `https:` URL |
| `sendTimeoutMs` | 15000 | 单次推送服务请求的最长毫秒数 |

<a id="which-events-notify"></a>
## 哪些事件会通知

决策和回答来自决策存储，即外部插件 [`@dsh-external/dsh-decisions`](https://github.com/cmsflash/dsh-decisions) 的 `decisions` 服务。本插件跟随该存储的 `follow` 流，用 `item` 读取每个有变化的条目，校验所用字段，且不保存其中任何内容。会话提出决策时，或某项决策因其等待的 Report 已完成、或会话重新打开它而重新轮到用户处理时，发送决策通知；用户自己恢复的决策或撤回了回答的决策不发送。会话回答了在问答或决策视图中提出的问题或追问时，发送回答通知。会话在一个轮次中产生的内容会等到该轮次结束再过 `quietMs`，每个会话合并为一条通知发送；同一会话的后续轮次不会推迟它。用户期间已回答的决策、其后已打开过问答视图的回答，以及可见且获得焦点的页面已确认读过的轮次中的内容，都不再发送。

以 `completed` 结束的轮次按“完成”通知；`error` 和 `max-tokens` 按“失败”通知。用户主动停止、宿主关闭和崩溃修复不会通知任何人。该通知会等待 `quietMs`：同一会话在此期间开始新轮次会取消通知，期间可见且获得焦点的页面确认已读该轮次也会撤销通知。子代理和旁路对话从不通知。

顶层会话指未嵌套在侧边栏其他会话之下的会话，或虽嵌套但标记为直接向用户汇报的会话。在 `waiting` 下，顶层会话的轮次结束只有在其挂接的 Report 和子代理都没有运行中的轮次、且它们和该会话都没有运行中的后台任务时才通知；因此 Manager 在 Report 工作期间结束轮次不会通知，直到最后一个 Report 汇报回来。已归档会话的轮次结束从不通知。提问和审批在 `interactionDelayMs` 后从所有会话发出通知；若页面先作答则不发送。

<a id="notifications-on-each-device"></a>
## 各设备上的通知

会话的轮次、进度、提问和审批通知带有标签 `dsh:<sessionId>`，决策和回答通知带有标签 `dsh:<sessionId>:decisions`，因此进度更新不会替换决策通知。决策通知显示编号和标题（例如 `D3. Ship the rollout`）以及建议的选项；回答通知显示编号（例如 `Q2` 或 `D3.1`）和回答的开头；一条通知包含多项时每项占一行。完成通知显示该轮最后回答的纯文本摘录；失败通知显示错误；提问显示问题文本和选项；审批显示工具名和命令。进度显示步骤序号和最新的工具调用，不发出声音，并在轮次结束时被最终通知替换，若之后没有通知则被关闭；若关闭后应用不再有任何通知且没有可见页面，Service Worker 会改为显示一条静默的“The turn ended.”，因为推送后若没有通知，Chrome 会显示其自带的通知。应用页面可见且获得焦点时，Service Worker 不显示进度。在可见页面中打开会话会关闭该浏览器中这个会话的通知。

Apple 推送服务上的订阅接收声明式 Web Push 消息，iOS 无需启动 Service Worker 即可显示，点按时在 `?session=<id>` 处打开。其他推送服务接收本包的 JSON 消息，由应用的 Service Worker（`apps/web/public/sw.js`）显示；点按会聚焦应用已打开的窗口，或在 `?session=<id>` 处新开一个窗口。页面在会话列表列出该会话后将其打开。

<a id="answering-from-a-notification"></a>
## 通过通知作答

只有一个单选项的提问会为每个选项提供一个按钮，数量不超过 `Notification.maxActions`（Chrome 为 2）；审批提供“允许”和“拒绝”。按钮由 Service Worker 携带浏览器的登录 Cookie 向 `webPush/answer` 提交回答。回答经由页面所用的同一作答链交给等待中的会话：本插件排在页面之前作答，并撤回已转发给页面的请求，以先到的回答为准。包含多个问题或多选的提问，以及不接受撤回信号的请求对象，收到的通知不带按钮。若回答无法送达，通知会被替换为一条请用户打开会话的通知。

<a id="storage-and-delivery"></a>
## 存储与投递

`web_push` 存储域保存宿主的 VAPID 密钥对（首次使用时创建，并在该主目录存续期间保留），以及每个已订阅浏览器的一条记录：其端点和密钥、按钮数量、语言、标签、应用作用域和通知类型。每条消息都为其浏览器加密（RFC 8291），推送服务只能看到消息大小和时间。发往同一浏览器的消息按顺序发出；排队中的进度更新会被同一会话的新进度替换。推送服务返回 404 或 410 时删除该浏览器的记录；其他失败保留在记录中并显示在设置里。`webPush` 远程命名空间只向所有者提供 `status`、`register`、`update`、`unregister`、`test` 和 `answer`。

<a id="further-exploration"></a>
## 进一步探索

- [用户审批子系统](../../../docs/subsystems/approval.zh.md) —— 本插件加入的审批作答链。
- [用户交互子系统](../../../docs/subsystems/user-questions.zh.md) —— 提问作答链。
- [会话状态](../ui-session-status/README.zh.md) —— 用于撤销已读会话通知的阅读记录。
- [dsh-decisions](https://github.com/cmsflash/dsh-decisions) —— 其决策和回答会发送通知的外部决策存储。

<a id="model-experience"></a>
## 模型体验

无，本包发送关于会话的通知，不提供任何模型输入。

#### KV Cache 影响

无；本包既不组装也不发送模型请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- iOS 把每条通知单独显示：它忽略标签、按钮、静默替换和关闭，因此 iPhone 收不到进度和按钮，已回答提问的通知会保留到被手动清除。
- 点按决策或回答通知会以会话上次显示的视图打开它；`ui-conversation` 没有选择其决策或问答视图的调用。
- 决策存储的插件重新加载期间产生的决策和回答不会发送通知。
- 计时版 `ask_user_question`（tool-ask-user 的 `mode: timed`）若超过前台等待时间会转为待续；此时其通知被撤回，之后只能在页面中回答。
- 在一台设备上阅读会话不会关闭其他设备上该会话的通知。
- 当在别处回答的提问或审批是应用唯一的通知时，Chrome 可能显示其自带的“此网站已在后台更新”通知。
- 通知按钮仅在手机能访问宿主时可用，例如通过 tailnet。

### 开发备注

<details>
<summary>维护者工作上下文</summary>

无。

</details>
