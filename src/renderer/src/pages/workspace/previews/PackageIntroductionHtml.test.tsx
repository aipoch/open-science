// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import { PackageIntroductionHtml } from './PackageIntroductionHtml'
import type { ResolvePackageIntroductionImage } from './PackageIntroductionImage'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function render(
  content: string,
  resolveImage: ResolvePackageIntroductionImage,
  onOpenLink = vi.fn<(destination: string) => boolean>(() => true)
): Promise<ReturnType<typeof within>> {
  await act(async () =>
    root.render(<PackageIntroductionHtml {...{ content, onOpenLink, resolveImage }} />)
  )
  const shadow = container.firstElementChild!.shadowRoot!
  return within(shadow.querySelector<HTMLElement>('[data-package-introduction]')!)
}

it('opens a verified bare image by mouse or keyboard and preserves the authored link', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:plot')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const file = new File(['plot'], 'plot.png', { type: 'image/png' })
  const open = vi.fn<(destination: string) => boolean>(() => true)
  const html = await render(
    '<img src="./plot.png" alt="Bare plot">' +
      '<a href="./data.csv"><strong><img src="./plot.png" alt="Data plot"></strong></a>' +
      '<a href="https://example.test"><img src="./plot.png" alt="External plot"></a>' +
      '<a href="javascript:void(0)"><img src="./plot.png" alt="Blocked plot"></a>' +
      '<img src="./missing.png" alt="Missing plot">',
    (source) => (source === './plot.png' ? { file, mimeType: file.type } : undefined),
    open
  )

  const bare = html.getByRole('link', { name: 'Bare plot' })
  bare.focus()
  expect(bare.getRootNode()).toHaveProperty('activeElement', bare)
  await act(async () => fireEvent.keyDown(bare, { key: 'Enter' }))
  await act(async () => fireEvent.click(html.getByRole('img', { name: 'Bare plot' })))
  await act(async () => fireEvent.click(html.getByRole('img', { name: 'Data plot' })))
  await act(async () => fireEvent.click(html.getByRole('img', { name: 'External plot' })))
  await act(async () => fireEvent.click(html.getByRole('img', { name: 'Blocked plot' })))
  expect(open.mock.calls).toEqual([['./plot.png'], ['./plot.png'], ['./data.csv']])
  expect(html.getAllByRole('link')).toHaveLength(2)
  expect(html.getByText('Missing plot')).toBeTruthy()

  await act(async () => fireEvent.error(html.getByRole('img', { name: 'Bare plot' })))
  expect(html.queryByRole('link', { name: 'Bare plot' })).toBeNull()
  expect(html.getByText('Bare plot')).toBeTruthy()
})

it('acquires, reads, and revokes one URL for equivalent indexed image destinations', async () => {
  const acquire = vi.fn().mockResolvedValue({
    id: 'plot-preview',
    url: 'open-science-preview://fixture/plot',
    mimeType: 'image/png',
    size: 4,
    expiresAt: Date.now() + 1000
  })
  const release = vi.fn().mockResolvedValue(undefined)
  const readRange = vi
    .fn()
    .mockResolvedValue({ begin: 0, end: 4, total: 4, data: new Uint8Array(4) })
  vi.stubGlobal('api', { previewResources: { acquire, release, readRange } })
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:plot')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const resolve = vi.fn<ResolvePackageIntroductionImage>(() => ({
    source: 'packageAttachment',
    path: 'att_plot:digest',
    mimeType: 'image/png',
    size: 4
  }))
  const html = await render(
    '<img src="plot.png" alt="Plot 1"><img src="./attachment/plot.png" alt="Plot 2">',
    resolve
  )
  expect(html.getAllByRole('img').map((image: HTMLElement) => image.getAttribute('src'))).toEqual([
    'blob:plot',
    'blob:plot'
  ])
  expect(acquire).toHaveBeenCalledTimes(1)
  expect(resolve.mock.calls).toEqual([['plot.png'], ['./attachment/plot.png']])
  expect(readRange).toHaveBeenCalledExactlyOnceWith({
    resourceId: 'plot-preview',
    begin: 0,
    end: 4
  })
  expect(createUrl).toHaveBeenCalledTimes(1)
  await act(async () => root.render(null))
  expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:plot')
  expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'plot-preview' })
})

it('leaves a managed image inert when the preview lease exceeds its byte reservation', async () => {
  const acquire = vi.fn().mockResolvedValue({
    id: 'oversized-preview',
    url: 'open-science-preview://fixture/oversized',
    mimeType: 'image/png',
    size: 5,
    expiresAt: Date.now() + 1000
  })
  const release = vi.fn().mockResolvedValue(undefined)
  const readRange = vi.fn()
  vi.stubGlobal('api', { previewResources: { acquire, release, readRange } })
  const html = await render('<img src="plot.png" alt="Changed plot">', () => ({
    source: 'packageAttachment',
    path: 'att_plot:digest',
    mimeType: 'image/png',
    size: 4
  }))
  expect(html.getByText('Changed plot')).toBeTruthy()
  expect(html.queryByRole('link', { name: 'Changed plot' })).toBeNull()
  expect(readRange).not.toHaveBeenCalled()
})

it('counts draft File objects once while allowing resolved aliases after the 32-entity limit', async () => {
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:plot')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const files = Array.from(
    { length: 33 },
    () => new File(['plot'], 'plot.png', { type: 'image/png' })
  )
  const sources = ['missing', ...files.map((_, index) => `plot-${index}`), 'plot-0']
  const html = await render(
    sources.map((source, index) => `<img src="${source}" alt="Image ${index}">`).join(''),
    (source) => {
      const file = files[Number(source.replace('plot-', ''))]
      return file ? { file, mimeType: file.type } : undefined
    }
  )
  expect(html.getByRole('img', { name: 'Image 32' })).toBeTruthy()
  expect(html.queryByRole('img', { name: 'Image 33' })).toBeNull()
  expect(html.getByRole('img', { name: 'Image 34' })).toBeTruthy()
  expect(createUrl).toHaveBeenCalledTimes(32)
})

it('keeps the per-image and total byte limits for draft previews', async () => {
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:plot')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const eightMiB = new Uint8Array(8 * 1024 * 1024)
  const files = [
    new File([eightMiB, 'extra'], 'too-big.png', { type: 'image/png' }),
    ...Array.from(
      { length: 8 },
      (_, index) => new File([eightMiB], `large-${index}.png`, { type: 'image/png' })
    ),
    new File(['one more byte'], 'over-budget.png', { type: 'image/png' })
  ]
  const html = await render(
    [...files, files[1]].map(({ name }) => `<img src="${name}" alt="${name}">`).join(''),
    (source) => {
      const file = files.find(({ name }) => name === source)
      return file ? { file, mimeType: file.type } : undefined
    }
  )
  expect(html.queryByRole('img', { name: 'too-big.png' })).toBeNull()
  expect(html.queryByRole('img', { name: 'over-budget.png' })).toBeNull()
  expect(html.getAllByRole('img', { name: 'large-0.png' })).toHaveLength(2)
  expect(html.getAllByRole('img')).toHaveLength(9)
  expect(createUrl).toHaveBeenCalledTimes(8)
})
