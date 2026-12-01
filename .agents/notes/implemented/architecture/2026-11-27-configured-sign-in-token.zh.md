# Agent Note: 可配置的登录令牌

Status: implemented

[English](2026-11-27-configured-sign-in-token.md) | 中文

## Problem

[浏览器启动令牌认证](2026-08-24-browser-token-authentication.zh.md)在每次进程启动时生成新令牌。一个经常重启、并通过反向代理从手机访问的 Host，每次重启后都需要把当前令牌复制到各设备能读到的地方。实际做法是一条明文笔记，由 agent 在每次重启后改写，外加日志中的启动行。变化如此频繁的密钥无法放进密码管理器，因此轮换反而削弱了令牌的存放方式。

## Decision

部署可以配置 `signInTokenHash`，即操作者所选令牌的 scrypt 哈希。Host 只持有哈希：对每个提交的值派生密钥并比较。因此令牌不随重启改变，不存在于 Host 磁盘的任何位置，并被当作密码对待；登录页把输入框标记为 `current-password`，供密码管理器填充。

哈希是配置值而不是凭据记录，因为它由操作者提供，Host 中没有任何部分写入它。畸形的值会使插件加载失败，因为被静默忽略的哈希会退回到任何 authority 都可用启动令牌登录。

启动令牌予以保留，因为同一台机器上的监管进程读取启动行来获得会话，而此时无人在场输入密码。配置了登录令牌后，仅当监听器绑定 loopback、请求的 `Host` 是 loopback、且请求不带转发 header 时才接受它。区分本机进程与本机反向代理的正是转发 header 检查：两者都从 loopback 连接；2026-11-27 观察到 `tailscale serve` 会转发 `Host` 为 `127.0.0.1` 的请求，同时用自己的值替换客户端的 `X-Forwarded-For` 并丢弃 `Forwarded`。未配置登录令牌时行为不变。

## Alternatives considered

**持久化生成的启动令牌。** 这消除了轮换，但令牌仍在 Host 磁盘和每次启动的日志中。

**为本机监管进程另设一个存储的密钥。** 这会多出一个需要保护的文件。启动令牌已通过启动行到达它们，而 cookie 签名密钥已使任何能读取 Host 主目录的人可以充当操作者。

**POST 登录表单。** 它能让令牌不出现在请求 URL 中，但 index 交换在读取 body 之前同步应答，并且挂载代理与主屏幕登录路径依赖 `GET` 交换。因此保留从带令牌 URL 重定向离开的做法。

## Verification

`sign-in-token.host.spec.ts` 覆盖哈希格式与直接 loopback 检查；`browser-auth.host.spec.ts` 和 `node-half.host.spec.ts` 覆盖两种令牌在绑定 loopback 与对外暴露的监听器上的根路径交换和 `/connect`。

## Consequences

轮换令牌即替换哈希并重启；已登录的浏览器保留其 cookie。每次错误提交都要执行一次同步 scrypt 派生，且没有尝试次数限制，因此手工选择的短令牌弱于生成的令牌。从日志读到的启动令牌在其他设备上无用，但仍可让 Host 所在机器上的进程登录。
