# Optional desktop dictation engine

Desktop packaging fails in `afterPack` if the application tree or its ASAR indexes contain Sherpa native libraries, even for the package's own architecture. Distribute them through the optional engine catalog; the dictation worker and unrelated ONNX runtime libraries may still ship with the application.

The **Release optional dictation engine** workflow prepares sherpa-onnx 2.0.1 for the desktop CPU targets. It runs separately from application packaging. Its default dry-run verifies the pinned npm inputs, stages the exact library and license files, and loads the native decoder on each runner.

For a release, run the workflow on the default branch with `dry_run` disabled. It uses the project Developer ID on macOS and the project Authenticode publisher on Windows. GitHub signs build provenance for the staged files on every target, including Linux. The workflow uploads content-addressed objects to the project CDN and emits one release catalog per target. Dry-run catalogs contain unsigned hashes and are for local validation only.

Before enabling a target, verify the published bytes against its release catalog and workflow attestation, then smoke-test a packaged desktop build with that catalog. Check acquisition, offline recognition in English and Mandarin, cancellation and uninstall. Add the reviewed target entry to `build/dictation-engines.json`, keeping older reviewed revisions after the current one. An empty catalog keeps dictation hidden. The application pins the hashes of the final signed artifacts.

The first installation also downloads the SenseVoice Small int8 weights, vocabulary and FunASR Model License from the pinned assets in `src/main/dictation/model-assets.json`. Preserve model attribution, the sherpa-onnx Apache license, ONNX Runtime MIT license and third-party notices when publishing. A license review of new upstream revisions includes any statically linked dependencies.

## Publishing model assets

Run **Publish dictation model CDN assets** with `pack=sensevoice`, then repeat with `pack=whisper`.
Review redistribution and attribution for the pinned model revisions before a public run. A
`dry_run=true` run stages the files, verifies their sizes and SHA-256 digests, and attaches the
manifest. After approval, run on the default branch with `dry_run=false`. The workflow uses the
existing CDN publication credentials and verifies model range responses and all file hashes at the
public URLs after upload.

The client tries the content-addressed model URLs first and falls back to the pinned upstream files
on source failure. Publish and verify the corresponding objects before shipping a desktop version
that prefers them. A missing CDN object returns to upstream automatically. The model files are
shared across platforms, and the engine signing and publication workflow remains separate.

Each macOS catalog entry must retain the generated `minimumMacOS`, the highest Mach-O deployment target among that architecture's addon and libraries. The first compatible entry in catalog order is recommended; entries with missing or invalid minima cannot run. If none is compatible, known installations can still be removed without exposing capture or installation. The app itself keeps its existing minimum system version. Regenerate old private dry-run catalogs before testing.

The base recognizer detects Mandarin, English, Cantonese, Japanese and Korean automatically. After installing the base, users can add French or Spanish in Settings. Both use the same optional Whisper Base multilingual int8 encoder, decoder and vocabulary (153.2 MiB including the MIT license). The extension reuses the signed base engine and has its own installation receipt. Settings → Models → Local capabilities owns the dictation language selector. Each recording uses the language selected at its start. Validate both languages with the same installation, then uninstall the extension and verify base dictation still works.

During packaged validation, start recording in the editor and try to start another dictation or uninstall the active pack. Both operations must wait for the recording to end or be cancelled. Verify microphone denial and disconnection with a physical device, then reconnect and dictate offline. Include a French or Spanish recording longer than 30 seconds so it exercises decoder segmentation.

If an installation is damaged, Retry verifies existing speech files and downloads missing or corrupt assets. Settings can remove a partial download. An unrecognized installation version requires an application update.
