# 构建和验证 momo 桌面版

从本仓库的 `app/` 目录构建。桌面版使用 Electron 内置的 Node 运行应用内核、Pi 和插件宿主。Python 工作进程通过私有管道接入。独立 Web 实例保留网络接口。两种入口使用不同的资料目录。

[运行时分工与数据流](module-refactor.md) · [角色演出与立绘模组](portraits.md) · [配置](configuration.md) · [macOS 本机签名](local-macos-signing.md)

## 准备 macOS arm64 候选包

构建环境需要 Node 22.19 以上、项目锁定的 pnpm、Python、uv 和 Xcode 命令行工具。请准备已获许可的离线 ASR 和向量模型归档。归档来源及校验方法见[模型资源说明](../../app/backend/resources/README.md)。安装后的玩家无需单独安装这些开发工具。

```sh
cd app
pnpm install --frozen-lockfile
(cd backend && uv sync --frozen && uv pip install pyinstaller==6.20.0)
(cd frontend && pnpm install --frozen-lockfile --ignore-workspace)
python3 scripts/prepare-models.py /path/to/momo-resources.zip
python3 scripts/prepare-plugin-runtime.py
python3 scripts/freeze-backend.py
node scripts/frontend.mjs build
pnpm check:architecture
pnpm test:shell
python3 scripts/smoke-frozen.py resources
pnpm build:macos
```

`prepare-plugin-runtime.py` 从锁文件构建 Pi 入口和插件宿主，将 MCP SDK 及其许可证放进安装资源。QQ 和 Minecraft 由独立签名模组提供。用户登录数据、账号配置、个人参考音和调试驱动均留在包外。

Forge 从当前生产源码生成打包清单，排除测试、过期 JS 和映射文件。资源复制完成后，安装包内部链接必须能在搬迁后独立解析。打包时将音频转成 FLAC 并逐采样比对。切换设备应保留原始 ZIP 备份，切勿把开发目录当成玩家资料。

## 本机启动与验收

资源准备完毕后，`pnpm dev` 使用独立开发资料。正式资料位于系统应用数据目录的 `momo/` 下，开发资料位于 `momo-development/` 下。`MOMO_DESKTOP_DATA_DIR` 可为一次启动指定独立目录。资料锁防止两个进程同时写入同一份数据库。

```sh
cd app
MOMO_E2E_APP=/absolute/path/momo.app/Contents/MacOS/momo node desktop/test/native-smoke.mjs
```

测试创建并删除自己的临时资料，在测试进程中临时开启回环调试端口。可在命令最后传入存放签名模组的目录。脚本从应用内目录取得当前版本，使用 `momo.qq-<版本>.momomod` 与 `momo.minecraft-<版本>.momomod`，核验安装、启用和卸载。测试不发送真实聊天消息，也不进入玩家存档。独立的[浏览器回归](../../app/frontend/e2e/README.md)覆盖 Web 入口。

验证尚未进入目录的候选包时，显式指定对应的版本号。未指定的模组继续用应用内目录版本。脚本核对签名包导入和启用后的版本，用临时资料检查 QQ 默认权限、联系人与群名单以及仅限提及的设置。实际版本记在 `app/target/native-smoke/result.json` 的 `testedMods` 中。

```sh
MOMO_E2E_APP=/absolute/path/momo.app/Contents/MacOS/momo \
  MOMO_E2E_QQ_VERSION=1.1.16 MOMO_E2E_MINECRAFT_VERSION=1.0.3 \
  node desktop/test/native-smoke.mjs /absolute/path/to/signed-mods
```

安装前检查签名身份、数据库完整性、已确认的消息数量和形象备份。运行中的游戏活动和发送中的外部命令须先结束。发布版的 Developer ID、公证和其他平台验收另行记录。

## 升级与回退

1. 先导出[可移植备份](../usage/data.md)。本机替换应用时，额外保留完整资料副本与上一版应用，包含未打入 ZIP 的模组配置。
2. 首次启动导入原有 `data/momo.yaml`。后续桌面写入集中到 `settings.sqlite`。旧 YAML 保留导入时的内容，导入失败时保留重试机会。
3. 回退前关闭应用。整套回退应使用同一时间点的应用和资料副本。保留新版运行期间的修改时，先从新版导出 ZIP，再在独立旧版资料里导入并核对。直接换回旧程序可能会读取过期 YAML。
4. 旧 Pi 会话升级和回滚细节见[会话内核说明](../../app/harness/README.md#existing-profiles-and-rollback)。
