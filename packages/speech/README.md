# @aipoch/speech

Shared speech synthesis for Node hosts. `@aipoch/speech/contracts` is safe for browser use.
The root exports the HTTP synthesizer, stable voice identity and WAV codecs. An instance binds
one voice to a task. Supply a host-approved `fetch` and abort signal, and keep credentials in
the owning process. The audio result is mono PCM; channel conversion happens in the codec.

`@aipoch/speech/kokoro` is for isolated inference workers. The owner provides an installed
model directory and a fresh runtime directory, serializes requests per instance, and drains
native work before shutdown. Importing the package does not install models or start workers.
The host retains ownership of downloads, model leases, playback, subtitles and task lifetime.

## MiniMax synchronous T2A

The [China](https://platform.minimax.cn/docs/api-reference/speech-t2a-http.md) and
[global](https://platform.minimax.io/docs/api-reference/speech-t2a-http.md) OpenAPI specifications
list `POST /v1/t2a_v2` on `api.minimax.cn` and `api.minimax.io` respectively. Both list
`speech-2.8-hd` and `speech-2.8-turbo` and use a bearer API key without a `GroupId` parameter.
The presets are a subset of each speech catalog. Do not derive the URL from a chat or image
provider, or retry on another host: this could send credentials and narration to a different
region or bill the same text twice.

## Beijing streaming presets

- [Bailian](https://help.aliyun.com/zh/model-studio/qwen-audio-tts-http-api) uses the selected
  Beijing, Singapore, or Frankfurt workspace endpoint and bearer key. Qwen Audio 3.1 Flash is
  available in all three configured regions; Plus is only listed for Beijing and Singapore. Only
  `output.finish_reason: stop` completes the request, not a sentence boundary. Ignore audio URLs.
- [Volcengine](https://docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-http-streaming?lang=zh)
  uses a Doubao Speech API key and a voice-specific path for Seed TTS 3.0. Require a successful
  `final` JSONL event. Never reuse an Ark model key or endpoint implicitly.

Both adapters decode ordered base64 chunks as mono 24 kHz PCM16. Only the complete sample is
returned to previews or film generation. This does not enable streaming playback or expose a new
CLI/MCP operation. The user configures credentials and explicitly selects a voice in Settings.

## Local answer and film voices (development validation)

The English v2 and development v3 bundles keep working for English on the same platform during
an upgrade. The multilingual v5 catalog carries four v1.0 voices (English, Japanese, Spanish and French),
Japanese pronunciation data and one shared Spanish/French pronunciation pack. The host checks immutable CDN
objects first, then the pinned Hugging Face source, validating both size and SHA-256. The
English-only `kokoro-js` front end remains the default. Other basic voices use the same
ONNX weights with a language-specific front end and a single style row per phoneme block.
They stay out of the packaged voice picker until human listening and platform validation.

Data sources (exact revisions, filenames and checksums are in `src/runtime-assets.json`):

- `onnx-community/Kokoro-82M-v1.0-ONNX`: model and four voice tensors.
- `ExNihilus/mecab-ipadic-utf8`: Japanese readings; include COPYING and NOTICE.md. Select the
  lowest-cost entry for a matching surface, not full contextual morphological analysis.
- `smile-forge/kokoro-lexicons-fr-de`: French pronunciation dictionary (CC0-1.0). Unknown
  words fail explicitly. Spanish uses spelling and stress rules. Mixed text, names, numbers
  and abbreviations require listening tests; these front ends do not translate the answer.

### Optional Mandarin extension

`mandarinRevisions()` in `packages/research-film/src/model-catalog.ts` defines the independent
bundle. Install from Local capabilities; no basic model installation is required. For development
without a CDN, `OPEN_SCIENCE_KOKORO_ZH_DIR` may point to a local fixture directory. This is not a path supplied by the renderer. Files are
staged and verified by size and SHA-256 before activation. Never substitute the unmodified
upstream graph: it is not byte-compatible with this revision. Do not publish the generated
lexicons or enable network distribution before provenance and license review.

The separate v1.1-zh bundle uses the repaired UINT8 graph with an FP32 output convolution,
`zm_009`, and an offline Mandarin front end with tone rules adapted from Misaki 0.9.4.
No EQ, Python runtime, or cloud fallback is used. A stored Mandarin preference now points only to the
separate `zm_009` bundle. Reading settings never installs files or changes an external binding. Both answer speech and film narration inherit the
selected default unless the user configured an external override. This changes desktop
internals only; there is no new CLI/MCP capability.

### Spanish and French pronunciation

The pinned `phonemizer` distribution contains English voices only. In an unpackaged host,
`OPEN_SCIENCE_KOKORO_ES_FR_DIR` may point to a local validation copy of the shared
`@echogarden/espeak-ng-emscripten` 0.3.5 engine and data. The speech worker checks the pinned
sizes and hashes before loading a private copy. Phrase-level IPA is converted to Kokoro v1
symbols; synthesis still uses the existing local ONNX model, `ef_dora` and `ff_siwis`.
Changing front ends invalidates the affected answer and film identities. The v3 path without
this opt-in retains spelling rules and the French dictionary. The v5 path uses only leased files:
check the compressed data before expansion, bound its size and verify the expanded checksum.

### Distribution gates

`src/narration-bundles.ts` pins the assets. `pending` keeps packaged builds on the English v2
catalog and blocks candidate publication. `approved` allows a reviewed maintainer to publish
candidate objects but does not enable them for clients. Change to `published` only after CDN byte
checks, license clearance and platform validation. Neither user settings nor runtime variables
can lift these packaged-build gates. An unpackaged host can exercise the same managed installation
and worker path with `OPEN_SCIENCE_KOKORO_CDN_PREVIEW=1`; it ignores both development directory
variables. Do not enable this preview in a normal profile while new objects are unavailable.
See [narration publication](../research-film/README.md#narration-cdn-publication).
