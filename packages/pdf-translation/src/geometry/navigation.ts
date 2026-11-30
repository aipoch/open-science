export type NavigationRect = Readonly<{ x: number; y: number; width: number; height: number }>

/** A visible navigation intersection does not prove complete glyph or cell geometry. */
export function clippedNavigationRect(rect: NavigationRect): NavigationRect | undefined {
  if (
    !Object.values(rect).every(Number.isFinite) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    !(rect.x < 0 || rect.y < 0 || rect.x + rect.width > 1 || rect.y + rect.height > 1)
  )
    return
  const x = Math.max(0, rect.x),
    y = Math.max(0, rect.y),
    width = Math.min(1, rect.x + rect.width) - x,
    height = Math.min(1, rect.y + rect.height) - y
  return width > 0 && height > 0 ? { x, y, width, height } : undefined
}
