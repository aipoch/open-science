/* global nativeFilmRoom, nativeFilmCamera, waitForFilmCanvas */
// A source viewer supplies its already loaded assets, camera, and native interaction surfaces.
window.attachNativeFilmTour = ({
  scene,
  camera,
  renderer,
  stations,
  open,
  close,
  objs,
  ui,
  sampleWorld,
  figureProjection,
  room: sourceRoom,
  displays
}) => {
  const send = (packet) => parent.postMessage({ ...packet, nativeTour: true }, '*')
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
  const room = nativeFilmRoom(scene, renderer, entries, displays, stations, sourceRoom)
  const filmCamera = nativeFilmCamera({ camera, renderer, scene, entries, room, sourceRoom })
  let projected = null
  function clearProjection() {
    if (projected) figureProjection.clear()
    projected = null
  }
  function projectFigure(key, progress) {
    const entry = entries.get(key)
    const title = String(entry.item.figure.title || entry.item.label || key).slice(0, 180)
    if (progress <= 0) {
      clearProjection()
      return 'Flat figure sheet: ' + title
    }
    let result
    try {
      result = figureProjection.sample(entry, progress)
    } catch (error) {
      figureProjection.clear()
      projected = null
      throw error
    }
    projected = { key, group: result.group, progress }
    if (
      !result.group.visible ||
      !result.marks ||
      !Number.isFinite(result.depth) ||
      (progress >= 0.99 && result.depth <= 0.1)
    )
      throw Error('The source projection did not gain visible depth.')
    return (
      'Projected ' +
      title +
      ' into 3D: ' +
      result.marks +
      ' chart marks, depth ' +
      result.depth.toFixed(3)
    )
  }
  let opened = null
  let viewportWidth = 0,
    viewportHeight = 0
  // The world extends beyond the film aperture. Keep the native evidence panel and its
  // heading inside the photographed area, leaving the lower caption band clear.
  const css = document.createElement('style')
  css.textContent = `
    #overlay,.overlay { inset: var(--film-top) var(--film-side) var(--film-bottom) !important }
    #panel { top:var(--film-top)!important; right:var(--film-side)!important; bottom:var(--film-bottom)!important; height:auto!important }
    #panel:has(#panel-body) {
      left:auto!important; width:calc(var(--film-width) * .39)!important;
      top:calc(var(--film-top) + var(--film-height) * .09)!important;
      bottom:auto!important; max-height:calc(var(--film-height) * .66); overflow:hidden;
    }
    #panel #panel-head {min-height:0; padding:5px 8px; font-size:clamp(12px,1.4vw,18px)}
    #panel #panel-head button {display:none}
    #panel #panel-body {min-height:0; padding:6px; overflow-wrap:anywhere}
    #panel-body[data-film-control] > :not([data-film-keep]) {display:none!important}
    #panel-body[data-film-control] .read {grid-template-columns:repeat(2,minmax(0,1fr));gap:4px}
    #panel-body[data-film-control] :is(.read > div,.tabs button) {min-width:0;padding:3px 5px}
    #panel-body[data-film-control] label {margin:1px 0}
    .film-room #overlay {
      left: auto !important; width: calc(var(--film-width) * .37) !important;
      bottom:auto !important; height:calc(var(--film-height) * .66) !important;
      top: calc(var(--film-top) + var(--film-height) * .09) !important;
      overflow:hidden; border-radius:8px; opacity:var(--film-panel-opacity,1);
    }
    .film-room #pbody {padding:6px; min-width:0}
    .film-room #overlay :is(.grid2,.grid3,.split) {grid-template-columns:minmax(0,1fr);gap:6px}
    .film-room #overlay .phead {padding:5px 8px; gap:4px}
    .film-room #overlay #ptitle {font-size:clamp(12px,1.4vw,18px); line-height:1.2}
    .film-room #overlay #pbadge {display:block; width:fit-content; margin:2px 0 0; white-space:normal}
    .film-room #overlay #pclose {display:none}
    /* Keep the source's comparison controls, view labels, and live canvases together. */
    [data-film-compare] #overlay :is(#pbadge,.grid2 > .side,.molwrap > :not(.ctlrow,.molstage),.ctlrow > :not(.seg)) {display:none}
    [data-film-compare] #overlay #pbody {display:flex; min-height:0; overflow:hidden}
    [data-film-compare] #overlay .grid2 {display:flex; width:100%; min-height:0}
    [data-film-compare] #overlay .molwrap {flex:1; min-height:0}
    [data-film-compare] #overlay .ctlrow {flex:none; margin:0 0 4px}
    [data-film-compare] #overlay .seg button {padding:3px 5px; font-size:clamp(10px,1vw,14px)}
    [data-film-compare] #overlay .molstage {flex:1; min-width:0; min-height:0; gap:4px}
    [data-film-compare] #overlay :is(.mol,.molcell) {min-width:0; min-height:0}
    [data-film-compare] #overlay .celltitle {font-size:clamp(9px,.9vw,13px); overflow-wrap:anywhere}
    [data-film-reading-parent] > :not([data-film-reading-content],thead,caption) {display:none!important}
    [data-film-reading-content] {min-width:0; overflow-wrap:anywhere}
    .film-room #overlay:has([data-film-reading-content]) {
      height:auto!important; max-height:calc(var(--film-height) * .66)
    }
    .film-room #overlay:has([data-film-reading-content]) #pbadge {display:none}
    .film-room #overlay [data-film-reading-content]:is(p,pre,blockquote) {margin:0;line-height:1.4}
    .browser .win { max-height:100%; max-width:100% }
    .film-room .overlay.browser {
      inset:auto var(--film-side) auto auto!important; top:calc(var(--film-top) + var(--film-height) * .09)!important;
      width:calc(var(--film-width) * .42); height:calc(var(--film-height) * .66);
      background:transparent; opacity:var(--film-panel-opacity,1)
    }
    .film-room .browser .win {width:100%;height:100%}
    .film-room .browser .bar button {display:none}
    .film-room .browser .bar {padding:4px 7px}
    .film-room .browser .cols {flex-direction:column}
    .film-room .browser .tree {width:100%;max-height:36%;padding:0}
    .film-room .browser :is(.tree-h,.tree-i,.tab,.filehead) {padding:2px 5px}
    .film-room .browser .main {min-height:0}
  `
  document.head.append(css)
  function framePanels(viewport) {
    if (!viewport || (viewportWidth === viewport.width && viewportHeight === viewport.height))
      return
    if (room) document.documentElement.classList.add('film-room')
    viewportWidth = viewport.width
    viewportHeight = viewport.height
    const style = document.documentElement.style
    style.setProperty('--film-width', viewportWidth * 100 + 'vw')
    style.setProperty('--film-height', viewportHeight * 100 + 'vh')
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
    if (item.kind === 'figure')
      ui.openFigure({
        ...item.figure,
        onProject: () => {
          ui.close()
          if (figureProjection) projectFigure(key, 1)
        }
      })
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
  // Each operation uses the exhibit's own controls and reports the resulting display.
  // IDs in a tour select an observed operation, never a script or an arbitrary selector.
  const actions = new Map()
  const text = (node) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim()
  const panel = () =>
    document.querySelector('#panel-body,#pbody,.overlay.browser,.overlay:not(.hidden)')
  let shownExcerpt
  let readingOnly = false
  function clearExcerpt() {
    if (!shownExcerpt) return
    for (const node of document.querySelectorAll(
      '[data-film-reading-parent],[data-film-reading-content]'
    )) {
      node.removeAttribute('data-film-reading-parent')
      node.removeAttribute('data-film-reading-content')
    }
    shownExcerpt = undefined
  }
  function revealExcerpt(excerpt, readingOnly) {
    if (!excerpt || shownExcerpt === excerpt) return
    const contains = (node) =>
      node?.getClientRects().length && node.innerText?.replace(/\s+/g, ' ').trim().includes(excerpt)
    const body = panel()
    let node = body
    if (!contains(node)) throw Error('The selected passage is unavailable in the source panel.')
    let child
    while ((child = Array.from(node.children).find(contains))) node = child
    if (readingOnly) {
      const block = node.closest('p,pre,li,blockquote,figure,tr') ?? node
      if (body.contains(block)) {
        for (let item = block; item !== body; item = item.parentElement) {
          item.setAttribute('data-film-reading-content', '')
          item.parentElement.setAttribute('data-film-reading-parent', '')
        }
      }
    }
    node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    shownExcerpt = excerpt
  }
  let actionExhibit, framedControl
  function frameControl(element, result) {
    const body = element.closest('#panel-body')
    if (!body || !body.contains(result)) return
    // Keep the source control, its label and the result it actually updates.
    body.setAttribute('data-film-control', '')
    for (const node of body.children) {
      const keep =
        node.contains(element) ||
        node.contains(result) ||
        (node.tagName === 'LABEL' &&
          (node.nextElementSibling === element || node.control === element))
      node.toggleAttribute('data-film-keep', keep)
    }
    body.scrollTop = 0
  }
  function controls(key) {
    const list = []
    const add = (id, label, run, element, result) => {
      if (!element) return
      const inPanel = (node) => node?.closest('#overlay,#panel,.overlay')
      list.push({
        id,
        label,
        run,
        frame: () => frameControl(element, result),
        surface: inPanel(element) || inPanel(result) ? 'panel' : 'scene'
      })
    }
    const read = (selector) => text(document.querySelector(selector)).slice(0, 500)
    const click = (selector) => document.querySelector(selector)?.click()
    function reveal(node) {
      if (node?.closest('#panel-body[data-film-control]')) return
      node?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    }
    function range(id, result, label, reverse = false) {
      const input = document.getElementById(id)
      if (!input) return
      const apply = (progress) => {
        const value = +input.min + (reverse ? 1 - progress : progress) * (+input.max - +input.min)
        input.value = String(value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
        reveal(document.querySelector(result))
        return read(result)
      }
      add(id, label, apply, input, document.querySelector(result))
    }
    function choices(id, label, first, last, result) {
      if (!document.querySelector(first) || !document.querySelector(last)) return
      add(
        id,
        label,
        (progress) => {
          click(progress < 0.5 ? first : last)
          reveal(document.querySelector(result))
          return read(result)
        },
        document.querySelector(first),
        document.querySelector(result)
      )
    }
    if (key === 'sources') {
      const select = document.querySelector('#tex-sel')
      if (select?.options.length > 1)
        add(
          'source-excerpt',
          'Compare the embedded paper source excerpts',
          (p) => {
            select.selectedIndex = p < 0.5 ? 0 : 1
            select.dispatchEvent(new Event('change', { bubbles: true }))
            reveal(select)
            return read('#tex-pre')
          },
          select,
          document.querySelector('#tex-pre')
        )
    }
    if (key === 'code')
      choices(
        'figure',
        'Select notebook figure four',
        '[data-fig]:first-child',
        '[data-fig]:nth-child(4)',
        '#fig-cap'
      )
    if (key === 'modular') range('mb-s', '#mb-read', 'Move the slit and read the tip coefficient')
    if (key === 'hp') {
      range('hp-m', '#hp-read', 'Lower the mass parameter and compare the two phases', true)
      if (document.querySelector('#hp-tc'))
        add(
          'transition',
          'Jump to the transition and compare the minima',
          (p) => {
            const m = document.querySelector('#hp-m')
            m.value = m.max
            m.dispatchEvent(new Event('input', { bubbles: true }))
            click('#hp-neg')
            if (p >= 0.5) click('#hp-tc')
            reveal(document.querySelector('#hp-read'))
            return read('#hp-read')
          },
          document.querySelector('#hp-tc'),
          document.querySelector('#hp-read')
        )
      if (document.querySelector('#hp-pos'))
        add(
          'quartic-sign',
          'Reverse the quartic sign at the transition',
          (p) => {
            click('#hp-tc')
            if (p >= 0.5) click('#hp-pos')
            reveal(document.querySelector('#hp-read'))
            return read('#hp-read')
          },
          document.querySelector('#hp-pos'),
          document.querySelector('#hp-read')
        )
    }
    if (key === 'ledger')
      choices(
        'filter',
        'Filter the ledger to claims that were not verified',
        '[data-f="all"]',
        '[data-f="no"]',
        '#lg-list'
      )
    if (key === 'timeline') range('tl-s', '#tl-cur', 'Scrub the recorded research timeline')
    if (key === 'compare' || key === 'data_terminal')
      add(
        key,
        key === 'compare'
          ? 'Compare the superposition and side-by-side structures'
          : 'Open the alternative ratio tests',
        (p) => demonstrate(key, p),
        document.querySelector(
          key === 'compare' ? '#pbody .seg button' : '.overlay.browser .tree-i'
        )
      )
    if (figureProjection && entries.get(key)?.item?.kind === 'figure' && entries.get(key).figKey)
      list.push({
        id: 'project-figure',
        label: 'Project the flat figure as an interactive 3D chart',
        surface: 'scene',
        effect: 'geometry',
        frame: () => {},
        run: (p) => projectFigure(key, p)
      })
    return list
  }
  // Sample the live 3D view and any native canvas in the open panel. Ordinary file names
  // or changing text can prove an action works without making it a strong visual shot.
  function scenePixels(key) {
    try {
      const station = { exhibit: key }
      const viewport = { width: 1, height: 1 }
      sampleWorld?.(0, 1)
      filmCamera.draw(
        { cameraMove: { from: station, to: station, progress: 1 }, viewport },
        projected
      )
      const sample = document.createElement('canvas')
      sample.width = 112
      sample.height = 64
      const ctx = sample.getContext('2d', { willReadFrequently: true })
      const visible = Array.from(
        document.querySelectorAll('#panel canvas,#overlay canvas,.overlay canvas')
      )
        .filter((c) => c.width && c.height && c.getClientRects().length)
        .slice(0, 4)
      const width = visible.length ? 70 : sample.width
      ctx.drawImage(renderer.domElement, 0, 0, width, sample.height)
      visible.forEach((canvas, i) =>
        ctx.drawImage(
          canvas,
          width,
          (i * sample.height) / visible.length,
          sample.width - width,
          sample.height / visible.length
        )
      )
      return ctx.getImageData(0, 0, sample.width, sample.height).data
    } catch {
      return undefined
    }
  }
  function changedFraction(a, b) {
    if (!a || !b || a.length !== b.length) return 0
    let changed = 0
    for (let i = 0; i < a.length; i += 4) {
      if (
        Math.max(
          Math.abs(a[i] - b[i]),
          Math.abs(a[i + 1] - b[i + 1]),
          Math.abs(a[i + 2] - b[i + 2])
        ) > 32
      )
        changed++
    }
    return changed / (a.length / 4)
  }
  function inspect() {
    filmCamera.calibrate()
    const exhibits = []
    for (const key of entries.keys()) {
      show(key)
      const body = panel()
      const description = (body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200)
      const observed = []
      for (const control of controls(key)) {
        try {
          const before = control.run(0)
          const initial = scenePixels(key)
          const after = control.run(1)
          const changed = changedFraction(initial, scenePixels(key))
          const restored = control.run(0)
          if (before && after && before !== after && restored === before) {
            const noise = changedFraction(initial, scenePixels(key))
            const visual = changed > Math.max(0.025, noise * 3 + 0.01)
            observed.push({
              id: control.id,
              label: control.label,
              surface: control.surface,
              ...(visual && { effect: 'view', visualChange: Math.round(changed * 1000) / 1000 }),
              ...(control.effect && { effect: control.effect }),
              before,
              after
            })
          }
        } catch {
          if (control.effect === 'geometry') clearProjection()
          /* Only reproducible controls can be offered to the film writer. */
        }
      }
      exhibits.push({
        exhibit: key,
        description,
        hasPanel: !!body?.getClientRects().length,
        actions: observed
      })
    }
    show(null)
    send({ kind: 'tour-study', exhibits })
  }
  window.addEventListener('message', async (event) => {
    const frame = event.data
    if (event.source !== parent || !['inspect-exhibits', 'native-tour-frame'].includes(frame?.kind))
      return
    try {
      const sized = waitForFilmCanvas(renderer.domElement, frame.seq, send)
      if (sized) await sized
      if (frame.kind === 'inspect-exhibits') return inspect()
      filmCamera.calibrate(() => {
        show(null)
        actions.clear()
        sampleWorld?.(0, 0)
      })
      framePanels(frame.viewport)
      if (room)
        document.documentElement.style.setProperty('--film-panel-opacity', frame.panelOpacity ?? 1)
      const selected = frame.exhibit
      const next = frame.showPanel ? selected : null
      const nextReadingOnly = !frame.demonstrate
      if (next !== opened || shownExcerpt !== frame.panelExcerpt || readingOnly !== nextReadingOnly)
        clearExcerpt()
      readingOnly = nextReadingOnly
      if (next !== opened || selected !== actionExhibit || !frame.demonstrate) actions.clear()
      actionExhibit = selected
      document.documentElement.toggleAttribute(
        'data-film-compare',
        !!(room && next && frame.action === 'compare' && !frame.panelExcerpt)
      )
      show(next)
      if (frame.demonstrate && frame.action && !actions.has(frame.action))
        for (const control of controls(selected)) actions.set(control.id, control)
      const current =
        opened && !frame.panelExcerpt && frame.demonstrate ? actions.get(frame.action) : null
      if (current !== framedControl) {
        const body = document.querySelector('#panel-body[data-film-control]')
        if (body) {
          body.removeAttribute('data-film-control')
          for (const node of body.querySelectorAll('[data-film-keep]'))
            node.removeAttribute('data-film-keep')
        }
        current?.frame()
        framedControl = current
      }
      if (frame.demonstrate && frame.action && !actions.has(frame.action))
        throw Error('The observed control is missing.')
      const observation =
        frame.demonstrate && selected
          ? frame.action
            ? actions.get(frame.action).run(frame.actionProgress)
            : demonstrate(selected, frame.actionProgress)
          : undefined
      // Direct seeks and a continuous departure must start from the same raised chart.
      const departing = frame.cameraMove.from
      if (!(frame.demonstrate && frame.action === 'project-figure')) {
        if (
          figureProjection &&
          departing.action === 'project-figure' &&
          departing.exhibit !== frame.cameraMove.to.exhibit &&
          frame.cameraMove.progress < 1
        )
          projectFigure(departing.exhibit, 1)
        else clearProjection()
      }
      if (opened) revealExcerpt(frame.panelExcerpt, readingOnly)
      const { from, to, progress } = frame.cameraMove
      const focus =
        Number(Boolean(from.exhibit)) * (1 - progress) + Number(Boolean(to.exhibit)) * progress
      sampleWorld?.(frame.time, focus)
      const framing = filmCamera.draw(frame, projected)
      if (framing) {
        const overlay = document.querySelector(
          '#panel:not(.closed),#overlay.open,.overlay:not(.hidden)'
        )
        framing.panelVisible = !!overlay?.getClientRects().length
      }
      send({ kind: 'tour-painted', seq: frame.seq, points: {}, observation, framing })
    } catch (error) {
      send({ kind: 'tour-error', text: String(error) })
    }
  })
  send({ kind: 'tour-ready', roomOverview: Boolean(room) })
}
