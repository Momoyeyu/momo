# 构建和验证 momo 桌面版

从仓库的 `app/` 目录运行命令。Tauri 负责系统 WebView 和窗口，Rust 内核管理私有二进制通道、会话、设置与子进程。Pi 和插件分别通过随包的 Node 运行。Python 工作进程负责领域服务、推理与媒体。独立 Web 开发版继续使用独立资料和 HTTP 接口。

[运行时分工与数据流](module-refactor.md) · [角色演出与立绘模组](portraits.md) · [配置](configuration.md) · [macOS 本机签名](local-macos-signing.md)

## 准备 macOS arm64 候选包

构建环境需要 Rust 1.94 以上的 stable 工具链、Node 24、pnpm 12.6.0、uv、项目锁定的 Python 和 Xcode 命令行工具。请准备已获许可的离线 ASR 和向量模型归档。归档来源及校验方法见[模型资源说明](../../app/backend/resources/README.md)。安装后的玩家无需单独安装这些开发工具。

```sh
cd app
pnpm install --frozen-lockfile
(cd backend && uv sync --frozen && uv pip install pyinstaller==6.20.0)
(cd frontend && pnpm install --frozen-lockfile --ignore-workspace)
node scripts/python.mjs prepare-models.py /path/to/momo-resources.zip
pnpm prepare:runtime
uv run --no-project --with meson==1.13.1 --with pkgconf==3.0.7.post0 --with ninja==1.13.0 backend/.venv/bin/python scripts/prepare-qq-media.py
pnpm build:backend
pnpm check:architecture
pnpm test:shell
node scripts/python.mjs smoke-frozen.py resources
pnpm build:macos
```

`prepare:runtime` 从项目锁文件构建 Pi 和 MCP 宿主，按目标平台校验 Node 24.24.0 压缩包并只收录可执行文件和许可。离线准备时可传 `pnpm prepare:runtime --node-archive /absolute/path/to/archive`。QQ 和 Minecraft 由独立的签名模组提供。

`pnpm build` 调用 Tauri CLI，并在临时目录里组装已冻结的后端、模型、辅助程序和运行时。构建步骤逐采样校验音效，排除试听页和 OST，验证包内软链接，macOS 最后使用稳定的本地签名。产物位于 `out/momo-darwin-arm64/momo.app`，同时提供 ZIP 和 DMG。Windows 使用 [Windows 验收流程](windows.md)，Linux 使用 [Linux 验收说明](linux.md)。

### macOS 的 QQ 媒体解码器

开发环境的 PyAV 用于制作测试片段和压缩游戏音效。macOS 随包的媒体子进程使用[独立构建](../../app/scripts/prepare-qq-media.py)，从上游源代码编译 PyAV 17.1.0 和 FFmpeg 8.1.4，并使用 dav1d 1.5.3。FFmpeg 使用 LGPL 2.1 或更高版本的动态库，不包含 x264、x265 或网络协议。Windows 没有原生 QQ 集成，发行包不带这个解码器。

脚本会核对三个源码包的 SHA-256，也可以事先把它们放在 `app/target/downloads/`。发布 macOS 版时，应同时提供未经修改的 FFmpeg 源码压缩包与构建脚本。构建参数、LGPL 全文和 dav1d 声明位于安装包的 `Contents/Resources/backend/licenses/FFmpeg/`。

要测试修改版 FFmpeg，可在自己的开发副本中替换对应的源码和校验值，保持动态库主版本及 ABI 一致，再运行上面的解码器制备、后端冻结和桌面构建步骤。可使用自己的开发签名，也可设置 `CSC_NAME=-` 生成临时签名的开发包。用 `MOMO_DESKTOP_DATA_DIR` 指向全新的测试目录，避免覆盖原来的程序或玩家存档。

## 日常改动与增量编译

| 改动 | 最短反馈路径 |
| --- | --- |
| SDK 或内核 | `cargo test --locked -p momo-sdk -p momo-runtime`，无需安装 WebView 开发依赖或准备模型 |
| 纯界面 | 在 `frontend/` 运行 `pnpm dev` 或 `pnpm test`。浏览器只连接隔离开发服务 |
| 窗口、桌宠、IPC | 首次运行 `pnpm build:shell` 制备界面，随后用 `cargo check --locked -p momo-desktop --features custom-protocol` 和 `cargo run --locked -p momo-desktop --features custom-protocol` 迭代 |
| Python、Pi、模组宿主 | 改动对应端后重跑 `pnpm build:backend` 或 `pnpm prepare:runtime`，再跑 `node scripts/python.mjs smoke-frozen.py resources` |

开发配置启用增量编译并仅保留行号调试信息。Cargo workspace 复用同一目标目录。按需添加 `--timings` 查看 `target/cargo-timings/`。不必在每次 Rust 编辑后重打模型、重签或重建 DMG。

桌面与 Web 各自生成界面。桌面构建先在临时目录压缩并校验音频，再按内容摘要选定一份完整的界面。每次 Rust 编译固定使用一份，其他构建可同时制备下一份。内容相同会保留原来的构建标记，文件系统支持时用硬链接复用未改变的资源。历史产物位于 `target/renderer/`，随 `cargo clean` 清理。

调整 Rust 依赖后，检查新增依赖的许可和目标平台，更新[桌面许可清单](../../app/desktop/notices/RUST-NOTICES.txt)。使用 `cargo install cargo-about --version 0.9.3 --features cli --locked` 安装生成器，然后在 `app/` 运行 `cargo fetch --locked` 和 `pnpm notices:rust`。普通开发和打包直接使用仓库中的清单。

## 原生验收

`pnpm dev` 使用独立开发资料。正式资料位于系统应用配置目录的 `momo/` 下，开发资料位于 `momo-development/` 下。`MOMO_DESKTOP_DATA_DIR` 可为一次启动指定独立目录。资料锁防止两个进程同时写入同一份数据库。

`pnpm build:tests` 生成单独的测试包。仅该构建包含本机 WebDriver，且启动时要求独立资料目录。普通构建不包含驱动。测试脚本按次分配回环端口与临时资料，使用本地固定应答，不进入玩家存档。测试包仅用于验证，勿安装或分发。

```sh
pnpm build:tests
export MOMO_E2E_APP="$PWD/out/momo-darwin-arm64-test/momo.app/Contents/MacOS/momo"
pnpm test:native
pnpm test:stage
pnpm test:audio /absolute/path/to/synthetic.wav stop
```

`test:native` 验证单实例、独立重启、桌宠、偏好、备份及附件恢复。测试可接收签名模组目录，核对安装、启用和卸载，不向真实 QQ 发送消息。`test:stage` 走真实 Pi 和 MCP 通道，验收工具回执及印记。音频与 GPU 专项见 [配置与验收](configuration.md)，Web 入口另跑 [浏览器回归](../../app/frontend/e2e/README.md)。

验证尚未进入目录的候选包时，显式指定对应的版本号。未指定的模组继续用应用内目录版本。传入模组目录后，脚本在临时资料中写入一条损坏的 QQ 安装记录，验证首次设置仍可用、错误导入保留原记录、有效签名包修复后保持关闭。启用后核对版本和 QQ 默认权限，重启再检查联系人与群名单、仅限提及的设置、未登录状态和内容包资源字节。卸载后原资源地址应失效。实际版本记在 `app/target/native-smoke/result.json` 的 `testedMods` 中。

```sh
MOMO_E2E_QQ_VERSION=1.1.19 MOMO_E2E_MINECRAFT_VERSION=1.0.4 \
  node desktop/test/native-smoke.mjs /absolute/path/to/signed-mods
```

安装前检查签名身份、数据库完整性、已确认的消息数量和形象备份。运行中的游戏活动和发送中的外部命令须先结束。发布版的 Developer ID、公证和其他平台验收另行记录。

## 升级与回退

发布验收从 v0.3.2 的固定源码生成一份带对话、置顶记忆、设置和参考音的隔离存档。运行以下命令，分别指定解包目录和安装后的资源目录。验证第二次从另一个位置打开时保留原有内容和第一次启动后的改动，且不会重复生成回退点。全程使用临时目录，不启动游戏窗口。

```sh
cd app
cargo build --locked -p momo-runtime --example bridge
node scripts/python.mjs check-upgrade.py /path/to/unpacked/resources --reinstall /path/to/installed/resources
```

Mac 应传入 `momo.app/Contents/Resources`。Windows 传入 `momo.exe` 同级的 `resources`。无 Git 历史的构建目录可以从完整仓库根执行 `git archive --format=zip -o /path/to/baseline.zip 52699057f8be64a9726a87298b5f71f639d3bd31 app/backend/app app/backend/resources/soul.md`，向验收脚本追加 `--baseline /path/to/baseline.zip`。只接受与已核定源码一致的归档。

1. 实际迁移或替换安装前，负责本次变更的组按[备份与收尾](../../AGENTS.md#备份与收尾)自行核对恢复点。整套回退需要同一时间点的旧应用和完整资料，含未打入 ZIP 的模组配置。已有备份满足本次恢复目标时直接复用。
   - 若需迁移旧 Chromium IndexedDB 中的形象附件，先在旧版[完整导出](../usage/data.md)，再由新 WebView 导入。仅复制 SQLite 不会带上附件。
   - 若需补存当前资料，完成必要的导出并退出旧进程后再复制。由该组核对备份内容和完整性，确认可恢复后再继续迁移。
2. 已有 `settings.sqlite` 时直接读取，仅在没有数据库时导入原有 `data/momo.yaml`。后续桌面写入集中到 `settings.sqlite`。旧 YAML 保留导入时的内容，导入失败时保留重试机会。
3. 回退前关闭应用。整套回退应使用同一时间点的应用和资料副本。保留新版运行期间的修改时，先从新版导出 ZIP，再在独立旧版资料里导入并核对。直接换回旧程序可能会读取过期 YAML。
4. 旧 Pi 会话升级和回滚细节见[会话内核说明](../../app/harness/README.md#existing-profiles-and-rollback)。
