# momo harness

The Rust application runtime starts the headless Pi endpoint on a private stdio channel using the packaged Node executable. The standalone Web server launches the same endpoint with Node 22.19 or later. From this directory run `npm ci --ignore-scripts`, `npm run build` and `npm test`. The deployable entry is `dist/cli.mjs`; include its adjacent license directory.

## Upstream boundary

The vendored Pi revision is [1f6f319bb28992a40b99c147fffb23b65a23129d](https://github.com/earendil-works/pi/tree/1f6f319bb28992a40b99c147fffb23b65a23129d). `scripts/vendor.py /path/to/pi` reads that Git object directly and regenerates the checked-in source subset. Building normally uses only the checked-in files and the npm lock.

- Agent state, tool declarations, stream reduction, cancellation, nested/sequential/parallel tool execution, and follow-up use the pinned TypeScript implementation. The configured OpenAI-compatible transport uses the pinned pi-ai completions provider.
- The headless AgentSession port retains upstream tool interception, nested execution, event mapping, and the runner's tool, message and context hook semantics. SQLite replaces the file-based session manager; upstream session tree projection is shared. Resource loading, executable process privileges, prompt assembly, and compaction policy belong to momo.
- Built-ins, MCP and signed game extensions have separate trusted registrations. GUI extensions, terminal shortcuts, folder scans, arbitrary shell commands and automatic coding tools are unavailable. An unknown hook name is rejected when registering. Supported hooks are listed at the top of `src/extensions.ts`. The effects of changed tool results are confined to the agent's working context; provider receipts and confirmed game events remain in the domain ledger.

For an explicitly configured `/v1/realtime` endpoint, `src/realtime.ts` maps public Realtime events into the same pi-ai stream decoder. The foreground tool loop can reuse one WebSocket per turn. Each request has a fresh correlation tag and uses the current Pi projection with `conversation: "none"`. Background compaction, probes and one-shot completions use separate short-lived connections. Only complete, successful responses can create a tool call. The adapter accepts text and projected PNG or JPEG images. It has no microphone, screen capture or action executor of its own.

## Private transport

Each endpoint may handle multiple run IDs. The application utility calls `createPiEndpoint` in process. The Web CLI maps the same `complete`, `start`, `abort`, `request`, `chunk`, `result`, `event`, `fatal` and `done` frames to NDJSON over private stdin/stdout. The host prepares the current message projection, materializes authorized images for a single request and dispatches domain actions on the original request thread. A scoped invocation is checked again at the effect boundary. Interrupted or disconnected runs do not reissue commands. Foreground text, open tool results and presentation acknowledgements retain distinct lifetimes. The deterministic model callback used in tests is selected by the host; production uses pi-ai.

Dialogue protocol v2 can reference the initial message projection and tool catalog within one run when they are identical. Each preparation still checks scope, generation, budget and media. The event consumer ignores replayed assistant history for usage accounting.

SQLite stores the run, branch, generation and audience. `history_read` and memory tools remain the cross-run recovery surface. The rendered ordinary response never automatically reads all old dialogue.


The noninteractive `complete` operation uses the same pinned pi-ai provider as the foreground transport. The QQ relevance classifier, onboarding probe, player naming and archive summary request a single reply. The adapter preserves their non-stream JSON HTTP contract and deadlines. Returning proposed tool calls to a probe does not dispatch them. The active-run compactor separately requests a model summary without tool permissions.

Two settings diagnostics deliberately exercise the provider's raw HTTP contract: `backend/app/api/probe.py` checks the selected endpoint and model list; `vision.probe` submits an ephemeral image challenge before enabling vision for that configuration. Neither supplies assistant context, executes tools, or creates conversation history. The old Python streaming client is used only by the explicitly injected test provider.


## Existing profiles and rollback

The domain service opens `momo.db` under the existing data-directory lock. The first upgrade of an established v3 profile makes an integrity-checked SQLite online backup in `migrations/pre-pi-*.sqlite3` before marking the cutover. Fresh profiles start directly at the new version. Earlier pre-v3 profiles use the existing pre-v3 migration backup. The Node process verifies the current database generation and scope before advancing a run's leaf. Import and shutdown close the owned worker. Reopening a session never resubmits an unresolved external command.

To inspect a rollback, quit both versions, retain the entire current profile as a backup, and use a separate copy of the profile with the matching previous binary. Restore the pre-Pi SQLite snapshot into that copy with SQLite backup (including its own WAL state). The previous version will see the dialogue and delivery state as of cutover. Keep the newer profile for changes made afterward. A rehearsal can start the desktop app with `MOMO_DESKTOP_DATA_DIR` pointing to the isolated profile.

The paired benchmark in `backend/scripts/benchmark_pi_harness.py` runs the same temporary HTTP model and synthetic workload through the baseline and candidate. Results distinguish explicit waits for compaction from elapsed user-visible response latency.

## Adding a bundled Pi extension

The production module catalog lives in `src/extensions/registry.ts`. A domain entry imports a reviewed module at build time and maps its authenticated extension ID to a factory. A factory accepts the scoped host port and returns a Pi extension function. The latter uses `pi.registerTool` and `pi.on`. See `extensions/qq.ts` for the real QQ projection, including canonical provenance and failures. Its schemas are the version/permission-negotiated host declarations; `host.invoke` performs a fresh check and the domain executor still confirms the final destination and permit.

For a run-local read, add a reader entry with an `offer(context)` and a factory; `extensions/session-results.ts` reads the run's exact SQLite result through that port. The Python host must admit proposed session reads per turn and at the actual read. Additional write permissions or domain executors require their own domain authorization contract. Built-in factories are part of the trusted binary. Signed game packages and MCP servers keep their executable handlers in the plugin host; they cannot pass a module path, code, or a factory into this service.
