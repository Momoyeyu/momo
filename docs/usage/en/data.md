# Backup and migration

Chats, memories and settings live in your OS user folder, separate from the game. **On the same computer and user account, quit momo and replace just the app.** Keep the folder below and its parent momo folder.

- macOS · `~/Library/Application Support/momo/data`
- Windows · `%APPDATA%\momo\data`

On Mac, replace momo.app in Applications. On Windows, run the new installer. For a portable copy, extract the entire ZIP into a fresh folder and open its momo.exe. Check History, pinned memories and settings. Do not mix program files from different versions or let cleanup tools remove app data. Export a full ZIP before changing computers or to preserve older avatar attachments. Backups may contain private chats and keys.

| Current version | Where to export |
| --- | --- |
| v0.3.2 | Settings → General → Data backup → Export backup |
| v0.4.0 / v0.4.1 | Settings → Data → export icon beside Backup |

## What you keep

History shows the words you exchanged. Memory holds things worth keeping, such as what to call you. Editing a memory leaves the original conversation intact. Export a backup to preserve your whole profile.

A backup includes settings, conversations, memories, reference audio and your portrait selection. momo restores K1 or K2. Older avatars fall back to K1. Old attachments travel with a full backup, but the game no longer opens them. Keep a separate copy of any custom portrait mod in its original `.momomod` file.

The first time you save a note together, change a setting in chat or use a connected tool, a small stamp appears on a flag in the room. Find it under **Things we’ve done together** in Notes on momo’s phone. Backups keep the category of each stamp. Stamps contain no tool arguments and grant no permissions.

## Upgrade from Electron

**Keep the old app until you’ve exported your avatar attachments.** They live in the old app’s browser storage. Copying the database alone leaves them behind.

1. Export the full ZIP in the old app, then quit. Keep a copy of the old app and its entire data folder together in case you need to roll back.
2. When the Rust + Tauri version opens the same data folder, it can read your conversations, memories and settings. Check them before you start a new chat.
3. To bring over the attachments, import that ZIP under **Settings → Data → Backup** in the new app. **Restoring replaces the current profile. Profiles can’t be merged.** If you’ve already used the new app, export its data to a separate ZIP first.

To roll back, quit the app and restore the app and data folder you saved together. Replacing only the app may bring back outdated settings.

## Move to another computer

1. Export a ZIP on your original computer using the table above. Transfer it to the new computer.
2. **Restoring replaces the data on the destination computer.** Export that profile to a separate file first if you want to keep it.
3. On the new computer, choose the import option under **Data backup** or **Backup**. Select the ZIP and confirm its name. momo checks the files and reloads the profile.
4. Check History, Notes on momo’s phone and your settings before removing the old installation. Reinstall custom mods from their original files.

## Older profiles and limits

momo reads `settings.sqlite` first. If missing, it imports `data/momo.yaml` and keeps the old file. Use a fresh ZIP for later transfers. When creating the desktop profile for the first time, momo checks the early 0.2 folder `dev.momo.app/v2`. If it finds history or settings, it copies the save, settings and reference audio, leaving the originals intact. It never merges that folder into an existing profile.

The archive and its extracted contents must each fit within 512 MiB. The limit is 2,048 entries and a 4 MiB manifest. Leave space for temporary files and recovery.

Keep separate data folders for development, testing and regular play.
