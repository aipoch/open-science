import { readFileSync } from 'node:fs'
import * as sculta from 'sculta-3d'
import * as esbuild from 'esbuild'
import { buildSolid } from '../scripts/model.mjs'
import { assemble, bundleScene, materials } from '../scripts/scene.mjs'
import { stageDelivery } from '../scripts/delivery.mjs'
import { delimited, notebookPages } from '../scripts/evidence.mjs'

const dimensions = delimited(
  'Part,Outside (mm),Bore (mm),Height (mm)\nCap,48,28,6\nSleeve,42,28,22\nBase,48,28,5'
)
const parts = dimensions.slice(1)
let z = 0
const solid = [
  'units("mm")',
  ...parts.toReversed().map(([name, diameter, bore, height]) => {
    const center = z + height / 2
    z += Number(height)
    return (
      name.toLowerCase() +
      ' = pipe(' +
      [diameter / 2, bore / 2, height] +
      ',at=(0,0,' +
      center +
      '),segs=128) | bevel(top_rim, 0.45, segs=3) | bevel(bottom_rim, 0.45, segs=3)'
    )
  })
].join('\n')
const glb = await buildSolid(
  sculta,
  solid,
  parts.map(([name]) => name.toLowerCase())
)
const kit = materials(['walnut'])
const scripts = await bundleScene(esbuild, 'example/view.mjs', {
  glb: glb.toString('base64'),
  textures: kit.files
})
const source = 'Illustrative design · revision 1'
const plan = {
  labId: 'sleeve-study',
  subject: 'sleeve',
  entrance: 'front',
  objects: [{ id: 'sleeve' }],
  views: [{ id: 'front', targets: ['sleeve'] }],
  stations: [{ id: 'probe', object: 'sleeve', view: 'front', evidence: 'sizes' }],
  sources: [{ id: 'model', versionId: 'example-1', locator: 'example/build.mjs · dimensions' }],
  evidence: [
    {
      id: 'sizes',
      section: 'figure',
      title: 'Part dimensions',
      table: dimensions,
      links: ['notes', 'calculation']
    },
    {
      id: 'notes',
      section: 'paper',
      title: 'Assembly notes',
      pages: [
        {
          title: '1 · Alignment',
          text: 'The cap, sleeve and base share a 28 mm bore. Look down the axis to check the opening.'
        },
        {
          title: '2 · Contact',
          text: 'At rest the two joints close. The lower face of the base stays on the bench.'
        }
      ],
      links: ['sizes', 'drawing']
    },
    {
      id: 'lesson',
      section: 'courses',
      title: 'Check the fit',
      text: 'Separate the parts. Rotate above the cap, then close the stack to inspect the bore.',
      links: ['sizes']
    },
    {
      id: 'drawing',
      section: 'reference',
      title: 'Design table',
      text: 'The model uses nominal dimensions. No tolerances or measured loads are supplied.',
      links: ['sizes']
    },
    {
      id: 'calculation',
      section: 'notebook',
      title: 'Stack height',
      pages: notebookPages(
        {
          cells: [
            {
              cell_type: 'code',
              source: parts.map((row) => row[3]).join(' + '),
              outputs: [{ data: { 'text/plain': String(z) } }]
            }
          ]
        },
        [0]
      ),
      links: ['sizes']
    }
  ].map((row) => ({ ...row, source, sourceId: 'model' }))
}
const html = readFileSync('example/index.html', 'utf8').replace(
  '<script id="bundle-placeholder"></script>',
  () => scripts
)
const credits = [...kit.credits, readFileSync('node_modules/three/LICENSE', 'utf8')]
const output = assemble({ html, plan, credits })
console.log(stageDelivery(process.argv[2] ?? 'build', output, plan))
