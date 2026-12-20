<p align="center">
  <img src="docs/assets/mascot/momo-presence-v2.png" width="220" alt="momo 原创三色剪影：藏在界面后的她">
</p>

<h1 align="center">momo</h1>
<p align="center"><strong>在这里，慢慢熟悉彼此。</strong><br>一款以相处、记忆与共同成长为方向的 AI 陪伴游戏。</p>

<p align="center">
  <strong>简体中文</strong> · <a href="README_EN.md">English</a> · <a href="README_JA.md">日本語</a>
</p>
<p align="center">
  <a href="https://momoyeyu.github.io/momo/">认识 momo</a> ·
  <a href="docs/usage/getting-started.md">开始指南</a> ·
  <a href="https://github.com/Momoyeyu/momo/releases">版本状态</a> ·
  <a href="CONTRIBUTING.md">一起参与</a> ·
  <a href="https://momoyeyu.github.io/momo-ui/">momo-ui</a>
</p>
<p align="center">
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml/badge.svg?branch=master" alt="应用检查状态"></a>
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml/badge.svg?branch=master" alt="官网检查状态"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/code-MIT-E7BE77?labelColor=28232E" alt="项目代码：MIT 许可"></a>
</p>

当前桌面源码提供连续滚动的中、英、日文设置。在「设置 → 定制 → 模组库」按需安装 QQ 或 Minecraft 的 Fabric 增强模组，也可以安装本地音乐、背景和[立绘模组](docs/development/portraits.md)。桌面和浏览器权限位于「操作」。这些改动随新版桌面发行包交付。 [官方模组](https://github.com/Momoyeyu/momo-plugin/releases/tag/v1.0.0)

## 从一句「今天过得怎么样」开始

不必准备一个好问题。和 momo 讲讲今天，听她接一句话，看她用表情和动作回应。下次回来时，名字、喜好和一起聊过的小事，可以留在记忆里。

momo 有一份稳定的核心人格，也为共同经历留出空间。我们希望做的是可以慢慢相处的游戏：你能回顾、存档、改变设置，也能决定哪些事值得记住。

<p align="center">
  <a href="https://momoyeyu.github.io/momo/"><img src="site/docs/public/media/first-meeting.png" width="100%" alt="夜晚的房间里，momo 想起了周六一起去看海的约定。"></a>
</p>
<p align="center"><a href="https://momoyeyu.github.io/momo/">在官网观看真实无声演示，翻一翻相处片刻</a></p>

<sub>画面录自开发版，使用 K1 和示例对白。公开版 v0.3.2 的画面有所不同。 [素材来源与说明](site/docs/public/media/asset-notice.txt)。</sub>

## 现在，可以怎样相处

| 体验 | 已有的内容 |
| --- | --- |
| **初次见面** | 主动打招呼、询问称呼，之后继续自己的对话。 |
| **文字或麦克风** | 打字，也可以直接说话；语音识别随应用提供。 |
| **有表情的回应** | 她会侧耳听、脸红，还能举起手里的信。连接语音服务后，可以听她说话。 |
| **记忆由你决定** | 查看、编辑或删除记忆，修正记错的小事。 |
| **留下与带走** | 对话回顾、存读档和数据导出 / 导入，保留可恢复的相处记录。 |
| **你的相处方式** | 开发版在「设置 → 定制」点选 K1 或 K2。界面和对话可分别选择中文、英语或日语。 |
| **一起玩 Minecraft** | 在 macOS 的聊天工具栏点手柄，选中正在玩的 Minecraft Java 窗口，就能问 momo「前面有什么？」。无需装模组，默认只看。还可以单独允许她走几步、跳跃或转头。 |

[在官网试听《Phase & Presence》](https://momoyeyu.github.io/momo/#soundtrack)，收录六首完整的原创器乐曲。

让长期相处更自然、让共同经历带来更细腻的回应，是接下来继续打磨的方向。当前可体验的能力以版本说明为准。

## 开始相遇

**[下载 macOS 版 momo v0.3.2](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_macos_arm64.dmg)** · [Windows x64](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_windows_x64.zip) · [Linux x64](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_linux_x64.tar.gz)

桌面包已在 Apple Silicon Mac、Windows 11 x64 和 Linux Mint 22.3 x64 上验证。Mac 需 macOS 14+，本地开发签名未经 Apple 公证。Linux 包在 glibc 2.39 环境验证。安装和校验见版本说明，从源码运行请读[开发指南](docs/development/migration.md)。

取得体验版后，从三件小事开始：

1. 在设置中填写兼容的对话服务地址、API key 和模型，然后测试连接。
2. 先打个招呼，或开启麦克风；文字聊天不要求部署语音合成服务。
3. 想听见声音时，再连接可选 TTS，提供自己有权使用的参考音频与对应文本。

对话会发送到你选择的模型服务；启用语音合成时，参考录音也会发给所选语音服务。项目不附带默认音色样本，第三方服务的费用与条款由对应服务决定。

| 你想了解 | 入口 |
| --- | --- |
| 第一次打开、模型与形象设置 | [初次见面](docs/usage/getting-started.md) |
| 参考音、语音连接与可选 GPU 部署 | [让 momo 开口说话](docs/usage/tts.md) |
| 记录在哪里，怎样备份与迁移 | [备份与迁移](docs/usage/data.md) |
| 从源码开发、运行与构建 | [开发指南](docs/development/migration.md) · [运行配置](docs/development/configuration.md) |

[Minecraft 陪玩指南](docs/usage/game-observation.md) · 游戏窗口模式按需看画面，不绑定单个版本。需要持续跟随、采集或建造时，可选用 Java 1.21.1 的 Fabric 增强模式。全屏时也能看到桌宠。

## 一起把这里变得更好

不只有代码能帮上忙。一次具体的体验反馈、一句更自然的翻译、形象与交互设计建议，都会让相处更好一些。

- **体验与反馈**：[报告问题或提出想法](https://github.com/Momoyeyu/momo/issues)，告诉我们发生了什么，以及你希望怎样相处。
- **文案、翻译与设计**：欢迎改进中文、英文、日文表达，或分享可以讨论的界面方案。
- **代码与工具**：界面、记忆体验、语音、可信拓展都可以参与，从 [贡献指南](CONTRIBUTING.md) 找到开发与验证入口。

## 致谢与许可

感谢 [AIRI](https://github.com/moeru-ai/airi) 等开源项目为 AI 角色与陪伴体验提供启发。开发版默认使用原创形象 K1，也可切换 K2。字体、语音识别、检索模型与语音服务都建立在各自的上游工作之上。

项目代码按 [MIT 许可](LICENSE.md) 提供。第三方模型、字体、依赖与展示素材遵守各自条款，仓库的 MIT 许可不替代它们。来源、许可与再分发注意事项见 [第三方声明](THIRD_PARTY_NOTICES.md)。
