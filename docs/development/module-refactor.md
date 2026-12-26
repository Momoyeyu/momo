# momo 桌面运行时

![momo 的 Electron 主进程、应用内核、插件宿主与 Python 工作进程](assets/desktop-runtime.svg)

## 从一次音量修改开始

玩家在设置里拖动滑块时，界面立即预览并保留编辑草稿。提交时，`settings.apply` 只带改变的字段和基准版本。玩家也可以在主对话中让 momo 调整音量。Pi 在调用工具前核对本机回合、代际和可修改范围，模型无法从 QQ 消息取得这项权限。

两个入口都经过设置校验和同一个 SQLite 提交逻辑。提交成功后，`settings.changed` 只广播版本号。订阅者按版本刷新已确认的快照。并发编辑遇到冲突时，界面先读取最新版本，再重放仍未确认的修改。

[界面编辑](../../app/frontend/src/lib/store.ts) · [工具准入](../../app/backend/app/services/preferences_tools.py) · [设置持久化](../../app/core/settings/index.ts) · [迁移与并发测试](../../app/backend/tests/test_settings_bridge.py)

## 各层如何协作

| 入口 | 所有者 | 关键约束 |
| --- | --- | --- |
| 窗口和授权 | [Electron main](../../app/desktop/main/index.ts) | 静态页面和内核并行启动。主进程核对窗口、主框架、来源与参数，只向当前文档交付端口。 |
| 命令和流 | [共享命令表](../../app/contracts/commands.ts) · [文档通道](../../app/core/transport/client.ts) | 窗口内的请求编号和后端编号分离。重载关闭旧请求，上传按额度分块，二进制走独立载荷。 |
| 会话 | [SessionManager](../../app/core/session/index.ts) · [Coordinator](../../app/backend/app/services/coordinator.py) | TypeScript 分配队列票据并管理开场时间。Python 复核租约、活动、撤销和展示状态。收件线程等待变更或租约到期。 |
| 模型循环 | [AgentSession](../../app/harness/src/session.ts) · [ExtensionRunner](../../app/harness/src/extensions.ts) | Pi 按本轮工具目录执行。输入完全一致时可复用当前请求的首次投影。工具回填、压缩和预算检查按轮进行。 |
| 消息与语音 | [ChatEngine](../../app/frontend/src/chat/chatEngine.ts) · [展示回执](../../app/frontend/src/chat/displayReceipts.ts) | 字幕按可见前缀确认。暂停期间停止无效更新。后续语音可以预取，播放仍按句子顺序进行。 |
| 手机 | [版本订阅](../../app/frontend/src/services/phoneEvents.ts) · [变更通知](../../app/backend/app/services/phone_events.py) | 首次加载读取快照。事件带流标识和版本，漏报由现有心跳发现，跳号时重建快照。 |
| 账号与插件 | [插件端口](../../app/plugin-host/src/core/utility.mjs) · [QQ 会话](../../app/backend/app/services/qq_session.py) | 宿主执行已授权命令，MCP 探测与实际调用相互隔离。QQ 按原始身份及会话复核，未知发送结果等待核对。 |
| 记忆 | [只读视图](../../app/backend/app/core/memory_view.py) · [检索服务](../../app/backend/app/services/memory.py) | 显示回执决定来源可见性，受众约束贯穿查询。桌面列表按 SQLite 数据版本刷新。模型可用时使用 E5 检索。 |
| 备份 | [流式归档](../../app/backend/app/services/archive.py) · [资料保护](../../app/backend/app/core/maintenance.py) | 先校验，再在同一磁盘交换资料。确认新快照发布前保留旧目录，失败时恢复原状态。 |

### 备份中的形象

使用内置形象且没有导入 ZIP 时，渲染进程直接保存工作进程生成的备份。导入时，工作进程逐个校验归档条目，把已验证的形象清单返回给渲染进程。渲染进程只解压自己负责的形象数据并核对摘要。旧版验证接口没有这份清单时，客户端仍会全面校验。恢复阶段会再次检查实际收到的文件。

## 迁移边界

桌面版的 Pi 和插件分别运行在 Electron 的应用和插件 Utility Process 中。桌面界面通过沙箱 preload 使用 MessagePort。应用工作进程通过私有管道传输控制帧和原始二进制数据。桌面启动无需监听 HTTP 端口，Python 路由校验器可延后加载。

Python 仍承担会面准入、渠道策略、消息事务、记忆检索、备份、模型推理和媒体处理。[原生查询适配器](../../app/backend/app/adapters/queries.py)直接读取首屏所需状态，[桌面授权](../../app/backend/app/services/desktop_access.py)与系统权限分开检查，玩家的选择落盘后即可关闭引导，后台刷新不会覆盖更新的状态。进入、续约、离开会面使用两端共用的[请求定义](../../app/backend/app/contracts/startup.py)和[会面服务](../../app/backend/app/services/meeting_lease.py)，避免首次加载其余路由耗尽会面时限。资料维护和身份校验先于分派。其余写入、流式、分块上传及不符合契约的请求继续走进程内 API。已执行的命令即使失败也不回退重试。独立 Web 开发实例保留自己的 HTTP、SSE、WebSocket、YAML 和队列适配器。两种入口使用同一个 Pi 实现和领域服务，资料目录分开。

## 增加能力

1. 在 [contracts](../../app/contracts/) 定义命令名称、参数、通知载荷和所属模块。公开调用与工作进程内部调用分开。只让界面订阅确实影响展示的变更。
2. 在领域模块中集中实现准入、校验和提交。由 [createApplication](../../app/core/application.ts) 装配应用服务，或在 [API 入口](../../app/backend/app/api/application.py) 注册共享的 Python 处理器。模型工具、界面与模组都应走相同的业务约束。
3. 只把允许模型执行的操作注册到 Pi。外部写操作需核对当前权限、代际、目标和实际回执。重试前先判断此前的操作是否已经发生。
4. 在 [协议测试](../../app/core/test/transport.test.ts) 和两个入口验证正常、取消、越权、迟到以及恢复路径。跨进程数据只保留调用所需的字段。
5. 运行 `pnpm check:architecture`、`pnpm test:shell` 及后端的 `test_layering.py`、`test_module_boundaries.py`。检查包括函数内部导入、运行时环、渲染端特权依赖、跨模块内部访问和打包入口。

[Minecraft 与窗口观察](minecraft-and-window-observations.md) 记录了选窗授权、Pi 工具投影、输入中断和端侧步态模型的边界。

## 复验与回退

[构建和验收步骤](migration.md)列出离线模型、桌面安装和资料回退方法。复测速度时，应对同一设备上的已签名版本使用相同输入，交替运行，分开汇报首次绘制、可交互时间、首个可见回复字符及局部读写耗时。真实服务、模拟服务与纯 CPU 基准分别记录。

参考 [Electron 应用控制与运行时分工](https://momoyeyu.github.io/electron-guide/docs/runtime/control-plane/)、[Utility Process](https://www.electronjs.org/docs/latest/api/utility-process) 和 [MessagePort](https://www.electronjs.org/docs/latest/tutorial/message-ports)。
