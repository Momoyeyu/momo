# 运行配置

首次使用时配置对话模型，可按需添加 TTS。语音识别与文本向量模型随应用提供。支持推理模式的供应商可在模型设置中开启 thinking，默认关闭。

## 设置如何保存

桌面版将设置保存在当前用户资料下的 `data/settings.sqlite`。首次打开旧资料时，应用会读取一次 `data/momo.yaml`。已有 SQLite 记录后，修改旧 YAML 不会改变桌面设置。独立 Web 开发实例继续使用自己数据目录里的 `momo.yaml`。

玩家操作和本机对话中的设置工具都向应用核心提交变更。桌面界面读取 `settings.read` 返回的已提交快照，编辑时通过 `settings.apply` 提交发生变化的字段。对应的 Web 接口为 `GET /api/state` 和 `PATCH /api/state`。读请求在 `X-Momo-Settings-Revision` 中返回版本，写请求通过 `If-Match` 提交该版本。遇到 `409` 时重新读取快照，只重放未确认的编辑。兼容接口 `PUT /api/state` 会整体替换配置。

`settings.changed` 只通知新版本号。渲染进程只在浏览器存储中暂存启动语言和未确认的通用偏好。通过[数据备份](../usage/data.md)迁移时，导出器会把当前设置写成归档内的 `momo.yaml`，可继续读取已有备份。数据库和备份可能含有模型密钥与 MCP 凭据。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| MOMO_DATA_DIR | 显式隔离的应用数据目录；桌面壳自动传入 profile/data 路径，测试必须使用临时目录 |
| MOMO_HARNESS_ENTRY | Web 开发模式可指定编译好的会话内核入口。桌面冻结后端固定使用安装包的 `harness/cli.mjs`。 |
| MOMO_RESOURCES_DIR | 已安装的只读 ASR / embedding 资源根目录；不含用户数据 |
| MOMO_ASR_MODELS | 仅开发调试覆盖 ASR 目录，普通用户不需要设置 |
| MOMO_DESKTOP_TOKEN | 桌面壳临时随机令牌，仅传入子进程环境；不写配置 / URL / 日志 |
| MOMO_DESKTOP_NONCE | 本次受控子进程就绪握手挑战，仅当前运行有效 |

桌面应用核心通过带有 `--stdio`、`--data-dir` 和 `--resources-dir` 参数的私有子进程调用兼容服务。独立 Web 实例使用显式指定的开发端口。

前端通过统一运行时适配器发送命令、订阅事件和传输二进制数据。桌面版使用消息端口，Web 开发版使用 HTTP、SSE 和 WebSocket。测试驱动只用于隔离环境。

测试专用变量：`MOMO_E2E_BASE_URL` 必须显式指向隔离浏览器实例。浏览器回归启动器会为该实例关闭 Vite 热更新，避免测试时发生页面重载。`MOMO_E2E_APP` 可覆盖测试构建可执行路径；`MOMO_E2E_LLM_CONFIG` 指向仅供真实模型 opt-in 原生 E2E 的私有 JSON 配置，`MOMO_BROWSER_LLM_CONFIG` 为浏览器真实模型用例提供私有 YAML。

`MOMO_E2E_SETUP=1` 启用 `setup.e2e.mjs` 的首次连接验证，需单独选择该 spec，并使用全新的测试 identifier / 数据目录；不能接入已有玩家档。先验证错误模型不保存、不进入对话，再用上述私有 LLM 配置验证真实健康检查与后续对话。

`MOMO_E2E_TTS_CONFIG` 可单独启用原生真实 GPU 语音测试，JSON 字段为 `url`、可选 `key` / `prompt`、本地参考音绝对路径 `reference` 与可选文件名 `referenceName`。它使用固定对话供应商，观测实际 PCM 播放、采样率、播放完成和打断恢复，并将受控合成语音送入打包后的 SenseVoice 验证识别；不需要调用付费 LLM。运行时只使用隔离测试档。这些文件不属于玩家配置，不随安装包或测试报告交付。

## Electron profile

`MOMO_DESKTOP_DATA_DIR` 指定隔离桌面 profile 根目录，默认系统 appData/momo（开发为 momo-development）；内含 Chromium 存储和业务 data/。安装资源从应用包解析，不读取开发用的 MOMO_NODE / MOMO_PLUGIN_HOST / MOMO_RESOURCES_DIR。

浏览器回归启动器会在回环地址上创建临时模型服务，并通过 `MOMO_E2E_PROVIDER_URL` 把它的地址传给测试进程。识图测试只对这个地址发送合成的数字校验图和色块。此变量无需玩家配置。
