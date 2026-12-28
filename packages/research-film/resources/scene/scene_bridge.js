/* global waitForFilmCanvas */
// Inline this in the adapted scene, then call it after the scene's assets are ready.
// All callbacks receive absolute film time. The parent sends one frame at a time.
window.attachSceneTour = function attachSceneTour({
  THREE,
  camera,
  scene,
  renderer,
  applyState = () => {},
  anchor = () => null,
  draw = () => renderer.render(scene, camera)
}) {
  const target = new THREE.Vector3()
  const reference = new THREE.PerspectiveCamera()
  const projection = new THREE.Matrix4()
  const canvas = renderer.domElement
  const send = (message) => parent.postMessage(message, '*')

  function pose(view, spec) {
    view.position.fromArray(spec.eye)
    view.lookAt(target.fromArray(spec.aim))
    view.fov = spec.fov
    view.updateProjectionMatrix()
    view.projectionMatrix.elements[8] -= 2 * (spec.shift || 0)
    view.projectionMatrixInverse.copy(view.projectionMatrix).invert()
    view.updateMatrixWorld()
  }

  function locatorPlane(cue) {
    const point = cue && anchor(cue.anchor)
    if (!point) return null
    reference.copy(camera, false)
    if (cue.pose) pose(reference, cue.pose)
    projection.multiplyMatrices(reference.projectionMatrix, reference.matrixWorldInverse)
    function clip(x, y, z, w) {
      return new THREE.Vector4(x, y, z, w).applyMatrix4(projection)
    }
    const center = clip(point.x, point.y, point.z, 1)
    if (center.w <= 0 || Math.abs(center.z) > center.w) return null
    const planeVector = (v) => [v.x, v.y, v.w]
    return {
      center: planeVector(center),
      x: planeVector(clip(cue.radius, 0, 0, 0)),
      z: planeVector(clip(0, 0, cue.radius, 0))
    }
  }

  window.addEventListener('message', async (event) => {
    const frame = event.data
    if (event.source !== parent || frame?.kind !== 'tour-frame') return
    try {
      const sized = waitForFilmCanvas(canvas, frame.seq)
      if (sized) await sized
      const width = canvas.clientWidth,
        height = canvas.clientHeight
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio)
      if (
        canvas.width !== Math.floor(width * ratio) ||
        canvas.height !== Math.floor(height * ratio)
      ) {
        renderer.setSize(width, height, false)
      }
      camera.aspect = width / height
      await applyState(frame)
      pose(camera, frame.pose)
      await draw(frame)
      const points = {}
      for (const name of frame.anchors || []) {
        const world = anchor(name)
        if (!world) continue
        const p = world.clone().project(camera)
        if (p.z >= -1 && p.z <= 1) points[name] = [(p.x + 1) / 2, (1 - p.y) / 2]
      }
      send({ kind: 'tour-painted', seq: frame.seq, points, locator: locatorPlane(frame.locator) })
    } catch (error) {
      send({ kind: 'tour-error', text: error.message })
    }
  })
  send({ kind: 'tour-ready' })
}
