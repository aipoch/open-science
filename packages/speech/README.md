# @aipoch/speech

Shared speech synthesis for Node hosts. `@aipoch/speech/contracts` is safe for browser use.
The root exports the HTTP synthesizer, stable voice identity and WAV codecs. An instance binds
one voice to a task. Supply a host-approved `fetch` and abort signal, and keep credentials in
the owning process. The audio result is mono PCM; channel conversion happens in the codec.

`@aipoch/speech/kokoro` is for isolated inference workers. The owner provides an installed
model directory and a fresh runtime directory, serializes requests per instance, and drains
native work before shutdown. Importing the package does not install models or start workers.
The host retains ownership of downloads, model leases, playback, subtitles and task lifetime.
