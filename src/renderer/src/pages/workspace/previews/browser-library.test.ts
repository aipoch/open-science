// @vitest-environment jsdom
import { renderHook, cleanup, act, waitFor } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { useBrowserVisits } from '@/components/browser/use-browser-visits'
import { checkApplicationLinks } from '@/lib/browser/browser-links'
import {
  clearBrowserCache,
  maintenanceEvent,
  notifyMaintenance,
  subscribeMaintenance
} from '@/lib/browser/browser-maintenance'
import { vi, beforeEach, expect, it } from 'vitest'
import { createBrowserTab } from '../../../../../shared/browser-navigation'
import { browserLocation, onlinePlace, filePlace, openPlace } from '@/lib/browser/browser-places'
import { readBrowserSession, saveBrowserSession } from '@/lib/browser/browser-session'
import {
  browserSuggestions,
  recordVisit,
  recordApplicationPage,
  useBrowserLibrary,
  startBrowserLibrary,
  readBrowserLibrary,
  updateBrowserLibrary,
  rememberClosed,
  removeBrowserPlace
} from '@/lib/browser/browser-library'

const url = 'https://research.example/paper'
it('validates the encoded address before sending a navigation command', () => {
  expect(browserLocation(url + '界'.repeat(1000))).toBeUndefined()
  expect(browserLocation(url + 'a'.repeat(8192 - url.length))).toBeDefined()
})

const tab = (
  method: 'GET' | 'POST' | 'unknown',
  href = url
): import('@/stores/preview-workbench-contract').PreviewSourceItem & {
  browser: ReturnType<typeof createBrowserTab>
} => {
  const browser = createBrowserTab({ kind: 'web', url, method: 'GET' })
  browser.current = { document: { kind: 'web', url: href, method }, title: 'Study' }
  return {
    type: 'source' as const,
    sessionId: 's',
    id: 'tab',
    projectId: 'p',
    title: 'Study',
    url,
    browser
  }
}
beforeEach(() => {
  localStorage.clear()
  window.dispatchEvent(new StorageEvent('storage', { key: null }))
  const stop = startBrowserLibrary()
  return () => {
    stop()
    cleanup()
    vi.unstubAllGlobals()
  }
})
it('preserves an older active tab within the restart limit', () => {
  const items = Array.from({ length: 31 }, (_, i) => ({
    ...tab('GET', url + '/' + i),
    id: 'tab-' + i
  }))
  saveBrowserSession('p', items, items[0].id)
  const restored = readBrowserSession('p')
  expect(restored.items).toHaveLength(30)
  expect(restored.activeItemId).toBe(items[0].id)
  expect(restored.items.at(-1)?.id).toBe(items[30].id)
})
it('stores only committed and verified GET pages, in this project and device', () => {
  for (const item of [
    tab('POST'),
    tab('GET', url + '?access_token=private'),
    { ...tab('GET'), browser: undefined }
  ]) {
    saveBrowserSession('p', [item], item.id)
    rememberClosed(item)
    expect(readBrowserSession('p').items).toEqual([])
    expect(readBrowserLibrary().closed).toEqual([])
  }
  saveBrowserSession('p', [tab('GET')], 'tab')
  expect(readBrowserSession('p').items).toMatchObject([{ id: 'tab', url, restored: true }])
  expect(readBrowserSession('other').items).toEqual([])
})
it('keeps a reopenable file version without a lease, independent from visit history', () => {
  const item = {
    type: 'file' as const,
    format: 'html' as const,
    id: 'lesson',
    source: 'upload' as const,
    path: 'course.html',
    name: 'course.html',
    title: 'Lesson',
    projectId: 'p',
    sessionId: 's',
    managedFileId: 'a',
    selectedVersionId: 'old'
  }
  const file = filePlace(item, 'a'.repeat(64))!
  expect(file).toBeDefined()
  updateBrowserLibrary((s) => ({ ...s, bookmarks: [file], history: [file] }))
  rememberClosed(item)
  updateBrowserLibrary((s) => ({ ...s, history: [] }))
  const library = readBrowserLibrary()
  expect(library.bookmarks).toHaveLength(1)
  expect(openPlace(library.closed[0], 'p')).toMatchObject({
    selectedVersionId: 'old',
    managedFileId: 'a'
  })
  expect(openPlace(library.closed[0], 'other')).toBeUndefined()
  expect(JSON.stringify(library)).not.toContain('open-science-preview:')
})
it('keeps addresses out of session identifiers and drops snapshots when restoration is disabled', () => {
  const first = { ...tab('GET'), id: 'source:https://host.invalid/login?token=private' }
  saveBrowserSession('p', [first], first.id)
  const restored = readBrowserSession('p')
  expect(JSON.stringify(restored)).not.toContain('private')
  expect(restored.items).toHaveLength(1)
  expect(restored.activeItemId).toBe(restored.items[0].id)
  updateBrowserLibrary((s) => ({ ...s, restore: false }))
  updateBrowserLibrary((s) => ({ ...s, restore: true }))
  expect(readBrowserSession('p').items).toHaveLength(0)
})
it('only scans snapshots when disabling restore and retries a failed cleanup', () => {
  saveBrowserSession('p', [tab('GET')])
  const remove = vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => {
    throw Error()
  })
  const scan = vi.spyOn(localStorage, 'key')
  try {
    const disable = (): boolean => updateBrowserLibrary((s) => ({ ...s, restore: false }))
    expect(disable()).toBe(false)
    expect(disable()).toBe(true)
    scan.mockClear()
    recordVisit(onlinePlace(url, 'Study', 'p', 'GET'))
    expect(scan).not.toHaveBeenCalled()
    updateBrowserLibrary((s) => ({ ...s, restore: true }))
    expect(readBrowserSession('p').items).toHaveLength(0)
  } finally {
    remove.mockRestore()
    scan.mockRestore()
  }
})

it('does not keep the path of a visit in the site-data registry or mix projects in suggestions', () => {
  const place = onlinePlace(url, 'Study', 'p', 'GET')!
  recordVisit(place)
  const other = onlinePlace(url + '/other', 'Other study', 'other', 'GET')!
  recordVisit(other)
  const { history } = readBrowserLibrary()
  expect(browserSuggestions([other], history, 'p', 'study')).toEqual([
    expect.objectContaining({ key: place.key })
  ])
  updateBrowserLibrary((s) => ({ ...s, history: [] }))
  expect(readBrowserLibrary().sites[0].url).toBe('https://research.example/')
  expect(JSON.stringify(readBrowserLibrary())).not.toContain('/paper')
})

it('syncs the download mode once across tabs and ignores unrelated storage writes', () => {
  const calls: string[] = []
  const previous = window.api
  window.api = {
    sourcePreview: {
      data: async ({ mode }: { mode: string }) => {
        calls.push(mode)
        return { tabs: [] }
      }
    }
  } as unknown as Window['api']
  const stop = startBrowserLibrary()
  try {
    window.dispatchEvent(new StorageEvent('storage', { key: 'other' }))
    updateBrowserLibrary((s) => ({ ...s, history: [] }))
    updateBrowserLibrary((s) => ({ ...s, download: 'save' }))
    expect(calls).toEqual(['ask', 'save'])
  } finally {
    stop()
    window.api = previous
  }
})

it('keeps a login-only site manageable without persisting the callback or title', () => {
  recordVisit(undefined, 'https://paper.test/login?token=secret')
  const library = readBrowserLibrary()
  expect(library.sites.map((s) => s.url)).toEqual(['https://paper.test/'])
  expect(library.history).toEqual([])
  expect(JSON.stringify(library)).not.toContain('secret')
  const write = vi.spyOn(localStorage, 'setItem')
  try {
    recordVisit(undefined, 'https://paper.test/login?token=another')
    expect(write).not.toHaveBeenCalled()
  } finally {
    write.mockRestore()
  }
})

it('keeps matching attachment paths in separate imported sessions across visits and reopen', () => {
  const attachment = (sessionId: string) =>
    ({
      type: 'file',
      format: 'html',
      source: 'packageAttachment',
      id: 'p:' + sessionId,
      projectId: 'p',
      sessionId,
      path: 'att_intro:' + 'b'.repeat(64),
      name: 'intro.html',
      title: 'Study'
    }) as const
  const first = filePlace(attachment('a'), 'a'.repeat(64))!
  recordVisit(first)
  updateBrowserLibrary((s) => ({ ...s, bookmarks: [first] }))
  rememberClosed(attachment('a'))
  recordVisit(filePlace(attachment('b'), 'b'.repeat(64)))
  rememberClosed(attachment('b'))
  const { applications, bookmarks, closed, history } = readBrowserLibrary()
  expect(bookmarks[0].file?.sessionId).toBe('a')
  for (const rows of [applications, closed, history])
    expect(rows.map((p) => openPlace(p, 'p')?.sessionId)).toEqual(['b', 'a'])
})

it('delivers one maintenance update per window and detaches subscribers', async () => {
  const events: string[] = []
  const other = new BroadcastChannel(maintenanceEvent)
  const received: string[] = []
  other.onmessage = ({ data }) => {
    received.push(data)
    other.postMessage('ack')
  }
  try {
    const acknowledged = Promise.withResolvers<void>()
    const stop = subscribeMaintenance((id) => {
      events.push(id)
      if (id === 'ack') acknowledged.resolve()
    })
    notifyMaintenance('app')
    await acknowledged.promise
    stop()
    notifyMaintenance('other')
    expect(events).toEqual(['app', 'ack'])
    expect(received).toEqual(['app'])
  } finally {
    other.close()
  }
})

it('removes only the selected key after another window updates bookmarks', () => {
  const first = onlinePlace(url, 'First', 'p', 'GET')!
  const second = onlinePlace(url + '/new', 'Second', 'p', 'GET')!
  updateBrowserLibrary((lib) => ({ ...lib, bookmarks: [first] }))
  const visible = readBrowserLibrary()
  localStorage.setItem(
    'open-science-browser-library-v1',
    JSON.stringify({ ...visible, bookmarks: [second, first] })
  )
  expect(removeBrowserPlace('bookmarks', visible.bookmarks[0].key)).toBe(true)
  expect(readBrowserLibrary().bookmarks).toEqual([second])
})

it('only selects confirmed missing apps and releases successful verification leases', async () => {
  const acquire = vi
    .fn()
    .mockRejectedValueOnce(Error('timeout'))
    .mockRejectedValueOnce(Error('ENOENT: missing file'))
    .mockResolvedValueOnce({ id: 'lease', application: { id: 'valid' } })
  const release = vi.fn()
  vi.stubGlobal('api', { previewResources: { acquire, release } })
  try {
    const groups = ['temporary', 'gone', 'valid'].map((id) => ({
      id,
      pages: [
        filePlace({
          type: 'file',
          id,
          path: '/course.html',
          title: 'Course',
          name: 'course.html',
          source: 'local',
          sessionId: 's',
          projectId: 'p',
          format: 'html'
        })!
      ]
    }))
    expect(await checkApplicationLinks(groups)).toEqual({ missing: ['gone'], incomplete: true })
    expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'lease' })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('batches cache maintenance without exceeding the IPC limit or skipping the online partition', async () => {
  const { dataRequest } = await import('../../../../../shared/browser-data')
  const data = vi.fn(async (request: unknown) => {
    dataRequest.parse(request)
    return { tabs: [] }
  })
  vi.stubGlobal('api', { sourcePreview: { data } })
  try {
    const ids = Array.from({ length: 2049 }, (_, i) => i.toString(16).padStart(64, '0'))
    await clearBrowserCache(ids)
    await clearBrowserCache([])
    expect(data.mock.calls.map(([input]) => (input as { apps: string[] }).apps)).toEqual([
      ids.slice(0, 2048),
      ids.slice(2048),
      []
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('sends all application ids to the hosted cache cleaner in bounded batches', async () => {
  const batches: string[][] = []
  const ids = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(64, '0'))
  class Socket {
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    constructor() {
      queueMicrotask(() => this.onopen?.())
    }
    send(value: string): void {
      batches.push(JSON.parse(value).apps)
      this.onmessage?.({ data: JSON.stringify({ tabs: [] }) })
    }
    close = vi.fn()
  }
  vi.stubGlobal('WebSocket', Socket)
  document.documentElement.dataset.browserClient = 'web'
  try {
    await clearBrowserCache(ids)
    expect(batches.flat()).toEqual(ids)
    expect(batches.length).toBeGreaterThan(1)
  } finally {
    delete document.documentElement.dataset.browserClient
  }
})

it('retries a failed visit on the same page after storage becomes writable', async () => {
  const item = tab('GET')
  const current = {
    url,
    attempt: 0,
    history: {
      type: 'history' as const,
      guestId: 1,
      index: 0,
      entries: [{ url, title: 'Study', method: 'GET' as const }]
    }
  }
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  try {
    const hook = renderHook(() =>
      useBrowserVisits({
        active: 'web',
        activeTab: true,
        current,
        item,
        online: url,
        origin: '',
        file: false
      })
    )
    expect(readBrowserLibrary().history).toHaveLength(0)
    write.mockRestore()
    await waitFor(() => expect(hook.result.current.failed).toBe(true))
    await act(async () => hook.result.current.retry())
    expect(hook.result.current.failed).toBe(false)
    expect(readBrowserLibrary().history).toHaveLength(1)
  } finally {
    write.mockRestore()
    cleanup()
  }
})

it('records internal application chapters separately from the root file visit', async () => {
  const applicationId = 'a'.repeat(64)
  const origin = 'open-science-preview://app-' + applicationId
  const item = {
    type: 'file' as const,
    format: 'html' as const,
    id: 'course',
    source: 'local' as const,
    path: 'course.html',
    name: 'course.html',
    title: 'Course',
    projectId: 'p',
    sessionId: 's'
  }
  const current = {
    url: origin + '/chapter.html',
    attempt: 0,
    history: {
      type: 'history' as const,
      guestId: 1,
      index: 0,
      entries: [{ url: origin + '/chapter.html', title: 'Chapter', method: 'GET' as const }]
    }
  }

  const hook = renderHook(() =>
    useBrowserVisits({
      active: 'file',
      activeTab: true,
      current,
      applicationId,
      origin,
      file: false,
      item
    })
  )
  try {
    await waitFor(() =>
      expect(readBrowserLibrary().applications[0]).toMatchObject({
        applicationId,
        pagePath: 'chapter.html',
        title: 'Chapter',
        projectId: 'p'
      })
    )
    expect(readBrowserLibrary().history).toEqual([])
  } finally {
    hook.unmount()
  }
})

it('observes a preference written between render and subscription', () => {
  const hook = renderHook(() => {
    useLayoutEffect(() => {
      updateBrowserLibrary((s) => ({ ...s, zoom: 125 }))
    }, [])
    return useBrowserLibrary((s) => s.zoom)
  })
  try {
    expect(hook.result.current).toBe(125)
  } finally {
    hook.unmount()
  }
})

it('updates chapter metadata without duplicating the management index', () => {
  for (const title of ['First', 'Revised', 'Revised'])
    recordApplicationPage('app', 'chapter', title, 'p')
  recordApplicationPage('other', 'chapter', 'Other', 'q')
  expect(readBrowserLibrary().applications.map((p) => p.title)).toEqual(['Other', 'Revised'])
})
