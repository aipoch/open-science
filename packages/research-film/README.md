# @aipoch/research-film

Generate narrated research films from frozen session snapshots or an existing `video.json`. The default result is a self-contained HTML player plus a source ZIP. MP4 encoding is optional.

For operation replay, supply `source.provenance.mode = "operation-replay"` and a version-1 `source.replay` evidence snapshot. The author returns a separate strict case containing ordered evidence IDs and narration; the JavaScript player derives actor labels and record contents from the frozen evidence. It executes no model-generated scripts or research operations. Multiple records can share one measured narration window. The existing explanation screenplay format is unchanged.

The package owns screenplay validation and correction, shared and per-scene animation authoring, narration chunking and synthesis, caption alignment, audio mixing, timeline construction, the player and its bundled stage, source archives, encoding, and worker lifetimes. It preserves the original `video.json` / `anims/*.js` format.

In Open-Science, generation starts only from the user's research-film button and runs independently of conversation turns. The host uses tool-less model inference for authoring; generation is not exposed as an Agent/MCP tool. Players and source bundles are stored as session-derived film files, not published as conversation Artifacts.

The explanation player supports landscape and portrait playback. Before publication, the desktop host checks the rendered HTML in both orientations. Model-assisted review uses landscape frames. MP4 exports are landscape (16:9) at 720p, 1080p, or 4K. An interrupted MP4 export starts over on the next attempt.

An unfinished generation keeps individual narration WAVs and timing files under `speech/voice/`. A checksum binds their contents to the captions, spoken text, scene IDs, voice engine and model revision. Visual repairs reuse verified recordings and mix them against the current timeline in the worker's temporary directory. Before resuming an unpublished build, the host checks the player and source ZIP against the fingerprint in `pending.json`. A missing or stale fingerprint triggers a rebuild from the remaining checkpoints.

The host owns session/branch authorization, frozen source and approved image staging, model selection and usage accounting, model downloads and leases, data-root admission, storage/publication, UI, and Electron capture/save dialogs. No host imports or Electron dependency are used here.

```ts
import {
  createResearchFilmAuthor,
  createResearchVideoGenerator,
  generateResearchFilm
} from '@aipoch/research-film'
import { researchFilmResources } from '@aipoch/research-film/resources'

const generate = createResearchVideoGenerator({ temporaryRoot })
const author = createResearchFilmAuthor(infer) // (source, systemPrompt, payload, signal) => text
const result = await generateResearchFilm({
  source,
  directory,
  author,
  generate,
  signal,
  modelDirectory,
  modelRevision,
  engineDirectory: researchFilmResources().stageDirectory,
  onProgress
})
// Publish result.playerPath and result.sourcePath only after the host rechecks source authority.
```

Stage the approved `session.json` and `files/` into a fresh job directory before calling. Retain the model lease until generation settles, including cancellation cleanup. Reuse one generator for all entry points sharing a concurrency budget. It admits one generation at a time, owns its workers, and drains native speech requests before terminating them. On hosts with at least four CPUs and 16 GiB RAM it uses two speech workers, with at most four ONNX threads in total.

`createResearchVideoGenerator` also accepts an existing source `specPath` directly. `exportResearchVideoMp4` from `@aipoch/research-film/export` accepts encoder paths and a frame-capture port. This separate entry can be bundled into Electron without shipping the speech pipeline there. `@aipoch/research-film/contracts` is browser-safe.

## Remote speech backends

The film API re-exports the existing speech identity, synthesis and WAV helpers for compatibility.
Non-film consumers should use `@aipoch/speech` directly. The film generator still owns worker
lifetimes, narration timing, mixing and subtitles; the shared package has no dependency on film.

Local desktop and local Web users can add a service under **Settings → Model → Scenario models → Text to speech → Speech services**, or search Settings for `TTS`. Enter the API base URL (including the version prefix, without `/audio/speech`), key, model ID and voice ID. Choose English (default), Mandarin Chinese, Japanese, French, Spanish, German, Korean or Russian for each voice. The provider and voice must support the selected language. **Test voice** plays a fixed sample in that language. Saving does not enable the service: select a voice in Scenario models to opt in. The service receives spoken text and may charge per request. Select **Local Kokoro · English** to switch back to local synthesis. Remote Web and non-interactive callers continue to use local narration.

The host freezes the voice and interface language when generation starts. The spoken language must match `speech.language`. The same authoring request returns `conversationLanguage` with the draft, based on the visible conversation, prioritizing user requests. An unknown or unsupported language falls back to the captured interface language. A language different from the voice appears above the spoken line. No separate language inference request is made. If translations remain incomplete after one correction, the film uses the narration track alone and reports that choice. Preflight shows the voice; the completed film shows the actual tracks. Resuming preserves the draft’s choice. Older films play their embedded audio and captions.

External voices use the configured language without classifying individual lines. Local Kokoro still rejects incompatible scripts. Only English speech has word highlighting; other languages use measured segment times. Speech requests use the proxy-aware host transport and reject redirects without forwarding text or credentials.

The settings UI supports `audio-speech` with WAV output. A configured external voice requires no local narration installation. Existing films retain their audio. Changing the endpoint, model or voice requires a new generation for unfinished drafts; a verified build awaiting publication keeps its original sound. The 3D branded ending uses the bundled recording. Remote word highlighting is estimated, not a provider-supplied transcript.

Passing `speech` to `generateResearchFilm` (or `ResearchVideoGenerationInput`) routes narration
through an HTTP TTS endpoint instead of the local Kokoro model; omitting it keeps the existing
local pipeline unchanged. Remote synthesis executes in the process that owns the generator —
never in a speech worker — and every request goes through `createResearchVideoGenerator({ remoteFetch })`,
so a host can inject its proxy-aware transport (defaulting to the platform fetch) and keep remote
narration behind the host's network policy. Two wire shapes are supported: `audio-speech`
(OpenAI-compatible `{ model, input, voice, response_format }` returning raw WAV bytes) and
`chat-completions` (chat endpoint carrying the spoken text in an `assistant` message with
`audio: { format, voice }` and base64 WAV in `choices[0].message.audio.data`, the Xiaomi MiMo TTS
shape). The `voice` value is passed through verbatim, so provider voice IDs and base64 clone
samples both work.

```ts
const generate = createResearchVideoGenerator({
  temporaryRoot,
  remoteFetch: hostProxyAwareFetch // optional; defaults to the platform fetch
})
const result = await generateResearchFilm({
  /* ...same options as above... */
  generate,
  speech: {
    kind: 'remote-http',
    style: 'chat-completions',
    endpoint: 'https://api.example.com/v1/chat/completions',
    model: 'tts-model-id',
    voice: 'voice-id-or-base64-sample',
    apiKey // sent as `Authorization: Bearer …`; never part of the identity or cache keys
  }
})
```

Remote English captions distribute each chunk's measured audio duration across its spoken words by
character count and punctuation, without additional HTTP requests. Local Kokoro retains its
prefix and suffix timing probes. Endpoints must use HTTP(S) and reject URL userinfo and
credential-bearing query parameters. Pass credentials through `apiKey`. The engine identity in
`timings.json` and the source archive contains only the protocol and a SHA-256 digest of the
endpoint, model, and voice configuration. Changing any of these invalidates retained speech.
Responses are read through a bounded stream with a hard byte cap, and
every early rejection releases the response body, before decoding. Endpoints
must return WAV (PCM 16/24/32-bit or IEEE float32); compressed audio is rejected with an
actionable error. The host remains responsible for credentials, disclosure of narration text to
the endpoint, rate limiting, and opt-in UI.

Resources and workers resolve relative to the installed package, not the application's working directory. Keep `dist` and `resources` together. Run the Node pipeline outside an ASAR; desktop hosts can stage this package into their ordinary Node backend. The package contains no downloaded narration weights, ONNX engine, voice binary, or FFmpeg executable. Catalogs pin downloads for the host's model manager. Existing `sharp` is reused through normal package dependency resolution.

Open-Science uses the selected model to review narration against the [nine-point rubric](resources/authoring/SCRIPT.md) before producing the illustrations. For a session with an eligible offline ES-module app, the host can offer to stage its modules with the user’s consent. Open-Science supplies `reviewPlayer` to inspect each generated research explanation in the desktop HTML renderer. Narration scores are advisory. The desktop checks both aspect ratios. Drawing errors, blank animations, text overlap and clipping share a budget of three repairs. At the limit, it selects the playable version with the fewest rendering failures, then the fewest text defects, keeping the earliest on a tie. An embedded app that fails to run can be replaced by a drawing. See the [authoring format](resources/authoring/SKILL.md) and [drawing API](resources/authoring/KIT.md).

```sh
npm run build
npm test
```

From the repository, `npm run check:packages -- --packages=research-film` also builds and tests a fresh isolated copy, installs its tarball in a separate consumer, exercises the packaged worker/player, checks CommonJS and ESM imports, browser contracts, declarations and private-import rejection. Native voice quality, hardware performance and Electron frame capture require the host acceptance checks.

### Scene videos

`scene-video` uses the selected Session branch. The author selects exhibits and narrates findings from the conversation. The desktop can stage a linked offline HTML scene that implements the tour messages, calls `attachSceneTour`, draws a canvas from an absolute time and camera pose, or exposes one of the supported laboratory viewer interfaces. The player applies each shot to the original camera and native controls. Sessions without a supported scene use an illustrated reconstruction. Model input includes the exhibit names and Session text. The source HTML stays local and is embedded in the finished player and its source archive.

The opening workspace starts at the first visible user or agent message on that branch and scrolls forward in conversation order. The ending holds the beginning of the latest message in view with earlier messages above it when available. Both views use the saved conversation. During exhibit changes, the camera shifts to make room for an evidence panel as it fades in and returns smoothly as it fades out.

For a native close-up with identifiable static geometry, the player compares the source view with nearby camera positions. It measures the subject’s visible spread, takes account of one-sided surfaces and registered spherical obstacles, and changes direction when another view scores at least 20% better. It reuses that direction throughout the shot and on seeks. Screen stations, textured labels and explicitly authored camera tracks keep their source framing.

English Kokoro scene narration uses `af_heart` at 1.2×. Other local voices use 1× with segment-level timing; Mandarin always requires the separate `zm_009` bundle. When a spoken line takes longer than its shot, the engine extends playback and maps the camera and scene actions back to the authored timeline. The desktop seeks through each shot before publication. The existing MP4 exporter renders the landscape player at the selected Film resolution.

## Narration CDN publication

The host manages the basic voices and Mandarin extension independently with aggregate progress per pack. Transport uses individual
content-addressed files under `https://statics.aipoch.com/open-science/research-narration/<sha256>/<file>`.
Platforms share model objects; native ONNX libraries differ. Matching ONNX runtime files in the other installed pack are verified and copied locally before downloading missing files.
The pinned `onnxruntime-node@1.21.0` package files use npmmirror first and unpkg as fallback;
these 16 files are excluded from internal CDN publication. Model weights, other dependencies, and
GitHub-hosted license notices use the internal CDN first. Source selection does not race upstream
probes, and transport or integrity failures fall back to the pinned upstream URL. Every file still
requires its catalog size and SHA-256. Existing installed revisions and receipts remain valid; this changes only transport.

For the released catalog, use the **Publish research narration CDN assets** workflow from a reviewed repository revision.
Like the existing runtime-bundle publisher, it uses the workflow run’s own code and catalog; checkout
is pinned to `github.sha`, with no separate source-ref input. This remains a trusted-maintainer
operation: run it only from reviewed code. Start with
`dry_run: true` to download and verify the internal CDN files and retain the bundle manifest. Then run
with `dry_run: false` to publish them using the existing S3 secrets and CDN variables. Publication
uses conditional create-only writes, reuses matching objects, rejects conflicting objects, and checks
the bytes served by the CDN. Publish and verify the assets before releasing the client.

Local equivalents (after `npm run build:packages`):

```sh
node scripts/publish-narration-assets.mjs stage
node scripts/publish-narration-assets.mjs verify
node scripts/publish-narration-assets.mjs publish
node scripts/publish-narration-assets.mjs check
```

### Multilingual candidate

The default catalog stays on the released assets. Generate an offline manifest or stage the
candidate with `--candidate` from the repository root. This does not change the workflow's
checkout, secret handling or dry-run default.

```sh
node scripts/publish-narration-assets.mjs manifest out/narration-candidate --candidate
node scripts/publish-narration-assets.mjs stage out/narration-candidate /path/to/reviewed-inputs --candidate
node scripts/publish-narration-assets.mjs verify out/narration-candidate --candidate
```

For each `upstream: null` object, supply the exact reviewed file under the input directory:
`model_zh_uint8.onnx`, `segment.bin.gz`, `pronunciation.bin.gz`, `en.bin.gz` and
`espeak-ng.bin.gz`. The last is the pinned engine's original `espeak-ng.data` compressed with
Node 24.22.3 `gzipSync` at level 9. Do not use an unmodified graph or an unverified fallback.
Never commit these inputs. The candidate catalog excludes the obsolete v3 French dictionary.

The [speech distribution gate](../speech/README.md#distribution-gates) blocks publishing the
candidate while review is pending. After approval, authorized maintainers can use `publish` with
the same candidate directory and `--candidate`, then `check` with `--candidate` to verify served
bytes. The initial upload requires the staged generated files. Do not enable packaged clients
until the complete catalog has been verified.

`publish` requires the same `CDN_BASE_URL`, `S3_PREFIX`, `S3_BUCKET` and AWS credentials as the existing
CDN publication workflows. `stage` deduplicates the internal-CDN assets from all platform catalogs
into `out/research-narration`, with one manifest and files grouped by hash; the client does not download or trust that manifest. MP4
encoder assets are separate and are not included here. Old content-addressed files must remain
available while supported client versions reference them.
