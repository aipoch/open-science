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
