# Third-party resources and notices

The [MIT license](LICENSE.md) covers momo's original code. It does not replace the licenses of third-party software, character assets, fonts, or model weights. Keep the applicable copyright notices and license texts when redistributing these components.

The application ships with the original [K1 and K2 portraits](app/frontend/public/portraits/), local fonts and pinned speech and retrieval resources. The [v0.3.2 notices](https://github.com/Momoyeyu/momo/blob/v0.3.2/THIRD_PARTY_NOTICES.md) cover the character and runtime included in that earlier release.

| Component | Source and applicable notices |
| --- | --- |
| Noto Sans SC, Noto Sans JP and Nunito | SIL Open Font License. [Font provenance and manifests](app/frontend/public/fonts/README.md); [SC license](app/frontend/public/fonts/notosanssc-OFL.txt), [JP license](app/frontend/public/fonts/notosansjp-OFL.txt), [Nunito license](app/frontend/public/fonts/nunito-OFL.txt). Website copies preserve the same notices. |
| SenseVoice-Small and Silero VAD | [Pinned speech-resource provenance](app/backend/resources/asr/PROVENANCE.md) and [manifest](app/backend/resources/asr/manifest.json). SenseVoice model weights use the [FunASR Model Open Source License Agreement](app/backend/resources/asr/licenses/FunASR-MODEL-LICENSE); its MIT source-code notice does not replace the model license. Silero retains its [MIT notice](app/backend/resources/asr/licenses/Silero-VAD-LICENSE). |
| Multilingual E5 small | [Model license](app/backend/resources/embedding/multilingual-e5-small/LICENSE), [upstream model card](app/backend/resources/embedding/multilingual-e5-small/UPSTREAM_README.md), and [pinned manifest](app/backend/resources/embedding/multilingual-e5-small/manifest.json). |
| Optional microphone correction | [python-pinyin](https://github.com/mozillazg/python-pinyin) ([MIT](app/backend/resources/asr/licenses/python-pinyin-LICENSE)) checks likely homophones locally. |
| Optional voice synthesis | [momo-tts](https://github.com/Momoyeyu/momo-tts) maintains both engines and their [source and model licenses](https://github.com/Momoyeyu/momo-tts/blob/main/THIRD_PARTY_NOTICES.md). The game includes a client only. |
| Phase & Presence | Original compositions performed with public-domain samples from Versilian Studios’ [VCSL](https://github.com/sgossner/VCSL/tree/c1ea7bcc3c7309650ab0da9d15c9cd1fbc4a4c7e) and [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE/tree/440300901dfe9275fd84e0b7763af1f8443ae62e) (CC0). See [score and production notes](app/scripts/sound/score/README.md). The [interaction sounds](app/scripts/sound/foley/README.md) are synthesized offline. |
| Other software dependencies | Python and JavaScript dependencies retain their individual licenses. Lockfiles identify versions; they do not grant a replacement license for those packages. |

The room background is project-created AI-generated artwork; its provenance is recorded in [stage assets](app/frontend/public/stage/README.md). momo's abstract mark and wordmark are original artwork; see [brand sources](brand/README.md). The original paper-cut character is AI-assisted project artwork; [source images and generation record](docs/assets/mascot/README.md) are kept separately from third-party character resources. README and website demonstrations use isolated, synthetic conversations; see the [demonstration provenance](site/docs/public/media/asset-notice.txt).

No default character reference recording, private voice sample, personal configuration or user memory is provided. Users supply reference audio they have the right to use; synthesis sends that reference to the voice service they configure.
