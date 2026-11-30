---
name: 3d-assets
description: Create or revise editable 3D assets and interactive scenes from the current Session's conversation, figures, data, and Notebook results.
---

## Read evidence from the current Session

Start with the visible request, corrections and attachments. When earlier evidence is needed, use the Host SDK in the JavaScript control tool `repl_execute`. Keep these calls out of the delivered HTML so the scene works offline. If the invoking Frame IDs are missing, inspect the Project's Frame metadata first:

```js
if ((await host.capabilities()).frames) {
  console.log(await host.frames.list({ rootsOnly: false }))
}
```

Match the invoking Session and Frame against the visible conversation context. Follow `nextCursor` with the list option `cursor` if needed. If the identity is ambiguous, use the visible evidence and identify the missing input. In a new call, replace the two string placeholders below with the confirmed IDs. If the invocation supplies a Branch ID, include it as `branchId` in the first read. Otherwise the Host returns the Frame's active Branch. Pin subsequent reads to the Branch returned by the first read.

```js
const sessionId = '<confirmed Session ID>'
const frameId = '<confirmed Frame ID>'
const page = await host.frames.get(frameId, { sessionId })
console.log(page.transcript)
const before = page.transcript.previousCursor
if (before) {
  const branchId = page.branch.branchId
  console.log((await host.frames.get(frameId, { sessionId, branchId, before })).transcript)
}
```

For a Version identified on this conversation path, use its immutable `versionId`. The managed-file catalog covers the whole Project; a filename match alone cannot identify the referenced Version. Use the following calls as needed in the control REPL:

```js
if ((await host.capabilities()).artifacts) {
  const versionId = '<Version ID from the selected conversation path>'
  const sourcePath = await host.artifactPath(versionId)
  console.log(sourcePath)
}
```

For a text input such as CSV, read the returned path in the same control REPL with `await require('node:fs').promises.readFile(sourcePath, 'utf8')` inside the capability check. For a visual reference use a foreground `repl_execute` with `await host.viewImage({ versionId })` when the viewImage capability is available. If evidence is unavailable, identify the specific missing input, preserve source units and distinguish illustrative geometry from measured geometry. An exported Session archive is unnecessary.

## Build and verify the scene

Resolve the intended visual result before modeling. For a request referring to an existing scene, inspect its available source, geometry, materials or screenshots on the selected conversation path. Use the existing editable scene when available. Preserve its subject silhouette, setting, lighting, camera framing and level of detail while applying the requested change. Use a gallery cover as a composition reference only when identified as such. If only text is available, identify which visual details are reconstructed.

For an immersive environment, make the scene fill the opening view. Build the foreground subject, articulated parts, surroundings, materials and light together. Place numerical inspection controls where they can be reached without interrupting the scene. For a stand-alone object or an explicitly requested schematic, frame that narrower deliverable accordingly. Keep source measurements and illustrative geometry distinguishable.

Deliver editable sources and an offline preview. Compare a screenshot of the opening view and a second camera angle with the reference at a comparable scale. Check silhouette, scale against nearby objects, direction of light, surface detail at inspection distance, contact shadows and whether the environment remains recognizable. For a moving assembly, check contact from the opposite side and at multiple phases. For an exhibit, open its evidence from the scene and return to the same room. When adapting an existing room, reopen it through the delivery entry point: shell-only controls may be hidden in a standalone view. Exercise a research-relevant control and compare its result with the source. Report visual fidelity and numerical correctness separately. Return the asset through ordinary Session Artifact delivery when available.

## Publish the HTML scene

Author the scene as HTML and JavaScript. The preview browser executes the scene code. For a small self-contained scene authored directly in the current turn, pass the complete HTML string as `source.content` in the `write_artifact_file` tool arguments:

```js
;({ filename: 'scene.html', mimeType: 'text/html', source: { kind: 'inline', content: sceneHtml } })
```

Here `sceneHtml` represents the actual HTML text to send. When the finished scene already exists on disk, publish the existing bytes with `source: { kind: 'localPath', path: scenePath }`. For large scenes, assemble the selected resources in the execution workspace and publish the file by path. Include the producing execution's returned `runId` as `producerRunId`. In Open Science 1.3.2 a completed REPL result may instead identify that run in `fileEvidence.activityId` when `fileEvidence.activityKind` is `notebook-run`; use the identity from the same successful write. Confirm publication succeeded and verify the offline preview.
