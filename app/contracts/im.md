# IM v1 · 本机接口

[类型](im.d.ts) · [脱敏样例](im.mock.json) · [后端校验](../backend/app/contracts/im.py) · [离线断言](../backend/tests/test_im_contract.py)

在 app/backend 运行 `.venv/bin/python -m pytest -q tests/test_im_contract.py`。样例的 social、records、phone 直接作模拟响应，host 只用于宿主测试。QQ 保留原接口和原始数据形状。以下约定适用于通过信任登记的文字机器人。

## 设置

路径前缀为 `/api/social/accounts`。提供者来自已登记的模组，使用 provider.id 作路径参数，由 modId 关联设置入口。一个提供者允许零到多个账号。accountId 是本机分配的稳定槽位，appId 是平台的应用标识。将配置变更得到的账号和 policyRevision 一起替换。过期时重新获取列表，不重放之前的请求。

|命令|方法与相对路径|输入|响应|
|---|---|---|---|
|social.accounts|GET 根路径|无|providers 和 accounts 数组，机器人以 kind=bot 识别|
|social.credentials|POST /:provider/credentials|IMCredentials|IMAccount|
|social.configure|PUT /:provider|IMConfigure|IMAccount|
|social.connect|POST /:provider/connect|IMSelection|IMAccount|
|social.disconnect|POST /:provider/disconnect|IMSelection|IMAccount|
|social.records|GET /:provider/records|查询参数 accountId|records 数组|
|social.reconcile|POST /:provider/reconcile|IMReconcile|records 数组|

首次登记传 policyRevision=0，不传 accountId。appSecret 只进本机提交体，auth=none 省略密钥。只显示并提交 provider.fields 声明的标识。auth=appSecret 必须填写 appId、tenantId 和密钥，可省略 selfId 由平台探测。auth=none 的离线适配器只需填写其声明的标识，例如只声明 selfId 和 ownerPeerId 时，登记仅提交 selfId 和 policyRevision，随后在权限设置 ownerPeerId。其余未声明的标识由本机在该槽位生成，UI 不收集、不回显。保存后核对脱敏 bot 标识，明确填写私聊本人 ownerPeerId，再点击连接。替换凭据需携带最新槽位与版本，清除只传选择器和 clear=true。不要把密钥放入 URL、前端缓存、埋点或错误文案。

私聊仅限已绑定发送者。群聊另需 groups 与 directMention 两项能力、groups 开关、逐群 memberIds 和原生直接提及。群成员名单不授予私聊权限。未填写的字段不变，ownerPeerId=null 解除本人，groupAllowlist=[] 清空名单。appId、tenantId、selfId、ownerPeerId 只读脱敏提示。可编辑的群和成员 ID 仅在本机权限范围中保留。连接状态与操作结果分别展示。结果未知只允许停止执行器后终止等待，不创建第二次发送。

## 重复导入与替换

本地导入与官方更新都会先验证来源和内容。重复导入已启用的 QQ 或文字机器人，签名清单相同且原安装文件完整时，保留当前连接、账号和权限。

替换或修复文字机器人需要清除旧授权时，`mods.install` 和 `mods.installOfficial` 在停止旧连接前返回 HTTP 409。`detail` 含 `code=IM_REPLACE`、`id`、`name`、`version` 和 `revision`。取消时不发送后续请求。玩家确认后再提交同一操作，在查询参数 `replaceRevision` 原样带回本次 revision。即使版本号相同，签名内容或已安装选择改变也须重新核对。玩家确认的替换会断开该模组的全部账号并撤销凭据与授权，旧凭据不交给新代码。

## 手机

原 GET /api/phone 返回 apps，点选后原样回传 app=apps[i].id、peer=conversations[j].id、before=nextBefore。应用 ID 和会话 ID 均不解析，切换账号、名单变化或会话不再可见时清空旧页。accountKey 对机器人是 accountId。机器人快照与 apps 项均返回 policyRevision。分页必须带上原页的 policyRevision；范围变化时服务端返回空页，收到新版本后丢弃所有旧页、草稿及迟到响应。只合并相同 app、accountKey、policyRevision、会话 ID 且 streamId 未变的结果。不同于每次消息变化都会递增的 revision，policyRevision 只表示本机授权代次。话题独立会话，topic 是脱敏标签。群成员发言用 speakerName，缺失时使用本机脱敏名。unsupported + contentType 表示该类内容不可用，不显示为一条空回复。accepted 仅表示平台返回消息 ID，unknown 是待核对，均不能写为已读。

## 宿主

私有管道见[受信宿主端口](im-host.md)。host.incoming 和 host.private 是 IM SDK bindEvent 之后的负载。连接的身份和权限版本由本机可信侧固定，入站回执 status 取 committed、duplicate、ignored。host.reply 只含原消息路由、固定 deliveryId 和可见文字。host.receipt 是适配器的投递结果。凭据、连接代次、原始平台请求、应用令牌和联系人原始资料不能进入手机、对话或归档。

### 账号和预览

- IMAccount 和 IMPhoneApp 共用 slotNumber（同一平台从 1 开始，断开其他账号不重排），accountLabel 是同一个脱敏提示。新响应使用 slotNumber，旧响应可回退原显示规则。不要将账号路由键作为名称。
- 文字预览只读 preview，包括玩家自己写的 [image]。非文字占位的 preview 为空，按 previewContentType 使用消息详情同一套本地化，未知值显示通用标签。
- 话题的 topic 是后端生成的稳定短标签，不含原 ID。标题与列表使用同一项 topic，不按尾号自行缩写。
