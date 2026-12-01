# DeepSeek Harness - Zhuoran fork

[English](README.md) | 中文

DeepSeek Harness（`dsh`）是由 [DeepSeek AI](https://deepseek.com) 开发的开源 agent harness（智能体框架）。

它构建于**一切皆插件**的架构之上，由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)。

文档：[https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## 本 fork 新增内容

每项改动都是 `zhuoran` 分支上的一个提交，该分支变基在上游 `master` 之上。把 [INSTALL.md](INSTALL.md) 交给编程 agent，即可安装本 fork，以及限制图片尺寸、朗读回复和渲染 Mermaid 图表的插件。

- **全程计费**：只要提供商公布价格，每次模型调用都会记录其美元费用。经由网关的调用，若模型 ID 指明了原始模型（例如 `anthropic/claude-opus-5`），则按该模型的价格计费。已安装的价目表中没有的模型可以在 profile 中声明其价格（[`cost`](packages/llm/llm-pi-ai/README.zh.md)）。Web UI 按轮次、会话和 subagent 显示费用，侧栏行还可显示每个会话连同其 subagent 的总费用（视图选项 → 显示内容 → 总费用）。
- **折叠步骤**：「工作步骤展示」中的一种模式，把每条回复背后的步骤折叠为一行摘要，显示耗时、模型调用、token 以及变更的行数和文件，回复本身保持可见。该模式下，服务器只在你展开时才发送被折叠的步骤，因此回看长会话所需的分页加载大幅减少。
- **手机布局**：在宽度不超过 640px 的屏幕上，会话列表与每个会话是各自独立的全屏视图；返回按钮、Android 返回操作或从左边缘滑动（iPhone）可离开会话或全屏面板。
- **不变的登录令牌**：可为服务器设置自己的登录令牌，只以哈希形式保存，因此不随重启改变，可存放在密码管理器中；启动时打印的令牌此后只能在服务器所在机器上使用（[设置](packages/client/connection/README.zh.md)）。
- **离线阅读**：已加载的内容支持本地只读访问。
- **图片行**：输入框 **+** 菜单中「文件」下方的「图片」行打开只显示 PNG、JPEG、WebP、GIF 图片的选择器，手机上会直接提供相册而不是文件浏览器。
- **按模型记住推理等级**：切换到某个模型时，会恢复你上次在该模型上使用的推理等级。
- **将表格复制为 Markdown**：每个渲染出的表格都有一个按钮，可复制其 Markdown 源码。
- **会话计数**：每个工作区显示其包含的会话数，侧栏标题显示总数。
- **全屏面板旁保留侧栏**：右侧面板全屏时，左侧栏仍然可见。
- **Enter 键行为**：每个浏览器可以让 Enter 换行而不是发送（设置 → 通用 → Enter 键）；发送按钮和 Cmd/Ctrl+Enter 仍然发送。
- **手机键盘适配**：在手机上，屏幕键盘弹出时应用缩到键盘上方，而不是被平移出视野。
- **继续被中断的会话**：侧栏品牌行中的按钮向每个最后一轮失败或被重启打断的会话发送 `Continue.`。
- **已安装应用的品牌定制**：每个服务器都可以为其已安装的 Web 应用设置自己的图标（用一个 SVG 绘制）和名称，这样同一部手机上来自两个服务器的应用一眼就能分清（[设置](packages/host/frontend-static/README.zh.md#branding-a-deployment)）。
- **等待外部依赖**：会话行菜单可以让会话进入等待，直到外部事项（例如同事的审阅）完成。无需输入：会话自行判断在等待什么并编写每小时一次的检查，该行显示蓝点，依赖解除后会话自动继续。

它还修复了以下在上游仍未解决的 bug：

- 只注入 `connection` 的插件可以用 `connection.rpc.handle()` 注册 RPC 通道，不再抛出 `cannot get property "webServer" without inject`（[报告](https://github.com/deepseek-ai/deepseek-harness/discussions/6105)）。
- 0.1.x 版本写入的、含 subagent 的会话可以打开，不再报错 `unsupported descriptor version 2`（[报告](https://github.com/deepseek-ai/deepseek-harness/discussions/7995)）。
- 登录页接受粘贴的 `token` 值，因此添加到 iOS 主屏幕的 Web 应用也能登录（[报告](https://github.com/deepseek-ai/deepseek-harness/discussions/5519)）。

## 开发者预览

DeepSeek Harness 处于 _开发者预览_ 阶段，正在快速迭代。**未来将出现破坏兼容性的变更。**

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="run"></a>

## 运行

### 通过 `npm` 运行

安装 `Node.js`，然后运行：

```sh
npx @deepseek-ai/dsh web
```

该命令默认会在 `http://127.0.0.1:3080` 启动 Web UI，本机启动时还会用默认浏览器打开页面。通过 SSH 启动时只打印宿主机 URL，因为本地转发地址由 SSH 客户端或编辑器持有。传入 `--no-open` 可仅运行服务器而不打开浏览器。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

<a id="run-from-source"></a>

### 从源码运行

如需从仓库源码运行：

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物，不会重新构建。

## 社区与支持

- 通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交反馈或 bug 报告。
- 为你的插件仓库添加 [`dsh-plugin`](https://github.com/topics/dsh-plugin) 话题，便于被发现。
- 欢迎加入 DeepSeek Harness 企微群！扫描下方二维码填写入群问卷，小助手会定期发送入群邀请。

<table>
  <thead>
    <tr>
      <th align="center">入群问卷</th>
      <th align="center">微信公众号</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><a href="https://trtgsjkv6r.feishu.cn/share/base/form/shrcnIt5twSVdLGD52KJBckGCgg"><img src="https://cdn.deepseek.com/harness/readme/community-wecom-survey.png" alt="DeepSeek Harness 入群问卷二维码" width="180" height="180"></a></td>
      <td align="center"><img src="https://cdn.deepseek.com/harness/readme/community-wechat-official-account.png" alt="DeepSeek Harness 团队微信公众号二维码" width="180" height="180"></td>
    </tr>
  </tbody>
</table>

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
