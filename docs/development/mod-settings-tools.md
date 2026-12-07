# 模组设置工具

官方集成包可以在签名的 format-1 manifest 中声明 `settingsTools`，需要 `momoApi: "^1.1.0"`。每项提供 `name`、`description` 和 `parameters`，至多四项。工具名使用 `mod_settings_<模组族>_` 前缀，如 `mod_settings_qq_group_replies`。参数使用 `additionalProperties: false` 的 JSON Schema 对象。

包入口导出 `prepareSettingsChange(name, args)`，校验参数并返回设置变更。准备函数应当只计算变更，不写数据、不发送消息。宿主核对当前安装版本和运行令牌，应用对应的领域服务提交设置。Pi 用已启用安装包的版本绑定注册工具。工具执行和设置写入分别复核本机 Chat 会话，重新安装或停用模组会撤回旧工具。

QQ 模组的群聊主动回复工具返回 `{ setting: "qq.groupProactiveReply", enabled: boolean }`。应用通过同一个 QQ 账号设置服务保存它，沿用当前允许群列表及账号策略版本。已启用群聊时可以打开主动回复。安装包未声明任何设置工具时，应用会保留常规设置入口。
