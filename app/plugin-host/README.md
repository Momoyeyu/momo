# Node 执行宿主

Rust 桌面内核按会话启动独立的 Node 宿主，桌面端与独立开发服务器都使用标准输入输出。宿主管理插件、常驻 MCP 连接和可取消的活动。对话仍由 Pi 编排。在当前目录执行 `npm ci --ignore-scripts` 和 `npm test` 可验证宿主的协议行为。

MCP 探测使用独立进程，只允许握手、列举和退出。桌面端收到宿主停止回执和 Rust 的退出确认后才报告成功。macOS 和 Linux 会等待本次启动的进程组消失，避免重试时端口仍被占用。桥接断开、回收超时或缺少确认时，探测失败。

MCP TypeScript SDK 锁定为 `1.32.2`。宿主按配置启动 MCP 和已安装的模组。禁用时立即撤下工具和执行入口，随后关闭对应的连接。关闭失败会保留已禁用的记录，方便重试回收。Python 持有推理、权限与凭据。

## IM v1

插件作者从 [IM SDK](https://github.com/Momoyeyu/momo-plugin/tree/master/im-sdk) 开始。接入文字机器人只需提供独立插件与签名清单，并在 [受信登记](src/core/integrations.json) 增加一项。登记约束平台、入口、插件标识、认证方式和能力上限。`release` 只列已有公开文件的版本。未发布的插件可在隔离环境导入测试签名包。

后端和 Node 读取同一份登记。后端验签并在启用前重查文件，宿主在加载前核对入口路径和摘要，加载后比对适配器声明。安装本身不执行插件。QQ 1.1.19 及以前保留原入口，新版使用 IM 工厂。原生登录、扫码、联系人与媒体能力由 QQ 模组维护。开发依赖与生产资源的界线见 [离线构建输入](vendor/README.md)。

私有端口使用 `channels.probe / connect / disconnect`，同一账号仅保留一个连接代次。宿主只放行已绑定的私聊发送者或白名单群中直接提及机器人的许可成员。消息必须收到后端持久化确认才能向平台确认。等待期间只重投收件事件。`channels.restore` 从持久队列恢复原文和路由，不能恢复执行中的回合。回复按段核对原消息、话题、连接、授权版本和投递 ID。发送后失联记录为结果未知，禁止自动重发。

## 本机协议 v1

每行一个 JSON。stdout 只包含协议，传输错误不输出服务地址、响应体、headers、env 或子进程 stderr。每个请求都有唯一 `id`，事件没有 `id`。Python 必须立即持久化事件；宿主内存仅保留最近 500 条回执用于短暂补读。

```json
{"v":1,"id":"1","method":"hello","params":{"coreInstance":"core-uuid","token":"32-character-or-longer-per-run-secret","heartbeatMs":5000}}
{"v":1,"id":"1","ok":true,"result":{"hostInstance":"host-uuid","protocolVersion":1,"heartbeatMs":5000}}
{"v":1,"id":"2","token":"same-secret","method":"heartbeat","params":{"activityEpoch":1}}
```

`hello` 仅可成功一次；后续所有请求验证 token。token 经私有管道传递，不进入命令行、工具声明或文件。每个宿主进程生成新的 `hostInstance`，不能复用旧许可。每次副作用需要：

```json
{"coreInstance":"core-uuid","hostInstance":"host-uuid","activityEpoch":1,"runId":"run-uuid","commandId":"command-uuid","expiresAt":1790000000000}
```

`expiresAt` 是 Unix 毫秒，最长 30 秒。`commandId` 在进程内不可重复执行；达到 10,000 个命令时拒绝新命令，待内核持久化并核对回执后重启宿主。实例与代际也是幂等边界的一部分；内核仍须通过持久 outbox 防止跨进程重放。

| 方法 | params / 返回 |
| --- | --- |
| `heartbeat` | `{activityEpoch}` → `{hostInstance,activityEpoch,paused}`。首个心跳初始化许可，之后只续租，不解除暂停。 |
| `revoke` | `{activityEpoch:更大代际}` → `{stopped,unknownExternal,reason,activityEpoch}`。立即关执行 gate，取消活动和在途 MCP 调用，关闭涉及的连接，之后才 ACK。 |
| `grant` | `{activityEpoch}`。仅成功 revoke 且 `stopped:true`、无未核对命令后允许显式恢复；失联心跳不会自动恢复。 |
| `plugins.configure` | `{plugins:[config],configurationRevision?,tolerateErrors?}`。完整期望集合；相同、健康的配置保留连接；缺失、变更或禁用立即撤下 gate，再关闭自己的连接。较旧配置版本不覆盖新版本；容错模式返回 `failures:[{id,code}]` 并继续启动其他插件。 |
| `plugins.listTools` | 返回 `{version,tools}`；名称为 `pluginId__originalName`，附原始名称和 JSON schema。服务的 catalog 变更通知会更新版本。 |
| `plugins.callTool` | `{name,arguments,permit}` → `{result,receipt}`。已派发后的取消、超时与传输故障记录 `unknown,requiresReconciliation:true` 并暂停；收到明确 `isError` 结果才记为已知 `failed`。 |
| `commands.reconcile` | `{commandId,status:"completed"或"failed"}`。仅受信任内核在核对外部事实后调用；结清原命令并返回 `{reconciled,receipt?}`，不重发、不解除暂停。在途命令返回 `BUSY`；旧宿主的命令返回 `reconciled:false`，由内核结清持久 outbox。 |
| `virtual.receive` | `{messageId,accountId,text}` → `{accepted:true}`，发出 inbox 事件，不进行推理或外发。持久去重由内核完成。 |
| `virtual.deliver` | `{text,permit}` → 回执；只是验证外发 gate 的虚拟入口。 |
| `virtual.activityStart` | `{permit,tickMs?}` → `{commandId,started:true}`，可观察的虚拟长活动。 |
| `virtual.activityRenew` | `{permit}`。必须同一 run / command 且仍在活动中，显式续授权，不借心跳扩大权限。 |
| `virtual.activityStop` | `{commandId?}` → `{stopped,ticks}`，停止完成后返回。 |
| `receipts.list` | `{after:seq}` → `{receipts,oldest,latest}`；发现序号缺口应核对事实，不能盲目重放。 |
| `status` | 实例、代际、暂停状态、活动、在途数量、`unresolvedCommands` 命令 ID 列表和插件连通状态；不包含凭据和配置。 |
| `shutdown` | 停止活动与自有连接；stdin EOF / SIGTERM 同样触发退出。 |

### 心跳和暂停

宿主按 5 秒检查最近一次有效心跳。后端每次收到应答后等待 1 秒，再为下一次应答预留 4 秒。宿主在接受迟到的心跳前也会检查过期，避免用迟到的请求恢复旧许可。界面租约另行续期。

同一代际的本地超时和 `host.paused` 只触发一次中断。恢复需要先确认旧操作已停止，再由玩家重新连接。收到旧代际的延迟事件时保留当前连接。

### 执行回执

成功为 `{v,id,ok:true,result}`，失败为 `{v,id,ok:false,error:{code,message}}`。事件为 `{v,event,data}`，包括 `inbox`、`receipt`、`activity.tick`、`activity.stopped`、`tools.changed`、`host.paused`。回执固定携带原来的 `coreInstance / hostInstance / activityEpoch / runId / commandId`；过时代际的已知执行结果仍记录 `stale:true` 的事实，不能据此继续规划或改写当前对话。

方法 ACK（例如活动开始的 `{commandId,started:true}`）不含 `status`，不能覆盖之前收到的完整回执。MCP 未知结果持久阻断内核恢复，反复 revoke、重新配置和重启均不能清除；即使已关闭 stdio 子进程，也不推定其已发生副作用被撤销。受信任后端恢复流程通过 `Coordinator.reconcile_command` 记录核对后的终态，再由新的见面转换显式恢复；该流程没有模型工具或 HTTP 入口。无法核对外部事实时保持暂停。

### macOS 桌面提交前的交还

在已授权的窗口中，原生助手遇到明确的发送、删除、付款操作时，会在本地停止并返回 `REVIEW_SEND`、`REVIEW_DELETE` 或 `REVIEW_PAYMENT`。由玩家亲自完成最后一步。模型不能通过参数批准，也不能复用这次观察。

- 对 `OK`、`确定` 等通用按钮，检查它是否为当前对话框或附属面板的默认按钮，并只用简短标题确认具体操作。普通窗口、取消按钮和“付款方式”等标题不会单独触发交还。搜索、编辑和焦点移动沿用独立判断。
- 检查使用系统提供的角色、归属、按钮标签及默认关系。不会为推断风险遍历正文、金额或收件人字段。图标若有明确的辅助功能标签可按标签判断，无标签的图标缺少动作含义。自绘画布若只暴露整块画布，就没有可核验的独立按钮。两类情况都不能凭图像相似度认定安全。
- 在本目录执行 `node --test --test-concurrency=1 test/native-window-review*.test.mjs`。macOS 用[模拟窗口](test/native-window-review-paths.test.mjs)覆盖中、英、日、法、西、德、韩的正反例，并用[宿主测试](test/native-window-review.test.mjs)验证交还后不再派发。词表只覆盖已列出的明确表达。

## 插件配置

虚拟插件：`{id:"virtual",type:"virtual",enabled:true}`。MCP 插件：

```json
{"id":"example","type":"mcp","enabled":true,"transport":"stdio","command":"node","args":["/absolute/path/server.mjs"],"env":{},"cwd":"/absolute/path","timeoutMs":15000}
```

网络传输使用 `transport:"streamable-http"` 或 `"sse"`，提供 `url` 和可选 `headers`。这些仅通过受信任的内核管道配置，不向 LLM 暴露；stdio 子进程使用 SDK 的最小默认环境，再加该插件的显式 env。开启 / 关闭另一个插件不会重建已有健康连接。

MCP 连接关闭会立即撤下工具目录并推进版本；下一次配置协调可重建连接，不重放旧命令。旧连接的迟到关闭回调不能撤下替换后的连接。

独立 watchdog 默认 5 秒未收到内核心跳就暂停、撤销代际、停止活动。stdio MCP 的自有进程会关闭；网络 MCP 取消无法保证远端副作用停止，存在在途请求时 `revoke` 返回 `stopped:false,unknownExternal:true`，要求内核进入故障暂停并核对外部事实。不要将传输取消视为跨平台事务回滚。

适配器通过受信任的管道接口接收明确的操作和许可。用户授权、账号绑定、凭据、推理和记忆由 Python 内核持有。

Python 的 `core/mcp.py` 只投影目录并通过唯一协调器发出命令。设置更新是权威来源，旧回合快照不能重新启用已经禁用的插件；跨线程配置重排通过 `configurationRevision` 拦截。探测使用独立、短期宿主，不关闭真实对话的连接。

工具投影还绑定配置及本次授权的 `configurationFingerprint`。参数、环境、headers、账号或权限变化，以及禁用后重新启用，都会使旧目录失效；Python 和宿主派发前分别核对，旧计划不能借同名工具使用新账号凭据。该指纹不包含可读配置或密钥；相同健康配置的正常重复协调保留原连接。

已由用户启用的一般 MCP 配置视为可信任的 `mcp.tools` 授权。审核过的渠道 / 游戏 / 电脑适配器须声明 `declaredPermissions`，另由用户明确赋予 `grantedPermissions`；有效权限还要与当前活动相交。面对面模式禁止 `channels.send / activities.game / activities.computer`。这无法识别任意一般 MCP 服务器的隐藏副作用，也不构成权限沙箱；后续平台适配器不能将活动伪装成一般工具绕过此边界。

内核 `core/credentials.py` 提供最小受控存储：随机不透明 ref、插件与已验证账号绑定、声明 / 授予 / 当前活动三重权限检查、过期与撤销。凭据存放在资料目录旁的 `.momo-private/<profile>/credentials/` 中，目录权限为 0700，文件权限为 0600。生活数据备份不包含凭据。首版没有 OAuth / OIDC 交换端点，不能仅凭昵称、邮箱或登录成功推定获得平台聊天权限；具体提供方须在专项计划接入和验证。

## 已验证的上游契约

- [MCP SDK 1.32.2 Client](https://github.com/modelcontextprotocol/typescript-sdk/blob/1.32.2/docs/client.md)：stdio / Streamable HTTP / SSE 常驻连接和关闭。
- [MCP SDK 1.32.2 Protocol](https://github.com/modelcontextprotocol/typescript-sdk/blob/1.32.2/docs/protocol.md)：`callTool` 的 AbortSignal 取消；取消不意味着远端动作未发生。
