# Minecraft 007 desktop delivery

> Historical Fabric checkpoint. See the [current player guide](../usage/game-observation.md) and [window and Fabric architecture](minecraft-and-window-observations.md) for the two supported paths.

Shared business source is promoted from momo-web revision `cc130a8cf78e34131e6f018e4661c90f1e0c3141` (CI 43769836420 passed). The source ownership manifest is `app/migration/web-source.json`; shared frontend, Python coordination and Cordis/Fabric code must not fork in this repository.

The companion build now requires the pinned Baritone preparer and component builder delivered by that promotion. The builder writes a companion JAR plus `.provenance.json`. Desktop `prepare-plugin-runtime.py` invokes the shared `stage_distribution` validator before copying either file: artifact hash, embedded dependency lock, nested Baritone checksum, license/source notices and shared revision must agree. A stale standalone JAR without its matching receipt cannot be packaged. The manual macOS workflow uses the same preparer/builder, and application CI runs isolated stage regressions.

Validation at this checkpoint: two stage tests failed before the hook existed and passed after implementation, including refusal of another source revision before copying. All 36 desktop shell tests passed. The shared source passed Python 957 tests (three skips), frontend 266, Node 329 (one skip), typecheck, native build and its exact-revision CI. The actual companion digest is recorded in the generated private build receipt, not inferred from its fixed filename.

This is build preparation, not installation or gameplay acceptance. The installed app remains 0.3.1 with its preceding shared revision. Final native gameplay, fixed-signature package creation, installed model/UI smoke and cleanup of task-owned remote staging remain required. Do not reset existing system permissions or mark 007 done based on this promotion.

The current promotion includes post-retreat continuity, vanilla mounted inventory opening with correlated asynchronous window ownership, and bounded schema rejection detail through the actual stdio/Python/model tool path. Loaded-client checks confirmed real saddle transfer/equip/riding, correct iron-vs-gold ore extraction and diamond pickup, book/sign editor control, occluded-item exclusion, and full-inventory gather rejection before search. These are targeted native checks, not full autonomous shelter acceptance. The actual new JAR and source receipt also passed the desktop staging hook; no installation has occurred.

Exploration context now preserves the newest visited places and actually observed distant landmarks in native priority order. Three regressions failed before the fix and passed; the full Python suite passed 957 tests with three skips when run from backend (an earlier wrong-cwd invocation failed two subprocess imports and is not counted as passing). The previous signed source-ace candidate passed isolated packaged native smoke, but was not installed because it predates this Python correction; the current source must be frozen and packaged again before installation.

The remote Command Line Tools contain duplicate SwiftBridging module definitions. Both normal and private clean-cache compilation failed. The OS helper source is byte-identical to the installed signed helper (source SHA-256 `5f67d48b0bc25cbced90b5e2e267a241b18f3e9da70323769a321c57fedbe66c`), so this unchanged prebuilt helper is reused after strict signature and actual artifact hash verification, rather than modifying the laboratory SDK. Changed backend/frontend/game inputs are rebuilt; the signing key stays local.

## 2026-11-17 installed checkpoint (007 remains open)

The current installed `/Applications/momo.app` contains shared revision `5becac0cde891597af97de267ed6141e8943a075`, promoted in desktop `b4381c49a93bd1a357fa32b9e282dc2583b1f4d1`. Desktop `a005ae40cb69c0afa07b61c07e795fb4fea787b6` pins Electron download verification to the exact installed npm package checksum list. The arm64 cached Electron archive was verified against that list before packaging; no checksum guard was disabled. Application checks, site CI and Pages completed successfully on a005ae4.

The owned mac-studio staging root rebuilt the frozen backend, frontend and companion distribution. Its 36 shell tests passed. The companion JAR digest is `66b67863a5e316c67ef2789461a27ea18b0ced456a2d23f50df4e10b778dfd9b`, with matching provenance. The unchanged native-control helper source digest remains `5f67d48b0bc25cbced90b5e2e267a241b18f3e9da70323769a321c57fedbe66c`; the verified existing helper was reused because the laboratory Swift SDK defect remains. QQ's 19 pinned symlinks were preserved and resource qualification passed.

After local fixed-identity signing, deep/strict verification and the preceding designated-requirement check passed. The installed package passed isolated native UI smoke, including Boot, Chat, Settings, Home, backup roundtrip and shutdown cleanup. A separate normal LaunchServices launch with the existing private model-test profile passed the current frozen API check, Boot/Chat, no restoration of old gameplay authority, and native screen/accessibility permission checks (both true). No system permissions were reset or requested. A direct CLI-launched probe had instead attributed native requests to Codex; that test-driver attribution is not evidence that momo lost its permissions.

The latest pre-install private profile clone passed SQLite integrity and matching source hashes. Following installed checks, the old app, local candidate directory and owned remote build root were removed. Only the latest installed app and necessary development resources/one latest private profile backup remain; no private profile or model credentials are part of the distributable.

These checks prove packaging, UI startup and permission inheritance, not full Minecraft acceptance. The original autonomous shelter goal, genuine physical takeover, world-change lifecycle and remaining combat/performance checks still require actual game evidence. 007 remains open.


## 2026-11-18 concentrated acceptance build preparation

Promoted the frozen shared revision `5e9e1697bdb108c34dff3be2de103c3e8b4e60a3` through the sole promotion script after its exact CI 44199371391 succeeded. This groups explicit air clearance, bounded construction recovery, surface-height navigation, station preparation and owned-workbench placement, local healing, normal sight-based condition waits and historical-task feedback. Shared business code has no desktop fork.

The promoted snapshot passed all 36 shell tests and both isolated component-stage checks. Its formal companion has SHA256 `dcbe17c42ddda73e18729a74aad4c763f76fa04147e9aa24f68e492426837255`, with matching source provenance and the unchanged pinned Baritone dependency. In the existing vanilla fixture the relative nine-cell construction completed after three ordinary approaches, with nine server receipts and matching inventory consumption; cleanup stopped all input and restored the original world paused. This is not an identical-environment causal A/B comparison or full autonomous-shelter acceptance.

Remote package preparation and subsequent local fixed-identity signing are the next gates. The installed application still contains shared `2eb745c`; no installation or permission reset is claimed here. Full original-goal completion, moving physical takeover and final installed model/UI checks remain open.

## 2026-11-19 macOS acceptance and archive

The accepted installation is `/Applications/momo.app`, built from desktop revision `2172350da94cf4e50e19186154a78b37c68b9384` and shared snapshot `2b41cc2e1668c61c0bbd73b944e65304327fdfcf`. The exact desktop runtime CI 44349059963 and shared application and Fabric CI 44348585119 passed. The fixed signature passed deep verification. The installed and tested companion JARs have SHA-256 `2ac6cf7b7f6d6d42cf441bdd974fac1036eed0ee9928f5dc20250fcd7fd024a3`.

The existing Java 1.21.1 account and client completed autonomous road-marker construction from one high-level request. The macOS acceptance covers fullscreen desktop-pet compositing, actual inventory and block changes, combat and PvP, working stations, transport and dimension changes, recovery, lifecycle and performance. The original physical-key test and the unchanged takeover path in the installed source are recorded in the shared evidence. Only the latest app remains installed. Windows follows the agreed separate validation schedule. [Archived plan](https://github.com/Momoyeyu/momo-web/blob/9d3ed46/docs/development/done/007-flowing-minecraft.md) · [Acceptance evidence](https://github.com/Momoyeyu/momo-web/blob/9d3ed46/docs/development/evidence/007-minecraft.md)
