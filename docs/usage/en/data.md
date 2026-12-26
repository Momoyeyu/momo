# Backup and migration

Your chat history, memories and settings live on this computer. Before upgrading or moving, export a ZIP from **Settings → Data**. **A backup may contain private conversations, model API keys and MCP credentials.** Keep it somewhere private. Don’t attach it to a public issue or share it in a group chat.

## What you keep

History shows the words you exchanged. Memory holds things worth keeping, such as what to call you. Editing a memory leaves the original conversation intact. Export a backup to preserve your whole profile.

A backup includes settings, conversations, memories, reference audio and your portrait selection. The preview restores K1 or K2. Older avatars fall back to K1. Old attachments travel with a full backup, but the game no longer opens them. Keep a separate copy of any custom portrait mod in its original `.momomod` file.

In the preview build, the first time you save a note together, change a setting in chat or use a connected tool, a small stamp appears on a flag in the room. Find it under **Things we’ve done together** in Notes on momo’s phone. Backups keep the category of each stamp. Stamps contain no tool arguments and grant no permissions.

## Move to another computer

1. On the original computer, open **Settings → Data** and select the export icon beside **Backup**. Save the ZIP.
2. **Restoring replaces the data on the destination computer.** Export that profile to a separate file first if you want to keep it.
3. On the destination computer, open the same page and select the import icon. Choose the ZIP and confirm its name. momo checks the files and reloads the profile.
4. Check History, Notes on momo’s phone and your settings before removing the old installation. Reinstall custom mods from their original files.

## Older profiles and limits

The desktop app moves older settings from `momo.yaml` into `settings.sqlite` the first time it opens a legacy profile. Existing ZIP files still work. New exports also include an up-to-date `momo.yaml`. Copying a live database can miss recent entries and separate attachments.

The archive and its extracted contents must each fit within 512 MiB. The limit is 2,048 entries and a 4 MiB manifest. Leave space for temporary files and recovery.

Keep separate data folders for development, testing and regular play. The new Rust desktop app reuses your Electron settings and memories. Legacy portrait attachments live in the previous browser store. To keep them, export a full ZIP from the old app and restore it before continuing in the new app. Early 0.2 profiles still need a manual transfer.
