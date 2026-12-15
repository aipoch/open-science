// An embedded preview can receive its first frame before the workbench gives it a size.
function waitForFilmCanvas(canvas, seq, send = (packet) => parent.postMessage(packet, '*')) {
  if (canvas.clientWidth && canvas.clientHeight) return
  const notify = (kind) => {
    if (seq !== undefined) send({ kind, seq })
  }
  notify('tour-waiting-for-size')
  return new Promise((resolve) => {
    const observer = new ResizeObserver(() => {
      if (!canvas.clientWidth || !canvas.clientHeight) return
      observer.disconnect()
      notify('tour-size-restored')
      resolve()
    })
    observer.observe(canvas)
  })
}
