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

  function render(section, row) {
    article.replaceChildren()
    list.replaceChildren()
    for (const [name, node] of tabs) selected(node, name === section)
    const items = evidence.filter((item) => item.section === section)
    list.hidden = items.length < 2
    if (!items.length) {
      add(article, 'p', copy.empty)
      return
    }
    current = row ?? items[0]
    for (const item of items)
      selected(
        button(list, item.title, () => render(section, item)),
        item === current
      )
    add(article, 'h2', current.title)
    add(article, 'small', current.source)
    if (current.media) {
      if (current.media.startsWith('data:video/')) {
        const video = add(article, 'video')
        video.controls = true
        video.src = current.media
      } else {
        const image = add(article, 'img')
        image.alt = current.title
        image.src = current.media
        const zoom = button(article, '', () => image.classList.toggle('zoom'))
        zoom.setAttribute('aria-label', current.title)
        zoom.append(image)
      }
    }
    if (current.text) add(article, section === 'notebook' ? 'pre' : 'p', current.text)
    if (current.table) {
      const table = add(article, 'table')
      for (const [i, cells] of current.table.entries()) {
        const tr = add(table, 'tr')
        for (const cell of cells) add(tr, i === 0 ? 'th' : 'td', cell ?? '—')
      }
    }
    article.scrollTo(0, 0)
  }

  for (const section of ['paper', 'courses', 'figure', 'reference', 'notebook']) {
    tabs.set(
      section,
      button(nav, copy[section], () => render(section))
    )
  }
  function show(row) {
    render(row.section, row)
    if (!dialog.open) {
      dialog.showModal()
      window.dispatchEvent(
        new CustomEvent('science-reader-change', { detail: { open: true, id: row.id } })
      )
    }
    tabs.get(row.section).scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  window.addEventListener('science-inspect', (event) => {
    const row = evidence.find((item) => item.id === event.detail)
    if (row) show(row)
  })
  dialog.addEventListener('close', () => {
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
