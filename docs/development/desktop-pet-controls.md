# 桌宠与电脑操作

在 macOS 上，momo 能在一次本机对话里看屏幕、指出控件、操作玩家允许的窗口。折叠对话不打断收音或播放。玩家可以马上接手，旧输入不能跟到下一句。游戏窗口的能力边界见[游戏窗口与 Minecraft](minecraft-and-window-observations.md)。

## 何时能看，何时能动

| 场景 | momo 得到的信息 | 授权终点 |
| --- | --- | --- |
| 桌宠「仅陪伴」 | 不提供屏幕或窗口操作工具 | 本次桌宠结束 |
| 桌宠「本次允许」 | 本机对话按需调用 `screen_observe`，每次一帧。沿用应用屏蔽列表和浏览器排除规则 | 离开桌宠、会话失效或玩家撤回 |
| 已授权的应用或浏览器 | 可见窗口、选中窗口的状态或像素。操作另外要求 `interact` 和系统权限 | 切换窗口先释放，接手或撤权立即停 |
| 只有文字能力的模型 | 在允许操作的普通窗口内可查询明确命名的控件、指示或按下按钮、设置复选框 | 不提供屏幕图像、OCR 或坐标输入 |
| QQ、虚拟来信 | 不获得本机桌面工具及上轮操作回执 | 与昵称、好友备注无关 |

只进入桌宠不会启动截图循环。图像会送给当前选定的识图模型。网页端保留浏览器自己的分享选择器。Windows 的原生桌面工具尚未开放，见[平台验收](windows.md)。

## 操作协议

```mermaid
sequenceDiagram
    actor 玩家
    participant 前端 as 对话与麦克风
    participant Pi as Pi 会话
    participant 授权 as 本地工具与授权检查
    participant 原生 as 原生窗口助手
    玩家->>前端: 帮我打开显示网格
    前端->>Pi: 当前输入
    Pi->>授权: computer_request(应用名, 控件名, 权限)
    授权->>原生: 解析唯一窗口，查询可访问性树
    原生-->>Pi: 控件状态、可用性、一次性版本
    alt 唯一可用且未勾选
        Pi->>授权: computer_action(set_checked, true, 版本)
        授权->>原生: 重查焦点、身份、控件，再尝试一次
        原生-->>Pi: 是否操作、实际状态、是否已验证
    else 已勾选或名称有歧义
        Pi-->>前端: 说明现状或询问具体目标
    end
    opt 玩家说话或点击打断
        前端->>授权: 取消旧流，提交已读内容
        授权->>原生: 立即撤销旧窗口输入
        前端->>Pi: 上轮已结算后提交新话语
        Pi->>授权: 按需 history_read()
        授权-->>Pi: 上轮动作及确认状态，不带输入凭证
    end
```

- **选择窗口**。应用名只与可见应用名称精确匹配，标题不能替代名称。存在多个候选时请玩家澄清。应用未知时先列出目标，再用窗口号和进程号选择。程序路径、私有控件引用、图像校验材料留在本机。
- **选择证据**。先用 `status` 或命名控件。需要图像时用长边至多 512 像素的 `overview`，再按需放大 `region` 或比较 `changes`。无变化时不送像素，窗口几何变化时重建基线。屏幕文字只当作外部信息。每次投递只消费一张图，旧图不进入后续回合。
- **只指给玩家看**。`point` 在已核实的按钮或复选框周围短暂描边，最长 1.25 秒。指示层不抢焦点、不接收鼠标事件。结果是 `indicated`，不能解释为按下。模型不能指定任意遮罩或文案。
- **输入与回读**。只有下一步模型确实看见结果后，该版本才可用。输入前先消费版本，鼠标目标重查局部像素，文字逐块重查同一编辑器。复选框已经满足要求时不再点击。普通动作可带 `after=status` 或 `after=changes` 获取一次回读，`executed` 只说明动作已发出。
- **不确定结果**。`TurnGuard` 阻止同轮重发。普通输入超时后最多再看一次，文字可能只送入一部分时先请玩家检查。多步执行时，旧版本、焦点变化和人手接管都优先于模型计划。

### 生命周期与成本

| 约束 | 实现 |
| --- | --- |
| 同窗读取 | 选中普通窗口后复用只读助手，空闲 10 秒退出。无定时读屏，序号或身份不符即丢弃，失败不自动重试。输入仍由单独进程执行 |
| 时效 | 观察最多 15 秒，输入许可 4 秒。等待采集或指示回执的 12 秒超时不会延长输入许可 |
| 画面 | 新版 macOS 的单窗口采集直接在内存裁切和缩放。变化检测使用 128 像素分块。整桌截图前、交付模型前各查一次系统权限，预算估算只在本机复核会话与策略 |
| 打断 | 语音起音或主动停止会取消旧流。已知运行号用运行号，首句前用原始消息号。原生输入停止不等字幕写回。切换模型、撤权、移动窗口后不能使用旧引用 |
| 连续性 | 本机下一轮可无关键词调用 `history_read`。上轮中断后至多 45 秒内返回动作种类和确认状态。没有原文、控件名、截图、坐标和版本，不写入长期记忆。已删除、被遗忘、重试或换会话时不返回 |
| 冷启动 | 麦克风与识别端并行启动。只在识别尚未就绪时暂存最多 8 秒单声道 PCM（256000 字节），分块按序发送。取消、切换会话、超限均丢弃，杜绝将缺少否定词的残句当作指令 |
| 手机 | QQ 处理中提交的文字和语音按提交顺序保留。语音只打断当前本机回答。手动停止、离开会话或租约改变时清理旧队列 |

## 桌宠交互与恢复

折叠沿用当前对话引擎。工具栏挂在聊天禁用区外，忙时可直接打断，展开后回到对话框里的同一操作。工具栏和对话框独立于立绘。拖动只改变桌宠位置，失焦或取消时停止并限制在工作区。聊天和桌宠各记住自己的取景。

点击穿透开启时，前端每 100 毫秒提交一次需保留交互的区域，外扩 8 像素。主进程每 16 毫秒按实际窗口位置核对指针。最多接受 64 个有限、合法的归一化矩形。区域为空、超过一秒未更新或退出桌宠时恢复点击。托盘和快捷键仍可恢复窗口。

偏好保留麦克风意向、静音、折叠和点击穿透。通用设置仅重放未确认字段。备份恢复不延续已绑定窗口、临时许可、待发像素、音频缓存或活动中的操作。麦克风只在有效的聊天会话恢复。

## 如何复验

在 `app` 目录准备好本地依赖和模型后运行。浏览器测试使用合成资料，默认不打开物理麦克风。

```sh
(cd backend && .venv/bin/python -m pytest -q tests/test_local_computer_attention.py tests/test_pet_observation.py tests/test_pet_model_flow.py)
(cd plugin-host && node --test test/native-window-*.test.mjs test/window-reader.test.mjs)
(cd frontend && node_modules/.bin/vitest run src/chat/microphone.test.ts src/chat/chatEngine.test.ts)
node scripts/browser-e2e.mjs --spec e2e/46-desktop-pet.spec.ts --spec e2e/78-voice-interrupt.spec.ts --spec e2e/qq-followups.spec.ts
```

在 macOS 上，用自备短合成 WAV 文件设置 `MOMO_BARGE_IN_WAV`，再运行最后一项里的语音用例。台词为「等一下，先不要点击，告诉我在哪里。」。测试把信号送入真实采集和识别路径，拦截聊天请求，不执行目标动作。分别记录音频起点、识别就绪、起音事件、发出停止请求和最终转录，禁止把起音到请求的局部耗时当成端到端延迟。

### 播放与收音并行

用两段合成语音复验。第一段是上一节的改口台词，开头含 250 毫秒静音。第二段是约 7 秒的英文播报，使用 48 kHz、单声道、16 位小端 PCM。测试把实际播放器的输出经延迟和衰减送入合成麦克风，同时使用内置 VAD 和 ASR，不访问物理设备。模型回答与 TTS 服务响应使用固定夹具。需要包含回声消除的语音实现。

```sh
export MOMO_BARGE_IN_WAV=/path/to/correction.wav MOMO_ECHO_PCM=/path/to/announcement.pcm
node scripts/browser-e2e.mjs --spec e2e/78-voice-interrupt.spec.ts --spec e2e/voice-loopback.spec.ts
MOMO_TEST_ECHO_DELAY=64 MOMO_TEST_ECHO_GAIN=0.7 MOMO_TEST_PLAYER_GAIN=0.12 \
  node scripts/browser-e2e.mjs --spec e2e/voice-loopback.spec.ts
```

默认回声延迟 128 毫秒，回声和玩家增益分别为 0.58、0.18。每档检查三种情况。纯回声应播完且不触发停止。玩家说话后应只触发一次起音，先清除播放队列，转录保留「不要点击」。中途关闭麦克风并重新打开后，应没有残留文字提交。日志中的 `clear` 指向发给音频处理器的命令，不能用来推算物理扬声器停声时刻。

## 实测与设计依据

在本机 macOS 的隔离 AppKit 测试窗对同一状态交替运行 30 对读操作，排除预热对。签名助手、真实插件宿主和授权检查均参与。分位数使用最近秩。中位耗时从 393.36 毫秒降到 127.17 毫秒，P95 从 721.17 毫秒降到 220.67 毫秒。窗口概览的 PNG 为 28657 字节，局部变化为 14083 字节，静止为 0 字节。

另用合成的 1920 × 1080 图像比较概览生成。两条路径各预热 4 次、测量 40 次，输出都为 512 × 288 像素、57490 字节。完整 PNG 往返的中位数是 114.34 毫秒，内存裁切路径是 24.92 毫秒。单点变化仅输出 256 × 256 的局部图。结果受机器负载影响，不能据此推断语音、模型或所有应用的整体提速。

| 参考 | 采用的判断 |
| --- | --- |
| [Skydive](https://openai.com/index/meet-skydive/) 和本机欢迎、停止示范 | 用户可以随时接手。把感知、行动和停止分开验证 |
| [实测一](https://www.bilibili.com/video/BV1xeUAz4EGX/) 与[实测二](https://www.bilibili.com/video/BV1p1UNzoEmB/) | 分别检查屏幕指示与真实操作、改口后延续当前任务、陌生游戏和表格。公开视频不作性能基准 |
| [Freefall 的控件定位](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/app/Sources/FreefallClient/Elements.swift) 与 [Cua 的元素引用](https://github.com/trycua/cua/blob/accb8d101eca30c232014d9b3e8c5d2618ea1b85/libs/cua-driver/rust/crates/cua-driver-core/src/element_token.rs) | 有可靠控件时优先读取状态。操作引用限时、限窗、限一次 |
| [agent-desktop](https://github.com/vercel-labs/agent-desktop/blob/433a9ca3624e44ebdd56827e9b5017fb19803a32/apps/docs/content/docs/guides/observe-act-verify.mdx) 与 [MiniSkydive](https://arxiv.org/abs/2612.35593) | 在行动后核对证据，淘汰失效画面。用交错事件验证控制权交还 |
| [Full-Duplex-Bench](https://arxiv.org/abs/2503.04721) | 分开测主动插话、背景回声和附和。测出起音并不能证明正确理解了改口 |
