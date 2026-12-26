# momo 桌面 SDK

`momo-sdk` 是无界面的 Rust 库，公开命令表和 Web 端共用 [commands.ts](commands.ts)。它不依赖桌面框架、Python 或 Node。用 Cargo 的路径依赖即可把 SDK 接到独立宿主，在 `app/` 下运行 `cargo test --locked -p momo-sdk` 验证协议。

```toml
[dependencies]
momo-sdk = { path = "path/to/momo/app/contracts" }
serde_json = "1"
```

```rust
use momo_sdk::{Address, Delivery, Document, Frame};
use serde_json::json;

let mut page = Document::default();
let address = Address::new("runtime.health", vec![]);
let input = Frame::new(json!({
    "type": "request", "id": 7,
    "command": address.command, "args": address.args, "query": address.query
}));
let actions = page.submit(input, &mut ());
let [Delivery::Service(command)] = &actions[..] else { panic!("unexpected action") };
assert_eq!(command.header["path"], "/api/health");

let mut reply = Frame::new(json!({
    "type": "response", "id": command.header["id"], "status": 200, "end": true
}));
reply.body = br#"{"ok":true}"#.to_vec();
let response = page.reply(reply).unwrap();
assert_eq!(response.header["id"], 7);
```

## 接入约定

| 接口 | 宿主责任 |
| --- | --- |
| `Address::resolve` | 从命名操作和位置参数得到受支持的请求。路径参数按段校验，查询独立传递。 |
| `Frame::encode` / `decode` | 前 8 字节依次为大端 u32 的 JSON 头长度与二进制长度。头至多 64 MiB，正文每帧至多 256 KiB。读取外部输入时先调用 `Frame::sizes` 验证再分配。 |
| `Document::submit` | 宿主先校验窗口来源和当前文档标识。依次交付返回的动作，`Service` 只发向私有管道，`Client` 只交给对应页面。 |
| `ReadModel` | 可选的已提交快照接口。使用 `()` 让所有请求由领域服务处理。大快照按 `pull` 分片。 |
| `Document::reply` | 转换回页面编号，丢弃过期回包。每个上传块消耗一个 `upload` 许可，关麦通过 `cancel` 取消。 |
| `Document::disconnect` | 页面切换时发送所有返回的取消帧，复用同一 Document 分配后续编号。单页最多 128 个并发请求。 |

宿主负责身份、凭据、授权和子进程生命周期。私有设置提交、模组探测及模型调用均留在受信任端。可复用的本地快照桩与错误、重载、上传用例见 [契约测试](tests/contract.rs)。
