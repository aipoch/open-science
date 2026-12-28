/* eslint-disable @typescript-eslint/explicit-function-return-type */
import * as T from 'three'

const decode = (encoded) => Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))

// ProcThreeTree's packed metre-scale plant. Reconstruct linear attributes before shading.
async function plant([vertices, indices, encoded], leaf) {
  const stream = new Blob([decode(encoded)]).stream().pipeThrough(new DecompressionStream('gzip'))
  const bytes = await new Response(stream).arrayBuffer()
  if (bytes.byteLength !== vertices * 14 + indices * 2) throw new Error('Invalid plant buffer')
  const geometry = new T.BufferGeometry()
  const attribute = (name, values, width, convert) =>
    geometry.setAttribute(
      name,
      new T.Float32BufferAttribute(Float32Array.from(values, convert), width)
    )
  attribute('position', new Int16Array(bytes, 0, 3 * vertices), 3, (n) => n / 16000)
  attribute('normal', new Int8Array(bytes, 6 * vertices, 3 * vertices), 3, (n) => n / 125)
  attribute('uv', new Uint8Array(bytes, 9 * vertices, 2 * vertices), 2, (n) => n / 255)
  attribute('color', new Uint8Array(bytes, 11 * vertices, 3 * vertices), 3, (n) => (n / 255) ** 2)
  geometry.setIndex(new T.BufferAttribute(new Uint16Array(bytes, 14 * vertices), 1))
  const map = await new T.TextureLoader().loadAsync(leaf)
  map.colorSpace = T.SRGBColorSpace
  return new T.Mesh(
    geometry,
    new T.MeshStandardMaterial({ vertexColors: true, map, side: T.DoubleSide, roughness: 0.55 })
  )
}

// EZ-Tree branch mesh and leaf quads. Use a cutout sprig at middle distance.
function ash([wood, triangles, crown]) {
  function shape(code) {
    const geometry = new T.BufferGeometry()
    const points = Float32Array.from(new Int16Array(decode(code).buffer), (n) => n / 550)
    geometry.setAttribute('position', new T.BufferAttribute(points, 3))
    return geometry
  }
  const trunk = shape(wood)
  trunk.setIndex(new T.BufferAttribute(new Uint16Array(decode(triangles).buffer), 1))
  trunk.computeVertexNormals()
  const leaves = shape(crown)
  const indices = [],
    uv = []
  for (let v = 0; v < leaves.attributes.position.count; v += 4) {
    indices.push(v, v + 1, v + 2, v, v + 2, v + 3)
    uv.push(0, 1, 0, 0, 1, 0, 1, 1)
  }
  leaves.setIndex(indices)
  leaves.setAttribute('uv', new T.Float32BufferAttribute(uv, 2))
  leaves.computeVertexNormals()
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#686341'
  ctx.fillRect(63, 8, 2, 120)
  for (let i = 0; i < 9; i++) {
    const side = i % 2 ? 1 : -1
    ctx.fillStyle = ['#658136', '#88a044', '#4f792f'][i % 3]
    ctx.beginPath()
    ctx.ellipse(64 + side * 19, 10 + i * 11, 10, 25, side * 0.95, 0, Math.PI * 2)
    ctx.fill()
  }
  const map = new T.CanvasTexture(canvas)
  map.colorSpace = T.SRGBColorSpace
  const group = new T.Group()
  group.add(
    new T.Mesh(trunk, new T.MeshStandardMaterial({ color: 0x705843 })),
    new T.Mesh(leaves, new T.MeshStandardMaterial({ map, side: T.DoubleSide, alphaTest: 0.42 }))
  )
  return group
}

export async function foliage({ packed, leaf }, height, root) {
  const model = leaf ? await plant(packed, leaf) : ash(packed)
  const box = new T.Box3().setFromObject(model)
  if (!(height > 0 && box.max.y > box.min.y)) throw new Error('Check plant height')
  model.scale.setScalar(height / (box.max.y - box.min.y))
  model.position.fromArray(root)
  model.position.y -= box.min.y * model.scale.y
  model.traverse((node) => {
    if (node.isMesh) node.castShadow = node.receiveShadow = true
  })
  return model
}
