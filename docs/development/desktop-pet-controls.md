# Desktop companion controls (2026-11-07)

## Behavior

- Reuse chat's right-hand rail, icon paths, centered buttons and progressive tooltips. Test both the 360×520 desktop window and 320×440 compact layout.
- Default to a folded text dialogue. Folding moves/fades the existing drawer without remounting chat, suspending the microphone, stopping TTS or creating another engine. The rail exposes framing, microphone, dialogue, click-through and return to chat.
- Full-body and waist-up framing reserve rail clearance. Returning restores chat's framing. Pointer capture on the body region forwards drag start/move/end; blur and cancellation end it. Native dragging moves only this pet window and clamps it to the work area.
- Portal the rail into the app shell, outside chat's inert boundary. Waiting/error gates cannot disable recovery controls.

## Click-through

The preference and the native ignore-mouse flag are separate states:

1. The renderer reports normalized rail/dialogue/help/modal rectangles every 100ms, with an 8px margin.
2. While enabled, the host checks the native cursor against current window bounds every 16ms. Protected regions accept input; other areas pass clicks through. Native state changes only when necessary.
3. Missing/empty geometry or a report older than one second restores input. Exit stops the timer and clears ignore. Non-finite/out-of-bounds rectangles and more than 64 rectangles are rejected.
4. Existing trusted-main-frame IPC checks apply. No shell commands, system permission grants or target-app input are introduced. Older hosts without the protected-region API cannot enable this preference through the new renderer.
5. Existing Tray/shortcut recovery remains an additional fallback.

## Reference

Inspected AIRI's website and local desktop source: `apps/stage-tamagotchi/src/main/windows/main/index.ts` and `renderer/components/stage-islands/controls-island/index.vue`. AIRI explicitly works around macOS draggable-region cursor issues. momo retains its own visual system and uses an own-window pointer/native-delta bridge without adding AIRI's native drag dependency. No source/assets were copied.

## Validation and remaining installation work

- 29 shell tests passed: protected regions, moved windows, stale geometry, malformed payloads, drag limits/cancellation and recovery.
- Browser regression covers three languages, two pet sizes, centered icons, non-overlapping expanded dialogue, full/half body, folding, drag event routing, region reports, and escape while chat is inert. Screenshots inspected; isolated data only.
- Temporary Electron window with the production WindowModeController verified enabling/disabling click-through, underlying test-window input and recovery after stopping region reports. This is not the installed package.
- The computer-use driver's synthetic drag left Electron's native cursor unchanged. Actual drag distance therefore remains an installed/manual smoke item; browser event routing and host movement/clamping were verified separately.
- Do not reinstall for each visual edit. Consolidate this source with pending observation/input fixes. 006/017 remain open until the installed candidate passes remaining smoke checks.

## Desktop scene actions (2026-11-07, revised)

On macOS, entering the pet from chat uses the player's existing desktop grant or offers **Allow for this session** and **Companion only**. Screen observation requires macOS screen recording permission and a vision-capable model. A local conversation can use `screen_observe` to capture one fresh frame when needed. The temporary read-only grant belongs to this visit and expires when the player returns to chat or loses the meeting lease. The application blocklist and browser exclusions apply to each capture.

**Companion only** keeps chat available and pauses screen observation and application interaction for this visit. Mouse and keyboard input require a separate application grant and an approved window binding. The system permission guide allows the player to return to companion mode without enabling screen recording.

Clicking/typing remains a window-bound, separately approved activity. The application icon opens a compact scrollable utility panel beside the avatar. The transparent host widens on the left while keeping the avatar anchored. Browser/game are icon tabs, not more nested settings. QQ stays in the phone; plugin installation and persistent input grants remain in Settings.

The rail sits just above the dialogue, with 28px centered buttons. Panel/list scroll containers have independent bounded height. Both participate in click-through protection. Closing the panel restores window width without stopping observation or changing input grants. Read-only capture cannot create an input version or binding; stopping input does not stop looking. Pause/Home/focus/plugin disable invalidate pending pixels. Web sharing retains the browser's mandatory source picker and uses its existing shared-frame path.

Validation: three-locale browser smoke at 360×520 and 320×440 plus the expanded side panel; independent observation/input, scrolling, panel/avatar separation, framing, folding and recovery. See the current installation report for packaged smoke evidence; browser fixtures alone do not prove real screen interpretation.

## Switch and level persistence (2026-11-08)

- General settings now retain chat/pet framing separately, pet dialog folding, TTS mute, microphone intent, mouse pass-through, and explicit phone visibility. Automatic phone reveal or temporary hiding does not replace the user's choice. K1 and K2 share the same camera. Switching the portrait keeps both framing preferences.
- Native/browser interaction and Minecraft chat/move choices are saved as the next request's defaults; they do not grant access, attach a target, or resume an operation.
- The existing proactive-reaction, desktop-observation preference and focus switches persist in database metadata across backup and restore. The separate per-visit screen grant stays in memory. Returning to title, lease expiry or process restart still stops activity and discards captured pixels; it does not reset the user's switches.
- General preferences use a synchronous local pending-field journal before the debounced API save. Only unacknowledged fields replay on restart; acknowledged fields cannot override a later restore. Failed saves retain the pending choices. API credentials are not journaled.
- Window movement, open utility dialogs, selected application targets and pending approvals remain session state. Microphone capture only resumes in active chat after Boot; mouse pass-through only resumes in pet mode with toolbar hit-region support.

### Installed verification (2026-11-09)

Installed runtime `5141ea0`, shared source `54f6f26`; native smoke formatting-only follow-up `19563e5`. Same local signing identity and designated requirement as the preceding installation; no TCC reset or permission dialogs. All 255 frontend tests, 94 targeted backend tests, 34 shell tests, three-language browser regression and packaged native smoke passed. Both repository CI runs passed.

The actual `/Applications/momo.app` was launched, switched to half-body with the dialog expanded, fully quit, reopened, Booted and returned to pet mode: half-body and expanded dialog were both retained. The restored layout was visually checked. No screenshot transmission or real application input was performed for this preference check.

Evidence: `~/Documents/momo-backups/2026-11-09/preferences-5141ea0/`. Only the latest installed app remains; the previous installed bundle, staging copy and this task's remote build directory were removed. The latest pre-update data snapshot remains at `/tmp/momo-preinstall-preferences-5141ea0/profile`.
