# Minecraft Fabric companion

Use your existing Java Edition world with [momo](https://github.com/Momoyeyu/momo). The desktop conversation chooses goals and checks results. The Fabric client owns movement and timing, so a message can arrive while momo walks.

These requirements apply to the Fabric companion. With the current macOS desktop source, you can also select a running Minecraft Java window in chat for on-demand visual questions and brief movement. That option does not install anything into the game.

## Setup and first use

1. Use Minecraft Java 1.21.1, Java 21, Fabric Loader 0.16.14 and Fabric API 0.116.4+1.21.1. Install [Baritone API Fabric 1.11.3](https://github.com/cabaletta/baritone/releases/tag/v1.11.3) in that instance.
2. Import the signed Minecraft `.momomod` into momo and enable it. Select the instance and confirm the companion installation. Restart Minecraft and enter the world.
3. Choose the running world in momo. Enable gameplay for movement. For observation alone, leave it off.
4. Ask who is nearby, then ask momo to look at a visible villager without walking. Try following for five seconds and ask how much food is left while moving.

After upgrading the desktop plugin, repeat the companion installation in the same instance. The installer keeps the managed filename `momo-fabric-companion-0.1.0.jar` across updates so it replaces one file in place. Check `fabric.mod.json` for the actual version, currently 0.2.2. The desktop negotiates older companions and only offers supported skills. Do not add a second copy of the build JAR.

Stop returns control and leaves the game open. Local input takes priority. Resuming after a handoff needs fresh player input. While the window lacks focus or a player menu is open, automated work cannot continue normally. Use a test world to check the setup before attempting tasks in a valued save.

## Tool contract

The existing `minecraft_action` accepts a small family of operations. A connected client advertises its skills and argument schemas. The default observe call still returns an image.

| Intent | Operation | Result |
| --- | --- | --- |
| Inspect without capturing pixels | `observe` with `query` set to `vitals`, `state`, `entities`, `terrain`, `inventory`, `station`, `slot:36` or `chat` | Bounded facts, including real entity or slot IDs |
| Inspect visually | `observe` with `scene`, `center` or `details` | Full scene, central half of each dimension, or expanded facts with an image |
| Aim without moving | `submit` with `skill=lookAt` | Two consecutive hits on one visible entity or block |
| Follow | `submit` with `skill=follow` | Elapsed game ticks and measured end distance when visible |
| Check a result | `task` with the original activity and task IDs | Recorded receipt. Queued and running remain pending |

Use `vitals` for food, health and location. `state` includes the wider world and inventory. With `observationProtocol=1`, narrower reads skip unrelated game samplers. A single slot distinguishes a missing address (`slotExists=false`) from an empty slot. Only a full read clears the scene-change barrier. Older clients can still return full facts for local filtering.

A `center` image covers the central half of each axis. With a stable first-person camera, `centerBlock` can identify an unobstructed block within reach along the displayed direction. It may be absent. The body can face another way during a turn. Do not use a crop as full-screen input coordinates. Scene images use 512, 768 or 960 pixels on the long edge according to context and recent performance. A center crop tops out at 768. The game still reads the framebuffer when pixels are requested.

For example, following an entity already identified by a fresh observation takes one tool call. Use a new task ID for new work.

```json
{"action":"submit","taskId":"follow-1","skill":"follow","args":{"entityId":7,"ticks":100}}
```

`lookAt` takes either `{"entityId":7}` or a complete `{"x":5,"y":64,"z":-2}`. Within a plan, `origin` offsets only coordinates. A task ID with an unknown outcome must be reconciled before requesting another effect. An expired follow that has lost sight of the target ends with `target_lost`. A successful timed follow can still report `nearby=false`.

Use a fresh `entities` or `state` read to identify a visible mob before `follow` or an entity `lookAt`. With `entityObservationProtocol=1` the adapter binds the observation automatically. A stale or superseded sighting requires another read. The companion pins the observed entity for each queued step, so an ID reused for a different mob ends that step with `target_lost`. Block looks and plan previews need no entity binding. If `entitiesTruncated` is true, an unlisted entity may still be present.

For an exact ladder cell, `navigate` can hold position for `holdTicks` (8–200, default 20). The receipt records the actual consecutive stable ticks. Grip releases on completion, stop, lease expiry, pause or takeover. To remain at the destination, choose a standable landing. Using `holdTicks` on level ground is rejected.

### Runtime boundaries

The bridge discovers a running instance on loopback. Each session is bound to its process, world, account and lease. Game reads and world mutations run on the game thread. Image encoding runs off-thread. `centerFrameProtocol=1` permits a bounded native crop before PNG encoding. Capture still reads the game framebuffer. An older client can be cropped by the desktop after transfer.

The first-person render camera interpolates between ticks while an owned skill runs. Path planning starts concurrently. Navigation can look ahead along a bend while the movement controller turns the avatar. `camera` records a differing visual heading. The avatar's actual view is checked before a targeted interaction. Menus, takeover and world changes invalidate previous input. Baritone settings are restored when its work stops. A follow waits near a visible path edge to avoid repeatedly planning into a fence. Possible targets are limited to the loaded scene. Resource collection checks real inventory gain and rechecks visible leaves before clearing them.

## Local movement models

A 7,343-byte turn profile runs in the client. A shallow network predicts how much of a requested yaw and pitch change to cover at each tick. Only target geometry and whether the player is moving enter the five inputs. Each axis has twenty non-negative fractions. The controller checks visibility and angle on every step. Sharp changes discard previous predictions. This turn predictor has no access to input, goals or permissions.

Aiming uses the predictor for turns of 4–80 degrees and up to 65 degrees of pitch. Larger aim changes and unsupported inputs use a smooth curve. A missing or damaged model also selects the curve. Two consecutive predictions of at least 1 ms suspend learned predictions for 30 seconds across skills. These decisions run locally. There is no model service, Python install, GPU or runtime download requirement for the movement layer. A visual language model is still needed for the conversation.

For short, level paths and visible companions, `stridePolicy=local` enables a second, 8,778-byte policy. It selects coasting, walking, sprinting, diagonal movement or sidestepping from distance, current speed and residual heading. The game decides whether to apply a step, rechecks the corridor and verifies arrival. Larger walking turns use a speed profile fitted to 599 turns. A task can report `strideTicks`, `sideSteps` and `replanned`. These count controller activity. Arrival still requires the requested cell and a follow receipt still reports the measured distance.

Only clear paths up to 14 blocks qualify at entry. Stairs, blocked paths, water, uncertain support, adaptive terrain and larger distances keep their existing navigation. The local controller releases its keys before handing a route back to Baritone. Every action still obeys the player's controls, the current task and its lease.

For QA only, `-Dmomo.turnMode=smooth` disables the local models. `-Dmomo.turnMode=shadow` retains the bounded old angle increments, measures model disagreement and disables camera interpolation. The full historical code must be used for end-to-end baseline comparisons because the shadow mode retains current validation and task behavior.

The weights come from supervised imitation of [OpenAI VPT contractor demonstrations](https://github.com/openai/Video-Pre-Training#contractor-demonstrations). Fourteen public action recordings supplied 83,216 ticks and 2,164 qualifying turns. No recording or upstream checkpoint ships. [Training sources and reproduction](https://github.com/Momoyeyu/momo-plugin/tree/master/minecraft/training)

## Build and verify

Use Gradle 8.10.2, Loom 1.7.4 and Yarn 1.21.1+build.3 with the Java 21 toolchain. Follow the repository build instructions to stage the pinned dependency. Run `gradle --no-daemon clean build` here. The checks include target visibility contracts, timing, camera ownership, landing, receipts, lease handoff and crop geometry.

The intermediate JAR in `build/libs/momo-fabric-companion-0.2.2.jar` embeds Baritone for build validation. The signed plugin distributes a thin companion with Baritone as a separate, pinned dependency. The fixture source set stays outside the production artifact. AIRI's Mineflayer extension informed the integration boundary.
