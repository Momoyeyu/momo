# 让 momo 开口说话

打字聊天和用麦克风说话都可以跳过语音合成。想听 momo 的声音，先准备一个能访问的 TTS 服务和一段你有权使用的录音。合成时，台词和参考录音会交给你选择的服务处理。

## 连接语音服务

1. 打开「设置 → 模型 → 语音合成」，选择 IndexTTS 或 GPT-SoVITS。
2. 填写管理页显示的服务地址和对应的 API 密钥。两个引擎分别保存地址和密钥。应用里填写的是合成密钥，管理密钥只用于管理页。
3. 上传一段清晰、没有背景音乐的单人录音。建议用 3–10 秒的 WAV，大小不超过 10 MB。使用 GPT-SoVITS 时，可以在「参考文本」填写录音里的原话。
4. 点地址旁的播放图标试听。对话里的语音跟随对话语言，界面可以用另一种语言。

如果管理页是 `http://192.168.1.20:19890`，IndexTTS 的地址是 `http://192.168.1.20:19890/index`，GPT-SoVITS 的地址是 `http://192.168.1.20:19890/gpt`。请换成你自己的服务地址。

试听正常却听不到对白时，检查对话工具栏里的语音开关和「设置 → 声音」下的语音音量。麦克风用于输入，和语音播放分开控制。

普通话录音也可以参考附带逐句转录的 [AISHELL-3](https://www.openslr.org/93/)。使用前请核对许可。

## 部署语音引擎

已经有可用地址和密钥就可以跳过这一步。自行部署需要配备 NVIDIA GPU 的 Linux x86_64 主机。按 [momo-tts 部署指南](https://github.com/Momoyeyu/momo-tts#readme)准备环境，在该仓库运行以下命令。

```sh
make deploy
```

默认数据目录是 `~/.local/share/momo-tts-data`。需要换盘时，可以在首次配置引擎前到管理页选择目录，也可以用 `make deploy DATA_ROOT=/path/to/data`。子目录由服务管理。

## 网页管理

打开终端打印的管理页地址，用服务器上 `~/.config/momo-tts/admin-key` 里的管理密钥登录。选定引擎和 GPU，准备模型，启动网关。设置一段 3–10 秒的单声道 PCM16 WAV 作验证音。GPT-SoVITS 还需选择语言并填写录音原话。发布并通过试合成后，把对应引擎的地址和合成密钥填入 momo。

管理页的局域网入口默认使用 HTTP。需要加密传输时，按部署指南配置 HTTPS。

## 用命令行管理

也可以直接在服务器上配置引擎。以 IndexTTS 为例，先用 `nvidia-smi -L` 查询 GPU UUID，再替换下方的 UUID 和录音路径。

```sh
make configure ENGINE=index GPU=GPU-your-device-uuid
make prepare ENGINE=index
make bootstrap ENGINE=index
make set-reference ENGINE=index REFERENCE=/path/to/reference.wav LANGUAGE=zh
make deploy ENGINE=index
make probe ENGINE=index OUTPUT_LANGUAGE=zh
```

GPT-SoVITS 使用 `ENGINE=gpt`，在 `make set-reference` 后加上 `PROMPT='录音原话'`。部署用的录音只用于验证，实际对话使用你在 momo 里选的录音。

查看状态、热重启或回滚时，用 `make status`、`make restart` 或 `make rollback`，并指定同一个 `ENGINE`。
