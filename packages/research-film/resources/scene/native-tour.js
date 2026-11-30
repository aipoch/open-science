// A source viewer supplies its already loaded assets, camera, and native interaction surfaces.
window.attachNativeFilmTour = ({ scene, camera, renderer, stations, open, close, objs, ui }) => {
  const send = (packet) => parent.postMessage(packet, '*')
  if (!scene || !camera || !renderer) {
    send({ kind: 'tour-error', text: 'The source scene requires WebGL.' })
    return
  }
  const entries = new Map()
  for (const entry of stations ?? []) entries.set(entry.id, entry)
  for (const [key, entry] of objs?.interactables ?? []) {
    entries.set(key, entry)
    if (entry.item?.object_id && !entries.has(entry.item.object_id))
      entries.set(entry.item.object_id, entry)
  }
  const origin = camera.position.clone()
  const direction = camera.getWorldDirection(origin.clone())
  const homeTarget = origin.clone().addScaledVector(direction, 2)
  const canvas = renderer.domElement
  let opened = null
  let viewportWidth = 0,
    viewportHeight = 0
  // The world extends beyond the film aperture. Keep the native evidence panel and its
  // heading inside the photographed area, leaving the lower caption band clear.
  const css = document.createElement('style')
  css.textContent = `
    #overlay,.overlay { inset: var(--film-top) var(--film-side) var(--film-bottom) !important }
    #panel { top:var(--film-top)!important; right:var(--film-side)!important; bottom:var(--film-bottom)!important; height:auto!important }
    .browser .win { max-height:100%; max-width:100% }
  `
  document.head.append(css)
  function framePanels(viewport) {
    if (!viewport || (viewportWidth === viewport.width && viewportHeight === viewport.height))
      return
    viewportWidth = viewport.width
    viewportHeight = viewport.height
    const style = document.documentElement.style
    style.setProperty('--film-top', 50 - viewportHeight * 48 + 'vh')
    style.setProperty('--film-bottom', 50 - viewportHeight * 36 + 'vh')
    style.setProperty('--film-side', 50 - viewportWidth * 49 + 'vw')
  }
  function show(key) {
    if (key === opened) return
    if (opened) {
      if (ui) ui.close()
      else close()
    }
    opened = key
    if (!key) return
    if (!ui) {
      open(key)
      return
    }
    const item = entries.get(key).item
    if (item.kind === 'info') ui.openInfo(item.info)
    if (item.kind === 'browser') ui.openBrowser(item.browser)
    if (item.kind === 'reader') ui.openReader(item.reader)
    if (item.kind === 'via') {
      const browser = entries.get(item.via)?.item.browser
      if (browser) ui.openBrowser({ ...browser, start: item.start })
    }
    if (item.kind === 'figure') ui.openFigure({ ...item.figure, onProject: () => ui.close() })
  }
  // Drive the original controls so that their own handlers update the scientific result.
  function demonstrate(key, progress) {
    if (key === 'compare') {
      const stage = document.querySelector('#pbody .molstage')
      const buttons = document.querySelectorAll('#pbody .seg button')
      const button = Array.from(buttons).find(
        (item) => item.textContent === (progress < 0.5 ? 'Superposition' : 'Side by side')
      )
      if (!button || !stage?.clientHeight) throw Error('The comparison viewer is unavailable.')
      if (!button.classList.contains('on')) button.click()
      const views = stage.querySelectorAll('.mol canvas').length
      if (views !== (progress < 0.5 ? 1 : 2))
        throw Error('The structure comparison did not render.')
      return String(views)
    }
    if (key === 'data_terminal') {
      const browser = document.querySelector('.overlay.browser')
      const name = progress < 0.5 ? 'f2_chi_square_tests.csv' : 'alternative_ratio_tests.csv'
      const target = Array.from(browser?.querySelectorAll('.tree-i') ?? []).find((node) =>
        node.title.endsWith('/' + name)
      )
      if (!target || !browser.clientHeight) throw Error('The results table is unavailable.')
      if (!target.classList.contains('on')) target.click()
      if (!target.classList.contains('on') || !browser.querySelector('.view table tr'))
        throw Error('The selected result table did not render.')
      return target.title
    }
    if (key === 'modular') {
      const slider = document.querySelector('#mb-s')
      const result = document.querySelector('#mb-read')
      if (!slider?.clientWidth || !result?.clientHeight)
        throw Error('The slit position control is unavailable.')
      const value = Number(slider.min) + progress * (Number(slider.max) - Number(slider.min))
      const previous = slider.value
      slider.value = String(value)
      if (slider.value !== previous) slider.dispatchEvent(new Event('input', { bubbles: true }))
      return result.textContent.trim()
    }
    throw Error('The requested exhibit action is unavailable.')
  }
  window.addEventListener('message', (event) => {
    const frame = event.data
    if (event.source !== parent || frame?.kind !== 'tour-frame') return
    try {
      framePanels(frame.viewport)
      const selected = frame.exhibit
      const amount = frame.exhibitProgress
      const entry = entries.get(selected)
      if (selected && !entry) throw Error('The selected exhibit is missing: ' + selected)
      const point = entry?.centre ?? entry?.world ?? entry?.pos
      const aim = homeTarget.clone()
      const eye = origin.clone()
      if (point) {
        const center = Array.isArray(point)
          ? origin.clone().set(point[0], 1.4, point[1])
          : origin.clone().copy(point)
        const offset = entry.view ?? [0, 0.35, entry.radius ? entry.radius * 4.5 : 1.2]
        const landing = entry.stand ?? center.clone().add(origin.clone().fromArray(offset))
        eye.lerp(landing, amount)
        aim.lerp(center, amount)
      }
      show(entry && amount >= 0.9 ? selected : null)
      const observation =
        frame.demonstrate && opened ? demonstrate(opened, frame.actionProgress) : undefined
      const width = canvas.clientWidth,
        height = canvas.clientHeight
      if (!width || !height) throw Error('The source scene canvas has no visible area.')
      if (
        canvas.width !== Math.floor(width * renderer.getPixelRatio()) ||
        canvas.height !== Math.floor(height * renderer.getPixelRatio())
      )
        renderer.setSize(width, height, false)
      camera.position.copy(eye)
      camera.lookAt(aim)
      camera.aspect = width / height
      camera.fov = frame.pose.fov
      camera.updateProjectionMatrix()
      camera.projectionMatrix.elements[8] -= 2 * (frame.pose.shift || 0)
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
      renderer.render(scene, camera)
      send({ kind: 'tour-painted', seq: frame.seq, points: {}, observation })
    } catch (error) {
      send({ kind: 'tour-error', text: String(error) })
    }
  })
  send({ kind: 'tour-ready' })
}
