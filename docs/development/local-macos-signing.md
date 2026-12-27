# 本机体验版签名与系统授权

旧包用 ad-hoc 签名，其 designated requirement 绑定每版 cdhash。升级会改变身份；macOS 中同名 momo 的旧录屏/辅助功能记录不代表新包获准。这不是通过重开应用或反复切开关就能稳定修复的问题。

## 当前构建规则

- 本机使用钥匙串里的固定 `momo Local Development` 代码签名身份。私钥不进仓库、安装包、数据备份或远程构建机；不在每次构建时重新生成证书。
- 桌面打包脚本默认要求这份有效身份，找不到就失败。`CSC_NAME` 可指定已有证书（优先用唯一指纹）。`CSC_NAME=-` 只允许无私钥的远端生成 staging，不作为可安装版本。
- 收回 staging 后在本机运行 `node scripts/sign-local-macos.cjs /path/to/momo.app`。它签署 OS 交互 helper 和 Rust 主程序并封印资源，执行 deep/strict 验证，并用已安装版本的 designated requirement 验证候选。资源中的第三方依赖保留其现有签名，受外层资源封印保护。
- Tauri 沿用 `dev.momo.electron` 和固定证书来保持原有身份。拒绝 cdhash-only 或 identifier-only requirement。证书丢失或更换不能静默退回 ad-hoc。
- 首次从旧 ad-hoc 身份迁移需要显式 `--migrate-identity`。这只允许记录一次身份迁移，不授予任何系统权限。之后升级不使用该参数。
- 只签暂存副本，用隔离资料做启动验证。仅交付候选包时无需备份玩家资料。实际安装时，按[升级与回退](migration.md#升级与回退)核对恢复点，退出旧进程后再集中替换。不要直接重签 `/Applications` 中运行的应用。

## 首次迁移与验证边界

旧 ad-hoc 的录屏/辅助功能记录可能需要由用户在系统设置中移除，再添加固定签名的新包；系统要求时 Quit & Reopen。只处理 momo 自己的记录，不修改 TCC 数据库，不重置其他应用，不绕过确认。

两个不同内容版本具有相同 requirement、通过彼此 requirement 验证，只证明代码身份稳定。实际系统授权继承还需在固定签名版本首次授权后，再更新并执行录屏/辅助功能检查；未做这一步前不得报告 TCC 继承已通过。

观察桌面不需要 momo 内应用授权；只有 macOS 的录屏能力要求系统授权。点击/输入仍保留 momo 的应用级一次/始终允许机制。本次签名不会扩大任何观察或控制范围。

这是本机体验版身份，不是 Developer ID、notarization 或公开发行方案。证书的信任仅限当前用户的 code-signing policy；不是通用 TLS 根证书。

## 2026-11-07 验证

固定身份已导入本机 login 钥匙串；临时 PEM 私钥已清理，仅保留公开证书。两个内容不同的测试 Mach-O 使用同一证书签署后，requirement 都绑定相同证书与 bundle ID，并通过交叉验证。33 项 shell 测试、三语桌宠浏览器回归及两仓 CI 通过。此处尚不代表首次授权后跨安装包的 TCC 继承已实测通过。

首次签名若系统要求 codesign 使用私钥，由用户在钥匙串提示确认；不读取登录密码、不降低整个钥匙串的访问限制。不在开发机的签名脚本里设置全应用私钥访问。

固定签名安装记录：runtime `af5ee40` / shared `2ff32cc` 已通过安装产物 smoke（临时 profile、Boot/Chat/Settings、桌宠及侧栏、备份恢复、进程退出），随后替换 `/Applications/momo.app` 并实际验证观察开关和返回标题。签名工具的策略兼容修复 `d8c210d` 使用 `security find-identity -v -p codesigning` 精确匹配证书指纹，避免 osx-sign 的通用策略查询漏掉仅受 code-signing 信任的证书；34 项 shell 测试和 CI 通过。

新包与 helper 均绑定固定证书。安装后的 TCC 日志仍指向旧 ad-hoc requirement，确认首次迁移确有必要；已退出应用并通过 `tccutil reset ScreenCapture dev.momo.electron`、`tccutil reset Accessibility dev.momo.electron` 仅撤销 momo 的旧记录。新的系统授权正在等待用户确认，尚未宣称跨更新继承通过。旧安装包及远端构建目录已清理，只保留当前安装和最新 pre-install profile。

## 2026-11-08 首次迁移完成

用户已给当前固定签名安装版重新添加录屏与辅助功能授权，系统设置两项均为开启。从已安装 momo 的桌宠应用面板执行只读窗口发现后，TCC 于 00:46:54 的同一请求链确认 `kTCCServiceScreenCapture`、`kTCCServiceAccessibility` preflight 均返回 `authValue=2`、`error=(null)`，本轮无旧签名不匹配；窗口标题正常返回。未进行真实截图上传或点击输入，检查结束后回标题待机。未重新打包/安装。

首次授权迁移已完成；跨版本 TCC 继承仍留到下一次正常更新验证，不为验签重复替换用户安装。后续禁止重置这些有效授权，除非新的实际证据证明需要恢复。

参考：[Apple TN3127](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements)、[Apple TN2206](https://developer.apple.com/library/archive/technotes/tn2206/)。

## 2026-11-08 固定身份更新继承验证

安装 runtime `3dcccac` / shared `9248497`：主动回应使用独立气泡星芒图标，chat 与桌宠共用一层开关和单个观察调度，TTS 喇叭独立。三语界面回归、25 项对话引擎、34 项桌面壳测试、两仓 CI 和安装产物 smoke 通过；实际安装界面已核对两种模式的入口、对齐和返回标题。

候选与旧安装版的 designated requirement 校验通过（`inheritedIdentity=true`），安装后没有重置或重新添加 TCC。22:26:26 的已安装 helper 请求链 `84904.1`（ScreenCapture）、`84904.2`（Accessibility）归属 `dev.momo.electron`，均返回 `authValue=2`、`error=(null)`，窗口发现正常。这次实际更新已验证两项系统授权继承；没有执行真实截图上传或应用输入。安装完成后保留唯一 `/Applications/momo.app` 和最新 pre-install profile，清理旧包及本轮远程构建目录。

## 007 集中构建的固定输入

Forge 的 Electron 下载校验使用锁定 `electron` npm 包自带的 `checksums.json`，其内容随 pnpm integrity 固定；仍完整校验 Electron ZIP，不关闭校验或依赖临时在线校验文件。远程缓存命中也执行校验。此调整只改变构建输入解析，不改变应用签名身份或运行权限。

## 2026-11-17 007 集中更新

安装 desktop 9b690da / shared 2eb745c；两个精确提交的 CI 成功。通过唯一晋级脚本导入 960 个共享文件，mac-studio 冻结后端、构建前端并 package，本机使用固定身份签名。候选严格验证及原生产物 smoke 通过后，备份最新日常 profile 并替换唯一 /Applications/momo.app。新旧 designated requirement 匹配，未重置 TCC；实际安装版的 native targets preflight 返回录屏与辅助功能均为 true。日常配置语义与本次备份一致，SQLite 完整性通过。

正式 Fabric 组件来源为 shared 2eb745c，SHA256 为 635984c18a6f87bd01b4a41b27b2de0454d62ac308d6071c33f33c2b9939f758，与现有游戏进程字节相同，不需为本次安装重启游戏。实际安装版已调用当前模型 API 并执行游戏动作；原生 UI 的 Boot／chat／Home 和活动结束已有实际证据。

完整 007 尚未通过：自然地形建造仍反复受阻，完整住所未形成；真实模型长跑的测试驱动退出时存在推理占用导致的清理失败，不能记作完整 smoke 通过。原生 Home 后活动确认 inactive，但当时角色已死亡，不补记活体游戏暂停通过。真实 E 接管发生在思考间隙，持续移动中的接管仍需补验。分项证据与后续改进继续在共享源码的 007 计划维护，不以安装成功代替游玩验收。

本轮远端专用构建目录已按 owner marker 清理；旧安装暂存与旧备份已删除，仅保留当前安装和最新 pre-install profile。未发布新的跨平台产物，Windows 仍等待 macOS 验收。
