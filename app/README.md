# momo desktop

The Rust runtime connects a Tauri 2 window to momo's local services over private pipes. The React renderer uses the same public operations in the native player and in the separate Web development server. Production builds need no local HTTP listener.

[Runtime diagram](../docs/development/module-refactor.md) · [Build and verification](../docs/development/migration.md) · [Configuration](../docs/development/configuration.md) · [Data migration](../docs/usage/data.md)

| Directory | Responsibilities |
| --- | --- |
| `src-tauri/` | WebView lifecycle, platform permissions, window controls, menus and desktop pet |
| `desktop/` | Platform assets, packaging checks and native test drivers |
| `contracts/` | [momo-sdk](contracts/README.md), named operations, binary frames and an isolated document channel |
| `runtime/` | Rust process ownership, session tickets, SQLite settings, memory snapshots and worker isolation |
| `frontend/` | React scenes, [K1/K2 portraits](../docs/development/portraits.md), display receipts, sound and input |
| `harness/` | Headless Pi agent, extensions, context compaction and SQLite execution history |
| `plugin-host/` | Isolated MCP and signed mod execution |
| `backend/` | Python worker, domain services, local inference, media and the Web adapter |
| `scripts/` | Reproducible resource staging, builds, tests and signing |

For a fast edit cycle, run `cargo test --locked -p momo-sdk -p momo-runtime` here. This path uses no WebView or model assets. See the [development guide](../docs/development/migration.md) for the packaged player and real WebView tests.

The source import manifest in `migration/web-source.json` records historical provenance. All current builds use this repository. macOS arm64 is the primary verification platform.
