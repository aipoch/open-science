/* global assets -- Embedded by the standalone player template before this script. */
'use strict'
const el = (id) => document.getElementById(id)
const { tour, duration, clock } = assets
// Sample scene actions and camera keys on the authored timeline, even when speech extends a shot.
function convertTime(at, from) {
  const to = 1 - from
  const index = clock.findIndex((point) => point[from] > at)
  const previous = (index < 0 ? clock.at(-1) : clock[index - 1]) ?? [0, 0]
  const offset = at - previous[from]
  if (index < 0) return previous[to] + offset
  const next = clock[index]
  return previous[to] + (offset * (next[to] - previous[to])) / (next[from] - previous[from])
}
const rendering = new URLSearchParams(location.search).has('render')
document.documentElement.classList.toggle('render', rendering)
const initialized = Promise.withResolvers()
let requestedFrame = null
let renderTime = 0
if (rendering) {
  window.VIDEO_ASSETS = { 'mix.wav': assets.audio }
  window.__ready = initialized.promise
  window.__checkFilm = async () => {
    const frames = []
    for (const [index, shot] of tour.shots.entries()) {
      const end = tour.shots[index + 1]?.at ?? tour.duration
      const time = convertTime((shot.at + end) / 2, 0)
      if (shot.demonstrate) {
        const before = convertTime(shot.at + 0.85, 0)
        const after = convertTime(end - 0.85, 0)
        const first = await window.__seek(before)
        const last = await window.__seek(after)
        if (!first || !last || first === last || (await window.__seek(before)) !== first)
          throw Error('The exhibit did not reproduce its visible change: ' + shot.title)
      }
      await window.__seek(time)
      if (frames.length < 12) frames.push({ scene: String(index + 1), time })
    }
    await window.__seek(0)
    return { issues: [], frames }
  }
  window.__seek = (seconds) => {
    if (failed) return Promise.reject(new Error(el('status').textContent))
    renderTime = seconds
    requestedFrame = Promise.withResolvers()
    const done = requestedFrame.promise
    seekGeneration++
    update(true)
    return done
  }
}
const captions = el('captions')
let captionPhrase = null,
  activeWord = null
const ending = assets.ending
const stage = el('stage'),
  voice = el('voice'),
  workspace = el('workspace')
const openingWorkspace = el('openingWorkspace')
let openingChat = null
let frame = el('world'),
  aperture = null
const wordmark = el('wordmark')
if (tour.shots.some((shot) => shot.exhibit)) {
  stage.classList.add('exhibit-tour')
  if (tour.title.length > 40) stage.querySelector('h1').style.fontSize = '3.2cqw'
}
const stageStyle = getComputedStyle(stage)
const backdrops = {
  opening: stageStyle.getPropertyValue('--opening-bg').trim(),
  closing: stageStyle.getPropertyValue('--closing-bg').trim()
}
const locatorLine = stageStyle.getPropertyValue('--locator-line').trim()
const locatorHalo = stageStyle.getPropertyValue('--locator-halo').trim()
const locatorText = stageStyle.getPropertyValue('--secondary-ink').trim()
const play = el('play'),
  seek = el('seek'),
  jump = el('jump')
const map = el('map'),
  leaders = el('leaders')
const clamp = (n) => Math.max(0, Math.min(1, n))
const smooth = (n) => {
  const x = clamp(n)
  return x * x * (3 - 2 * x)
}
const smootherstep = (n) => {
  const x = clamp(n)
  return x * x * x * (10 + x * (-15 + 6 * x))
}
const easeOut = (n) => 1 - (1 - clamp(n)) ** 3
const lerp = (a, b, t) => a + (b - a) * t
const stamp = (value) =>
  Math.floor(value / 60) + ':' + String(Math.floor(value % 60)).padStart(2, '0')

el('series').textContent = tour.series
el('signoff').setAttribute('aria-label', assets.signoff)
for (const img of stage.querySelectorAll('[data-product-logo]')) img.src = assets.logo
el('publisher').src = assets.publisherLogo
for (const line of tour.titleLines) {
  const mask = document.createElement('span'),
    text = document.createElement('b')
  text.textContent = line
  mask.append(text)
  stage.querySelector('h1').append(mask)
}
for (const shot of tour.shots) jump.add(new Option(shot.title, String(convertTime(shot.at, 0))))
seek.max = duration
el('clock').value = stamp(0) + ' / ' + stamp(duration)

const desktop = el('sessionPlane')
const closing = el('closing'),
  phraseTrack = el('phraseTrack'),
  typedSignoff = el('typedSignoff'),
  signatureCrop = el('signatureCrop')
const endActions = el('endActions')
const endAddress = el('endAddress'),
  addressHost = el('addressHost'),
  addressPath = el('addressPath')
const site = new URL(endAddress.href)
const addressSlot = endAddress.querySelector('.address-slot')
addressSlot.dataset.host = site.host
addressSlot.dataset.path = site.pathname
const addressCue = ending?.address
// Seconds from “the AI research workbench” in the shared Kokoro recording.
const actionItems = [
  { node: el('getApp'), from: 0.84, to: 1.49 }, // “workbench”
  { node: el('seeCases'), from: 1.61, to: 2.27 } // “reproducible”
]
if (addressCue)
  actionItems.push({ node: endAddress, from: addressCue.at, to: addressCue.at + 0.26 })
if (ending?.note) actionItems.push({ node: el('closingNote'), ...ending.note })
const closingLogo = el('closingLogo')
const signatureDots = [...closingLogo.querySelectorAll('[data-phase]')].map((node) => ({
  node,
  phase: Number(node.dataset.phase)
}))
// Ink bounds in the master SVG, excluding the mask definition and its white rectangle.
const signatureInk = [
  ...closingLogo.querySelectorAll(':scope > g > path, :scope > g > g[mask]')
].map((node) => node.getBBox())
// Seconds from the reusable Kokoro cue. Each space arrives with the next word.
const signoffKeyTimes = [
  0.019,
  0.085,
  0.15,
  0.215,
  0.28,
  0.345,
  0.41,
  0.475, // Science,
  0.499,
  0.499,
  0.555,
  0.61,
  0.675, //  Open
  0.719,
  0.719,
  0.82, //  to
  0.879,
  0.879,
  1.005,
  1.135 //  All
]
let framing = null,
  reveal = 0

// The full-size workspace lives in its own 1920 × 1080 coordinate system. The
// opening and walk look through its file preview at the original 16:9 framing.
function setFraming(progress) {
  reveal = progress
  if (!framing) return
  const { zoom, x, y } = framing
  const z = Math.exp((1 - progress) * Math.log(zoom))
  const offset = (z - 1) / (zoom - 1)
  desktop.style.transform =
    'translate(' + -x * zoom * offset + 'px,' + -y * zoom * offset + 'px) scale(' + z + ')'
}

function measureFraming() {
  if (openingWorkspace) {
    const scale =
      openingWorkspace.parentElement.getBoundingClientRect().width / openingWorkspace.offsetWidth
    openingWorkspace.style.transform = 'scale(' + scale + ')'
  }
  if (!workspace || !aperture) return
  const viewport = stage.getBoundingClientRect(),
    native = aperture.getBoundingClientRect()
  if (!native.width || !native.height || !viewport.width) return
  const desktopScale = viewport.width / workspace.offsetWidth
  const fit = Math.min(native.width / viewport.width, native.height / viewport.height)
  const width = native.width / fit,
    height = native.height / fit
  framing = {
    zoom: 1 / (fit * desktopScale),
    x: (native.left + (native.width - viewport.width * fit) / 2) * desktopScale,
    y: (native.top + (native.height - viewport.height * fit) / 2) * desktopScale,
    fx: width / viewport.width,
    fy: height / viewport.height
  }
  workspace.style.transform = 'scale(' + desktopScale + ')'
  frame.style.width = width + 'px'
  frame.style.height = height + 'px'
  frame.style.transform = 'scale(' + fit + ')'
  setFraming(reveal)
  desktop.style.visibility = 'visible'
}

function prepareTrack(keys) {
  const knots = keys.map((key) => {
    const pose = [...key.eye, ...key.aim, key.fov, key.shift ?? 0]
    return { at: key.at, pose, velocity: pose.map(() => 0) }
  })
  for (let i = 1; i < knots.length - 1; i++) {
    const prev = knots[i - 1],
      here = knots[i],
      next = knots[i + 1]
    const left = here.at - prev.at,
      right = next.at - here.at
    here.pose.forEach((value, c) => {
      const incoming = (value - prev.pose[c]) / left,
        outgoing = (next.pose[c] - value) / right
      if (incoming * outgoing <= 0) return
      const w1 = 2 * right + left,
        w2 = right + 2 * left
      here.velocity[c] = (w1 + w2) / (w1 / incoming + w2 / outgoing)
    })
  }
  // Keep the quintic Bézier control points ordered on each axis. A limiter
  // changes the shared tangent at the knot, so either side still joins smoothly.
  for (let i = 1; i < knots.length; i++) {
    const a = knots[i - 1],
      b = knots[i],
      span = b.at - a.at
    a.pose.forEach((v, c) => {
      const limit = 2.5 * Math.abs((b.pose[c] - v) / span)
      const total = Math.abs(a.velocity[c]) + Math.abs(b.velocity[c])
      if (total > limit) {
        const scale = limit / total
        a.velocity[c] *= scale
        b.velocity[c] *= scale
      }
    })
  }
  return knots
}

const cameraTracks = Object.fromEntries(
  Object.entries(tour.cameraTracks ?? {}).map(([name, keys]) => [name, prepareTrack(keys)])
)

// Quintic Hermite segments share the authored position, one velocity and zero
// acceleration at every join. Two identical consecutive poses make an exact hold.
function sampleTrack(knots, time) {
  const i = Math.min(
    knots.length - 2,
    Math.max(
      0,
      knots.findLastIndex((key) => key.at <= time)
    )
  )
  const a = knots[i],
    b = knots[i + 1],
    span = b.at - a.at
  const u = clamp((time - a.at) / span),
    v = 1 - u
  const blend = u ** 3 * (10 + u * (-15 + 6 * u))
  const leave = u * v ** 3 * (1 + 3 * u),
    enter = -v * u ** 3 * (1 + 3 * v)
  const pose = a.pose.map(
    (start, c) =>
      lerp(start, b.pose[c], blend) + span * (leave * a.velocity[c] + enter * b.velocity[c])
  )
  return { eye: pose.slice(0, 3), aim: pose.slice(3, 6), fov: pose[6], shift: pose[7] }
}

function sampleCamera(shot, time, end) {
  if (shot.cameraTrack) return sampleTrack(cameraTracks[shot.cameraTrack], time)
  const u = smooth((time - shot.at) / (end - shot.at)),
    arcWeight = 4 * u * (1 - u)
  return {
    eye: shot.start.eye.map(
      (v, i) => lerp(v, shot.finish.eye[i], u) + (shot.arc?.[i] ?? 0) * arcWeight
    ),
    aim: shot.start.aim.map((v, i) => lerp(v, shot.finish.aim[i], u)),
    fov: lerp(shot.start.fov, shot.finish.fov, u),
    shift: lerp(shot.start.shift ?? 0, shot.finish.shift ?? 0, u)
  }
}

function sampleOpening(index, time) {
  const i = tour.shots[index].treatment === 'open' ? index : index - 1
  const shot = tour.shots[i]
  if (shot?.treatment !== 'open') return null
  const next = tour.shots[i + 1],
    cut = next?.at ?? tour.duration
  const nextEnd = tour.shots[i + 2]?.at ?? tour.duration
  const overlap = next && next.treatment !== 'close' ? Math.min(0.65, (nextEnd - cut) / 2) : 0
  const finish = cut + overlap
  if (time >= finish) return null
  const start = overlap ? cut : Math.max(shot.at, cut - (shot.openingFade ?? 0.52))
  const exit = smootherstep((time - start) / (finish - start))
  return {
    shot,
    cut,
    start,
    exit,
    age: time - shot.at,
    scrollDuration: cut - shot.at + 0.75 * overlap
  }
}

function sample(time) {
  const index = tour.shots.findLastIndex((s) => s.at <= time)
  const shot = tour.shots[index],
    local = time - shot.at,
    end = tour.shots[index + 1]?.at ?? tour.duration
  const pose = sampleCamera(shot, time, Math.min(end, ending?.authoredEnd ?? end))
  const values = { ...tour.layerDefaults }
  for (const [name, ramp] of Object.entries(shot.layers ?? {})) {
    if (Array.isArray(ramp)) {
      const [from, to, start = 0, finish = 1] = ramp
      values[name] = lerp(start, finish, smooth((time - from) / (to - from)))
    } else values[name] = ramp
  }
  const tags = (shot.callouts ?? []).filter((tag) => time >= tag.from && time < tag.to)
  const opening = sampleOpening(index, time)
  const cue = opening?.shot.locator
  const locator = cue && time >= cue.from ? cue : null
  return { time, index, shot, local, end, pose, values, tags, opening, locator }
}

function visibility(node, visible, opacity = 1) {
  node.style.visibility = visible ? 'visible' : 'hidden'
  node.style.opacity = opacity
}

function updateOpeningWorkspace({ age, scrollDuration }) {
  if (!openingWorkspace) return
  const panel = openingWorkspace.parentElement
  panel.style.setProperty('--source-in', lerp(0.64, 1, smooth(age / 0.78)))
  if (openingChat) {
    // Finish the last few pixels during the dolly while the panel slides out.
    const travel = Math.min(
      180,
      45 * scrollDuration,
      openingChat.scrollHeight - openingChat.clientHeight
    )
    openingChat.scrollTo({ top: travel * smooth(age / scrollDuration), behavior: 'instant' })
  }
}

function typeClosingLine(track, node, text, keys, age) {
  const count = keys.findLastIndex((at) => age >= at) + 1
  const prefix = text.slice(0, count)
  if (node.textContent !== prefix) node.textContent = prefix
  track.style.setProperty(
    '--caret',
    smooth((age + 0.03) / 0.1) * (1 - smooth((age - keys.at(-1) - 0.08) / 0.15))
  )
}

function updateCaptions(time) {
  const phrase = assets.captions.find((line) => line[0][1] <= time && time < line.at(-1)[2]) ?? null
  if (phrase !== captionPhrase) {
    captionPhrase = phrase
    activeWord = null
    captions.replaceChildren()
    captions.hidden = !phrase
    if (phrase)
      for (const [i, [text]] of phrase.entries()) {
        const word = document.createElement('span')
        word.textContent = text
        if (i) captions.append(' ')
        captions.append(word)
      }
  }
  if (!phrase) return
  const index = phrase.findIndex(([, from, to]) => from <= time && time < to)
  const word = captions.children[index] ?? null
  if (word !== activeWord) {
    activeWord?.classList.remove('spoken')
    word?.classList.add('spoken')
    activeWord = word
  }
}

function typeEndAddress(age) {
  const count = addressCue.keys.findLastIndex((at) => age >= at) + 1
  const host = site.host.slice(0, count)
  const path = site.pathname.slice(0, Math.max(0, count - site.host.length))
  if (addressHost.textContent !== host) addressHost.textContent = host
  if (addressPath.textContent !== path) addressPath.textContent = path
  const pressAge = age - addressCue.enterAt
  endAddress.style.setProperty(
    '--cursor',
    smooth(age / 0.1) * (1 - smooth((pressAge + 0.08) / 0.08))
  )
  endAddress.style.setProperty(
    '--press',
    smooth((pressAge + 0.08) / 0.08) * (1 - smooth((pressAge - 0.02) / 0.13))
  )
}

function closingTitles({ shot, time }) {
  const age = time - (ending?.start ?? 0)
  const white = ending && shot.treatment === 'close' ? smooth((age + 0.24) / 0.48) : 0
  closing.style.visibility = white > 0 ? 'visible' : 'hidden'
  if (!white) {
    endActions.hidden = true
    endActions.inert = true
    return
  }
  closing.style.setProperty('--white', white)

  typeClosingLine(phraseTrack, typedSignoff, assets.signoff, signoffKeyTimes, age)

  const brandAge = time - ending.brandAt
  const mark = clamp(brandAge / 0.64)
  const lettering = smooth((brandAge - 0.19) / 0.64)
  const width = lerp(151 / 1003, 1, lettering)
  signatureCrop.style.visibility = brandAge > 0 ? 'inherit' : 'hidden'
  phraseTrack.style.visibility = lettering < 1 ? 'inherit' : 'hidden'
  const wiping = brandAge > 0 && lettering < 1
  phraseTrack.classList.toggle('wiping', wiping)
  if (wiping) {
    const logoWidth = closingLogo.clientWidth
    const scale = lerp(1, Math.min(1, logoWidth / phraseTrack.offsetWidth), lettering)
    phraseTrack.style.scale = scale
    const units = closingLogo.viewBox.baseVal.width
    const crop = width * units
    // A reveal edge between letters has no ink yet. Keep the slogan there
    // until the next glyph actually enters the crop.
    let inkEnd = 0
    for (const box of signatureInk) {
      if (box.x < crop) inkEnd = Math.max(inkEnd, Math.min(crop, box.x + box.width))
    }
    const pxPerUnit = (logoWidth / units / scale) * smooth(brandAge / 0.26)
    phraseTrack.style.setProperty('--wipe-left', (crop / 2) * pxPerUnit + 'px')
    phraseTrack.style.setProperty('--wipe-right', Math.max(0, inkEnd - crop / 2) * pxPerUnit + 'px')
  } else {
    phraseTrack.style.scale = ''
  }
  closing.style.setProperty('--signature-width', width)
  if (brandAge >= 0)
    for (const { node, phase } of signatureDots)
      node.style.opacity = smooth((mark - phase * 0.59) / 0.41)

  const lift = smooth((brandAge - 0.83) / 0.82)
  closing.style.setProperty('--lift', lift)
  endActions.hidden = brandAge <= actionItems[0].from
  endActions.inert = endActions.hidden
  if (!endActions.hidden) typeEndAddress(brandAge - addressCue.at)
  if (!endActions.hidden)
    actionItems.forEach(({ node, from, to }) => {
      const enter = smooth((brandAge - from) / (to - from))
      node.inert = enter < 0.75
      node.style.opacity = enter
      node.style.transform = 'translateY(' + (1 - enter) * 1.0 + 'cqw)'
      node.style.clipPath = enter < 1 ? 'inset(' + (1 - enter) * 90 + '% -4px -4px)' : 'none'
    })
}

function graphics(state) {
  const { shot, local, time, end, opening } = state
  const close = shot.treatment === 'close'
  const tail = clamp((end - time) / 0.52)
  captions.classList.toggle('opening-caption', !!opening)
  visibility(el('opening'), !!opening)
  visibility(el('openingPartner'), !!opening)
  if (opening) {
    stage.style.setProperty('--opening-shade', 1 - opening.exit)
    const inset = 100 * opening.exit + '%'
    el('opening').style.setProperty('--exit-inset', inset)
    el('openingPartner').style.setProperty('--exit-inset', inset)
    updateOpeningWorkspace(opening)
    el('titleRule').style.transform = 'scaleX(' + lerp(0.23, 1, easeOut(opening.age / 0.95)) + ')'
    el('series').style.opacity = lerp(0.72, 1, easeOut(opening.age / 0.75))
    stage.querySelectorAll('h1 b').forEach((line, i) => {
      const p = easeOut((opening.age - 0.12 * i) / 1.1)
      line.style.transform = 'translateY(' + (1 - p) * 0.16 + 'em)'
      line.style.opacity = lerp(0.8, 1, p)
    })
  }
  const closingTime = local - (shot.closingDelay ?? 0.8)
  // Logarithmic scale with zero endpoint velocity and acceleration.
  const desktopReveal = close ? smootherstep(closingTime / 1.52) : 0
  if (desktopReveal !== reveal) setFraming(desktopReveal)
  stage.classList.toggle('closing', close)
  const wordmarkOpacity = close ? 1 - smooth((closingTime - 0.08) / 0.54) : 1
  visibility(wordmark, wordmarkOpacity > 0, wordmarkOpacity)
  const nameIn = easeOut((local - 0.12) / 0.5)
  const nameOpacity = nameIn * clamp((3.15 - local) / 0.6)
  visibility(el('stop'), !!shot.legend && nameOpacity > 0, nameOpacity)
  if (shot.legend) {
    el('stop').textContent = shot.legend
    el('stop').style.transform = 'translateX(' + (1 - nameIn) * -8 + '%)'
  }
  visibility(map, !!shot.map && !!tour.floorPlan, Math.min(easeOut(local / 0.45), tail))
  if (shot.map && tour.floorPlan) drawPlan(state)
  jump.selectedIndex = state.index
  seek.value = state.playbackTime
  el('clock').value = stamp(state.playbackTime) + ' / ' + stamp(duration)
}

function drawPlan({ shot, pose }) {
  const ctx = map.getContext('2d'),
    w = map.width,
    h = map.height
  const plan = tour.floorPlan,
    [xmin, zmin, xmax, zmax] = plan.bounds
  const scale = Math.min((w - 56) / (xmax - xmin), (h - 44) / (zmax - zmin))
  const x = (v) => w / 2 + (v - (xmin + xmax) / 2) * scale,
    z = (v) => h / 2 + (v - (zmin + zmax) / 2) * scale
  ctx.clearRect(0, 0, w, h)
  ctx.strokeStyle = '#557167'
  ctx.lineWidth = 3
  ctx.strokeRect(x(xmin), z(zmin), (xmax - xmin) * scale, (zmax - zmin) * scale)
  ctx.fillStyle = '#c4d0c7'
  for (const [bx, bz, bw, bd] of plan.benches) ctx.fillRect(x(bx), z(bz), bw * scale, bd * scale)
  for (const [site, [sx, sz]] of Object.entries(plan.sites)) {
    ctx.fillStyle = site === shot.site ? '#157052' : '#81958a'
    ctx.beginPath()
    ctx.arc(x(sx), z(sz), site === shot.site ? 7 : 4, 0, 2 * Math.PI)
    ctx.fill()
  }
  const [ex, , ez] = pose.eye,
    [ax, , az] = pose.aim,
    angle = Math.atan2(az - ez, ax - ex)
  ctx.save()
  ctx.translate(x(ex), z(ez))
  ctx.rotate(angle)
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.arc(0, 0, 35, -0.44, 0.44)
  ctx.closePath()
  ctx.fillStyle = '#31856d55'
  ctx.fill()
  ctx.beginPath()
  ctx.arc(0, 0, 5, 0, 2 * Math.PI)
  ctx.fillStyle = '#112b22'
  ctx.fill()
  ctx.restore()
}

function drawLocator(ctx, w, h, state, plane) {
  const cue = state.locator
  const age = state.time - cue.from
  const { center, x, z } = plane
  function project(a, b) {
    const depth = center[2] + a * x[2] + b * z[2]
    return [
      ((1 + (center[0] + a * x[0] + b * z[0]) / depth) * w) / 2,
      ((1 - (center[1] + a * x[1] + b * z[1]) / depth) * h) / 2
    ]
  }
  const [cx, cy] = project(0, 0)
  if (cx < w * 0.03 || cx > w * 0.97 || cy < h * 0.05 || cy > h * 0.95) return
  const unit = Math.max(0.78, w * 0.001)
  ctx.save()
  ctx.lineCap = ctx.lineJoin = 'round'
  const font = Math.max(9, w * 0.012)
  ctx.font = '530 ' + font + 'px Inter,system-ui,sans-serif'
  const labelWidth = ctx.measureText(cue.label).width
  const side = cx + w * 0.082 + labelWidth <= w * 0.96 ? 1 : -1
  const bendX = cx + side * w * 0.038,
    startX = cx + side * w * 0.075
  const labelX = startX + side * w * 0.009
  const labelY =
    cy > h * 0.25 ? Math.max(h * 0.09, cy - h * 0.265) : Math.min(h * 0.9, cy + h * 0.265)
  const exit = state.opening.exit
  if (exit > 0) {
    // Use the projected ring and the actual label width, whichever extends farther.
    let left = Math.min(cx - 4 * unit, labelX + Math.min(0, side * labelWidth))
    let right = Math.max(cx + 4 * unit, labelX + Math.max(0, side * labelWidth))
    for (let i = 0; i < 64; i++) {
      const theta = -1.9 + (i * Math.PI) / 32
      const [px] = project(Math.cos(theta), Math.sin(theta))
      left = Math.min(left, px)
      right = Math.max(right, px)
    }
    left -= 2 * unit
    right += 2 * unit
    ctx.beginPath()
    ctx.rect(left, 0, right - left, h)
    ctx.clip()
    ctx.translate(-(right - left) * exit, 0)
  }
  function stroke(alpha) {
    ctx.globalAlpha = alpha
    ctx.lineWidth = unit * 2.65
    ctx.strokeStyle = locatorHalo
    ctx.stroke()
    ctx.lineWidth = unit
    ctx.strokeStyle = locatorLine
    ctx.stroke()
  }

  // Each arc makes one sweep and comes to rest around the exhibit.
  for (const [radius, start, delay, direction] of [
    [1, -1.9, 0, 1],
    [0.7, 1.2, 0.23, -1]
  ]) {
    const sweep = easeOut((age - delay) / 1.55)
    if (!sweep) continue
    const steps = Math.ceil(64 * sweep)
    ctx.beginPath()
    for (let i = 0; i <= steps; i++) {
      const theta = start + (direction * 2 * Math.PI * sweep * i) / steps
      const [px, py] = project(radius * Math.cos(theta), radius * Math.sin(theta))
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    if (sweep === 1) ctx.closePath()
    const opacity = radius === 1 ? 0.88 : 0.67
    stroke(opacity * smooth((age - delay) / 0.32))
  }

  const cap = Math.abs(startX - bendX),
    stem = Math.hypot(cx - bendX, cy - labelY)
  const progress = smooth((age - 0.38) / 1.48)
  if (progress > 0) {
    const distance = progress * (cap + stem)
    const leg = clamp((distance - cap) / stem)
    const tipX = distance < cap ? lerp(startX, bendX, distance / cap) : lerp(bendX, cx, leg)
    const tipY = lerp(labelY, cy, leg)
    ctx.beginPath()
    ctx.moveTo(startX, labelY)
    if (distance >= cap) ctx.lineTo(bendX, labelY)
    ctx.lineTo(tipX, tipY)
    stroke(0.88)
    const size = unit * 3.6 * smooth((age - 0.44) / 0.38)
    ctx.globalAlpha = 1
    ctx.beginPath()
    ctx.arc(tipX, tipY, size, 0, 2 * Math.PI)
    ctx.fillStyle = '#edb732'
    ctx.fill()
    ctx.lineWidth = unit * 1.25
    ctx.strokeStyle = locatorHalo
    ctx.stroke()
  }
  ctx.globalAlpha = easeOut((age - 0.29) / 0.62)
  ctx.textAlign = side > 0 ? 'left' : 'right'
  ctx.textBaseline = 'middle'
  ctx.lineWidth = unit * 2.2
  ctx.strokeStyle = locatorHalo
  ctx.lineJoin = 'round'
  ctx.strokeText(cue.label, labelX, labelY)
  ctx.fillStyle = locatorText
  ctx.fillText(cue.label, labelX, labelY)
  ctx.restore()
}

function drawLabels(state, points, locator) {
  const w = stage.clientWidth,
    h = stage.clientHeight,
    dpr = Math.min(devicePixelRatio || 1, 2)
  const pw = Math.round(w * dpr),
    ph = Math.round(h * dpr)
  if (leaders.width !== pw || leaders.height !== ph) {
    leaders.width = pw
    leaders.height = ph
  }
  const ctx = leaders.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  if (state.locator && locator) drawLocator(ctx, w, h, state, locator)
  for (const tag of state.tags) {
    const anchor = points[tag.anchor]
    if (!anchor || anchor.some((v) => v < 0.015 || v > 0.985)) continue
    const progress = easeOut((state.time - tag.from) / 0.48),
      fade = clamp((tag.to - state.time) / 0.32)
    const ax = anchor[0] * w,
      ay = anchor[1] * h
    const sign = Math.sign(tag.offset[0]) || 1
    const font = Math.max(9, w * 0.0128)
    ctx.font = '530 ' + font + 'px Inter,system-ui,sans-serif'
    const padding = w * 0.008,
      boxWidth = ctx.measureText(tag.text).width + 2 * padding,
      boxHeight = font * 1.75
    const edge = Math.max(
      sign < 0 ? boxWidth + w * 0.025 : w * 0.025,
      Math.min(sign > 0 ? w - boxWidth - w * 0.025 : w * 0.975, ax + tag.offset[0] * w)
    )
    const y = Math.max(boxHeight, Math.min(h - boxHeight, ay + tag.offset[1] * h))
    ctx.save()
    ctx.globalAlpha = fade
    ctx.beginPath()
    ctx.moveTo(ax, ay)
    ctx.lineTo(lerp(ax, edge, progress), lerp(ay, y, progress))
    ctx.strokeStyle = '#20332cd9'
    ctx.lineWidth = Math.max(2, w * 0.0025)
    ctx.stroke()
    ctx.strokeStyle = tag.color
    ctx.lineWidth = Math.max(1, w * 0.0012)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(ax, ay, Math.max(2, w * 0.0025), 0, 2 * Math.PI)
    ctx.fillStyle = tag.color
    ctx.fill()
    ctx.globalAlpha = fade * easeOut((state.time - tag.from - 0.18) / 0.34)
    const left = sign < 0 ? edge - boxWidth : edge
    ctx.fillStyle = '#142e28ef'
    ctx.fillRect(left, y - boxHeight / 2, boxWidth, boxHeight)
    ctx.fillStyle = '#f6faf5'
    ctx.textBaseline = 'middle'
    ctx.fillText(tag.text, left + padding, y)
    ctx.restore()
  }
}

let ready = false,
  failed = false,
  scheduled = 0,
  seq = 0,
  inFlight = null,
  desired = null
let lastTime = -1,
  seekGeneration = 0
const closingCue = tour.shots.find((shot) => shot.treatment === 'close')
let startAtOutro = location.hash === '#outro' && !!closingCue
function framedPose(pose) {
  if (!framing) return pose
  return {
    ...pose,
    fov: (360 / Math.PI) * Math.atan(Math.tan((pose.fov * Math.PI) / 360) * framing.fy),
    shift: pose.shift / framing.fx
  }
}
let responseTimer
let startupTimer
function awaitSceneResponse() {
  clearTimeout(responseTimer)
  responseTimer = setTimeout(
    () => fail('The 3D scene did not respond. Check the source scene and generate the film again.'),
    30000
  )
}
function dispatch() {
  if (!ready || inFlight || !desired || failed) return
  const state = desired
  desired = null
  inFlight = { seq: ++seq, state }
  awaitSceneResponse()
  const focus =
    state.values.screenFocus ??
    (state.shot.callouts
      ? Math.min(smooth(state.local / 0.55), smooth((state.end - state.time) / 0.48))
      : 0)
  const pose = framedPose(state.pose)
  const locator = state.locator
    ? { anchor: state.locator.anchor, radius: state.locator.radius }
    : null
  if (locator && state.opening.exit > 0) {
    // Hold the locator's screen position at the cut while the scene camera moves underneath.
    const { shot, start, cut } = state.opening
    locator.pose = framedPose(sampleCamera(shot, start, cut))
  }
  ;(workspace ?? frame).contentWindow.postMessage(
    {
      kind: 'tour-frame',
      seq,
      time: state.time,
      pose,
      backdrops,
      section: !!state.shot.section,
      opening: state.shot.treatment === 'open',
      focus,
      exhibit:
        state.shot.treatment === 'middle' || !state.shot.treatment ? state.shot.exhibit : undefined,
      viewport: framing && { width: 1 / framing.fx, height: 1 / framing.fy },
      demonstrate: state.shot.demonstrate,
      actionProgress: smooth((state.local - 1) / Math.max(0.5, state.end - state.shot.at - 2)),
      exhibitProgress: Math.min(smooth(state.local / 0.8), smooth((state.end - state.time) / 0.8)),
      values: state.values,
      locator,
      anchors: state.tags.map((tag) => tag.anchor)
    },
    '*'
  )
}
function update(force = false) {
  if (!ready || failed || startAtOutro) return
  const time = Math.min(duration, rendering ? renderTime : voice.currentTime)
  if (!force && time === lastTime) return
  lastTime = time
  desired = sample(convertTime(time, 1))
  desired.playbackTime = time
  desired.generation = seekGeneration
  updateCaptions(time)
  closingTitles({ shot: desired.shot, time })
  dispatch()
}
function fail(reason) {
  if (failed) return
  clearTimeout(responseTimer)
  clearTimeout(startupTimer)
  if (rendering) {
    initialized.reject(new Error(reason))
    requestedFrame?.reject(new Error(reason))
  }
  failed = true
  voice.pause()
  play.disabled = seek.disabled = jump.disabled = true
  el('status').textContent = reason
}
function enable() {
  if (ready && !failed && frame.style.opacity === '1' && voice.readyState >= 2) {
    clearTimeout(startupTimer)
    if (rendering) initialized.resolve({ W: 1920, H: 1080, duration })
    play.disabled = seek.disabled = jump.disabled = false
    el('status').textContent = ''
  }
}
window.addEventListener('message', (event) => {
  if (failed || !frame || event.source !== (workspace ?? frame).contentWindow || !event.data) return
  const msg = event.data
  if (msg.kind === 'tour-ready' && !ready) {
    ready = true
    update(true)
  }
  if (msg.kind === 'tour-error') fail(msg.text)
  if (msg.kind === 'tour-painted' && inFlight && msg.seq === inFlight.seq) {
    clearTimeout(responseTimer)
    const state = inFlight.state
    inFlight = null
    // Discard a stale shot when a seek occurred during the preceding GPU update.
    if (state.generation === seekGeneration) {
      if (framing) {
        for (const point of Object.values(msg.points ?? {})) {
          point[0] = (point[0] - 0.5) * framing.fx + 0.5
          point[1] = (point[1] - 0.5) * framing.fy + 0.5
        }
        if (msg.locator)
          for (const vector of Object.values(msg.locator)) {
            vector[0] *= framing.fx
            vector[1] *= framing.fy
          }
      }
      graphics(state)
      drawLabels(state, msg.points, msg.locator)
      frame.style.opacity = '1'
      enable()
      requestedFrame?.resolve(msg.observation)
      requestedFrame = null
    }
    dispatch()
  }
})
function tick() {
  update()
  if (!voice.paused && !voice.ended) scheduled = requestAnimationFrame(tick)
}
function seekTo(time) {
  seekGeneration++
  voice.currentTime = time
  update(true)
}
async function toggle() {
  if (play.disabled) return
  if (!voice.paused) {
    voice.pause()
    return
  }
  if (voice.ended) seekTo(0)
  try {
    await voice.play()
  } catch (error) {
    el('status').textContent = error.message
  }
}
play.addEventListener('click', toggle)
seek.addEventListener('input', () => seekTo(Number(seek.value)))
jump.addEventListener('change', () => seekTo(Number(jump.value)))
voice.addEventListener('playing', () => {
  play.textContent = 'Pause'
  cancelAnimationFrame(scheduled)
  tick()
})
for (const event of ['pause', 'ended'])
  voice.addEventListener(event, () => {
    play.textContent = voice.ended ? 'Replay' : 'Play'
    cancelAnimationFrame(scheduled)
    update(true)
  })
voice.addEventListener('seeked', () => update(true))
voice.addEventListener(
  'loadedmetadata',
  () => {
    if (startAtOutro) {
      startAtOutro = false
      seekTo(convertTime(closingCue.at, 0))
    }
  },
  { once: true }
)
voice.addEventListener('loadeddata', enable)
voice.addEventListener('error', () => fail('The narration track could not be opened.'))
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && e.target === document.body) {
    e.preventDefault()
    toggle()
  }
})
el('full').addEventListener('click', async () => {
  if (document.fullscreenElement) await document.exitFullscreen()
  else if (document.documentElement.requestFullscreen)
    await document.documentElement.requestFullscreen()
})
const sizeObserver = new ResizeObserver(() => {
  measureFraming()
  update(true)
})
sizeObserver.observe(stage)
if (workspace) {
  openingWorkspace.addEventListener('load', () => {
    openingChat = openingWorkspace.contentDocument?.querySelector(
      '#main-content .scrollbar-message'
    )
    if (openingChat) update(true)
  })
  workspace.addEventListener('load', () => {
    const doc = workspace.contentDocument
    const source = doc?.getElementById('world')
    if (!source || source === frame) return
    frame = source
    aperture = doc.getElementById('labAperture')
    // Reuse the session's two native panels without loading a second 3D scene.
    const navigation = doc.getElementById('left-panel').outerHTML
    const conversation = doc.getElementById('main-content').outerHTML
    const theme = stage.dataset.tone === 'dark' ? 'dark' : ''
    openingWorkspace.srcdoc =
      '<!doctype html><html lang="en" class="' +
      theme +
      '"><head>' +
      doc.querySelector('style').outerHTML +
      '<style>main{display:flex;height:100dvh;overflow:hidden}#left-panel{flex:0 0 25%!important}</style></head>' +
      '<body inert><main class="bg-bg-10 text-[13px] leading-normal text-text-000">' +
      navigation +
      conversation +
      '</main></body></html>'
    measureFraming()
    sizeObserver.observe(aperture)
    frame.srcdoc = assets.scene
  })
  workspace.srcdoc = assets.workspace
} else frame.srcdoc = assets.scene
startupTimer = setTimeout(
  () =>
    fail(
      'The scene or its narration could not start. Check the source scene and generate the film again.'
    ),
  30000
)
voice.src = assets.audio
