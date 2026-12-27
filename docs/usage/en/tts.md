# Giving momo a voice

Typing and microphone input work without text-to-speech (TTS). To hear replies, connect a speech service and choose a recording you have permission to use. Your chosen service receives the lines and the reference recording.

## Microphone spelling corrections

Turn on **Voice corrections** in **Settings → Sound**. The change takes effect the next time you open the microphone. It is off by default. Local speech recognition works either way.

When enabled, momo listens for Chinese, Japanese and English in the same utterance. If a name, game title or term sounds ambiguous, she sends that segment’s transcript and candidate spellings to your chat model. This can cost extra. A matching name can come from your first meeting if the confirmed name is still visible. The correction request excludes recordings, screen contents and chat history.

The model can only pick from the proposed spellings. You keep the original transcript if the result is uncertain, the request fails, 850 ms pass, or you start speaking again. Turning off the microphone drops any pending segment. Type important numbers and names if you need an exact match.

While the microphone is open, momo compares incoming speech with a short local buffer of her own playback to reduce false interruptions. Closing the microphone clears the buffer. Headphones can help in a noisy room or with loud speakers.

Capitalization is handled locally. The optional correction step makes at most 12 extra calls per minute. If you run out of credit, hit a rate limit or time out, momo keeps the transcript and pauses further requests. Regular chat is unaffected.

## Connect a voice service

Open **Settings → Models → Speech synthesis**. Choose GPT-SoVITS or IndexTTS and enter the service URL and synthesis key. Each engine remembers its own URL and key.

For [momo-tts](https://github.com/Momoyeyu/momo-tts), copy the address from the connection panel, including the final `/gpt` or `/index`. Keep the admin key private. If you already use a compatible service, keep its existing address.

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
