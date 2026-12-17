# momo desktop

momo runs in Electron. Its React renderer, Pi agent and plugin host use a shared set of named operations. The desktop runtime starts no local HTTP listener. You can also run the renderer against the standalone Web development server with a separate profile.

[Runtime diagram](../docs/development/module-refactor.md) · [Build and verification](../docs/development/migration.md) · [Configuration](../docs/development/configuration.md) · [Data migration](../docs/usage/data.md)

| Directory | Responsibilities |
| --- | --- |
| `desktop/` | Electron main, sandboxed preloads, window controls, OS permissions and packaging |
| `contracts/` | Public command names, transport frames and private domain protocols |
| `core/` | Application utility process, Pi and plugin routing, session tickets, settings and profile reads |
| `frontend/` | React scenes, [K1/K2 portraits](../docs/development/portraits.md), display receipts, sound and input |
| `harness/` | Headless Pi agent, extensions, context compaction and SQLite execution history |
| `plugin-host/` | Isolated MCP and signed mod execution |
| `backend/` | Python worker, domain services, local inference, media and the Web adapter |
| `scripts/` | Reproducible resource staging, builds, tests and signing |

The source import manifest in `migration/web-source.json` records historical provenance. All current builds use this repository. macOS arm64 is the primary verification platform.
