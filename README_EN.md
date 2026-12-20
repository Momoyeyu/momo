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
  <a href="docs/usage/getting-started.md">Start guide</a> ·
  <a href="https://github.com/Momoyeyu/momo/releases">Release status</a> ·
  <a href="CONTRIBUTING.md">Join in</a> ·
  <a href="https://momoyeyu.github.io/momo-ui/">momo-ui</a>
</p>
<p align="center">
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml/badge.svg?branch=master" alt="Application checks"></a>
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml/badge.svg?branch=master" alt="Website checks"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/code-MIT-E7BE77?labelColor=28232E" alt="Project code: MIT license"></a>
</p>

The current desktop source includes continuous settings in English, Chinese, and Japanese. Use Settings → Customize → Mod library to install QQ or the optional Minecraft Fabric integration, or install local music, backgrounds, and [portrait mods](docs/development/portraits.md). Desktop and browser permissions are under Actions. These changes will ship in a new desktop release. [Official mods](https://github.com/Momoyeyu/momo-plugin/releases/tag/v1.0.0)

## Start with “How was your day?”

You do not need a perfect question. Tell momo about your day, hear what she has to say, and watch her expressions and movements respond. When you return, your name, preferences, and little things you discussed can stay in memory.

momo has a consistent core personality, with room for shared experiences. We want to make a game you can settle into: revisit conversations, keep saves, change your settings, and decide what is worth remembering.

<p align="center">
  <a href="https://momoyeyu.github.io/momo/en/"><img src="site/docs/public/media/first-meeting.png" width="100%" alt="In her room at night, momo remembers a promise to see the sea on Saturday."></a>
</p>
<p align="center"><a href="https://momoyeyu.github.io/momo/en/">Watch real silent footage and turn through a few moments together</a></p>

<sub>The preview uses K1 and scripted dialogue. The public v0.3.2 release has different artwork. [Material sources and notes](site/docs/public/media/asset-notice.txt).</sub>

## What you can do together today

| Experience | Available now |
| --- | --- |
| **A first hello** | An opening greeting, a question about your name, and your own conversations from there. |
| **Text or microphone** | Type or speak; speech recognition comes with the app. |
| **A face that responds** | Watch her lean in, blush, or hold up a letter. Connect a speech service to hear her voice. |
| **Memories you can shape** | View, edit, or delete memories, including little things she gets wrong. |
| **Keep it, or take it with you** | Conversation history, saves, and data export / import for records you can restore. |
| **Your way to spend time** | Pick K1 or K2 under Settings → Customize in the preview build. Choose Chinese, English, or Japanese separately for menus and dialogue. |
| **Play Minecraft together** | On macOS, select your running Minecraft Java window from the gamepad in chat and ask “What’s ahead?” No mod is required. Sharing starts in view-only mode. You can also allow brief steps, jumps and turns. |

[Listen to Phase & Presence](https://momoyeyu.github.io/momo/en/#soundtrack), eight original instrumentals in their full album arrangements.

More natural long-term companionship, with shared experiences making a finer difference to your conversations, is a direction we are still working on. Release notes describe what you can experience now.

## Your first meeting

**[Download momo v0.3.2 for macOS](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_macos_arm64.dmg)** · [Windows x64](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_windows_x64.zip) · [Linux x64](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_linux_x64.tar.gz)

Desktop builds were tested on Apple Silicon macOS, Windows 11 x64, and Linux Mint 22.3 x64. macOS requires version 14 or later and uses a local development signature without Apple notarization. The Linux build was tested with glibc 2.39. See the release notes for setup and checksums, or the [development guide](docs/development/migration.md) for source builds.

Once you have a preview build, start with three small things:

1. Add a compatible conversation service URL, API key, and model in settings, then test the connection.
2. Say hello through text or your microphone. Text chat does not require a speech synthesis deployment.
3. If you want spoken replies, connect optional TTS and supply a reference recording you have the right to use, with its transcript.

Conversations are sent to the model provider you choose. When speech synthesis is enabled, your reference recording is also sent to your selected voice service. No default voice sample ships with the project; third-party services set their own prices and terms.

| What you want to know | Where to start |
| --- | --- |
| First launch, conversation model, and avatar settings | [Getting started](docs/usage/getting-started.md) |
| Reference audio, voice connections, and optional GPU deployment | [Voice setup](docs/usage/tts.md) |
| Where records live, backups, and moving installations | [Backups and migration](docs/usage/data.md) |
| Developing, running, and building from source | [Development guide](docs/development/migration.md) · [Runtime configuration](docs/development/configuration.md) |

The detailed guides currently contain the Chinese originals. The website and application offer Chinese, English, and Japanese.

[Minecraft guide](docs/usage/game-observation.md) · Game window mode works across Java versions and looks only on request. The optional Fabric integration adds sustained following, gathering and building on Java 1.21.1. The desktop companion can stay visible in fullscreen.

## Help make this place better

Code is one way to help. A specific experience report, a more natural translation, or a thoughtful avatar and interaction design suggestion can make your time together better, too.

- **Try it and share feedback**: [report a problem or suggest an idea](https://github.com/Momoyeyu/momo/issues), including what happened and how you hoped the experience would feel.
- **Writing, translation, and design**: help improve Chinese, English, and Japanese wording, or share an interface proposal we can discuss.
- **Code and tools**: work on the interface, memory experience, voice, or trusted extensions. The [contributing guide](CONTRIBUTING.md) links to development and validation instructions.

## Thanks and licenses

Thank you to open-source projects such as [AIRI](https://github.com/moeru-ai/airi) for inspiring work on AI characters and companionship. The development build opens with the original K1 portrait. K2 is also available. The fonts, speech recognition, retrieval models, and voice service build on their respective upstream projects.

Project code is available under the [MIT license](LICENSE.md). Third-party models, fonts, dependencies, and showcase materials retain their own terms; the repository’s MIT license does not replace them. See [third-party notices](THIRD_PARTY_NOTICES.md) for sources, licenses, and redistribution considerations.
