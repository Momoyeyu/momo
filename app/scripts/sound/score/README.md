# Phase & Presence

十二首原创室内配乐分为两个版本。游戏用 32 小节无缝循环，给对白留出空间。官网用 48 小节独立编曲，有引子、展开和结尾。母带为 48 kHz 双声道，循环版采用 FLAC，专辑版以 224 kbps MP3 提供试听。

| 场景 | 乐谱入口 |
| --- | --- |
| 标题、相遇 | [arrival.py](arrival.py) |
| 日常、深夜 | [hours.py](hours.py) |
| 轻快、安慰 | [companions.py](companions.py) |
| 晨间、傍晚 | [window.py](window.py) |
| 活泼的玩笑 · 抢半拍 | [early.py](early.py) |
| 再次见面 · 窗边第二把椅子 | [chair.py](chair.py) |
| 午后散步 · 借来的夏天 | [summer.py](summer.py) |
| 深夜长谈 · 灯还留着 | [lamp.py](lamp.py) |

[notation.py](notation.py) 记录音符、节拍和力度，[motif.py](motif.py) 与 [themes.py](themes.py) 组织乐句。[instruments.py](instruments.py) 分配乐器，[room.py](room.py) 生成环境声，[session.py](session.py) 完成声像、房间响度和分轨混音。游戏按场景切换曲目，语音出现时单独压低背景声。

再次从标题页回到聊天时，白天可听到《借来的夏天》，晨昏是《窗边第二把椅子》，夜间是《灯还留着》。打开设置或翻阅记录不会推进轮换。进入第二段持续高兴的对话时，《抢半拍》接替《小小跃迁》。玩家点歌优先，恢复自动选曲或返回标题页时取消锁定。

## 制作

在仓库根目录运行。请准备 Python 3.12、带 libmp3lame 的 FFmpeg、FLAC 工具集中的 metaflac 和足够的临时空间。首次制作从公共采样库获取一组乐器，游戏运行时不下载采样。

```sh
out=$(mktemp -d)
src=app/scripts/sound/score
python3 -m venv "$out/venv"
py="$out/venv/bin/python"
"$py" -m pip install numpy==2.5.5 scipy==1.18.1 soundfile==0.14.0 pyloudnorm==0.2.0 soxr==1.2.0 mido==1.3.3
"$py" "$src/bank.py" "$out/instruments" --workers 5
"$py" "$src/render.py" --bank "$out/instruments" --session "$out/session" \
  --public "$out/audio" --sfx app/frontend/public/audio/manifest.json
```

`session/game` 和 `session/album` 下按曲目保存乐谱、MIDI 和六条独立分轨。主旋律、应答、和声、节拍、空间和拟音使用 24 位 FLAC。渲染器重新读回分轨并验证求和误差小于 `1e-6`。不要把工作文件、乐器库和试听草稿加入安装包。

`audio/` 下的 `quality.json` 是制作报告。检查游戏版响度接近 −21.7 LUFS、专辑版接近 −19.4 LUFS。渲染器核对双声道接缝、真峰值、单声道折叠和编码后采样数。用耳机试听低音量对白、切换和首尾衔接后，更新 `app/frontend/public/audio/` 中的循环文件、专辑文件和 `manifest.json`，保留已有的 [WAV 音效](../foley/README.md)。网站与游戏的打包脚本分别取用专辑和循环文件。

## 播放与验证

制作时只给游戏版写入 FLAC 标准定位表。首段 24,576 帧，之后约每 2.73 秒一段，结尾至少保留一秒。内置曲目按 48 kHz 采样位置连续排程。切曲时先确认新文件完整，原来正在播放的曲目才会淡出。模组、无索引文件或无法独立解码分段的设备保留整首播放。

在 `app/` 运行 `node scripts/browser-e2e.mjs --spec e2e/66-soundscape.spec.ts --spec e2e/77-score-playback.spec.ts`。测试会逐样本比较整首和分段解码、四秒试听和多个排程接缝，并核对实际的交互音效和混音曲线。性能对比请分别看解码、缓存和设备输出，避免把首段解码耗时当作按键到扬声器的延迟。

## 来源

乐谱、编曲、合成声和环境拟音均为本项目制作。乐器录音取自 Versilian Studios 发布的 CC0 采样库 [VCSL](https://github.com/sgossner/VCSL/tree/c1ea7bcc3c7309650ab0da9d15c9cd1fbc4a4c7e) 和 [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE/tree/440300901dfe9275fd84e0b7763af1f8443ae62e)。[bank.py](bank.py) 固定版本并校验每个 Git blob。
