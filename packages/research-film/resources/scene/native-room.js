// Geometry survives bundling even when names do not. Look for a pair of horizontal
// slabs matching the walkable footprint and enclosing the exhibits vertically.
function filmRoomSlabs(ground, footprint, heights, measure) {
  const width = footprint.x1 - footprint.x0,
    depth = footprint.z1 - footprint.z0
  if (width > 0 && depth > 0 && heights.length) {
    const low = Math.min(...heights),
      high = Math.max(...heights)
    const slabs = []
    ground.traverse((node) => {
      if (!node.isMesh || !node.visible) return
      const box = measure(node)
      if (box.max.y - box.min.y > 0.06 * Math.min(width, depth)) return
      const aligned = (a, b, span) => Math.abs(a - b) <= 0.12 * span
      if (
        aligned(box.min.x, footprint.x0, width) &&
        aligned(box.max.x, footprint.x1, width) &&
        aligned(box.min.z, footprint.z0, depth) &&
        aligned(box.max.z, footprint.z1, depth)
      )
        slabs.push({ node, box })
    })
    const below = slabs
      .filter((s) => s.box.max.y < low)
      .sort((a, b) => b.box.max.y - a.box.max.y)[0]
    const above = slabs
      .filter((s) => s.box.min.y > high)
      .sort((a, b) => a.box.min.y - b.box.min.y)[0]
    return { floor: below?.node, roof: above?.node }
  }
  return {}
}

// Derive a cutaway and a tour of the actual exhibits from an enclosed, Y-up Three.js room.
// An open world or a viewer with no identifiable enclosure uses its own overview.
function nativeFilmRoom(scene, renderer, entries, displays, stations, sourceRoom) {
  if (!entries.size) return null
  // Bundled viewers can expose their scene graph without publishing a THREE namespace.
  // Use math objects from the actual meshes, including instanced geometry.
  const vector = (x = 0, y = 0, z = 0) => scene.position.clone().set(x, y, z)
  const floors = [],
    roofs = []
  const ground = sourceRoom?.group ?? scene
  const overhead = []
  const screens = new Map()
  scene.updateMatrixWorld(true)
  ground.traverse((node) => {
    if (!node.isMesh) return
    if (/(?:^|[\s_.-])floor(?:$|[\s_.-])/i.test(node.name)) floors.push(node)
    if (/(?:^|[\s_.-])(?:ceiling|roof)(?:$|[\s_.-])/i.test(node.name)) {
      roofs.push(node)
      overhead.push(node)
    } else if (/(?:^|[\s_.-])lighting(?:$|[\s_.-])/i.test(node.name)) overhead.push(node)
    if (node.userData.station) screens.set(node.userData.station, node)
  })
  function worldBox(mesh) {
    const owner = mesh.isInstancedMesh ? mesh : mesh.geometry
    if (!owner.boundingBox) owner.computeBoundingBox()
    return owner.boundingBox.clone().applyMatrix4(mesh.matrixWorld)
  }
  if (sourceRoom?.bounds && (!floors.length || !roofs.length)) {
    const heights = [...entries.values()]
      .map((e) => (e.centre ?? e.world ?? e.pos)?.y)
      .filter(Number.isFinite)
    const slab = filmRoomSlabs(ground, sourceRoom.bounds, heights, worldBox)
    if (!floors.length && slab.floor) floors.push(slab.floor)
    if (!roofs.length && slab.roof) {
      roofs.push(slab.roof)
      overhead.push(slab.roof)
    }
  }
  if (!floors.length || !roofs.length) return null
  const shell = floors.map(worldBox).reduce((a, b) => a.union(b)),
    roof = roofs.map(worldBox).reduce((a, b) => a.union(b))
  if (roof.max.y <= shell.max.y)
    throw Error('Cannot measure the room floor and roof for the film overview.')
  shell.max.y = roof.max.y
  const size = shell.getSize(vector())
  if (![size.x, size.y, size.z].every((n) => Number.isFinite(n) && n > 0))
    throw Error('The room has no measurable film overview.')

  const direction = vector(0.88, 0.9, 1).normalize()
  const center = shell.getCenter(vector())
  const corners = []
  for (const x of [shell.min.x, shell.max.x])
    for (const y of [shell.min.y, shell.max.y])
      for (const z of [shell.min.z, shell.max.z]) {
        // Only the far walls remain above the open floor in the cutaway.
        if (y === shell.max.y && x === shell.max.x && z === shell.max.z) continue
        corners.push(vector(x, Math.min(y, shell.max.y - size.y * 0.14), z))
      }
  const originalBackground = scene.background
  const exterior = (
    originalBackground?.isColor
      ? originalBackground
      : floors.find((node) => node.material?.color)?.material.color
  )?.clone()
  const section = [
    { normal: vector(-1, 0, 0), constant: 0 },
    { normal: vector(0, 0, -1), constant: 0 },
    { normal: vector(0, -1, 0), constant: 0 }
  ]
  const planes = [...renderer.clippingPlanes, ...section]
  // Exclude exterior ground and scenery from the cutaway. Restore the source view inside.
  const cutawayPlanes = [
    ...planes,
    { normal: vector(1, 0, 0), constant: -shell.min.x + 0.005 * size.x },
    { normal: vector(0, 0, 1), constant: -shell.min.z + 0.005 * size.z },
    { normal: vector(0, 1, 0), constant: -shell.min.y + 0.005 * size.y }
  ]
  const visibleOverhead = overhead.filter((node) => node.visible)
  const objects = new Map()
  // Some labs register a wall screen and a freestanding object under one station ID.
  // A screen supplies the viewing side. Prefer the physical exhibit as the camera target.
  for (const [key, entry] of entries) {
    const screen = screens.get(key)
    const anchor = entry.pos ?? entry.world ?? entry.centre
    if (!anchor?.isVector3) continue
    const markers =
      stations?.filter((station) => station.id === key && station.pos?.isVector3) ?? []
    const pedestal = displays?.find((node) =>
      markers.some(
        (station) =>
          Math.hypot(node.position.x - station.pos.x, node.position.z - station.pos.z) < 0.05
      )
    )
    const facing = markers.find((station) => station.normal)?.normal
    const object = pedestal ?? screen
    if (!object) continue
    const box = shell.clone().makeEmpty()
    object.traverse((node) => {
      if (node.isSprite && pedestal) {
        node.visible = false
        return
      }
      if (!node.geometry) return
      const owner = node.isInstancedMesh ? node : node.geometry
      if (!owner.boundingBox) owner.computeBoundingBox()
      if (owner.boundingBox) box.union(owner.boundingBox.clone().applyMatrix4(node.matrixWorld))
    })
    if (!box.isEmpty()) objects.set(key, { box, normal: facing ?? entry.normal, pedestal })
  }
  function cutaway(eye, background) {
    const smooth = (value, min, max) => {
      const t = Math.max(0, Math.min(1, (value - min) / (max - min)))
      return t * t * (3 - 2 * t)
    }
    // Keep the near walls open until the lens has passed inside them, and restore overhead
    // only once it is above the lens. This is a function of the pose, including on backward seeks.
    const open = Math.max(
      smooth(eye.y, shell.max.y - size.y * 0.16, shell.max.y + size.y * 0.12),
      smooth(eye.x, shell.max.x - size.x * 0.06, shell.max.x),
      smooth(eye.z, shell.max.z - size.z * 0.06, shell.max.z)
    )
    renderer.clippingPlanes = open > 0 ? cutawayPlanes : planes
    section[0].constant = shell.max.x + size.x * (0.1 - 0.12 * open)
    section[1].constant = shell.max.z + size.z * (0.1 - 0.13 * open)
    section[2].constant = shell.max.y + size.y * (0.12 - 0.26 * open)
    for (const node of visibleOverhead) node.visible = open < 0.03
    if (originalBackground?.isColor) {
      exterior.set(background).lerp(originalBackground, 1 - open)
      scene.background = exterior
    } else scene.background = open > 0.5 && exterior ? exterior.set(background) : originalBackground
  }
  function overview(opening, viewport, aspect) {
    const w = opening ? viewport.width : 1,
      h = opening ? viewport.height : 1
    const right = vector(direction.z, 0, -direction.x).normalize()
    const up = direction.clone().cross(right)
    const tan = Math.tan((35 * Math.PI) / 360) / h
    const spanX = (opening ? 0.64 : 0.83) * w,
      spanY = (opening ? 0.88 : 0.78) * h
    // Solve for a distance that fits every corner in the actual opening crop or closing pane.
    let distance = 0
    for (const point of corners) {
      const delta = point.clone().sub(center)
      distance = Math.max(
        distance,
        delta.dot(direction) +
          Math.max(
            Math.abs(delta.dot(right)) / (tan * aspect * spanX),
            Math.abs(delta.dot(up)) / (tan * spanY)
          )
      )
    }
    const eye = center.clone().addScaledVector(direction, distance)
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity
    for (const point of corners) {
      const delta = point.clone().sub(eye),
        depth = -delta.dot(direction)
      const x = delta.dot(right) / (2 * depth * tan * aspect),
        y = delta.dot(up) / (2 * depth * tan)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
    return {
      eye,
      direction: direction.clone().negate(),
      tan,
      x: (opening ? 0.16 * w : 0) - (minX + maxX) / 2,
      y: (minY + maxY) / 2,
      center
    }
  }
  function station(key, viewport, aspect) {
    const object = objects.get(key)
    if (!object) return null
    const target = object.box.getCenter(vector())
    const span = object.box.getSize(vector())
    const outward = object.normal?.clone() ?? center.clone().sub(target)
    outward.y = 0
    if (!outward.lengthSq()) outward.z = 1
    outward.normalize()
    const right = vector(outward.z, 0, -outward.x)
    const width = Math.abs(right.x) * span.x + Math.abs(right.z) * span.z
    const depth = Math.abs(outward.x) * span.x + Math.abs(outward.z) * span.z
    const tan = Math.tan((44 * Math.PI) / 360) / viewport.height
    const distance =
      depth / 2 +
      Math.max(
        span.y / (2 * tan * viewport.height * 0.63),
        width / (2 * tan * aspect * viewport.width * 0.5),
        size.y * 0.22
      )
    const eye = target.clone().addScaledVector(outward, distance)
    eye.y += Math.min(size.y * 0.14, distance * 0.12)
    return {
      eye,
      direction: target.clone().sub(eye).normalize(),
      center: target,
      tan,
      x: -0.18 * viewport.width,
      y: 0.01 * viewport.height
    }
  }
  function travel(camera, a, b, t) {
    // Route through the open centre of the room. Hold the lens above the benches in transit.
    const aisle = center.clone()
    aisle.y = shell.min.y + size.y * 0.72
    const near = (eye) => eye.clone().lerp(aisle, 0.62)
    const c1 = near(a.eye),
      c2 = near(b.eye)
    const eye = a.eye.clone().lerp(c1, t).lerp(c1.clone().lerp(c2, t), t)
    const end = c1.clone().lerp(c2, t).lerp(c2.clone().lerp(b.eye, t), t)
    camera.position.copy(eye.lerp(end, t))
    // Lead the travelling eye toward the next real subject. A straight blend of
    // station orientations can leave the camera tracking a blank wall between them.
    const follow = Math.min(1, t + 0.46 * Math.sin(Math.PI * t) ** 2)
    const aim = a.center.clone().lerp(b.center, follow)
    if (aim.distanceToSquared(camera.position) > 1e-8) camera.lookAt(aim)
    else camera.lookAt(camera.position.clone().add(b.direction))
  }
  function projectedRoom(camera, viewport) {
    const pts = corners.map((p) => p.clone().project(camera))
    const xs = pts.map((p) => 0.5 + p.x / (2 * viewport.width)),
      ys = pts.map((p) => 0.5 - p.y / (2 * viewport.height))
    const minX = Math.min(...xs),
      maxX = Math.max(...xs),
      minY = Math.min(...ys),
      maxY = Math.max(...ys)
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, width: maxX - minX, height: maxY - minY }
  }
  // A free-standing, unlabelled exhibit can be viewed from within the room. Preserve
  // the source's viewing side for a station with a screen or an assigned normal.
  function detail(key) {
    const object = objects.get(key)
    return object && !object.normal && !screens.has(key) ? object.pedestal : undefined
  }
  return {
    overview,
    station,
    travel,
    cutaway,
    projectedRoom,
    detail,
    containsEye: (eye) => shell.containsPoint(eye)
  }
}
