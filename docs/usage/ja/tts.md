# momo の声を聞く

文字やマイクで話しかけるだけなら、音声合成（TTS）の設定は不要です。声で返事を聞くには、TTS サービスと、使用する権利のある録音を用意してください。音声を合成するときは、読み上げる台詞と参照音声が選んだサービスに送られます。

## 音声サービスに接続する

1. 「設定 → モデル → 音声合成」を開き、IndexTTS または GPT-SoVITS を選びます。
2. 管理画面に表示されたサービスの URL と API キーを入力します。エンジンごとに保存されます。アプリには合成用のキーを使います。管理用のキーは管理画面専用です。
3. 一人の声がはっきり聞こえる、BGM のない録音を選びます。長さは 3〜10 秒、サイズは 10 MB 以下の WAV がおすすめです。GPT-SoVITS では「書き起こし」に録音の内容も入力できます。
4. URL の横の再生アイコンで試聴します。読み上げには会話の言語が使われます。表示言語は別に設定できます。

管理画面が `http://192.168.1.20:19890` の場合、IndexTTS は `http://192.168.1.20:19890/index`、GPT-SoVITS は `http://192.168.1.20:19890/gpt` です。実際にはご自身のサーバーのアドレスに置き換えてください。

試聴できるのに返事が聞こえない場合は、会話ツールバーの音声ボタンと「設定 → サウンド」のボイス音量を確認してください。マイクは入力用で、音声の再生とは別に切り替えられます。

中国語の録音と書き起こしの例は [AISHELL-3](https://www.openslr.org/93/) で確認できます。使用前にライセンスをご確認ください。

## 自分でサーバーを用意する

接続先と合成用のキーがある場合は、この手順を飛ばせます。自分で用意する場合は NVIDIA GPU を搭載した Linux x86_64 のマシンが必要です。[momo-tts の導入手順](https://github.com/Momoyeyu/momo-tts#readme)に沿って環境を整え、momo-tts のリポジトリで次のコマンドを実行します。

```sh
make deploy
```

標準の保存先は `~/.local/share/momo-tts-data` です。別のドライブを使う場合は、最初のエンジンを設定する前に管理画面から保存先を選ぶか、`make deploy DATA_ROOT=/path/to/data` を実行します。サブフォルダは自動で作成されます。

## 管理画面を使う

ターミナルに表示された URL を開き、サーバー上の `~/.config/momo-tts/admin-key` にある管理用のキーでログインします。エンジンと GPU を選んでモデルを準備し、ゲートウェイを起動します。動作確認には 3〜10 秒のモノラル PCM16 WAV を使います。GPT-SoVITS では言語と書き起こしも必要です。デプロイと試聴が完了したら、エンジンの URL と合成用のキーを momo に入力します。

LAN の標準接続は HTTP です。暗号化する場合は、導入手順に沿って HTTPS を設定してください。

## コマンドラインで管理する

サーバー側で IndexTTS を設定する例です。`nvidia-smi -L` で GPU の UUID を確認し、以下の UUID と録音ファイルのパスを置き換えます。

```sh
make configure ENGINE=index GPU=GPU-your-device-uuid
make prepare ENGINE=index
make bootstrap ENGINE=index
make set-reference ENGINE=index REFERENCE=/path/to/reference.wav LANGUAGE=zh
make deploy ENGINE=index
make probe ENGINE=index OUTPUT_LANGUAGE=zh
```

GPT-SoVITS の場合は `ENGINE=gpt` を指定し、`make set-reference` に `PROMPT='録音の書き起こし'` を追加します。ここで指定する録音は動作確認用です。会話にはアプリで選んだ録音が使われます。

状態の確認は `make status`、再起動は `make restart`、以前のバージョンに戻すには `make rollback` を使います。いずれも同じ `ENGINE` を指定してください。
