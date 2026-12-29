# Meeting momo

Four letters are tucked into the paper heart on the title screen. They spell momo. What she calls you is up to you.

[Download momo v0.4.1](https://github.com/Momoyeyu/momo/releases/tag/v0.4.1) · This Rust + Tauri desktop release runs on Apple silicon Macs and Windows x64. Read [saves and reinstallation](data.md) before upgrading. Open **About** at the bottom of Settings for the version, author and license.

## Start a conversation

On a Mac, choose **Not now** if you just want to chat. You can do this even while momo checks system permissions. To enable desktop access later, open **Settings → App access**.

1. In **Settings → Language**, choose a display language and select **Continue**. Chat uses the same language during setup. Afterward, you can set the two separately.
2. Open **Models**. Enter the API URL, key and model name for an OpenAI-compatible service that supports tool calls. Leave the key blank if your local service doesn’t need one. Select **Test** beside the URL.
3. To start with text, choose **Skip for now**. Speech recognition comes with the app. You can [set up TTS](tts.md) later to hear momo speak.
4. Go back to the title screen and choose **Start**. Tell momo what to call you. A nickname is fine, and you can change it later.
5. Follow the guide to **Settings → Data**. Check the new memory, pin it and select **Continue**. Return to the title screen, dismiss the message and choose **Start** again to chat freely.

Once you see **Name saved**, you don’t need to enter it again. Wait for the guide to point to **Settings**, then pin the note. You can continue even if momo couldn’t reply. If the note was deleted, the guide will ask for your nickname again.

Your chat provider processes what you send to momo. Check its terms and pricing before you begin. If the connection fails, select the question mark beside the setup instructions. Your entries and the error stay visible. Check the URL, key and capitalization of the model name, then select **Test** again.

You can pick up the conversation after visiting Settings or History. Going back to the title screen ends the current activity. **Quit** saves pending settings and closes the game and the background processes it started. You can quit during setup too.

On Windows, press **F11** in the main window to enter or leave full screen. To switch to desktop pet mode, leave full screen and restore the window if it’s maximized.

If your provider offers Realtime, enter its full HTTPS URL ending in `/v1/realtime`. Choose a model that supports text output and function calls, then select **Test**. Run the separate vision check to use images. Speech is still transcribed locally. The provider receives text and authorized images. You can keep your current address.

## Change her look

The default portrait, **K1**, has amber eyes. Choose **K2** under **Settings → Customize** for round eyes stitched in gold. Select K1 to switch back, or ask momo to change her look. Your conversation, memories and framing stay the same.

**Match portrait** pairs K1 with K1 Soft and K2 with K2 Bright. To keep a voice when you change portraits, [choose it by name](tts.md) in **Settings → Sound**.

Try asking her to hold up a letter or pick up a controller. These are poses. She can only see your game once you share its window. If a portrait fails to load, Settings shows the fallback. Select the original portrait to retry.

For your own illustrations, go to **Customize → Mods → Get mods → Import file**. Choose a `.momomod` that provides portraits, then enable it under **Installed**. A mod can replace just a few poses. Disable it to bring back the originals.

## Keep a memory

Open **Settings → Data → Memory** to edit, pin or delete a memory. momo can look up pinned memories. Only you can edit or delete them. Deleting a memory leaves your chat history intact.

Pin a plan during a conversation. When you return, look for a gold bookmark by her name and a folded corner in Notes on her phone. The bookmark appears again if the top result of a memory search is pinned. She doesn’t look through her notes before every reply.

To read what you actually said, open **History**. Before upgrading or switching computers, [export a backup](data.md).

## Give her tools

In local chat, try “Turn on the music and your voice” or “Switch the menus to Japanese and keep chatting in English.” Under **Customize**, connect an MCP server. On macOS, you can also install [QQ or the optional Minecraft Fabric integration](https://github.com/Momoyeyu/momo-plugin/releases) from Mods. Enable the mod and use the settings icon on its row. Only connect services you trust.

[QQ 1.1.19](https://github.com/Momoyeyu/momo-plugin/releases/tag/v1.1.19) supports QQ for Mac 6.9.95 (48517). Ask about a forwarded conversation in the same authorized chat where it was shared. Expired messages, permissions or inaccessible attachments can leave gaps. Respect the privacy of everyone in the chat.

On macOS, select the gamepad in chat and [share a game window](game-observation.md) to show momo your Minecraft world. You can do this without a mod.

Manage desktop and browser permissions under **App access**. On macOS, move momo to your desktop from the chat toolbar. Choose **Keep me company** to chat without sharing the screen. **Allow this time** also requires Screen Recording permission and an image-capable model. momo can take screenshots on demand and send them to your selected model. Controlling an app requires separate permission. Returning to chat ends this visit’s screen access.

With app control enabled, try “Show me where Show Grid is, without clicking” or “Turn on Show Grid.” If the app exposes one matching control, momo can briefly highlight it or check whether it is already on. If several windows or controls match, she can ask you to choose.

On Mac, press Command-D while the desktop pet has focus during an approved visit to switch between voice and typing. Returning to typing opens the text field and keeps your draft.

Select the eye icon beside momo to open **Window controls**. Slow down clicks and typing, or enable **Follow changes** on macOS 14.2 or later. During collaboration, momo can watch the approved foreground window in short bursts and send frames to your chosen vision model as needed. Returning to chat resets these choices.

You can change your mind mid-task. Recover unsent instructions beside the text field. Select **Take over** or press Esc twice within a second in momo to end assistance. Detecting Esc while another app has focus requires macOS permission. Completed actions stay in effect. Check the target before sending, ordering or deleting, and finish the step yourself if prompted.
