# momo 交互音效

`warm` 用纸页、枫木和软毡，`glass` 用薄瓷和玻璃。两套各有 16 种动作，每套轻触有 4 种落键声，共 38 个独立 WAV。全部由脚本合成，运行时只播放资源。

- **常用反馈** 先有指尖和键帽，十几毫秒后弹簧落座。连续轻触轮换 4 个变体，每次落键的音高、摩擦和回弹都有差异。发送轻于确认。
- **记忆** 置顶后的纸签伴随笔尖落下和 D5、A4。检索命中时以 E5、F♯5 回答。两段连起来就是配乐开头的四音。
- **转场** 进入对话，磁带机芯加速至 D4。返回标题时机芯减速。打开手机时音高上扬，收起时下行。
- **彩蛋** 时钟先响两次擒纵，再带出谐振。纸心有强弱两拍，短尾落回问句。

## 离线制作

使用 Python 3.12。从仓库根目录执行，产物默认留在临时目录。

```sh
out=$(mktemp -d)
src=app/scripts/sound/foley
python3 -m venv "$out/venv"
py="$out/venv/bin/python"
"$py" -m pip install numpy==2.5.5 scipy==1.18.1 soundfile==0.14.0 pyloudnorm==0.2.0
"$py" "$src/foley.py" "$out/production" > "$out/manifest.json"
"$py" "$src/audition.py" "$out/production" "$out"
"$py" "$src/verify.py" "$out" --exact > "$out/qa.json"
```

`production/` 内为 48 kHz、双声道、16 位 PCM。`previews/` 单独生成试听页的两个 5.275 秒片段。发布时将两处 WAV 放在 `app/frontend/public/audio/`，把生成的 JSON 对象写入该目录 `manifest.json` 的 **sfx 字段**，保留音乐与专辑信息。开发时可直接校验发布前的目录。

```sh
"$py" "$src/verify.py" app/frontend/public/audio
```

重做前后对照时，给 `audition.py` 追加 `--baseline 旧版音效目录`。旧版需有原来的 11 个 `warm-*.wav`。三段 18 秒的试听使用同一时间线，按前 10.45 秒的共同操作匹配响度。后半段旧版的发送和置顶按鼠标点击处理，检索、时钟和纸心留白。动作时间点见 `demo/timeline.json`。

## 调音与检查

`foley.py` 用 `BODIES` 定义每种材质的频率比、强度和衰减时间，由 `Scene.render` 编排动作。随机种子固定到材质和动作，新增音效不影响已有音效。响度目标在 `CUES`。以 pyloudnorm 的 400 毫秒窗测量，短音补静音到一窗。用其他仪表交叉验证时，尾部按最接近的 100 毫秒步长补足最后一窗。

`verify.py` 检查格式、时长、起音、单声道折叠、高频能量、记忆与转场的四音、预览对应关系和轻触变体。单音峰值用四倍过采样估计，限制为 −8 dBTP。压力用例包含 100 次连按、48 次切换和 4 路同拍，按原始电平叠加。`--exact` 逐样比较重新渲染的 PCM，适合同一构建环境。不同平台数学库可能产生量化末位差异。
