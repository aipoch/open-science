# JavaScript authoring tools

Resolve the directory containing the loaded `SKILL.md` from the current Skill projection. Treat it as read-only. Use a working copy of the editable scene for builds. In a Node REPL supporting synchronous ES module loading, use the confirmed absolute path:

```js
const path = require('node:path')
const skill = '<absolute directory of this Skill>'
const scene = require(path.join(skill, 'scripts', 'scene.mjs'))
const model = require(path.join(skill, 'scripts', 'model.mjs'))
```

## Start a separate build

Use existing tools when sufficient. For a complete setup, run [prepare.mjs](../scripts/prepare.mjs) from the Skill directory with a new project path. It copies the helpers, resources and [example](../example/build.mjs) and records direct versions. No automatic installation. With permission to install the dependencies, use Node 24 and npm in this working copy.

```sh
node scripts/prepare.mjs /path/to/new-study
cd /path/to/new-study
npm install --ignore-scripts
npm run example
```

Inspect `build/scene.html`. Repeat with `npm run example -- revision-2` for a new output directory. Keep the lockfile with the editable source and use `npm ci --ignore-scripts` to reproduce that environment on a supported platform. Omit installed modules, private inputs and the preview wrapper from delivery. Review any imported source before running a build. If a tool is unavailable, use equivalent checks and state the limitation.

Core model and archive functions accept the caller's libraries. Scene assembly resolves `parse5` from the working copy or accepts its `parse` function as an option. Assembly checks the syntax of each inline scene script after HTML parsing without executing it. Module scripts use the prepared directory’s esbuild installation. Run data conversion and browser bundling from that directory.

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

For several Sessions, match the requested member and call `inspectScience(bytes, require('tar'), member)` again. Respect the selected branch, corrections and recorded omissions. Trace the relevant messages and runs in `result.session` and `result.records` to the inventory Version. Resolve one exact Version with `readVersion(result, versionId)` from the same module. It rejects missing or ambiguous matches. Selected attachment paths are available in `result.attachments`. A digest checks consistency with the inventory. It cannot establish authorship. Never embed the entire archive or history in a preview.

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

## Construct a space

Use [spatial.mjs](../scripts/spatial.mjs) in the browser entry with Three.js. Work in metres, Y up. Add only elements that support the requested activity.

```js
import { room, furniture, daylight, frame } from '../scripts/spatial.mjs'
const studio = room(
  6,
  4,
  [
    [-3, -2, -1, -2, 0, 3],
    [0, -2, 3, -2, 0, 3],
    [-1, -2, 0, -2, 2.2, 3]
  ],
  oak,
  plaster
)
const bench = furniture('desk', oak, steel)
studio.add(bench)
scene.add(studio)
renderer.shadowMap.enabled = true
daylight(scene, [-1, 2, 1], 5)
controls.target.copy(frame(camera, bench, [1, 0.7, 1]))
controls.update()
```

Wall spans contain start X/Z, end X/Z, bottom and top. The three spans leave a doorway. Fit the entrance after placing the subject. Recheck clipping and the closest view on resize. Use `chair` or `shelf` only where needed. Adapt dimensions, hinges, edge radius, finishes and construction to the space.

- `panel(size, material, position, radius)`, `turned(radiusHeightPairs, material)`, `sweep(points, radius, material)` and `surface((u,v) => [x,y,z], material)` describe edge, profile, tube and sheet geometry.
- `terrain(width, depth, heightAt, material)` takes the same X/Z height function used for root placement. Pass `scene.vegetation('monstera')`, `strelitzia` or `ash` from the build to [foliage](../scripts/foliage.mjs) as an embedded resource. Call `await foliage(resource, height, [x,y,z])` in the browser. Include the returned resource credits once. Reserve ash leaf clusters for distance.
- Use `repeat(mesh, matrices)` for identical components. Preserve mappings from instance indices to sample IDs. For an upward-facing subdivided static surface, call `bakeSky(receiver, fixedObjects, rayLength)` once after placement. This estimates occlusion with hemisphere rays. Keep moving parts out, inspect contact shadows and check performance before increasing samples.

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
  labId: 'ring-study',
  sources: [{ id: 'drawing', versionId: 'example-1', locator: 'Ring dimensions' }],
  subject: 'ring',
  entrance: 'overview',
  objects: [{ id: 'ring' }],
  views: [{ id: 'overview', targets: ['ring'] }],
  stations: [{ id: 'measure', object: 'ring', view: 'overview', evidence: 'bore' }],
  evidence: [
    {
      id: 'bore',
      sourceId: 'drawing',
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
const html =
  '<!doctype html><html><body><canvas></canvas>' + scripts + '<!-- science:reader --></body></html>'
const output = scene.assemble({ html, plan, credits: kit.credits })
```

Replace example values with reviewed data. Each view targets known objects and the opening frames the subject. Each station must resolve to an object visible in its view and a published evidence item. Use empty arrays for stations and evidence on standalone models. Keep the same `labId` and pass the selected base plan as `previous` on revisions. Resolve every `sourceId` to a source with its exact Version and row, cell or section locator. Validate that locator against the actual bytes. A matching identifier alone cannot validate a scientific claim. Document intentional changes in `corrections.evidence[id]` or `corrections.stations[id]` for this revision only. Explain requested removals in the editable plan, for example `retired: { stations: { measure: 'Replaced by the two-probe comparison' } }`. Never pass private values in display fields, resources or credits.

## Link exhibits and verify the entry

The embedded reader accepts `paper`, `courses`, `figure`, `reference` and `notebook` sections. Give each item a display-safe source locator and plain `text`, a rectangular `table` with a header row, or `media` as a base64 data URL for PNG, JPEG, WebP, MP4 or WebM. Render selected PDF pages to images and supply cited text or saved Notebook output. Pass translated `labels` to `assemble` for the five sections plus `open`, `close`, `empty`, `search`, `filter`, `previous`, `next`, `back` and `unresolved`. Reserve space for the bottom-center launcher.

```js
window.dispatchEvent(new CustomEvent('science-inspect', { detail: 'bore' }))
```

Listen for `science-reader-change` in the scene. On `event.detail.open`, capture the camera, selected sample and playback state and suspend navigation and playback. Restore them on close. Confirm that each exhibit opens the intended item.

[stageDelivery](../scripts/delivery.mjs) takes a destination directory, the output and the same plan. It verifies the entry and writes `scene.html` and an editable-source receipt `delivery.json` with byte count, entry and plan digests and lab identity. Keep that receipt with the editable project. Repeating a build with identical inputs is safe. Changed files require a fresh destination. Reassembly checks the generated reader block for manual changes.

Publish `output.entry` as the HTML Artifact. Compare its byte count and SHA-256 with `output.bytes` and `output.sha256` after copying. For a local check, save `scene.previewFrame(output.entry)` separately and open it with networking disabled. This wrapper tests a sandboxed iframe under a restrictive content policy. Inspect the parent document for `data-preview="failed"` after loading and interacting. Script errors, rejected promises or policy violations trigger this flag. Verify the rendered scene separately. A static check for an inline script, canvas or SVG and embedded resource attributes cannot prove successful rendering. Apply the [acceptance checks](acceptance.md) to the actual entry too.
