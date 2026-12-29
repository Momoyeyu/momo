# IM v1 · 受信宿主端口

仅用于后端和独立宿主之间的私有链路。QQ 继续用原来的 commands 与配置。文字机器人一律按以下协议，不经 MCP 配置。类型和示例见 [IM v1](im.md)。

- Python 的 `mods.im_providers()` 返回当前可信、已启用的 IM 描述列表，每项是 SDK 原始 descriptor 加 `name`。读取不启动通道。通过 `mods.bind_im_stop(callback)` 注册撤权，回调 `callback(mod_id)` 让后端撤本机权限、按槽位移除授权、擦除凭据。宿主在停用、升级或卸载时负责关闭对应的全部通道。
- `channels.probe` 收 `{pluginId, appId, tenantId, credential}`，返回 `{actualSelfId}`。仅 appSecret 使用。credential 是非空字符串，走已有私有管道，不写入任何配置或快照。无凭据的离线适配器直接填 selfId。
- `channels.connect` 收 `{binding, policy, credential?}`。后端分配完整 IMBinding（含 channelId），policy 与 SDK allowsMessage 一致，包括 permissions、ownerPeerId、groupAllowlist。宿主校验已登记描述。返回 `{status, code?}`。未 grant 时保持 paused。grant 后异步连网，revoke 停止。健康变化发 `channel.status` 事件 `{pluginId, accountId, channelId, status, code?}`。同槽位不同代次不得共存，旧版 policyRevision 不得替换新版。
- `channels.disconnect` 收 `{pluginId, accountId, channelId}`，只退指定代次，返回 `{stopped:true}`。停止须取消连接中的探测和投递。主机关闭全退。
- 事件 `inbox` 发送平铺 IMIncoming 加 inboxId。后端 `channels.ack` 收件确认回传 `{pluginId, accountId, channelId, inboxId, status}`，同结果批次用 inboxIds 数组替代 inboxId。status 取 committed、duplicate、ignored。过期或写入失败不回成功。
- `channels.restore` 收 `{pluginId, accountId, channelId, events}`，回 `{restored: n}`。每次开始推理前，后端从未开始、同授权的持久记录复核并恢复一条文字消息的回复路由。该本机调用幂等，覆盖首次确认丢失、重启与重连。重复消息不能替换原始发送者；已进入推理或曾尝试投递的回合不恢复、不重发。
- `channels.send` 收 `{pluginId,accountId,peerId,selfId,policyRevision,route,deliveryId,text,permit}`，其中 route 等于 SDK replyRoute(event)。permit 与原 channels.send 一样。只有已授权的当前代次原消息可通过。成功回包 `{receipt}`，receipt 事件与同步回包共用 `{commandId,runId,activityEpoch,pluginId,accountId,channelId,deliveryId,peerId,status,externalMessageId?,code?}`。status 用 SDK accepted、failed、unsupported、cancelled、unknown。accepted 需要平台回复消息 ID，失败码可省略，由后端补固定安全值。未知不重发，且不应阻塞无关账号或本机会话。
