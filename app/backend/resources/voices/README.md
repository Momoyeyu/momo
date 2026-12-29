# Bundled speech references

The release manifest is the only source of built-in voices. An empty list keeps the import form available. Never put player files, third-party auditions or test tones in this directory.

The K1 and K2 references are original Japanese Voice Design outputs. Each
was generated from text and performance directions, without input audio.
The original WAV and literal transcript belong together, even for responses
spoken in a different language. See the [K1 notice](k1-s08.license.txt) and
[K2 notice](k2-u02.license.txt) for attribution and usage evidence.

`allowRedistribution` records clearance for the project to ship the file in
official momo releases. It does not grant players a right to republish it.
`allowReferenceSynthesis` covers using the recording for speech within momo,
including the configured provider. The sample button needs no provider.

For each approved recording, add its WAV, a notice named `<id>.license.txt` and one entry in `manifest.json`. Keep the ID stable across releases. The notice must identify the source, attribution, terms, and evidence permitting both redistribution of the recording and its use as a synthesis reference. Keep private contracts outside the repository. A readable notice and explicit decisions are required by the build. The release owner verifies the rights.

| Field | Value |
| --- | --- |
| `voices[].id` | Start with a lowercase ASCII letter. Use up to 48 letters, digits and hyphens. Reserve `follow` and `custom`. |
| `names` | Short display names for `zh`, `en` and `ja`. |
| `language`, `transcript` | The recording's language and exact spoken text, independent of the game language and pronunciation rules. |
| `sha256` | Digest of the complete `<id>.wav`. Use 3–10 s of mono PCM16 at 16–48 kHz. |
| `allowRedistribution`, `allowReferenceSynthesis` | Both must be true only after review. |
| `portraits` | Map each supported portrait ID to the recommended voice ID. Omit a recommendation until it is available. |

`speech.voices` lists available names, languages and portrait bindings. `speech.sample` returns signed little-endian PCM16 with its sample rate. Both are local reads. A missing preset never selects an old personal recording. Synthesis uses the same selected source for GPT-SoVITS and IndexTTS. Only GPT-SoVITS receives a transcript.

Run `python -m pytest -q tests/test_voice_catalog.py` from the backend environment. The freeze step packages only the manifest and its reviewed entries.
