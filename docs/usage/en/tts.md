# Giving momo a voice

You can type or use your microphone without setting up text-to-speech (TTS). To hear momo speak, you need a TTS service and a recording you have permission to use. Your chosen service receives the lines to read and the reference recording.

## Connect a voice service

1. Open **Settings → Models → Speech synthesis** and select IndexTTS or GPT-SoVITS.
2. Enter the service URL and its API key from the management page. Each engine keeps its own URL and key. Use the synthesis key in the app. The admin key is only for managing the service.
3. Upload a clear recording of one speaker with no music. A 3–10 second WAV file up to 10 MB works well. For GPT-SoVITS, you can also enter the words from the recording under **Transcript**.
4. Use the play icon beside the URL to listen. Spoken replies follow the chat language, which can differ from the interface language.

For a management page at `http://192.168.1.20:19890`, the example URLs are `http://192.168.1.20:19890/index` for IndexTTS and `http://192.168.1.20:19890/gpt` for GPT-SoVITS. Use your own server address.

If the preview works but replies are silent, check the voice toggle on the chat toolbar and the **Voice** level in **Settings → Sound**. The microphone controls input separately.

For Mandarin examples with transcripts, see [AISHELL-3](https://www.openslr.org/93/). Check its license before use.

## Host an engine

Skip this section if you already have a service URL and key. Self-hosting requires an x86_64 Linux machine with an NVIDIA GPU. Follow the [momo-tts setup guide](https://github.com/Momoyeyu/momo-tts#readme) and run this in the momo-tts repository.

```sh
make deploy
```

The default data folder is `~/.local/share/momo-tts-data`. To use another drive, choose a folder on the management page before configuring your first engine, or run `make deploy DATA_ROOT=/path/to/data`. The service organizes its own subfolders.

## Manage the service

Open the URL printed in the terminal. Sign in with the admin key from `~/.config/momo-tts/admin-key` on the server. Choose the engine and GPU, prepare the model and start the gateway. Use a 3–10 second mono PCM16 WAV for the deployment test. GPT-SoVITS also needs its language and transcript. Once the test passes and the engine is live, enter its URL and synthesis key in momo.

The default LAN endpoint uses HTTP. For an encrypted connection, see the HTTPS instructions in the setup guide.

## Use the command line

To configure IndexTTS from the server, run `nvidia-smi -L` to find your GPU UUID. Replace the UUID and the file path below.

```sh
make configure ENGINE=index GPU=GPU-your-device-uuid
make prepare ENGINE=index
make bootstrap ENGINE=index
make set-reference ENGINE=index REFERENCE=/path/to/reference.wav LANGUAGE=zh
make deploy ENGINE=index
make probe ENGINE=index OUTPUT_LANGUAGE=zh
```

For GPT-SoVITS, use `ENGINE=gpt` and add `PROMPT='exact transcript'` to `make set-reference`. This sample tests the deployment. For conversations, momo uses the recording you select in the app.

To check the service, restart it or roll back an update, run `make status`, `make restart` or `make rollback` with the same `ENGINE` argument.
