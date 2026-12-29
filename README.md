<p align="center">
  <img src="docs/assets/mascot/momo-presence-v2.png" width="220" alt="momo 原创三色剪影：藏在界面后的她">
</p>

<h1 align="center">momo</h1>
<p align="center"><strong>在这里，慢慢熟悉彼此。</strong><br>一款和 AI 一起聊天、做事、留下记忆的陪伴游戏。</p>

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
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-personal_use-E7BE77?labelColor=28232E" alt="个人使用许可"></a>
</p>

**momo v0.4.1** 采用 Rust + Tauri，支持 Apple 芯片的 Mac 和 Windows x64。存档与程序分开，更新或重装前请读[备份与迁移](docs/usage/data.md)。

## 她的名字早就写好了，你们的事还没有。

标题页有颗纸心，沿着轮廓读完，正好是四个字母。momo。

她知道自己是程序。第一次见面，她得问你一件写代码时还不知道的事。该怎么叫你？

你可以和她聊聊今天，给她留个桌角，或让她帮你把一件小事做完。关掉游戏以后发生的事，她要等你回来才知道。

<p align="center">
  <a href="https://momoyeyu.github.io/momo/"><img src="site/docs/public/media/first-meeting.png" width="100%" alt="夜晚的房间里，momo 想起了周六一起去看海的约定。"></a>
</p>
<p align="center"><a href="https://momoyeyu.github.io/momo/">在官网观看演示（无声）</a></p>

<sub>K1 与示例对白。[素材来源与说明](site/docs/public/media/asset-notice.txt)</sub>

## 可以怎样相处

| 体验 | 在哪里找到 |
| --- | --- |
| **初次见面** | 主动打招呼、询问称呼，之后继续自己的对话。 |
| **文字或麦克风** | 打字或直接说话。内置语音识别，可选[多语言轻纠错](docs/usage/tts.md#麦克风轻纠错)。 |
| **有表情的回应** | 她会侧耳听、脸红，还能举起手里的信。连接语音服务后，可以听她说话。 |
| **记忆由你决定** | 查看、编辑或删除记忆，修正记错的小事。 |
| **记录与备份** | 在记录里找回原话。导出备份，换台电脑也能接着聊。 |
| **你的相处方式** | 在「设置 → 定制」点选 K1 或 K2。界面和对话可分别选择中文、英语或日语。 |
| **一起玩 Minecraft** | 在 macOS 的聊天工具栏点手柄，选中正在玩的 Minecraft Java 窗口，就能问 momo「前面有什么？」。无需装模组，默认只看。还可以单独允许她走几步、跳跃或转头。 |

两端都能在「设置 → 定制 → 模组库」导入音乐、背景和[立绘模组](docs/development/portraits.md)。macOS 还支持桌面与浏览器操作，以及 [QQ 和 Minecraft 的 Fabric 增强模组](https://github.com/Momoyeyu/momo-plugin/releases)。在「设置 → 操作」管理权限。

[在官网试听《Phase & Presence》](https://momoyeyu.github.io/momo/#soundtrack)，收录十二首完整的原创器乐曲。

让长期相处更自然、让共同经历带来更细腻的回应，是接下来继续打磨的方向。当前可体验的能力以版本说明为准。

## 开始相遇

**[下载 macOS 版 momo v0.4.1](https://github.com/Momoyeyu/momo/releases/download/v0.4.1/momo_0.4.1_macos_arm64.dmg)** · [Windows x64 安装版](https://github.com/Momoyeyu/momo/releases/download/v0.4.1/momo_0.4.1_windows_x64_setup.exe) · [Windows x64 ZIP](https://github.com/Momoyeyu/momo/releases/download/v0.4.1/momo_0.4.1_windows_x64.zip) · [Linux x64 (v0.3.2)](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_linux_x64.tar.gz)

Mac 需 macOS 14+，采用本地开发签名，未经 Apple 公证。Windows 提供当前用户安装包和便携 ZIP，均未作代码签名。Linux 保留上一版下载。请查阅 [v0.4.1 安装与校验说明](https://github.com/Momoyeyu/momo/releases/tag/v0.4.1)，在「设置 → 关于」核对版本。源码构建见[开发指南](docs/development/migration.md)。

第一次见面时，可以这样开始。

1. 在「设置 → 模型」填写支持工具调用的对话服务地址、模型名和所需密钥，测试连接。
2. 回到标题，点「启动」，告诉 momo 怎么称呼你。跟随引导，到「设置 → 数据」核对并置顶这条记忆。
3. 回到标题，确认提示，再次启动。现在可以打字或用麦克风和她说话。想听她开口时，再连接语音合成服务。

对话会发送给你选择的模型服务。**K1 轻柔、K2 轻快**是两段日语参考音，可在本机试听或换成你有权使用的录音。朗读新回复时，语音服务会收到台词和参考音，GPT-SoVITS 还会收到参考音的逐字稿。外部服务可能收费。

| 你想了解 | 入口 |
| --- | --- |
| 第一次打开、模型与形象设置 | [初次见面](docs/usage/getting-started.md) |
| 参考音、试听、切换与回放 | [让 momo 开口说话](docs/usage/tts.md) · [自行部署 momo-tts](https://github.com/Momoyeyu/momo-tts) |
| 记录在哪里，怎样备份与迁移 | [备份与迁移](docs/usage/data.md) |
| 从源码开发、运行与构建 | [开发指南](docs/development/migration.md) · [运行配置](docs/development/configuration.md) |

[Minecraft 陪玩指南](docs/usage/game-observation.md) · 游戏窗口模式按需看画面，不绑定单个版本。需要持续跟随、采集或建造时，可选用 Java 1.21.1 的 Fabric 增强模式。全屏时也能看到桌宠。

## 一起把这里变得更好

不只有代码能帮上忙。一次具体的体验反馈、一句更自然的翻译、形象与交互设计建议，都会让相处更好一些。

- **体验与反馈**：[报告问题或提出想法](https://github.com/Momoyeyu/momo/issues)，告诉我们发生了什么，以及你希望怎样相处。
- **文案、翻译与设计**：欢迎改进中文、英文、日文表达，或分享可以讨论的界面方案。
- **代码与工具** 欢迎反馈技术问题。提交代码或素材前，请先阅读[贡献指南](CONTRIBUTING.md)并确认授权范围。

## 致谢与许可

感谢 [AIRI](https://github.com/moeru-ai/airi) 等开源项目为 AI 角色与陪伴体验提供启发。游戏默认使用原创形象 K1，也可切换 K2。字体、语音识别、检索模型与语音服务都建立在各自的上游工作之上。

© 2026 Momoyeyu。依照 [momo 个人使用许可](LICENSE.md)，你可以为个人非商业目的游玩、编译和自用修改。未经另行书面授权，不得商用或对外分发原版、修改版及受保护的素材。欢迎分享官方链接。旧版已授予的权利保持不变。第三方内容适用[各自的许可](THIRD_PARTY_NOTICES.md)。
