# Agent Note: view 自有的输入框模式

Status: implemented

[English](2026-12-02-composer-modes.md) | 中文

## Problem

`ui-conversation` 之外的视图可能需要复用常驻编辑器的按键处理、布局、持久化和失败报告，但发送操作不应成为 Session prompt。通过普通 takeover chain 替换输入框，会迫使该视图重新实现这些行为，或承担一份需要与它们持续保持一致的第二实现。外部插件还会独立于本包重新加载，因此选中的输入在 dispose 和重新注册后不能继续保留旧实例。

## Decision

`ctx.conversation.composerModes` 接受 `{ id, view, priority, placeholder, send, reuseInput }`。默认情况下，主 Conversation 选中注册的视图时，本包拥有的 chain entry 渲染 `ModeComposer`，以 `plain` 形态复用 `InputBar` 和第二个输入 shell。其草稿按模式与 Session 分开保存在 `dsh.conversation.mode-draft.v1` 下，而聊天草稿、prompt 管线、附件、引用和模型控件仍属于 Chat。`reuseInput: true` 则保留常驻的 `conversation.composer.bar`：它的输入面委托给模式的 shell，因此模式自己的草稿、占位文字和发送函数生效，同时输入栏的工具栏活动（作用于模式草稿）和 Session 级模型、权限和计划控件仍可用，聊天专属的附件、命令和引用表面仍隐藏。模式提供占位文字和发送函数，接收原样输入的文本，并返回普通的提交结果。

已选 View 的数据源仍然是 `ui-conversation` 私有实现：Factory 只向主 occurrence 的 `ComposerChainProps.view` 传值，向嵌入 occurrence 传 `undefined`。不存在公开的 `ctx.conversation.views` service。未选中模式时，`plain` 为 false，普通 Chat 输入框保持不变。

`register()` 返回 disposer。dispose 会移除 chain entry、丢弃该模式缓存的 shell 并解除草稿持久化订阅。重新注册会恢复已保存的草稿并使用新的发送函数。Session binding 的清理也执行相同步骤。registry 的 disposal 测试统计持久化订阅，并要求新的发送函数实际运行。

## Alternatives considered

**由视图维护第二份输入框实现。** 这会重复编辑器、队列、焦点、附件和无障碍行为，逐渐偏离共享组件，并在文档级产生重复动作。

**Chat 与模式共用一个编辑器。** 一个 Session 不能同时有两个具有独立草稿、选区和提交机的可编辑 root。切换内容会丢失用户留在 Chat 的草稿。

**公开已选 View 的发布器。** 外部插件只通过 `composerModes` 选择模式，除了本包 chain 之外没有消费者使用该值。公开它就会在没有当前客户的情况下增加状态和生命周期责任。

**重新注册后保留第一个 shell。** shell 捕获旧发送函数，因此热替换插件会通过旧 Remote handle 发送。因此缓存在 dispose 时失效，而不会绑定到页面生命周期内的第一个发送者。

## Consequences

外部视图可以复用常驻输入框，无需拥有另一套可编辑实现。没有匹配的模式时，Chat 行为保持不变。各模式的草稿在切换视图和重新注册后仍会保留，但其 localStorage 中的生命周期有意独立于 chain entry 的生命周期。Decisions 的 Q&A 视图使用 `reuseInput`，因此它的提问输入框保留 Session 的模型、权限和计划控件。

新 service 刻意保持窄小。公开导出只有类型，没有新增运行时值导出；生成的 slot catalog 将 `ModeComposer` 记录为 occupant。这一改动跨版本保持加法，无需 upgrade guide。
