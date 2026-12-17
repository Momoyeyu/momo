# 立绘、演出和内容模组

玩家在「设置 → 定制」中点选 K1 或 K2。K1 为新资料和不受支持的旧选择提供默认值。K2 随设置持久化。切换只更新 `avatarId`。定制页的印章和对话预览里的邮票跟随已经显示的立绘。模组沿用原安装、校验、启停和卸载流程。

## 从台词到一张画

```mermaid
flowchart LR
    A[本地对话] -->|形象、版本、当前表情| B[固定演出提示]
    B --> C[Pi 模型输出]
    C --> D[流式分离 ACT 和台词]
    D -->|纯台词| E[语音和记录]
    D -->|字符位置与动作| F[字幕时钟]
    F --> G[当前回合的表情和道具]
    H[手记、语音输入、游戏状态] --> I[立绘舞台]
    G --> I
    J[当前形象的内置画稿] --> I
    K[已启用的内容模组] -->|仅替换对应图片| I
```

请求只传 `{"avatarId":"momo-k1","revision":"1","expressionState":{"name":null,"intensity":0}}`。动作词表由[共享契约](../../app/backend/app/contracts/portraits.py)定义。玩家配置、图片名、模组文案不能更改词表。远端消息和没有舞台的请求不接收这套演出指令。

示例输出为 `<|ACT happy|>回来了，<|ACT curious|>今天去哪儿了？`。切句器移除指令，用 Unicode 码点记录位置。第一个表情在开头出现，第二个落在第 4 个码点之后。需要强度或同时配合道具时使用 `<|ACT {"expression":{"name":"shy","intensity":0.7},"motion":"open-journal"}|>`。音量、实际写入记忆和游戏操作仍由独立工具执行。

- [字幕时钟](../../app/frontend/src/chat/cueScheduler.ts)按实际显示进度投递。一次跳过多个位置时，同一通道采用最后的值。旧回合、无效名称不参与当前演出。
- [角色](../../app/frontend/src/portraits/portraitActor.ts)保留一次对话的画布、口型、取景与动作计时。更换服装时继续画旧稿，新的静止页和当前姿势解码完成后再交接。旧请求晚到也不能覆盖新选择。
- 表情优先于环境姿势。组合时先给情绪一个停顿，再切到道具图并保留脸红等细节。减少动态模式直接展示结果。回看记录不会重放工具调用。
- [画稿缓存](../../app/frontend/src/portraits/costume.ts)按需加载，保留常态、当前姿势等最多四页。关闭或替换模组时取消读取并释放对象 URL。更换图片不需要模型请求。

## 自制一套立绘

使用静态透明 PNG 或 WebP。选用 [K1](../../app/frontend/public/portraits/k1/) 或 [K2](../../app/frontend/public/portraits/k2/) 作对位参考，保留头部、嘴、眼睛和发夹位置。眨眼和口型按[原稿坐标](../../app/frontend/src/portraits/ink.ts)绘制。游戏内的图不带网站署名。

| 文件名，不含后缀 | 画面 | 尺寸 |
| --- | --- | --- |
| `listen` | 默认姿势与设置预览 | 1024 × 1536 |
| `happy`、`shy`、`pout`、`surprised`、`quiet`、`ear` | 开心、害羞、不服气、惊讶、担心、好奇 | 1024 × 1536 |
| `letter`、`notes`、`play` | 信封、手记、手柄 | 1024 × 1536 |
| `thumb` | 对话预览的头像邮票 | 156 × 156 |

只放需要替换的文件，一张也可以。下面的命令从仓库根目录运行，使用两张内置原稿演练打包与校验。想在本机看到差别，可以先换成自己的透明图片。需要准备开发环境中的 Python 依赖。

```sh
mkdir -p example/portraits/k1
cp app/frontend/public/portraits/k1/{listen,happy}.webp example/portraits/k1/
app/backend/.venv/bin/python app/scripts/pack-portraits.py example \
  --id example.wardrobe --name "My prints" --output example.momomod
```

包中 `manifest.json` 位于根目录，`kind` 为 `content`，每项资源声明 `type: portrait` 和相对路径，例如 `portraits/k1/listen.webp`。文件清单使用 SHA-256，解压后整个内容包最多 64 MiB。同一个槽位在同一包只能声明一次。多个已启用模组提供同一张图片时，按模组 ID 字典序取最后一个，缺图使用内置稿。停用后恢复下一份可用资源。

在「定制 → 模组库 → 获取模组」导入文件，切到「已安装」启用。检查选角、聊天、重启、停用和卸载。验收用例见 [舞台](../../app/frontend/e2e/64-portrait-stage.spec.ts)、[演出](../../app/frontend/e2e/65-portrait-reactions.spec.ts) 和 [模组](../../app/frontend/e2e/68-portrait-mod.spec.ts)。
