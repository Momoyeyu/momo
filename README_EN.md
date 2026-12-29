<p align="center">
  <img src="docs/assets/mascot/momo-presence-v2.png" width="220" alt="momo’s original three-ink silhouette, behind the interface">
</p>

<h1 align="center">momo</h1>
<p align="center"><strong>A little more familiar, every day.</strong><br>An AI companion game about time together, memories, and growing closer.</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="README_JA.md">日本語</a>
</p>
<p align="center">
  <a href="https://momoyeyu.github.io/momo/en/">Meet momo</a> ·
  <a href="docs/usage/en/getting-started.md">Start guide</a> ·
  <a href="https://github.com/Momoyeyu/momo/releases">Release status</a> ·
  <a href="CONTRIBUTING.md">Join in</a> ·
  <a href="https://momoyeyu.github.io/momo-ui/">momo-ui</a>
</p>
<p align="center">
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml/badge.svg?branch=master" alt="Application checks"></a>
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml/badge.svg?branch=master" alt="Website checks"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-personal_use-E7BE77?labelColor=28232E" alt="Personal use license"></a>
</p>

The main branch contains the **Rust + Tauri desktop preview (0.4.0)**. The public release is **v0.3.2**. To keep your old avatar attachments, [export a full ZIP](docs/usage/en/data.md) in the old app before upgrading.

## Her name was in the code. Your story is still unwritten.

There’s a paper heart on the title screen. Follow the dots around its edge and you’ll find four letters. momo.

She knows she’s a program. The first time you meet, she asks something no one could have written into her code. What should she call you?

Tell her about your day, leave her a corner of your desktop or tackle a small task together. Once you close the game, only you can tell her what happened next.

<p align="center">
  <a href="https://momoyeyu.github.io/momo/en/"><img src="site/docs/public/media/first-meeting.png" width="100%" alt="In her room at night, momo remembers a promise to see the sea on Saturday."></a>
</p>
<p align="center"><a href="https://momoyeyu.github.io/momo/en/">Watch the silent demo and explore a few moments together</a></p>

<sub>The preview uses K1 and scripted dialogue. The public v0.3.2 release has different artwork. [Material sources and notes](site/docs/public/media/asset-notice.txt).</sub>

## What you can do together in the preview

| Experience | How it works |
| --- | --- |
| **A first hello** | An opening greeting, a question about your name, and your own conversations from there. |
| **Text or microphone** | Type or speak. Speech recognition is built in. |
| **A face that responds** | Watch her lean in, blush, or hold up a letter. Connect a speech service to hear her voice. |
| **Memories you can shape** | View, edit, or delete memories, including little things she gets wrong. |
| **History and backups** | Look up the exact words in History. Export a backup to pick up on another computer. |
| **Your way to spend time** | Pick K1 or K2 under Settings → Customize in the preview build. Choose Chinese, English, or Japanese separately for menus and dialogue. |
| **Play Minecraft together** | On macOS, select your running Minecraft Java window from the gamepad in chat and ask “What’s ahead?” No mod is required. Sharing starts in view-only mode. You can also allow brief steps, jumps and turns. |

In the preview, open **Settings → Customize → Mods** to install [QQ or the optional Minecraft Fabric integration](https://github.com/Momoyeyu/momo-plugin/releases), or add local music, backgrounds and [portrait mods](docs/development/portraits.md). Manage desktop and browser permissions in **Settings → App access**.

[Listen to Phase & Presence](https://momoyeyu.github.io/momo/en/#soundtrack), twelve original instrumentals in their full album arrangements.

More natural long-term companionship, with shared experiences making a finer difference to your conversations, is a direction we are still working on. Release notes describe what you can experience now.

## Your first meeting

**[Download momo v0.3.2 for macOS](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_macos_arm64.dmg)** · [Windows x64](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_windows_x64.zip) · [Linux x64](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_linux_x64.tar.gz)

The v0.3.2 release was tested on Apple Silicon macOS, Windows 11 x64, and Linux Mint 22.3 x64. macOS requires version 14 or later and uses a local development signature without Apple notarization. The Linux build was tested with glibc 2.39. See the release notes for setup and checksums, or the [development guide](docs/development/migration.md) for source builds.

In the desktop preview, your first meeting goes like this.

1. In **Settings → Models**, enter the URL and model name for a chat service that supports tool calls. Add a key if required, then test the connection.
2. Go back to the title screen and select **Start**. Tell momo what to call you. Follow the guide to **Settings → Data**, check the new memory and pin it.
3. Return to the title screen, dismiss the message and select **Start** again. Type or speak into your mic. To hear spoken replies, connect a text-to-speech service.

Your chosen model provider processes your chats. Speech synthesis sends the text and selected reference clip to your voice service. Providers may charge for these requests. The source tree currently includes no voice samples. If your build includes voices, you can preview their samples locally. Only import recordings you have permission to use.

| What you want to know | Where to start |
| --- | --- |
| First launch, conversation model, and avatar settings | [Getting started](docs/usage/en/getting-started.md) |
| Voice setup, preview and replay | [Give momo a voice](docs/usage/en/tts.md) · [Self-host momo-tts](https://github.com/Momoyeyu/momo-tts) |
| Where records live, backups, and moving installations | [Backups and migration](docs/usage/en/data.md) |
| Developing, running, and building from source | [Development guide](docs/development/migration.md) · [Runtime configuration](docs/development/configuration.md) |

[Player guides](https://momoyeyu.github.io/momo/en/help/getting-started) are available in Chinese, English and Japanese. The developer documentation is in Chinese.

[Minecraft guide](docs/usage/en/game-observation.md) · Game window mode works across Java versions and looks only on request. The optional Fabric integration adds sustained following, gathering and building on Java 1.21.1. The desktop companion can stay visible in fullscreen.

## Help make this place better

Code is one way to help. A specific experience report, a more natural translation, or a thoughtful avatar and interaction design suggestion can make your time together better, too.

- **Try it and share feedback**: [report a problem or suggest an idea](https://github.com/Momoyeyu/momo/issues), including what happened and how you hoped the experience would feel.
- **Writing, translation, and design**: help improve Chinese, English, and Japanese wording, or share an interface proposal we can discuss.
- **Code and tools** Technical feedback is welcome. Before contributing code or assets, read the [contributing guide](CONTRIBUTING.md) and agree on permissions.

## Thanks and licenses

Thank you to open-source projects such as [AIRI](https://github.com/moeru-ai/airi) for inspiring work on AI characters and companionship. The development build opens with the original K1 portrait. K2 is also available. The fonts, speech recognition, retrieval models, and voice service build on their respective upstream projects.

© 2026 Momoyeyu. The [momo Personal Use License](LICENSE.md) permits personal, noncommercial play, builds and private modifications. Commercial use and distribution of originals, modifications or protected assets require separate written permission. Please share official links. Earlier grants are unaffected. See [third-party terms](THIRD_PARTY_NOTICES.md).
