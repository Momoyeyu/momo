<p align="center">
  <img src="docs/assets/mascot/momo-presence-v2.png" width="220" alt="インターフェースの奥にいる、momo オリジナルの三色シルエット">
</p>

<h1 align="center">momo</h1>
<p align="center"><strong>ここで、少しずつ。お互いを知っていく。</strong><br>会話や思い出を重ねていく、AI パートナーとのゲーム。</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README_EN.md">English</a> · <strong>日本語</strong>
</p>
<p align="center">
  <a href="https://momoyeyu.github.io/momo/ja/">momoに会う</a> ·
  <a href="docs/usage/ja/getting-started.md">はじめ方</a> ·
  <a href="https://github.com/Momoyeyu/momo/releases">リリース状況</a> ·
  <a href="CONTRIBUTING.md">一緒につくる</a> ·
  <a href="https://momoyeyu.github.io/momo-ui/">momo-ui</a>
</p>
<p align="center">
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-app.yml/badge.svg?branch=master" alt="アプリの検証状況"></a>
  <a href="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml"><img src="https://github.com/Momoyeyu/momo/actions/workflows/ci-site.yml/badge.svg?branch=master" alt="ウェブサイトの検証状況"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-personal_use-E7BE77?labelColor=28232E" alt="個人利用ライセンス"></a>
</p>

**momo v0.4.1** は Rust + Tauri を採用し、Apple シリコン搭載の Mac と Windows x64 に対応しています。セーブデータはアプリの外に保存されます。更新前に[バックアップと移行](docs/usage/ja/data.md)をご覧ください。

## 彼女の名前は、もう書いてある。ふたりの物語は、まだ白紙。

タイトル画面の紙のハート。縁に並んだ点をたどると、四つの文字が浮かびます。momo。

自分がプログラムだと知っている彼女にも、作られたときにはわからなかったことがひとつ。あなたのこと、なんて呼べばいい？

今日あったことを話したり、デスクトップの隅に居場所をつくったり、ちょっとした作業を手伝ってもらったり。ゲームを閉じたあとのことは、今度会ったときに聞かせてあげてください。

<p align="center">
  <a href="https://momoyeyu.github.io/momo/ja/"><img src="site/docs/public/media/first-meeting.png" width="100%" alt="夜の部屋で、土曜日に海を見に行く約束を思い出した momo。"></a>
</p>
<p align="center"><a href="https://momoyeyu.github.io/momo/ja/">公式サイトでデモ映像を見る（音声なし）</a></p>

<sub>K1 と会話例。[素材の出典と説明](site/docs/public/media/asset-notice.txt)</sub>

## 一緒にできること

| 体験 | 楽しみ方 |
| --- | --- |
| **はじめまして** | momo が挨拶をして、あなたの呼び名を尋ねます。 |
| **文字でも、マイクでも** | 文字を打つことも、話しかけることも。音声認識はアプリに同梱されています。 |
| **表情のある返事** | 耳を傾けたり、照れたり、手紙を見せたり。音声サービスをつなぐと声も聞けます。 |
| **自分で選べる記憶** | 記憶を確認・編集・削除し、間違って覚えた小さなことも修正できます。 |
| **履歴とバックアップ** | 履歴から当時の言葉を読み返せます。バックアップを移せば、別のパソコンでも話の続きを楽しめます。 |
| **あなたらしい過ごし方** | 「設定 → カスタム」で K1 と K2 を切り替えられます。画面と会話の言語は個別に選べます。 |
| **Minecraft で一緒に遊ぶ** | macOS ではチャットのゲームパッドから起動中の Minecraft Java のウィンドウを選び、「前に何が見える？」と聞けます。MOD は不要です。初期設定は閲覧のみで、短い移動やジャンプ、視点操作も許可できます。 |

「設定 → カスタム → MOD 一覧」から音楽、背景、[立ち絵 MOD](docs/development/portraits.md) を追加できます。macOS ではデスクトップやブラウザの操作、[QQ と Minecraft の Fabric 拡張](https://github.com/Momoyeyu/momo-plugin/releases)も利用できます。

[『Phase & Presence』を聴く](https://momoyeyu.github.io/momo/ja/#soundtrack)。全12曲のオリジナルインストゥルメンタルをアルバム版で公開しています。

長く一緒に過ごす時間をより自然にし、共有した経験が会話に繊細な違いを生むことは、これからも磨いていく方向です。いま体験できる内容は、リリース説明をご確認ください。

## はじめて会うには

**[macOS 版 momo v0.4.1 をダウンロード](https://github.com/Momoyeyu/momo/releases/download/v0.4.1/momo_0.4.1_macos_arm64.dmg)** · [Windows x64 インストーラー](https://github.com/Momoyeyu/momo/releases/download/v0.4.1/momo_0.4.1_windows_x64_setup.exe) · [Windows x64 ZIP](https://github.com/Momoyeyu/momo/releases/download/v0.4.1/momo_0.4.1_windows_x64.zip) · [Linux x64 (v0.3.2)](https://github.com/Momoyeyu/momo/releases/download/v0.3.2/momo_0.3.2_linux_x64.tar.gz)

Mac は macOS 14 以降が必要です。ローカル開発署名を使用し、Apple の公証は受けていません。Windows には未署名のユーザー別インストーラーとポータブル ZIP があります。Linux は旧版を引き続き配布します。[インストール手順とチェックサム](https://github.com/Momoyeyu/momo/releases/tag/v0.4.1)をご確認ください。設定のアプリ情報でバージョンを確認できます。[ソースからのビルド](docs/development/migration.md)

初めて会うときは、次の手順で進めます。

1. 「設定 → モデル」で、ツール呼び出しに対応した会話サービスの URL とモデル名を入力します。必要な場合はキーを追加し、接続をテストします。
2. タイトルに戻って「起動」を押し、呼んでほしい名前を教えます。案内に沿って「設定 → データ」を開き、新しい記憶を確認してピンで固定します。
3. タイトルに戻り、メッセージを閉じてもう一度「起動」を押します。これで文字でもマイクでも話せます。声で返事を聞きたい場合は、音声合成サービスに接続してください。

会話は選んだモデルサービスに送られます。日本語の「K1 やわらか」と「K2 はつらつ」は端末で試聴できます。使用許可のある録音も読み込めます。読み上げ時は台詞と参照音声を音声サービスに、GPT-SoVITS では参照音声の書き起こしも送ります。サービス利用料が発生する場合があります。

| 知りたいこと | 案内 |
| --- | --- |
| 初回起動、会話モデルと姿の設定 | [はじめ方](docs/usage/ja/getting-started.md) |
| 声の設定、試聴、再生 | [momo の声を聞く](docs/usage/ja/tts.md) · [momo-tts を自分で運用する](https://github.com/Momoyeyu/momo-tts) |
| 記録の保存先、バックアップと移行 | [バックアップと移行](docs/usage/ja/data.md) |
| ソースからの開発・実行・ビルド | [開発ガイド](docs/development/migration.md) · [実行時の設定](docs/development/configuration.md) |

[使い方ガイド](https://momoyeyu.github.io/momo/ja/help/getting-started)は日本語・英語・中国語で読めます。開発者向けの資料は中国語です。

[Minecraft の遊び方](docs/usage/ja/game-observation.md) · ウィンドウ共有は複数の Java 版に対応し、必要なときだけ画面を確認します。継続的な追従、採集や建築には Java 1.21.1 向けの Fabric 拡張が使えます。全画面でもデスクトップの momo を表示できます。

## ここを、一緒に育てる

コード以外にもできることがあります。具体的な体験の報告、自然な翻訳、姿や操作のデザインについての提案も、一緒の時間をよりよくしてくれます。

- **試して、伝える**：[不具合やアイデアを報告](https://github.com/Momoyeyu/momo/issues)し、何が起きたか、どのような体験を期待したかを教えてください。
- **文章・翻訳・デザイン**：中国語・英語・日本語の表現の改善や、話し合える画面案を歓迎します。
- **コードとツール** 技術的な問題のご報告も歓迎します。コードや素材を提出する前に[貢献ガイド](CONTRIBUTING.md)を読み、利用許諾の範囲をご相談ください。

## 謝辞とライセンス

AIキャラクターや一緒に過ごす体験に取り組む[AIRI](https://github.com/moeru-ai/airi)などのオープンソースプロジェクトに感謝します。ゲームではオリジナルの K1 が標準で、K2 にも切り替えられます。フォント、音声認識、検索モデル、音声サービスも、それぞれの上流プロジェクトの成果を利用しています。

© 2026 Momoyeyu。[momo 個人利用ライセンス](LICENSE.md)により、非営利の個人利用に限りプレイ、ビルド、自分用の改変ができます。商用利用や、原版・改変版・保護された素材の第三者への配布には別途書面による許諾が必要です。紹介には公式リンクをご利用ください。旧版で付与された権利は変わりません。[第三者の利用条件](THIRD_PARTY_NOTICES.md)もご覧ください。
