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

前端通过统一运行时适配器发送命令、订阅事件和传输二进制数据。桌面版使用 Tauri Channel 与私有二进制帧，Web 开发版使用 HTTP、SSE 和 WebSocket。测试驱动只用于隔离环境。

测试专用变量：`MOMO_E2E_BASE_URL` 必须显式指向隔离浏览器实例。浏览器回归启动器会为该实例关闭 Vite 热更新，避免测试时发生页面重载。`MOMO_E2E_APP` 可覆盖测试构建可执行路径；`MOMO_E2E_LLM_CONFIG` 指向仅供真实模型 opt-in 原生 E2E 的私有 JSON 配置，`MOMO_BROWSER_LLM_CONFIG` 为浏览器真实模型用例提供私有 YAML。

`MOMO_E2E_SETUP=1` 启用 `setup.e2e.mjs` 的首次连接验证，需单独选择该 spec，并使用全新的测试 identifier / 数据目录；不能接入已有玩家档。先验证错误模型不保存、不进入对话，再用上述私有 LLM 配置验证真实健康检查与后续对话。

## 语音验收

### 对照台词与读法

聊天、试听和重新合成的回放共用 [tts.synthesize](../../app/backend/app/services/tts.py)。应用只在这里生成待朗读的副本。字幕、记忆、历史、展示回执和参考音频逐字稿保留原文。回放命中本次对话的音频缓存时直接播放。

[锁定版本的 IndexTTS](https://github.com/index-tts/index-tts/blob/d9e41aac89fd00b3d71497fddb287b7f24613712/indextts/utils/front.py#L44) 会把 `—` 映射为 `-`，中文文本处理可能接着把 `--` 念成「减减」。[GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS/blob/1d9fe63d2875238bc240bd5e7b8dacaee73f8396/GPT_SoVITS/text/zh_normalization/text_normlization.py#L115-L122) 也可能把连接范围的短横念成「减」。因此要在两种协议分流前区分停顿、范围和算式。

| 原台词 | 交给引擎的正文 | 判断依据 |
| --- | --- | --- |
| 你好呀，小夏——等一下。 | 你好呀，小夏，等一下。 | 句中停顿 |
| 名字里有『——』吗？ | 名字里有破折号吗？ | 明确提及符号 |
| 早上 08:05，等 3-5 分钟。 | 早上 8点零5分，等 3到5 分钟。 | 时刻与带单位的范围 |
| -12～-5 ℃ | 负12到负5摄氏度 | 保留两端的符号 |
| 5 - 3 = 2 | 5减3等于2 | 明确算式 |
| `items[0]`、`Wi-Fi`、`x -- y` | 原样保留 | 下标、专名与变量 |
| …… | 无合成请求 | 返回 204，继续下一句 |

1. [流式切句](../../app/backend/app/core/sentences.py) 保留网址查询、时间和反引号里的标点。模型显式分段和 200 字硬上限仍生效。
2. [朗读规则](../../app/backend/app/services/tts_text.py) 先保护代码和地址，再区分数字、富文本和停顿。只做本地转换，不调用模型或记录台词。符号歧义和技术串的实际发音仍需按引擎核对。
3. [v1 读音表](../../app/backend/app/services/tts_readings.py) 通常由服务应用一次。同一名字也出现在代码里时，应用仅对正文替换一次，省去本次全局映射。旧接口仍使用原有字段。
4. 长文本按网关的 64 段限制保守估算，优先保留紧凑写法。原文或读音替换后仍超过 2000 字时返回 422 和 `speech.line_too_long`，不截断、拆单或重发。原文自身分段太多时，服务仍可能拒绝。

在 `app/backend` 运行 `uv run --frozen pytest -q tests/test_{sentences,tts_text,spoken_dialogue}.py`，对照桌面和 HTTP 请求、正文、读音表、参考逐字稿和静默响应。这些用例用固定 PCM 验证传输，音质需另做下列验收。

### 真实音频验收

先在 [momo-tts](https://github.com/Momoyeyu/momo-tts) 的专用测试实例发布两个引擎。两边都应没有活跃会话，模型均已休眠。准备好有权使用的单声道 WAV 和逐字文本。测试密钥目录中分别放置 `gpt-key` 和 `index-key`，每个文件只含对应的合成密钥，权限设为 `0600`。密钥、参考音和台词全部放在 Git 工作区之外。

从 `app/` 运行下列命令。将 `MOMO_E2E_APP` 设为打包后的可执行文件。第一个参数是管理服务的回环地址或 HTTPS 基址，不带引擎后缀。用自己的专用测试路径替换三个文件参数。

```sh
pnpm build:tests
export MOMO_E2E_APP="$PWD/out/momo-darwin-arm64-test/momo.app/Contents/MacOS/momo"
pnpm test:voice http://127.0.0.1:19890 "$TEST_KEYS" "$TEST_WAV" "$TEST_TRANSCRIPT"
```

测试创建临时存档，固定对话模型的台词，不使用付费 LLM。点击游戏里的试听、聊天、记录回放与双向切换，核对实际音频线程的采样率、非静音、电平、播放结束及回放数据一致性，最后确认退出释放租约。测试驱动会检查 WebView 的音频线程。不要将密钥、玩家录音或真实配置附到测试报告。

复测立绘与语音时，白天用 `<|ACT happy|>おかえり。<|ACT shy|>なんでもない。`。两句分别以轻快、安静的语气合成。句首的关切表情对应安慰，其余表情保留自然语气。夜间微笑不会主动提升语气。显式 `mood`（含 `neutral`）优先，对整轮后续台词生效。句中换表情不拆句，不重发已预取的语音。只传现有语气和场景字段，原文、参考音及逐字稿不变。音乐仍由独立的音乐或情绪指令控制。

复测切句时，让两个引擎分别连说两句，第二句提前合成。语音流结束且设备播完后，已播放的句尾静音计入切句停顿。抵扣时长不超过完整字幕在前台可见的时间。用相同音频分包重放，确认等待缩短时两段语音的采样、口型和记录回放保持一致。语音关闭、整句静音和中途中断时，保留原有文字节奏。

复测双向语音时，另备一个 1–10 秒、2 MB 以内的合成 WAV，内容为「等一下，先不要点击，告诉我在哪里」。下面两轮依次在发送前和播放中开麦。省略 `MOMO_BARGE_IN_WAV` 可只测纯回声。不设 `MOMO_TEST_VOICE_LOOPBACK` 时保持普通播放测试。

```sh
for order in before during; do
  MOMO_TEST_VOICE_LOOPBACK="$order" MOMO_BARGE_IN_WAV="$CORRECTION_WAV" \
    pnpm test:voice http://127.0.0.1:19890 "$TEST_KEYS" "$TEST_WAV" "$TEST_TRANSCRIPT" || break
done
```

每个引擎先完整播放一句，确认没有自我打断。再将轻声改口叠到正在播放的语音上，分别检查正常提交、起音后立刻关麦重开。具体增益与通过条件见[原生回送说明](windows.md#音频与麦克风)。这里的回送只替换设备输入并静音最终输出，无法评价实际扬声器和房间声学。

口型检查单独在配置了真实引擎的隔离浏览器实例中启用 `MOMO_REAL_TTS_E2E=1`，运行 `frontend/e2e/14-control-semantics.spec.ts`。默认浏览器套件使用合成数据。实测内容与判断方法见[语音验收指南](https://github.com/Momoyeyu/momo-tts/blob/main/docs/testing.md)。

## 实时模型连接

只有模型地址路径以 `/v1/realtime` 结尾时，Pi 才在同一地址上使用 WebSocket。远程连接需要 HTTPS，本机回环测试也可用 HTTP。密钥只进认证头。服务端跳转、带凭证或查询串的 URL、模型探测失败均不触发其他地址或协议重试。既有模型保持原来的连接方式。

前台工具循环可以复用同一条连接。每次发出 [`response.create`](https://developers.openai.com/api/reference/resources/realtime/client-events) 都用 `conversation=none`，重新投递 Pi 当步批准的消息和工具。后台压缩、单独补全及探测各用自己的短连接。参数增量不会触发操作。只有同一次请求的 `response.done` 成功，工具名和完整参数都符合约定，Pi 才会继续做本地授权及执行检查。取消时中止请求并结束对应连接。

前台先等服务确认连接，再核验本次访问并准备画面。握手期间撤回授权，画面不会发出。连接在两步之间断开也会结束这次请求，不在新连接上重发旧画面或操作回执。已执行的动作不会自动撤销，继续前请先确认实际结果。

这个适配器使用文本输出和按需的 JPEG、PNG。麦克风仍走本地识别，朗读走玩家设置的服务。窗口画面可在本机短时连续采集，送到这个接口的仍是工具请求选中的帧。外部服务的费用、可用模型和数据留存政策由玩家选择的服务决定。

从 `app` 目录复验。测试使用回环服务和合成图片，不需要真实密钥。

```sh
(cd harness && npm run build && node --test test/realtime.test.mjs)
(cd backend && .venv/bin/python -m pytest -q tests/test_realtime_provider.py tests/test_provider_probe.py tests/test_vision.py)
```

## 桌面资料目录

`MOMO_DESKTOP_DATA_DIR` 指定独立的桌面资料根。默认采用平台配置目录下的 `momo`，开发版使用 `momo-development`。业务资料始终放在 `data/`。macOS 14 及以上按资料路径绑定 WebKit 存储，Windows 和 Linux 将 WebView 数据放在同级 `WebView/`。旧 Chromium 附件请用旧版完整 ZIP 转移。安装资源从应用包解析。

浏览器回归启动器会在回环地址上创建临时模型服务，并通过 `MOMO_E2E_PROVIDER_URL` 把它的地址传给测试进程。识图测试只对这个地址发送合成的数字校验图和色块。此变量无需玩家配置。
