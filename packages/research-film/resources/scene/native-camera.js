// Native viewers may use textured sprites, sky domes or a room of independent exhibits.
// Measure the visible foreground in the unadorned overview, excluding disconnected stars and
// sky geometry. A room without an isolated subject keeps the source viewer's wide composition.
function filmOverviewBounds(canvas) {
  const sample = document.createElement('canvas')
  const w = 112,
    h = 64
  sample.width = w
  sample.height = h
  const ctx = sample.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(canvas, 0, 0, w, h)
  const pixels = ctx.getImageData(0, 0, w, h).data
  const colors = new Map()
  for (let i = 0; i < pixels.length; i += 4) {
    const key = ((pixels[i] >> 4) << 8) | ((pixels[i + 1] >> 4) << 4) | (pixels[i + 2] >> 4)
    colors.set(key, (colors.get(key) ?? 0) + 1)
  }
  const [key] = [...colors].sort((a, b) => b[1] - a[1])[0]
  const background = [key >> 8, (key >> 4) & 15, key & 15].map((v) => v * 16 + 8)
  const mask = new Uint8Array(w * h)
  for (let i = 0; i < mask.length; i++) {
    mask[i] = background.some((channel, k) => Math.abs(channel - pixels[4 * i + k]) > 48) ? 1 : 0
  }
  let largest = 0,
    runnerUp = 0,
    bounds = null
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start]) continue
    const stack = [start]
    mask[start] = 0
    let x0 = w,
      x1 = 0,
      y0 = h,
      y1 = 0,
      area = 0
    while (stack.length) {
      const i = stack.pop(),
        x = i % w,
        y = Math.floor(i / w)
      area++
      x0 = Math.min(x0, x)
      x1 = Math.max(x1, x)
      y0 = Math.min(y0, y)
      y1 = Math.max(y1, y)
      for (const j of [x > 0 ? i - 1 : -1, x + 1 < w ? i + 1 : -1, i - w, i + w]) {
        if (mask[j]) {
          mask[j] = 0
          stack.push(j)
        }
      }
    }
    if (area <= largest) {
      runnerUp = Math.max(runnerUp, area)
      continue
    }
    runnerUp = largest
    largest = area
    bounds = {
      x: (x0 + x1 + 1) / (2 * w),
      y: (y0 + y1 + 1) / (2 * h),
      width: (x1 - x0 + 1) / w,
      height: (y1 - y0 + 1) / h
    }
  }
  if (
    largest < w * h * 0.009 ||
    runnerUp > largest * 0.75 ||
    !bounds ||
    bounds.width > 0.92 ||
    bounds.height > 0.92
  )
    return null
  return bounds
}

function nativeFilmCamera({ camera, renderer, scene, entries, room, sourceRoom }) {
  const canvas = renderer.domElement,
    home = camera.position.clone()
  const forward = camera.getWorldDirection(home.clone()),
    nativeFov = camera.fov
  const rad = Math.PI / 180
  const detailDirections = new Map()
  let bounds, lastWidth, lastHeight
  function calibrate(beforeMeasure) {
    const width = canvas.clientWidth,
      height = canvas.clientHeight
    if (!width || !height) throw Error('The source scene canvas has no visible area.')
    if (width === lastWidth && height === lastHeight) return
    lastWidth = width
    lastHeight = height
    beforeMeasure?.()
    renderer.setSize(width, height, false)
    camera.position.copy(home)
    camera.lookAt(home.clone().add(forward))
    camera.aspect = width / height
    camera.fov = nativeFov
    camera.updateProjectionMatrix()
    renderer.render(scene, camera)
    measureDetailDirections()
    try {
      bounds = room ? null : filmOverviewBounds(canvas)
    } catch {
      bounds = null
    }
  }
  function overview(isOpening, viewport) {
    if (room) return room.overview(isOpening, viewport, camera.aspect)
    const w = isOpening ? viewport.width : 1,
      h = isOpening ? viewport.height : 1
    const targetX = 0.5 + (isOpening ? 0.16 * w : 0),
      targetY = 0.5 - (isOpening ? 0.04 * h : 0)
    const scale = bounds
      ? Math.max(
          0.65,
          Math.min(3.5, (w * (isOpening ? 0.54 : 0.71)) / bounds.width, (h * 0.7) / bounds.height)
        )
      : 1
    return {
      eye: home.clone(),
      direction: forward.clone(),
      tan: Math.tan((nativeFov * rad) / 2) / scale,
      x: targetX - 0.5 - (bounds ? scale * (bounds.x - 0.5) : 0),
      y: targetY - 0.5 - (bounds ? scale * (bounds.y - 0.5) : 0)
    }
  }
  function panelSpace(viewport) {
    const area = canvas.getBoundingClientRect()
    const w = area.width * viewport.width,
      left = area.left + (area.width - w) / 2
    const panel = document.querySelector('#panel,.overlay .win,.overlay.browser,#overlay.open')
    if (!panel) return { x: 0, edge: null }
    const rect = panel.getBoundingClientRect()
    if (!rect.width || rect.width >= w * 0.88) return { x: 0, edge: null, fraction: rect.width / w }
    // An entrance transition can temporarily translate the panel. Use its resting layout.
    const rightInset = parseFloat(getComputedStyle(panel).right)
    const panelLeft =
      panel.id === 'panel' && Number.isFinite(rightInset)
        ? area.right - rightInset - rect.width
        : rect.left
    const rightSide = panelLeft + rect.width / 2 >= left + w / 2
    const edge = rightSide
      ? Math.max(0, Math.min(1, (panelLeft - left) / w))
      : Math.max(0, Math.min(1, (rect.right - left) / w))
    return {
      x: (rightSide ? edge / 2 - 0.5 : edge / 2) * viewport.width,
      edge,
      rightSide,
      fraction: rect.width / w
    }
  }
  const detailBounds = new Map()
  function exhibitBounds(entry, center) {
    const object = entry.detail
    if (!object?.isObject3D || !entry.radius) return { center, radius: entry.radius }
    const previous = detailBounds.get(entry)
    if (previous && previous.width === lastWidth && previous.height === lastHeight) return previous
    // Include both the exhibit and the graph or other geometry opened by its scientific control.
    let radius = entry.radius
    object.updateWorldMatrix(true, true)
    object.traverse((node) => {
      if (!node.geometry) return
      const geometry = node.geometry
      if (!geometry.boundingSphere) geometry.computeBoundingSphere()
      const sphere = geometry.boundingSphere
      if (!sphere || !Number.isFinite(sphere.radius)) return
      const point = sphere.center.clone().applyMatrix4(node.matrixWorld)
      const size = sphere.radius * node.matrixWorld.getMaxScaleOnAxis()
      const distance = center.distanceTo(point)
      if (distance + size <= radius) return
      if (distance + radius <= size) {
        center.copy(point)
        radius = size
        return
      }
      const combined = (radius + distance + size) / 2
      center.lerp(point, (combined - radius) / distance)
      radius = combined
    })
    const result = { center, radius, width: lastWidth, height: lastHeight }
    detailBounds.set(entry, result)
    return result
  }
  // Plan once on the unanimated scene, before any shot opens an exhibit. Backward
  // seeks, control changes and camera transitions all use the same viewing side.
  function measureDetailDirections() {
    detailDirections.clear()
    const blockers = []
    for (const entry of new Set(entries.values())) {
      if (entry.world?.isVector3 && entry.radius > 0)
        blockers.push({ entry, center: entry.world.clone(), radius: entry.radius })
    }
    for (const [key, entry] of entries) {
      const roomPose = room?.station(key, { width: 1, height: 1 }, camera.aspect)
      const object = roomPose
        ? room.detail(key)
        : (entry.detail ?? (!entry.view && !entry.normal && entry.obj))
      if (!object || entry.normal || (!roomPose && !(entry.centre ?? entry.world ?? entry.pos)))
        continue
      const points = filmDetailPoints(object)
      if (!points.some(({ point }) => point.distanceToSquared(points[0].point) > 1e-12)) continue
      const pose = roomPose ?? station(key, { width: 1, height: 1 }, { x: 0 })
      const outward = pose.direction.clone().negate()
      const direction = filmDetailDirection(
        points,
        pose.center,
        outward,
        camera.up,
        pose.eye.distanceTo(pose.center),
        blockers.filter(
          (b) => b.entry !== entry || (object === entry.detail && object !== entry.obj)
        ),
        room?.containsEye
      )
      if (direction !== outward) detailDirections.set(key, direction)
    }
    // Some controls populate their geometry only when first opened.
    detailBounds.clear()
  }
  function detailPose(key, pose) {
    const outward = detailDirections.get(key)
    if (outward) {
      const distance = pose.eye.distanceTo(pose.center)
      const eye = pose.center.clone().addScaledVector(outward, distance)
      if (room && !room.containsEye(eye)) return pose
      pose.eye.copy(eye)
      pose.direction.copy(outward).negate()
    }
    return pose
  }
  function station(key, viewport, panel) {
    const roomPose = room?.station(key, viewport, camera.aspect)
    if (roomPose) return roomPose
    const entry = entries.get(key)
    if (!entry) throw Error('The selected exhibit is missing: ' + key)
    const point = entry.centre ?? entry.world ?? entry.pos
    const location =
      Array.isArray(point) && point.length === 2
        ? home.clone().set(point[0], 1.4, point[1])
        : Array.isArray(point)
          ? home.clone().fromArray(point)
          : home.clone().copy(point)
    const { center, radius } = exhibitBounds(entry, location.clone())
    const offset = entry.view ?? [0, 0.35, entry.radius ? entry.radius * 4.5 : 1.2]
    const eye = (entry.stand ?? center.clone().add(home.clone().fromArray(offset))).clone()
    const direction = location.clone().sub(eye).normalize()
    const tan = Math.tan((41 * rad) / 2) / viewport.height
    if (radius > 0) {
      const height = entry.detail?.isObject3D ? 0.64 : 0.44
      const width = entry.detail?.isObject3D ? 0.44 : 0.32
      const distance =
        radius / (tan * Math.min(height * viewport.height, width * viewport.width * camera.aspect))
      eye.copy(center).addScaledVector(direction, -distance)
    }
    return { eye, direction, tan, x: panel.x, y: -0.035 * viewport.height, center }
  }
  function endpoint(shot, viewport, panel, subject) {
    if (!shot.exhibit) return overview(shot.opening, viewport)
    const pose = detailPose(shot.exhibit, station(shot.exhibit, viewport, panel))
    if (!subject || subject.key !== shot.exhibit) return pose
    // The source figure leaves its printed sheet. Follow the live geometry instead of the desk.
    const group = subject.group
    group.updateWorldMatrix(true, true)
    let bounds
    group.traverseVisible((node) => {
      if (!node.isMesh) return
      const geometry = node.isInstancedMesh ? node : node.geometry
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      if (!geometry.boundingBox) return
      const box = geometry.boundingBox.clone().applyMatrix4(node.matrixWorld)
      if (bounds) bounds.union(box)
      else bounds = box
    })
    if (!bounds || bounds.isEmpty())
      throw Error('The projected subject has no measurable geometry.')
    const center = bounds.getCenter(home.clone()),
      size = bounds.getSize(home.clone())
    const distance =
      size.z / 2 +
      Math.max(
        size.y / (2 * pose.tan * viewport.height * 0.64),
        size.x / (2 * pose.tan * camera.aspect * viewport.width * 0.66)
      )
    const eye = center
      .clone()
      .add(home.clone().set(0, 0.08, 1).normalize().multiplyScalar(distance))
    const t = subject.progress * subject.progress * (3 - 2 * subject.progress)
    pose.eye.lerp(eye, t)
    pose.center.lerp(center, t)
    pose.direction.copy(pose.center).sub(pose.eye).normalize()
    pose.x *= 1 - t
    pose.y *= 1 - t
    return pose
  }
  function draw(frame, subjectFocus) {
    const viewport = frame.viewport ?? { width: 1, height: 1 }
    if (frame.authoredCamera) {
      camera.position.fromArray(frame.pose.eye)
      camera.lookAt(home.clone().fromArray(frame.pose.aim))
      camera.fov = frame.pose.fov
      camera.updateProjectionMatrix()
      camera.projectionMatrix.elements[8] -= 2 * (frame.pose.shift || 0)
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
      renderer.render(scene, camera)
      return
    }
    const panel = frame.showPanel ? panelSpace(viewport) : { x: 0, edge: null }
    const { from, to, progress } = frame.cameraMove
    if (sourceRoom?.bounds && !room && !bounds && (!from.exhibit || !to.exhibit))
      throw Error('The source laboratory has no measurable opening and closing overview.')
    const a = endpoint(from, viewport, panel, subjectFocus)
    const b =
      from.exhibit === to.exhibit && from.opening === to.opening
        ? a
        : endpoint(to, viewport, panel, subjectFocus)
    if (room) {
      room.travel(camera, a, b, progress)
      const opening = from.opening || to.opening
      room.cutaway(
        camera.position,
        (opening ? frame.backdrops?.opening : frame.backdrops?.closing) ||
          (opening ? 0xf5f6f7 : 0xe2e7e9)
      )
    } else {
      const direction = a.direction.clone().lerp(b.direction, progress).normalize()
      const distance = a.eye.distanceTo(b.eye)
      camera.position.copy(a.eye).lerp(b.eye, progress)
      // A small pullback leaves breathing room while crossing between separated exhibits.
      camera.position.addScaledVector(
        direction,
        -0.1 * distance * Math.sin(Math.PI * progress) ** 2
      )
      camera.lookAt(camera.position.clone().add(direction))
    }
    camera.fov = (2 * Math.atan(a.tan + (b.tan - a.tan) * progress)) / rad
    camera.updateProjectionMatrix()
    const panelFocus = frame.panelOpacity ?? 1
    const fromX = from.exhibit ? a.x * panelFocus : a.x
    const toX = to.exhibit ? b.x * panelFocus : b.x
    camera.projectionMatrix.elements[8] -= 2 * (fromX + (toX - fromX) * progress)
    camera.projectionMatrix.elements[9] += 2 * (a.y + (b.y - a.y) * progress)
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    renderer.render(scene, camera)
    if (!frame.review) return
    const target = progress === 1 ? b : a
    const subject = target.center?.clone().project(camera)
    const roomOverview =
      room && !to.exhibit && progress === 1
        ? room.projectedRoom(camera, to.opening ? viewport : { width: 1, height: 1 })
        : null
    let closingBounds = roomOverview
    if (!room && frame.checkClosing && bounds && !to.exhibit && !to.opening && progress === 1) {
      try {
        closingBounds = filmOverviewBounds(canvas)
      } catch {
        /* A canvas may restrict readback. */
      }
    }
    return {
      eye: camera.position.toArray(),
      fov: camera.fov,
      shift: camera.projectionMatrix.elements[8],
      closingBounds,
      requiresMeasuredOverview: Boolean(sourceRoom?.bounds),
      roomOverview,
      subjectX: subject ? 0.5 + subject.x / (2 * viewport.width) : null,
      panelEdge: panel.edge,
      panelFraction: panel.fraction,
      rightSide: panel.rightSide
    }
  }
  return { calibrate, draw }
}

// Compare nearby camera directions using the source detail's actual shape. Only sample
// geometry in memory. Rendering trial views on the live canvas flashes during playback.
function filmDetailPoints(object) {
  if (!object?.isObject3D) return []
  object.updateWorldMatrix(true, true)
  const parts = []
  function visit(node) {
    if (node !== object && !node.visible) return
    const position = node.geometry?.attributes.position
    if (position?.count && (node.isMesh || node.isLine || node.isPoints)) {
      // Keep the source view for deforming or instanced models and textured surfaces,
      // where raw vertices can misrepresent the shape or turn a readable label away.
      const materials = Array.isArray(node.material) ? node.material : [node.material]
      if (materials.every((m) => m?.visible === false)) return
      if (
        node.isSkinnedMesh ||
        node.isInstancedMesh ||
        node.morphTargetInfluences?.length ||
        materials.some((m) => m?.map || m?.side !== materials[0]?.side)
      )
        return false
      parts.push(node)
    }
    for (const child of node.children) if (visit(child) === false) return false
  }
  if (visit(object) === false) return []
  const points = []
  const partCount = Math.min(32, parts.length)
  for (let i = 0; i < partCount; i++) {
    const part = parts[Math.floor((i * parts.length) / partCount)]
    const geometry = part.geometry
    const { position, normal } = geometry.attributes
    const side = (Array.isArray(part.material) ? part.material[0] : part.material)?.side
    const normalMatrix =
      part.isMesh && normal && (side === 0 || side === 1)
        ? part.normalMatrix.clone().getNormalMatrix(part.matrixWorld)
        : null
    const start = geometry.drawRange.start
    const length = Math.min(geometry.drawRange.count, (geometry.index ?? position).count - start)
    const count = Math.min(40, length)
    for (let j = 0; j < count; j++) {
      const slot = start + Math.round((j * (length - 1)) / Math.max(1, count - 1))
      const index = geometry.index ? geometry.index.getX(slot) : slot
      const point = object.position
        .clone()
        .fromBufferAttribute(position, index)
        .applyMatrix4(part.matrixWorld)
      if (![point.x, point.y, point.z].every(Number.isFinite)) continue
      const facing =
        normalMatrix &&
        object.position
          .clone()
          .fromBufferAttribute(normal, index)
          .applyNormalMatrix(normalMatrix)
          .multiplyScalar(side === 1 ? -1 : 1)
      points.push({ point, facing })
    }
  }
  return points
}

// Coordinates below are relative to the camera target, with Y up and Z toward
// the source camera's horizontal bearing. No global viewing side is preferred.
function filmDetailOrbit(points, blockers, distance, pitch, acceptsDirection) {
  if (points.length < 3 || !(distance > 0)) return null
  function score(yaw, elevation) {
    const angle = pitch + elevation
    if (Math.abs(angle) >= Math.PI / 2) return 0
    const c = Math.cos(yaw),
      s = Math.sin(yaw),
      h = Math.cos(angle),
      v = Math.sin(angle)
    const dx = s * h,
      dy = v,
      dz = c * h
    if (acceptsDirection && !acceptsDirection(dx, dy, dz)) return 0
    const eyeX = distance * dx,
      eyeY = distance * dy,
      eyeZ = distance * dz
    let visible = 0,
      sumX = 0,
      sumY = 0,
      sumXX = 0,
      sumXY = 0,
      sumYY = 0
    for (const point of points) {
      const horizontal = point.x * s + point.z * c
      const depth = distance - horizontal * h - point.y * v
      if (depth <= 0) continue
      const rayX = point.x - eyeX,
        rayY = point.y - eyeY,
        rayZ = point.z - eyeZ
      const face = point.facing
      if (face && face.x * rayX + face.y * rayY + face.z * rayZ >= 0) continue
      const lengthSq = rayX * rayX + rayY * rayY + rayZ * rayZ
      const blocked = blockers.some((blocker) => {
        const x = blocker.x - eyeX,
          y = blocker.y - eyeY,
          z = blocker.z - eyeZ
        const along = (x * rayX + y * rayY + z * rayZ) / lengthSq
        const nearest = Math.max(0, Math.min(1, along))
        return (
          (x - nearest * rayX) ** 2 + (y - nearest * rayY) ** 2 + (z - nearest * rayZ) ** 2 <
          blocker.radius ** 2
        )
      })
      if (blocked) continue
      const x = (point.x * c - point.z * s) / depth,
        y = (point.y * h - horizontal * v) / depth
      visible++
      sumX += x
      sumY += y
      sumXX += x * x
      sumXY += x * y
      sumYY += y * y
    }
    if (visible < 3) return 0
    // Projected spread along two independent axes collapses for an edge-on shape.
    // Penalize hidden samples even when the remaining extremities span a large area.
    const det =
      (sumXX - (sumX * sumX) / visible) * (sumYY - (sumY * sumY) / visible) -
      (sumXY - (sumX * sumY) / visible) ** 2
    const sourceAlignment = Math.cos(pitch) * dz + Math.sin(pitch) * dy
    return (
      (Math.sqrt(Math.max(0, det)) / visible) *
      (visible / points.length) ** 2 *
      (0.9 + 0.1 * sourceAlignment)
    )
  }
  const original = score(0, 0),
    rad = Math.PI / 180
  let best = null,
    bestScore = original * 1.2 + 1e-12
  const bearings = [0, -35, 35, -65, 65]
  if (!original && points.some((p) => p.facing)) bearings.push(-120, 120, 180)
  for (const yaw of bearings) {
    for (const elevation of [0, 20, -15]) {
      if (!yaw && !elevation) continue
      const value = score(yaw * rad, elevation * rad)
      if (value <= bestScore) continue
      bestScore = value
      const angle = pitch + elevation * rad
      best = [
        Math.sin(yaw * rad) * Math.cos(angle),
        Math.sin(angle),
        Math.cos(yaw * rad) * Math.cos(angle)
      ]
    }
  }
  return best
}

function filmDetailDirection(points, center, outward, up, distance, blockers, acceptsEye) {
  const tilt = outward.dot(up)
  if (Math.abs(tilt) > 0.96) return outward
  const right = up.clone().cross(outward).normalize(),
    front = right.clone().cross(up)
  function components(vector) {
    return { x: vector.dot(right), y: vector.dot(up), z: vector.dot(front) }
  }
  function relative(point) {
    return components(point.clone().sub(center))
  }
  function direction(x, y, z) {
    return right.clone().multiplyScalar(x).addScaledVector(up, y).addScaledVector(front, z)
  }
  const obstacles = blockers.map((b) => ({ ...relative(b.center), radius: b.radius }))
  const choice = filmDetailOrbit(
    points.map(({ point, facing }) => ({
      ...relative(point),
      facing: facing && components(facing)
    })),
    obstacles,
    distance,
    Math.asin(tilt),
    acceptsEye &&
      ((x, y, z) => acceptsEye(center.clone().addScaledVector(direction(x, y, z), distance)))
  )
  return choice ? direction(...choice) : outward
}
