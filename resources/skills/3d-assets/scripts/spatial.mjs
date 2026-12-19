/* eslint-disable @typescript-eslint/explicit-function-return-type */
import * as T from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { ParametricGeometry } from 'three/addons/geometries/ParametricGeometry.js'

function mesh(geometry, material, position) {
  const node = new T.Mesh(geometry, material)
  node.position.fromArray(position)
  node.castShadow = node.receiveShadow = true
  return node
}

export function panel(size, material, position = [0, 0, 0], radius = 0) {
  const geometry = radius ? new RoundedBoxGeometry(...size, 3, radius) : new T.BoxGeometry(...size)
  return mesh(geometry, material, position)
}

export function turned(profile, material) {
  return mesh(
    new T.LatheGeometry(
      profile.map(([r, y]) => new T.Vector2(r, y)),
      96
    ),
    material,
    [0, 0, 0]
  )
}

export function sweep(path, radius, material) {
  const curve = new T.CatmullRomCurve3(path.map((p) => new T.Vector3(...p)))
  return mesh(new T.TubeGeometry(curve, 64, radius, 12), material, [0, 0, 0])
}

export function surface(point, material, segments = 48) {
  return mesh(
    new ParametricGeometry((u, v, target) => target.fromArray(point(u, v)), segments, segments),
    material,
    [0, 0, 0]
  )
}

export function terrain(width, depth, heightAt, material, segments) {
  return surface(
    (u, v) => {
      const x = (u - 0.5) * width,
        z = (0.5 - v) * depth
      return [x, heightAt(x, z), z]
    },
    material,
    segments
  )
}

// Each span is [x0,z0,x1,z1,bottom,top]. Leave gaps for openings.
export function room(width, depth, spans, floor, wall, thickness = 0.12) {
  const group = new T.Group()
  group.add(panel([width, thickness, depth], floor, [0, -thickness / 2, 0]))
  for (const [x, z, u, v, base, top] of spans) {
    const length = Math.hypot(u - x, v - z)
    if (!(length > 0 && top > base)) throw new Error('Invalid wall span')
    const piece = panel([length, top - base, thickness], wall, [
      (x + u) / 2,
      (base + top) / 2,
      (z + v) / 2
    ])
    piece.rotation.y = Math.atan2(z - v, u - x)
    group.add(piece)
  }
  return group
}

// Dimensions in metres. Use separate nodes for functional joints.
export function furniture(kind, finish, frame) {
  const group = new T.Group()
  const board = (size, center, material = finish) => group.add(panel(size, material, center, 0.004))
  if (kind === 'shelf') {
    for (const x of [-0.46, 0.46]) board([0.04, 1.84, 0.32], [x, 0.92, 0], frame)
    for (let i = 0; i < 6; i++) board([0.88, 0.032, 0.31], [0, 0.08 + i * 0.348, 0])
  } else {
    const seat = kind === 'chair'
    if (!seat && kind !== 'desk') throw new Error('Unknown furniture')
    const [w, h, d] = seat ? [0.46, 0.46, 0.44] : [1.6, 0.76, 0.8]
    board([w, 0.04, d], [0, h - 0.02, 0])
    for (const x of [-1, 1])
      for (const z of [-1, 1]) {
        const length = seat && z < 0 ? 0.87 : h - 0.04
        board(
          [0.036, length, 0.036],
          [x * (w / 2 - 0.04), length / 2, z * (d / 2 - 0.018) - (seat && z < 0 ? 0.036 : 0)],
          frame
        )
      }
    if (seat) board([w, 0.18, 0.024], [0, 0.78, -d / 2])
  }
  return group
}

export function repeat(node, matrices) {
  const instances = new T.InstancedMesh(node.geometry, node.material, matrices.length)
  matrices.forEach((matrix, index) => instances.setMatrixAt(index, matrix))
  instances.castShadow = node.castShadow
  instances.receiveShadow = node.receiveShadow
  instances.computeBoundingSphere()
  return instances
}

export function frame(camera, object, direction, margin = 1.12) {
  object.updateWorldMatrix(true, true)
  const ball = new T.Box3().setFromObject(object).getBoundingSphere(new T.Sphere())
  const view = new T.Vector3(...direction)
  if (!camera.isPerspectiveCamera || !(ball.radius > 0 && view.lengthSq() > 0))
    throw new Error('Check camera or subject bounds')
  const half = T.MathUtils.degToRad(camera.getEffectiveFOV() / 2)
  const distance =
    (margin * ball.radius) / Math.sin(Math.min(half, Math.atan(camera.aspect * Math.tan(half))))
  camera.position.copy(ball.center).addScaledVector(view.normalize(), distance)
  camera.lookAt(ball.center)
  camera.updateProjectionMatrix()
  return ball.center
}

export function daylight(scene, direction, extent) {
  const key = new T.DirectionalLight(0xffeed7, 2.3)
  key.position
    .fromArray(direction)
    .normalize()
    .multiplyScalar(extent * 2)
  key.castShadow = true
  Object.assign(key.shadow.camera, {
    near: extent * 0.01,
    far: extent * 4,
    left: -extent,
    right: extent,
    top: extent,
    bottom: -extent
  })
  key.shadow.camera.updateProjectionMatrix()
  key.shadow.mapSize.set(1024, 1024)
  key.shadow.normalBias = extent * 0.001
  scene.add(key, new T.HemisphereLight(0xe4f1ff, 0xc9b197, 0.8))
  return key
}

// Bake static sky visibility on a subdivided receiver. Do this once during authoring.
export function bakeSky(receiver, occluders, distance, samples = 12) {
  receiver.updateWorldMatrix(true, false)
  for (const item of occluders) item.updateWorldMatrix(true, true)
  const geo = receiver.geometry.clone()
  const positions = geo.getAttribute('position')
  const colors = new Float32Array(positions.count * 3)
  const ray = new T.Raycaster(undefined, undefined, distance * 1e-5, distance)
  for (let i = 0; i < positions.count; i++) {
    ray.ray.origin.fromBufferAttribute(positions, i).applyMatrix4(receiver.matrixWorld)
    let hits = 0
    for (let j = 0; j < samples; j++) {
      const y = (j + 0.5) / samples,
        r = Math.sqrt(1 - y * y),
        angle = j * 2.399963
      ray.ray.direction.set(r * Math.cos(angle), y, r * Math.sin(angle))
      if (ray.intersectObjects(occluders, true).length) hits++
    }
    colors.fill(1 - (0.7 * hits) / samples, i * 3, i * 3 + 3)
  }
  geo.setAttribute('color', new T.BufferAttribute(colors, 3))
  receiver.geometry = geo
  receiver.material = receiver.material.clone()
  receiver.material.vertexColors = true
  return receiver
}
