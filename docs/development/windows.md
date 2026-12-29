# Windows 桌面验证

## Rust 构建

在原生 Windows x64 使用 Rust stable、WebView2、Node 24、pnpm 和带 SQLite 的 Python。优先使用已安装的 MSVC 构建工具与 Windows SDK。项目另测了使用 MinGW 和独立 Rust GNU 工具链的路径。WebView2 的动态加载器随 GNU 构建的可执行文件一起交付。在使用 UCRT GCC 的机器上，GNU Rust 工具链可用 `RUSTFLAGS` 和 `RUSTDOCFLAGS` 同时指定 `-C link-self-contained=yes`，使常规构建与文档用例使用匹配的启动对象。保留旧资料根和独立的 `WebView` 子目录。

按照[开发指南](migration.md)制备后端、离线模型和 Node，跳过仅限 macOS 的 QQ 解码器构建。执行 `pnpm build` 生成 `out/momo-win32-x64.zip` 和 `target/release/bundle/nsis/` 下的当前用户安装包。打包检查同时核对主程序、随包 DLL 和冻结后端。用 `pnpm build:tests` 制备带 WebDriver 的独立测试包。正式版本和测试包分开保存。

## 初见与窗口

从解压目录运行主程序。将 `MOMO_DESKTOP_DATA_DIR` 指向本次新建的临时目录。只在检查重启和单实例时重复使用同一测试目录。保留玩家原有的资料和安装。

| 场景 | 可核对的结果 |
| --- | --- |
| 初见 | 在 960 × 540 窗口以 125% 和 150% 各跑一轮。优先用系统原生缩放，单独记录 WebView2 模拟缩放的结果。中文、英文和日语下拉均可选。模型帮助、语音设置不盖住输入和按钮。长称呼显示完整，点图钉后重开仍置顶。 |
| 操作与模组 | 权限区明确提示平台限制。没有 macOS 的录屏与辅助功能入口。QQ 和 Minecraft 标为不兼容。损坏记录无法阻止首次设置。 |
| 全屏与单实例 | 主窗口按 F11，确认标题栏消失。再次启动，原窗口保持全屏。再按 F11，标题栏和原来的可用区域恢复。连续切换三轮。另用系统默认缩放，核实窗口覆盖整个显示器。 |
| 桌宠 | 将普通窗口切换至桌宠，展开、收起并重新展开对话框。工具栏与输入框互不遮挡。开启鼠标穿透后再启动一次，原窗口恢复可操作状态，画布和会话保持不变。 |
| 退出 | 从标题页退出，记录关闭耗时。记录本次启动的后端与编码进程 ID，退出后确认它们都已结束。同一目录可重开，设置、称呼、手记和角色保持一致。 |

[Rust 窗口控制器](../../app/src-tauri/src/window.rs)在全屏前保存物理坐标和内容尺寸，退出全屏后按当前可用区域复位。用本次测试窗口的真实 F11 操作检验进入和还原。页面合成键盘事件会被忽略。

### 演出与持久化

在 `app` 目录执行。先装好锁定依赖并运行 `pnpm build:tests`。测试用隔离资料，两个服务端都是本机固定应答。进程、Pi 工具循环、立绘、SQLite 和 MCP 客户端都走正式程序。

```powershell
$env:MOMO_E2E_APP = (Resolve-Path '.\out\momo-win32-x64-test\momo.exe').Path
node desktop/test/stage-smoke.mjs
```

只查阅记忆不产生印记。确认写入、换装和调用示例工具分别留下书本、滑杆和链环。回到房间仍是同一次会面，重启后保留 K2 和三枚印记，工具没有重复执行。

## 冻结包复验

在 Windows x64 构建机上，从同一提交的 `app` 目录执行。使用构建后端的原生 Python 环境和 Node 24，路径指向解压后的 `momo.exe` 同级 `resources`。检查只使用临时合成资料，不读取玩家存档。

```powershell
$resources = (Resolve-Path '.\out\momo-win32-x64\resources').Path
.\backend\.venv\Scripts\python.exe scripts\audit-windows.py $resources --installed
.\backend\.venv\Scripts\python.exe scripts\smoke-frozen.py $resources
```

| 检查 | 通过条件 |
| --- | --- |
| 依赖 | PE 导入和延迟导入完整，VC 运行库校验通过，后台实际加载包内 ONNX Runtime |
| 记忆 | 在含空格与中文的目录新增置顶记忆，E5 和 sqlite-vec 就绪。中日英混合文本编辑后 ID 与置顶不变，索引重新匹配。删除后记忆和索引均归零 |
| 平台 | 设置报告电脑、浏览器和 Minecraft 原生集成不可用，未暴露授权入口。旧配置也不能重新启用 |
| 语音与退出 | 静音帧正常结束。关闭应用通信后驱动在 18 秒内退出，同目录再次启动不被旧进程占用 |

[Rust 进程管理](../../app/runtime/src/process.rs)为每个子进程绑定 Windows Job Object。正常退出先允许后端通过私有管道结束事务，超时只处理由本次启动持有的进程及其子树。复验时确认应用、后端、WebView2、Node 与按需启动的编码进程全部退出。

`smoke-frozen.py` 覆盖索引生命周期。排序、隐藏受众、撤销和编辑的断言分别在 `backend/tests/test_memory_recall.py` 和 `backend/tests/test_local_embedding.py` 中，不能由冻结包启动成功推断。

## 模组与插件宿主

同一条 `smoke-frozen.py` 会从桌面通信入口读取官方目录、导入自带的内容包，再启用、停用、卸载它。最后用本机 Node 临时模拟一个 MCP 服务，检查带空格和中文的工作目录、相对脚本、空参数，以及探测返回后该服务的 PID 已退出。测试不连接真实 QQ 或游戏。Node 构建环境用于测试驱动，Pi 和模组使用包内版本。用户配置的本地 MCP 服务仍需相应的可执行文件。

| 能力 | Windows 桌面包的预期 | 实机核对 |
| --- | --- | --- |
| QQ 与 Minecraft 官方模组 | 目前签名包仅声明 `darwin-arm64`。Windows 官方目录显示不兼容，不下载、不加载，不暴露 QQ 手机入口或游戏操作。 | 从空白资料打开模组库。复查迁入的 Mac 配置不会激活模组，原记录保持不变。 |
| 本地背景、音乐、立绘 | 支持清单声明 `*` 或当前平台的内容包。单个损坏记录不阻塞首次设置和其他模组。 | 开启及停用范例音乐包，重启后核对。用合成损坏记录复测列表。重新导入校验通过的同 ID 包后应保持关闭。 |
| MCP | 支持 stdio、Streamable HTTP、SSE。应用退出会关闭自有连接。网络请求是否已在服务端执行需要另查。 | 本地命令、参数、工作目录分别保存。路径含空格时使用独立命令字段和 JSON 参数数组。检查临时探测结束、撤销和重复启停后对应 PID 都已退出。 |

只复验插件时可在构建机的 `app` 目录运行以下隔离用例。测试包使用已安装的锁定依赖。第一条会启用本机回环服务与测试子进程。第二条包含 Mac 资料切换到 Windows x64 和 ARM64 的模拟，不能代替原生打包验证。

```powershell
node --test --test-concurrency=1 plugin-host/test/packaged-mcp.test.mjs plugin-host/test/plugin-disposal.test.mjs plugin-host/test/host-shutdown.test.mjs
.\backend\.venv\Scripts\python.exe -m pytest -q backend/tests/test_mods.py backend/tests/test_native_queries.py backend/tests/test_extend.py
```

QQ 原生昵称、备注和收藏预览的证据来自 Mac 只读验证。合成消息测试覆盖通道和界面。真实好友收件和真实群内身份需要单独核对，不能用目录的兼容性结果替代。

## 音频与麦克风

在和构建产物配套的源码目录 `app` 下运行，使用 Node 24 和项目锁定的依赖。先运行 `pnpm build:tests`。下列命令使用临时存档、合成测试句和静音输出，不访问物理麦克风，不更改玩家设置。

```powershell
$env:MOMO_E2E_APP = (Resolve-Path '.\out\momo-win32-x64-test\momo.exe').Path
node desktop/test/audio-smoke.mjs
```

基础检查会通过应用协议解码全部 12 首配乐和 38 个音效，核对采样率、帧数与声道。随后用 22.05 和 32 kHz 信号驱动正式播放处理器，核对非静音输出、回放一致性和尾部静音。应用还会通过原生通道分别输入静音和只含两个孤立量化点的 PCM，要求两次都只有 `ready` 与 `finalized`。

另备 0.35–10 秒、2 MB 以内的单句合成 WAV。下面的示例使用系统已安装的英语语音，生成的文件只在本次检查期间存在。没有英语语音时可直接传入授权的单句测试 WAV 和预期关键词。输入测试只能有一次起音、一个带序号的最终文本和一次结束事件。未提供 WAV 时报告 `SKIP`。

```powershell
Add-Type -AssemblyName System.Speech
$wav = Join-Path ([IO.Path]::GetTempPath()) ("momo-audio-" + [guid]::NewGuid() + ".wav")
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    $english = $speaker.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'en-*' } | Select-Object -First 1
    if (-not $english) { throw 'Provide a synthetic WAV or install an English voice.' }
    $speaker.SelectVoice($english.VoiceInfo.Name)
    $speaker.SetOutputToWaveFile($wav)
    $speaker.Speak('Please stop for a moment.')
    $speaker.SetOutputToNull()
    node desktop/test/audio-smoke.mjs $wav stop
    if ($LASTEXITCODE -ne 0) { throw 'Packaged speech check failed.' }
} finally {
    $speaker.Dispose()
    if (Test-Path -LiteralPath $wav) { Remove-Item -LiteralPath $wav }
}
```

在线语音合成另用 `pnpm test:voice <服务根地址> <密钥目录> <参考音.wav> <台词.txt>`。密钥目录只供本次验收使用，内含 `gpt-key` 和 `index-key` 两个纯文本文件。测试要求两个引擎已部署且空闲，地址使用 HTTPS 或本机回环 HTTP，不带 `/gpt` 或 `/index` 后缀。检查启动预热、试听、对话、回放、来回切换和退出释放。服务实际执行合成，对话模型由本地固定应答代替。请将硬件拾音、扬声器听感和真实网络验收分别记录。

要复测播放时开麦，在执行同一条 `pnpm test:voice` 命令前设置环境变量 `MOMO_TEST_VOICE_LOOPBACK`。PowerShell 示例为 `$env:MOMO_TEST_VOICE_LOOPBACK = 'during'`。两轮都使用真实合成、静音输出和数字回送，不会打开硬件麦克风。

| 值 | 开麦时机 | 回送延迟与增益 | 可选改口增益 |
| --- | --- | --- | --- |
| `before` | 先开麦，再发送 | 64 ms，0.70 | 0.12 |
| `during` | 首个有声窗口至少 380 ms 后开麦 | 128 ms，0.58 | 0.18 |

纯回声测试要求每个引擎至少收到 11 个有声采集包。语音播完后继续采集超过 1 秒，起音与转写次数都应为零。静音回送会判失败。

可同时设置 `$env:MOMO_BARGE_IN_WAV`，指向 1–10 秒、2 MB 以内的合成 WAV，台词为「等一下，先不要点击，告诉我在哪里」。每个引擎额外跑两次播放。采集到至少 18 个有声回送包后，趁合成语音仍在播放时加入改口。

- 起音事件派发时应立即清空播放队列，最终只提交一次带「不要点击」的文字，核对序号及对话记录。
- 起音后立即关麦再打开，等待超过 1 秒，不能收到旧转写或新增对应的聊天记录。

检查后用 `Remove-Item Env:MOMO_TEST_VOICE_LOOPBACK, Env:MOMO_BARGE_IN_WAV -ErrorAction SilentlyContinue` 清除测试变量。固定采样率和播报素材的交叉验证见[浏览器回送](voice-input.md#浏览器回送)。

## v0.3.0

Electron x64 包由原生 Windows 环境构建。使用 WSL 时只用它传输文件或启动任务，避免将 Linux 版 Python 或 Node 混入发行包。解压完整的 ZIP 后运行 `momo.exe`，无需安装器。

- 使用 Windows Python 冻结后端，`prepare-windows.py` 检查本地依赖并补齐 VC runtime。离线复用旧构建时只允许 `--audited-runtime` 从带清单的旧产物中取 SHA-256 验证通过的 VC DLL 与许可证，不复用旧业务后端。
- `prepare-plugin-runtime.py` 根据平台准备固定校验值的 Node 24.11.0，支持 `--node-archive`；Windows 使用 `npm.cmd`，不编译 macOS Swift helper。
- 资源检查只在 macOS 要求原生 helper 与 QQ manifest。Windows 的原生 QQ、电脑观察/操作及依赖 Unix 会话的 Minecraft 适配明确不可用，不展示可启用的假入口。
- 退出先正常关闭后端输入；超时兜底只对本应用持有的 PID 执行 `taskkill /PID … /T /F`，不按端口或名称杀其他服务。

本轮通过：冻结后端实际 E5/sqlite-vec、SenseVoice/VAD、鉴权、中文数据路径和 EOF 退出；原生 Electron 包 title、intro、settings、Boot/Live2D、使用本地测试 provider 的对话、设置持久化、单实例和退出后端口关闭。没有用浏览器开发服务器替代原生产物测试。

边界：本版没有商业代码签名；真实远端模型/TTS 服务、原生 QQ、computer use、真实 Minecraft 和强制崩溃/系统关机等场景不在本轮 Windows 验证范围。普通退出已验证不代表所有异常终止都已覆盖。

## v0.3.2

原生 Windows 11 x64 从源码完成 Electron、前端和冻结后端构建。Forge 在 Windows 打包阶段将已审计的 VC++ 运行库复制到 `momo.exe` 同级目录；`audit-windows.py --installed` 从包内的 `resources` 检查该位置和后端完整依赖。Windows 测试使用系统原生路径，后端退出与 `taskkill` 交错时等待真实进程退出事件。

从发布 ZIP 解压后，通过 PE 审计和原生验收。覆盖首次启动、设置、Live2D、测试会话、配置持久化、单实例和后端退出。冻结后端实测了 SenseVoice/VAD、E5/sqlite-vec、Unicode 数据目录与请求鉴权。v0.3.2 的 Windows 包包含退出和 CRT 修复，平台精确源码提交见同一 Release 的 `build-info.json`。
