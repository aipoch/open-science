---
name: 3d-assets
description: Create or revise editable 3D assets and interactive scenes from the current Session's conversation, figures, data, and Notebook results.
---

## Read evidence from the current Session

Start with the visible request, corrections and attachments. For earlier evidence, use the Host SDK in `repl_execute`. If the invoking Frame IDs are missing, inspect the Frame catalog:

```js
if ((await host.capabilities()).frames) {
  console.log(await host.frames.list({ rootsOnly: false }))
}
```

Match the Session and Frame to the visible conversation. For more results, pass `nextCursor` as `cursor`. If the match is ambiguous, stay with the visible evidence. Substitute the confirmed IDs below. The first read defaults to the Frame's active Branch. Pass the invoking `branchId` when known.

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

Use the Artifact `versionId` referenced on that branch. Filenames can recur across Versions. For a text input such as CSV:

```js
if ((await host.capabilities()).artifacts) {
  const versionId = '<Version ID from the selected conversation path>'
  const sourcePath = await host.artifactPath(versionId)
  console.log(await require('node:fs').promises.readFile(sourcePath, 'utf8'))
}
```

For images, use `await host.viewImage({ versionId })` in a foreground `repl_execute` when the capability is available.

## Build and verify the scene

When revising a scene, start from its editable source when available. Use reference images to match the subject's silhouette, setting, lighting, framing and level of detail. Preserve source units and identify geometry reconstructed from text or estimated from images.

For an immersive scene, fill the opening view with the subject and its surroundings. Keep inspection controls clear of the subject. For a stand-alone object, frame the object itself.

Deliver editable sources and a preview that opens offline. Open the delivered scene, compare its opening view and a second angle with the reference, and check a relevant measurement or control against the source. For moving parts, inspect contact from both sides at several points in the cycle. For an exhibit with linked evidence, open a reference and return to the same room.

## Publish the HTML scene

For a small, self-contained scene, pass the complete HTML to `write_artifact_file`:

```json
{
  "filename": "scene.html",
  "mimeType": "text/html",
  "source": { "kind": "inline", "content": "<complete scene HTML>" }
}
```

For a scene assembled on disk, pass `source: { kind: 'localPath', path: scenePath }` and the producing run's ID as `producerRunId`.
