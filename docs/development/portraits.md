# 立绘、演出和内容模组

玩家在「设置 → 定制」中点选 K1 或 K2。K1 为新资料和不受支持的旧选择提供默认值。K2 随设置持久化。切换只更新 `avatarId`。定制页的印章和对话预览里的邮票跟随已经显示的立绘。模组沿用原安装、校验、启停和卸载流程。

## 从台词到一张画

```mermaid
flowchart LR
    A[本地对话] -->|形象、版本、当前表情| B[固定演出提示]
    B --> C[Pi 模型输出]
    C --> D[流式分离 ACT 和台词]
    D -->|纯台词| E[语音和记录]
    D -->|字符位置与动作| F[字幕时钟]
    F --> G[当前回合的表情和道具]
    H[手记、语音输入、游戏状态] --> I[立绘舞台]
    G --> I
    J[当前形象的内置画稿] --> I
    K[已启用的内容模组] -->|仅替换对应图片| I
```

本地请求里的 `presentation` 形如 `{"avatarId":"momo-k1","revision":"1","expressionState":{"name":null,"intensity":0}}`。动作词表由[共享契约](../../app/backend/app/contracts/portraits.py)定义。玩家配置、图片名、模组文案不能更改词表。远端消息和没有舞台的请求不接收这套演出指令。

示例输出为 `<|ACT happy|>回来了，<|ACT curious|>今天去哪儿了？`。切句器移除指令，用 Unicode 码点记录位置。第一个表情在开头出现，第二个落在第 4 个码点之后。需要强度或同时配合道具时使用 `<|ACT {"expression":{"name":"shy","intensity":0.7},"motion":"open-journal"}|>`。音量、实际写入记忆和游戏操作仍由独立工具执行。

- [字幕时钟](../../app/frontend/src/chat/cueScheduler.ts)按实际显示进度投递。同一位置的表情取最后一条。不同位置即使同帧到期，也会交给[表情时钟](../../app/frontend/src/stage/expressionBeats.ts)依次画出。音乐和氛围各只执行一次，最后一个道具跟随相应的表情。
- [角色](../../app/frontend/src/portraits/portraitActor.ts)保留一次对话的画布、口型、取景与动作计时。更换服装时继续画旧稿，新的静止页和当前姿势解码完成后再交接。旧请求晚到也不能覆盖新选择。
- 表情优先于环境姿势。组合时先给情绪一个停顿，再切到道具图并保留脸红等细节。减少动态模式直接展示结果。回看记录不会重放工具调用。
- [画稿缓存](../../app/frontend/src/portraits/costume.ts)按需加载，保留常态、当前姿势等最多四页。关闭或替换模组时取消读取并释放对象 URL。更换图片不需要模型请求。

## 让表情跟上文字

玩家把文字速度拉到 100% 时，整句立即可读。一句里有多次表情变化时，每次从画布绘出该表情才开始计时，间隔按现有阅读时间分配，约 165–290 ms。未解码的图片最多等待 1 秒，明确失败就直接让位。最多缓存三个待演表情，超出时保留结尾。下一句、打断和退出优先。暂停不消耗演出时间。字幕、语音和显示回执无需等待表情。

## 哪些事会留在房间

本机有立绘且请求带有 `stageActivity: true` 时，Pi 只有在校验工具和当前会话后才发出开始信号。例如 `{"t":"tool_activity","kind":"recall","phase":"started"}`。这条通道只传类别和阶段，不带工具名、参数、原始结果、聊天正文或思考内容。检索得到的只是候选。界面用 `checked` 表示翻过记录，保留置顶书签，不画成功勾，也不推断回答是否正确。操作超过 180 ms 才切换道具姿势。手机手记和台词要求的表情有优先权。

| 玩家看见 | 判定依据 |
|---|---|
| 书本 | 本轮新增或修改的记忆已经可见。只查记录不会盖章 |
| 滑杆 | 设置确实写入且存在变化 |
| 眼睛 | 获得新的桌面或应用画面 |
| 链环 | 连接的 MCP 工具返回有效结果。失败、待处理和未确认的回执不计入 |
| 手柄 | 获得新的游戏画面，或当次提交的游戏动作被接受且完成 |

[工具回执](../../app/backend/app/services/stage_activity.py)产生候选项。只有当前会话确认整段答复展示完毕后，才会在 SQLite 的 `room.firsts.v2` 中加入对应类别。第一次会盖章，之后只在原位显示。旧版书本印记曾把查阅也计入。首次进入新版房间时，仅当仍能核实本机已展示过的记忆写入才沿用书本印记，其他种类不变。标记与权限无关。切换背景模组后仍能在手机记事本查看。

[显示回执](../../app/backend/app/services/presentation_receipts.py)以 `requestId` 去重。丢失响应时重试同一操作，服务端只回读结果。旧请求不会再次暂停、恢复或写入记忆。最近 64 个请求只在当前会话内保留标识、正文摘要及新增类别。切换会话或恢复备份会清空。

## 在桌面测试包里复验

在 `app/` 按[构建指南](migration.md)准备运行资源。只有 `build:tests` 的隔离测试包带 WebDriver。使用这个包运行，避免启动玩家正在用的安装版。

```sh
pnpm build:tests
MOMO_E2E_APP="$PWD/out/momo-darwin-arm64-test/momo.app/Contents/MacOS/momo" pnpm test:stage
```

Windows 命令见[原生验收](windows.md)。测试用临时资料、回环模型和示例船期服务。它检查满速双表情、置顶检索、真实记事、换装、MCP 和重启后的三枚印记。

开启动效时，测试会检查金色信封是否沿灯串向左折返。即使 CSS 报告了动画名称，压缩后的时长也可能为零，因此要核对可见位移。

测试还会从立绘画布取样，对比返回标题的第一张完整玻璃画面。取样避开对白遮挡、深色衣料与半透明轮廓。只检查画面不透明度会漏掉「房间还在，角色消失」这类问题。

macOS 的 WKWebView 可能在内嵌图片绘制前报告 SVG 已就绪。桌面壳通过 `stage_frame` 只取当前游戏 WebView 的舞台区域，纹理仅在内存中使用，无需录屏权限。其他平台继续使用 DOM 合成。玻璃开裂、分离和下落共用原有时间线。切页、缩放、切至后台或打开减少动态时，丢弃迟到的纹理。

[设置转场测试](../../app/frontend/e2e/35-scene-layers.spec.ts)在打开与返回时按同一时钟暂停画面，检查墨迹的展开、收拢和页面对位。WebView2 直接改变遮罩尺寸。WKWebView 对固定遮罩和内容做互逆缩放，避免逐帧重算越来越大的 SVG 滤镜。

Windows 首次打开设置时，GPU 初次绘制可能跨过墨迹展开的整个中段。[转场时钟](../../app/frontend/src/effects/settingsBloom.ts)让墨迹与光点共用原有 CSS 动画，每帧最多推进时长的 1/8，剩余动画按剩余时间追赶。正常用时 560 ms，640 ms 时请求结束。切到后台或启用减少动态会结束当前展开，返回与再次进入沿用原来的时钟。

复验时区分新资料、沿用资料重启和同一进程再次进入。用逐帧回调读取遮罩尺寸，检查连续展开且不倒放，避免逐帧截图阻塞绘制。[实窗验收](../../app/desktop/test/stage-smoke.mjs)在输入解锁后直接展开并收起语言选项，再返回检查角色画布与会话。

[浏览器专项](../../app/frontend/e2e/76-room-activity.spec.ts)额外覆盖切页、回执丢失、失败、减少动态与自定义背景。[会话测试](../../app/backend/tests/test_stage_activity.py)检查过期、重复及错序回执。

## 自制一套立绘

使用静态透明 PNG 或 WebP。选用 [K1](../../app/frontend/public/portraits/k1/) 或 [K2](../../app/frontend/public/portraits/k2/) 作对位参考，保留头部、嘴、眼睛和发夹位置。眨眼和口型按[原稿坐标](../../app/frontend/src/portraits/ink.ts)绘制。游戏内的图不带网站署名。

| 文件名，不含后缀 | 画面 | 尺寸 |
| --- | --- | --- |
| `listen` | 默认姿势与设置预览 | 1024 × 1536 |
| `happy`、`shy`、`pout`、`surprised`、`quiet`、`ear` | 开心、害羞、不服气、惊讶、担心、好奇 | 1024 × 1536 |
| `letter`、`notes`、`play` | 信封、手记、手柄 | 1024 × 1536 |
| `thumb` | 对话预览的头像邮票 | 156 × 156 |

只放需要替换的文件，一张也可以。下面的命令从仓库根目录运行，使用两张内置原稿演练打包与校验。想在本机看到差别，可以先换成自己的透明图片。需要准备开发环境中的 Python 依赖。

```sh
mkdir -p example/portraits/k1
cp app/frontend/public/portraits/k1/{listen,happy}.webp example/portraits/k1/
app/backend/.venv/bin/python app/scripts/pack-portraits.py example \
  --id example.wardrobe --name "My prints" --output example.momomod
```

包中 `manifest.json` 位于根目录，`kind` 为 `content`，每项资源声明 `type: portrait` 和相对路径，例如 `portraits/k1/listen.webp`。文件清单使用 SHA-256，解压后整个内容包最多 64 MiB。同一个槽位在同一包只能声明一次。多个已启用模组提供同一张图片时，按模组 ID 字典序取最后一个，缺图使用内置稿。停用后恢复下一份可用资源。

在「定制 → 模组库 → 获取模组」导入文件，切到「已安装」启用。检查选角、聊天、重启、停用和卸载。验收用例见 [舞台](../../app/frontend/e2e/64-portrait-stage.spec.ts)、[演出](../../app/frontend/e2e/65-portrait-reactions.spec.ts) 和 [模组](../../app/frontend/e2e/68-portrait-mod.spec.ts)。
