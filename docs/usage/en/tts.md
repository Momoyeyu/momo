# Giving momo a voice

Typing and microphone input work without a speech service. To hear spoken replies, connect one. Synthesis sends lines and the selected reference recording to that service and may incur charges.

## Microphone spelling corrections

In **Settings → Sound**, select the question mark beside **Voice corrections** to see what gets sent and when charges may apply. Corrections are off by default. Changes take effect the next time you use the mic. Local speech recognition works either way.

When enabled, momo listens for Chinese, Japanese and English in the same utterance. If a name, game title or term sounds ambiguous, she sends that segment’s transcript and candidate spellings to your chat model. This can cost extra. A matching name can come from your first meeting if the confirmed name is still visible. The correction request excludes recordings, screen contents and chat history.

When voice corrections are on, momo can restore the capitalization of English names you typed in the last three completed exchanges of this meeting. This happens on your device, only when the letters match and there is a single spelling. Turning corrections off or leaving the meeting clears these hints.

The model can only pick from the proposed spellings. You keep the original transcript if the result is uncertain, the request fails, 850 ms pass, or you start speaking again. Turning off the microphone drops any pending segment. Type important numbers and names if you need an exact match.

You can pause briefly mid-sentence. During desktop assistance, momo stops the previous action as soon as she detects your voice. If the mic has already picked up sound while starting, a keyboard command you enter at the same time may be held as a draft. Use the draft button beside the input field to review and send it yourself. Restoring a previously sent message does not undo earlier actions.

While the microphone is open, momo compares incoming speech with a short local buffer of her own playback to reduce false interruptions. Closing the microphone discards the input. Only the end of recent playback can remain in local memory for up to 450 ms to suppress echoes if you reopen the microphone immediately. Headphones can help in a noisy room or with loud speakers.

Capitalization is handled locally. The optional correction step makes at most 12 extra calls per minute. If you run out of credit, hit a rate limit or time out, momo keeps the transcript and pauses further requests. Regular chat is unaffected.

## Connect a voice service

Open **Settings → Models → Speech synthesis**. Choose GPT-SoVITS or IndexTTS and enter the service URL and synthesis key. Each engine remembers its own URL and key. Changing the protocol, host or port clears the old key for that engine. Enter the key for the new service.

For [momo-tts](https://github.com/Momoyeyu/momo-tts), copy the address from the connection panel, including the final `/gpt` or `/index`. Keep the admin key private. If you already use a compatible service, keep its existing address.

## Choose a voice

The game includes two Japanese samples, **K1 Soft** and **K2 Bright**. Open **Settings → Sound** and play the sample beside the voice name. Samples play locally without a service URL. **Match portrait** uses the recommendation for the current portrait. Choose a name to keep the same voice across portraits. Browsing or changing portraits does not synthesize speech. If you switch voices during a reply, the remaining lines appear as text. The new voice starts with the next reply.

Your existing recording and transcript stay intact. Select **Custom reference clip** under **Settings → Models → Speech synthesis** to use them again. If a preset is missing, select another source.

## Choose a reference recording

Use a clear recording of one speaker, without background music or long pauses. A 3–10 second mono WAV up to 10 MiB is a good starting point. With GPT-SoVITS, enter the words in the recording under **Transcript**, including punctuation where the speaker pauses. IndexTTS does not need a transcript.

If the voice sounds flat, try a recording with the energy and rhythm you want. Keep the transcript faithful to the recording.

## Listen, switch and replay

Click the play icon beside the URL, or preview the voice in **Settings → Sound**. The test line is “Hi，我是 momo” in every interface language. Replies follow the conversation language.

After switching engines, preview again. The first request may take longer while the model loads. Use **Replay** in the chat history to hear a line again. During the same chat, recent lines can reuse the original performance. Changing voices, switching engines or entering a new chat can cause older lines to be synthesized again.

In “Wait — I have a question,” momo pauses at the dash. In “3–5 minutes,” she reads it as “to.” Lines containing only punctuation stay silent. Captions, history and reference transcripts keep their original wording.

## If the voice is silent

- **Preview works, but chat is quiet.** Check the voice button in chat and the voice volume in Sound. The mic controls input only.
- **Connection or key error.** Check the selected engine, the address suffix and the synthesis key. Use an address reachable from the computer running momo.
- **Busy service or slow first line.** Wait for the current request to finish. If you host the service, check GPU memory and recent operations on the management page.
- **Need a service?** Follow the [momo-tts setup guide](https://github.com/Momoyeyu/momo-tts#readme).
