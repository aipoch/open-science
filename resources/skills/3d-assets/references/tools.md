# JavaScript authoring tools

Resolve the directory containing the loaded `SKILL.md` from the current Skill projection. Treat it as read-only. Use a working copy of the editable scene for builds. In a Node REPL supporting synchronous ES module loading, use the confirmed absolute path:

```js
const path = require('node:path')
const skill = '<absolute directory of this Skill>'
const scene = require(path.join(skill, 'scripts', 'scene.mjs'))
const model = require(path.join(skill, 'scripts', 'model.mjs'))
```

The helpers accept dependencies from the caller. Check availability before use. No helper installs packages. If a projected path or optional library is unavailable, use the equivalent checks in the current toolchain and state the limitation.

## Inspect an export

Use [science.mjs](../scripts/science.mjs) only for an export supplied for this task. It reads native v1 Session or project containers in memory with the Node `tar` library. Check the file size before reading. Use the application's package inspector for archives above 256 MiB compressed or expanded, unsupported features or richer import validation.

```js
const { inspectScience } = require(path.join(skill, 'scripts', 'science.mjs'))
const fs = require('node:fs')
const archive = '<confirmed local .science path>'
if (fs.statSync(archive).size > 256 * 1024 ** 2) throw new Error('Use the package inspector')
const bytes = fs.readFileSync(archive)
const result = await inspectScience(bytes, require('tar'))
console.log(
  result.sessions ?? result.inventory.map(({ path, versions }) => [path, versions.map((v) => v.id)])
)
```

For several Sessions, match the requested member and call `inspectScience(bytes, require('tar'), member)` again. Respect the selected branch, corrections and recorded omissions. Trace the relevant messages and runs in `result.session` and `result.records` to the inventory Version. Read its verified bytes with `result.read(row.path)`. Selected attachment paths are available in `result.attachments`. A digest checks consistency with the inventory. It cannot establish authorship. Never embed the entire archive or history in a preview.

## Model and inspect

[model.mjs](../scripts/model.mjs) can export GLB bytes through a locally available Sculta JS module. Keep the source and dimensions editable. Example with `sculta-3d@0.4.7`:

```js
const source = 'units("mm")\nring = pipe(24,12,6,segs=64)'
const glb = await model.buildSolid(require('sculta-3d'), source, ['ring'])
```

This checks the named meshes and compiler topology metadata. Verify the imported dimensions, axes and fit separately. If Sculta is unavailable, build the radial profile or other measured features directly in the scene.

For a browser build, import `cutaway` and `compareViews` from a copy of `model.mjs`. The following Three.js example clears the pin before lifting a cover. Offsets are parent-space scene units, axes local and angles radians. Capture rest transforms after positioning the groups.

```js
const pose = cutaway([
  { node: pin, offset: [0.02, 0, 0], end: 0.3 },
  { node: hinge, axis: [0, 0, 1], angle: Math.PI / 2, start: 0.3 }
])
pose(0.6)
pose(0)
```

For aligned transparent renders, pass Canvas ImageData to `compareViews(reference, candidate)`. Inspect the view with the lowest intersection over union (`iou`). Alpha values of at least 128 count by default. Exclude backgrounds, shadows and labels. The score compares projected silhouettes only.

## Pack a scene

[scene.mjs](../scripts/scene.mjs) supports either a complete inline scene or an authored browser entry. Select materials only when appropriate. `scene.materials(['walnut'])` returns data URLs keyed by file name and source credits. Pass a second argument for an editable staging directory. It refuses conflicting local edits. Available sets are `walnut` and `floor` (base color, OpenGL normal and roughness) and `meadow` (distant background). Apply sRGB to color maps and keep normal and roughness maps linear.

Use `scene.bundleScene` with an available esbuild module for a trusted entry. The browser entry can read `JSON.parse(document.getElementById('scene-resources').textContent)`. Embed the returned script tags once, after the scene's DOM. Include engine notices with the credits. With an already inline scene, omit the build step.

```js
const kit = scene.materials(['walnut'])
const scripts = await scene.bundleScene(require('esbuild'), entryPath, {
  mesh: glb.toString('base64'),
  textures: kit.files
})
```

Pass a complete HTML template with one `<!-- science:reader -->` slot just before the closing body tag. Rebuild from editable inputs on each revision. Keep the previous plan for comparison. Use the same object, view and evidence IDs in the scene code.

```js
const plan = {
  subject: 'ring',
  entrance: 'overview',
  objects: [{ id: 'ring' }],
  views: [{ id: 'overview', targets: ['ring'] }],
  stations: [{ id: 'measure', object: 'ring', view: 'overview', evidence: 'bore' }],
  evidence: [
    {
      id: 'bore',
      section: 'figure',
      title: 'Ring dimensions',
      source: 'Illustrative model, mm',
      table: [
        ['Outer diameter', 'Bore', 'Height'],
        ['48', '24', '6']
      ]
    }
  ]
}
const html = '<!doctype html><html><body>' + scripts + '<!-- science:reader --></body></html>'
const output = scene.assemble({ html, plan, credits: kit.credits })
```

Replace example values with reviewed data. Each view targets known objects and the opening frames the subject. Each station must resolve to an object visible in its view and a published evidence item. Use empty arrays for stations and evidence on standalone models. Pass `previous` to `assemble` on revisions. Explain requested removals in the editable plan, for example `retired: { stations: { measure: 'Replaced by the two-probe comparison' } }`. Never pass private values in display fields, resources or credits.

## Link exhibits and verify the entry

The embedded reader accepts `paper`, `courses`, `figure`, `reference` and `notebook` sections. Give each item a display-safe source locator and plain `text`, a rectangular `table` with a header row, or `media` as a base64 data URL for PNG, JPEG, WebP, MP4 or WebM. Render selected PDF pages to images and supply cited text or saved Notebook output. Pass translated `labels` to `assemble` for the five sections plus `open`, `close` and `empty`. Reserve space for the bottom-center launcher.

```js
window.dispatchEvent(new CustomEvent('science-inspect', { detail: 'bore' }))
```

Listen for `science-reader-change` in the scene. On `event.detail.open`, capture the camera, selected sample and playback state and suspend navigation and playback. Restore them on close. Confirm that each exhibit opens the intended item.

Publish `output.entry` as the HTML Artifact. Compare its byte count and SHA-256 with `output.bytes` and `output.sha256` after copying. For a local check, save `scene.previewFrame(output.entry)` separately and open it with networking disabled. This wrapper tests a sandboxed iframe under a restrictive content policy. Apply the [acceptance checks](acceptance.md) to the actual entry too.
