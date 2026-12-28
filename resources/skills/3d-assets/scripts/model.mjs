/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Use a caller-supplied Sculta module. No shell, implicit downloads or temporary project files.
export async function buildSolid(sculta, source, requiredParts) {
  const bytes = Buffer.from(await sculta.exportMesh(source, 'glb', { strict: true, scene: true }))
  if (
    bytes.length < 20 ||
    bytes.toString('ascii', 0, 4) !== 'glTF' ||
    bytes.readUInt32LE(4) !== 2 ||
    bytes.readUInt32LE(8) !== bytes.length ||
    bytes.toString('ascii', 16, 20) !== 'JSON'
  )
    throw new Error('Invalid GLB header')
  const scene = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
  const names = new Set()
  for (const { name, mesh, extras } of scene.nodes) {
    if (mesh === undefined) continue
    const facts = extras?.sculta
    if (
      !name?.trim() ||
      names.has(name) ||
      !scene.meshes[mesh]?.primitives?.length ||
      facts?.watertight !== true ||
      facts.non_manifold_edges !== 0 ||
      !(facts.tris > 0)
    )
      throw new Error('Invalid or duplicate mesh: ' + name)
    names.add(name)
  }
  if (!names.size || requiredParts.some((id) => !names.has(id)))
    throw new Error('Check exported parts: ' + [...names].join(', '))
  return bytes
}

// Capture local transforms once. Supply separate parent groups for independent motions.
export function cutaway(parts) {
  const nodes = new Set()
  const tracks = parts.map(
    ({ node, offset = [0, 0, 0], axis = [1, 0, 0], angle = 0, start = 0, end = 1 }) => {
      if (
        nodes.has(node) ||
        offset.length !== 3 ||
        axis.length !== 3 ||
        ![...offset, ...axis, angle, start, end].every(Number.isFinite) ||
        Math.hypot(...axis) === 0 ||
        start < 0 ||
        end > 1 ||
        end <= start
      )
        throw new Error('Invalid cutaway track')
      nodes.add(node)
      const origin = node.position.clone()
      const rest = node.quaternion.clone()
      const delta = origin.clone().set(...offset)
      const direction = origin
        .clone()
        .set(...axis)
        .normalize()
      return (value) => {
        const t = Math.max(0, Math.min(1, (value - start) / (end - start)))
        node.position.copy(origin).addScaledVector(delta, t)
        node.quaternion.copy(rest)
        node.rotateOnAxis(direction, angle * t)
      }
    }
  )
  return (fraction) => {
    if (!Number.isFinite(fraction)) throw new Error('Expected a finite pose')
    for (const apply of tracks) apply(fraction)
  }
}

// Pass two aligned Canvas ImageData objects. Exclude shadows, labels and opaque backgrounds.
export function compareViews(reference, candidate, threshold = 128) {
  if (
    reference.width !== candidate.width ||
    reference.height !== candidate.height ||
    !Number.isInteger(threshold) ||
    threshold < 1 ||
    threshold > 255
  )
    throw new Error('Check view dimensions or threshold')
  let intersection = 0,
    union = 0
  for (let i = 3; i < reference.data.length; i += 4) {
    const a = reference.data[i] >= threshold
    const b = candidate.data[i] >= threshold
    if (a && b) intersection++
    if (a || b) union++
  }
  if (!union) throw new Error('Both silhouettes are empty')
  return { intersection, union, iou: intersection / union }
}
