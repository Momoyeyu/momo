# The room by the window

These four 1672 × 941 plates were developed for momo from the earlier room design using ImageGen. They use the same camera, lamp positions and paper textures. The original artwork is part of the project. The characters, dialogue, signals, lighting effects and controls are separate layers. No online generation runs in the game.

| Local hour | Plate |
| --- | --- |
| 05:00–09:59 | `room-morning.webp` |
| 10:00–16:59 | `stage-room.jpg` |
| 17:00–19:59 | `room-evening.webp` |
| 20:00–04:59 | `room-night.webp` |

- `src/live2d/roomTime.ts` selects by the computer's local clock. The phone may show another zone.
- `RoomBackground` checks on focus, visibility return and each minute. It decodes before the 1.4 s crossfade. A failed decode keeps the current plate. Reduced motion uses a cut.
- The four paper lights share image-space coordinates with `src/art/RoomAir.tsx`. User-installed backgrounds do not use these marks. Dialogue content is never painted on the background.
- The night rooftops in `src/art/rooftops.webp` belong to both title screens. Keep the artwork inside this repository. Check all four periods and the entry transition when replacing images.

The earlier room is preserved in Git history. No unrelated visual reference material, account information or private voice data belongs in this directory.
