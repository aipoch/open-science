const rasterMimeTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif'
])
export const isPackageIntroductionRasterMime = (mime: string): boolean => rasterMimeTypes.has(mime)

export function openPackageIntroductionAnchor(link: HTMLElement, destination: string): void {
  let id: string
  try {
    id = decodeURIComponent(destination.slice(1))
  } catch {
    return
  }
  const introduction = link.closest('[data-package-introduction]')
  const target = Array.from(
    introduction?.querySelectorAll<HTMLElement>('[id],h1,h2,h3,h4,h5,h6') ?? []
  ).find((element) => {
    if (element.id) return element.id === id || element.id === 'user-content-' + id
    return (
      element.textContent
        ?.trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, '')
        .replace(/\s+/g, '-') === id
    )
  })
  target?.scrollIntoView?.({ block: 'nearest' })
  if (target) {
    target.tabIndex = -1
    target.focus({ preventScroll: true })
  }
}
