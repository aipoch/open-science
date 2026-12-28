/* eslint-disable @typescript-eslint/explicit-function-return-type */
// This module runs inside the standalone artifact. Never execute imported markup or notebook code.
;(() => {
  const { evidence, labels } = JSON.parse(document.getElementById('science-evidence').textContent)
  const copy = {
    open: 'Research',
    close: 'Close',
    paper: 'Paper',
    courses: 'Courses',
    figure: 'Figures',
    reference: 'References',
    notebook: 'Notebook',
    empty: 'No material in this section.',
    search: 'Search',
    filter: 'Filter rows',
    previous: 'Previous',
    next: 'Next',
    back: 'Back',
    unresolved: 'Sample missing or ambiguous.',
    ...labels
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = host.attachShadow({ mode: 'open' })
  root.append(document.getElementById('science-reader-style').content.cloneNode(true))
  function add(parent, tag, text) {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    parent.append(node)
    return node
  }
  function button(parent, title, action) {
    const node = add(parent, 'button', title)
    node.type = 'button'
    node.onclick = action
    return node
  }
  let current = evidence[0]
  const open = button(root, copy.open, () => show(current))
  open.id = 'launch'
  const dialog = add(root, 'dialog')
  dialog.setAttribute('aria-label', copy.open)
  const header = add(dialog, 'header')
  add(header, 'strong', copy.open)
  button(header, copy.close, () => dialog.close())
  const nav = add(dialog, 'nav')
  const tabs = new Map()
  const main = add(dialog, 'main')
  const list = add(main, 'aside')
  const article = add(main, 'article')
  article.tabIndex = 0
  const selected = (node, active) => node.setAttribute('aria-pressed', String(active))

  const pages = new Map()
  const sections = new Map()
  const positions = new Map()
  const search = add(list, 'input')
  search.type = 'search'
  search.placeholder = copy.search
  search.setAttribute('aria-label', copy.search)
  const matches = add(list, 'div')
  const history = []
  let video
  let mediaURL
  // Treat serialized reader content as data even if the HTML has been edited after assembly.
  function openMedia(value) {
    const match =
      /^data:(image\/(?:png|jpeg|webp)|video\/(?:mp4|webm));base64,([A-Za-z0-9+/]+={0,2})$/.exec(
        value
      )
    if (!match || match[2].length % 4) return
    const [, type, encoded] = match
    const bytes = Uint8Array.fromBase64
      ? Uint8Array.fromBase64(encoded)
      : Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
    mediaURL = URL.createObjectURL(new Blob([bytes], { type }))
    return type
  }
  function remember() {
    if (video) {
      positions.set(video.dataset.key, video.currentTime)
      video.pause()
      video = undefined
    }
    if (mediaURL) {
      URL.revokeObjectURL(mediaURL)
      mediaURL = undefined
    }
  }

  function grid([headers, ...rows], sample) {
    const bar = add(article, 'div')
    bar.className = 'tools'
    const filter = add(bar, 'input')
    filter.type = 'search'
    filter.placeholder = copy.filter
    filter.setAttribute('aria-label', copy.filter)
    let offset = 0
    let column = -1
    let sign = 1
    const limit = 50
    const prev = button(bar, '‹', () => {
      offset -= limit
      draw()
    })
    prev.setAttribute('aria-label', copy.previous)
    const range = add(bar, 'span')
    const next = button(bar, '›', () => {
      offset += limit
      draw()
    })
    next.setAttribute('aria-label', copy.next)
    const scroller = add(article, 'div')
    scroller.className = 'grid'
    const table = add(scroller, 'table')
    const head = add(add(table, 'thead'), 'tr')
    const body = add(table, 'tbody')
    const columns = headers.map((name, i) => {
      const th = add(head, 'th')
      button(th, name, () => {
        sign = column === i ? -sign : 1
        column = i
        offset = 0
        draw()
      })
      return th
    })
    function draw() {
      const term = filter.value.toLowerCase()
      const filtered = rows.filter((row) =>
        row.some((cell) =>
          String(cell ?? '')
            .toLowerCase()
            .includes(term)
        )
      )
      columns.forEach((th, i) =>
        th.setAttribute(
          'aria-sort',
          column === i ? (sign === 1 ? 'ascending' : 'descending') : 'none'
        )
      )
      if (column >= 0)
        filtered.sort((a, b) => {
          const x = a[column],
            y = b[column]
          if (x == null || y == null) return Number(x == null) - Number(y == null)
          return (
            sign *
            (String(x).trim() && String(y).trim() && Number.isFinite(+x) && Number.isFinite(+y)
              ? x - y
              : String(x).localeCompare(String(y)))
          )
        })
      if (sample !== undefined) {
        const index = filtered.findIndex((row) => row[0] === sample)
        if (index >= 0) offset = Math.floor(index / limit) * limit
        sample = undefined
      }
      body.replaceChildren()
      for (const row of filtered.slice(offset, offset + limit)) {
        const tr = add(body, 'tr')
        if (row === selection) tr.className = 'selected'
        for (const cell of row) add(tr, 'td', cell ?? '—')
      }
      prev.disabled = offset === 0
      next.disabled = offset + limit >= filtered.length
      range.textContent = filtered.length
        ? offset + 1 + '–' + Math.min(offset + limit, filtered.length) + ' / ' + filtered.length
        : '0'
    }
    const found = sample === undefined ? [] : rows.filter((row) => row[0] === sample)
    const selection = found.length === 1 ? found[0] : undefined
    if (sample !== undefined && !selection) {
      add(article, 'p', copy.unresolved)
      sample = undefined
    }
    filter.oninput = () => {
      offset = 0
      draw()
    }
    draw()
    body.querySelector('.selected')?.scrollIntoView({ block: 'nearest' })
  }

  function render(section, row, pageIndex, sample) {
    remember()
    article.replaceChildren()
    article.scrollTo(0, 0)
    matches.replaceChildren()
    for (const [name, node] of tabs) selected(node, name === section)
    tabs.get(section).scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const items = evidence.filter((item) => item.section === section)
    list.hidden = items.length < 2 && section !== 'reference'
    if (!items.length) {
      list.hidden = true
      add(article, 'p', copy.empty)
      return
    }
    if (current.section !== section) search.value = ''
    current = row ?? sections.get(section) ?? items[0]
    sections.set(section, current)
    function find() {
      matches.replaceChildren()
      const term = search.value.toLowerCase()
      for (const item of items) {
        if (
          ![
            item.title,
            item.source,
            item.text,
            ...(item.pages ?? []).flatMap((p) => [p.title, p.text])
          ]
            .join(' ')
            .toLowerCase()
            .includes(term)
        )
          continue
        selected(
          button(matches, item.title, () => render(section, item)),
          item === current
        )
      }
      if (!matches.childElementCount) add(matches, 'p', copy.empty)
    }
    search.oninput = find
    find()
    if (history.length)
      button(article, copy.back, () => {
        const prior = history.pop()
        render(prior.section, prior)
      })
    add(article, 'h2', current.title)
    add(article, 'small', current.source)
    const index = pageIndex ?? pages.get(current.id) ?? 0
    const page = current.pages?.[index] ?? current
    if (current.pages) {
      pages.set(current.id, index)
      const select = add(article, 'select')
      select.setAttribute('aria-label', current.title)
      current.pages.forEach((p) => add(select, 'option', p.title))
      select.selectedIndex = index
      select.onchange = () => render(section, current, select.selectedIndex)
    }
    const mediaType = page.media && openMedia(page.media)
    if (mediaType?.startsWith('video/')) {
      video = add(article, 'video')
      video.controls = true
      video.src = mediaURL
      video.dataset.key = JSON.stringify([current.id, index])
      video.currentTime = positions.get(video.dataset.key) ?? 0
      for (const cue of page.cues ?? [])
        button(article, cue.title, () => {
          video.currentTime = cue.seconds
        })
    } else if (mediaType) {
      const zoom = button(article, '')
      zoom.className = 'picture'
      const image = add(zoom, 'img')
      image.alt = page.title
      image.src = mediaURL
      zoom.onclick = () => image.classList.toggle('zoom')
    }
    if (page.text) add(article, 'p', page.text)
    if (page.code) add(article, 'pre', page.code)
    if (page.table) grid(page.table, sample)
    for (const id of current.links ?? []) {
      const target = evidence.find((item) => item.id === id)
      button(article, target.title, () => {
        history.push(current)
        render(target.section, target)
      })
    }
  }
  for (const section of ['paper', 'courses', 'figure', 'reference', 'notebook']) {
    tabs.set(
      section,
      button(nav, copy[section], () => render(section))
    )
  }
  function show(row, page, sample) {
    history.length = 0
    search.value = ''
    render(row.section, row, page, sample)
    if (!dialog.open) {
      dialog.showModal()
      window.dispatchEvent(
        new CustomEvent('science-reader-change', { detail: { open: true, id: row.id } })
      )
    }
    tabs.get(row.section).scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  window.addEventListener('science-inspect', (event) => {
    const { id, page, sample } =
      typeof event.detail === 'string' ? { id: event.detail } : (event.detail ?? {})
    const row = evidence.find((item) => item.id === id)
    if (row && (page === undefined || (Number.isInteger(page) && row.pages?.[page])))
      show(row, page, sample)
  })
  dialog.addEventListener('close', () => {
    remember()
    article.replaceChildren()
    window.dispatchEvent(
      new CustomEvent('science-reader-change', { detail: { open: false, id: current.id } })
    )
  })
  for (const type of [
    'keydown',
    'keyup',
    'wheel',
    'pointerdown',
    'pointermove',
    'pointerup',
    'click'
  ]) {
    root.addEventListener(type, (event) => event.stopPropagation())
  }
})()
