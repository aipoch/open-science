// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveBrowserExport } from '@/lib/save-browser-export'
import type { ProjectFileItem } from '../../../../shared/project-files'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../shared/web-event-connection'
import type { BrowserDownloadDirectory } from '../../../web/download-destination'
import {
  downloadArtifactsIndividually,
  fileToBase64,
  isLocalWebArtifactDownload
} from './browser-artifact-download'

const file = (id: string): ProjectFileItem => ({
  id,
  source: 'artifact',
  sourceFileId: `file-${id}`,
  sourceVersionId: `version-${id}`,
  projectId: 'project',
  sessionId: 'session',
  name: `${id}.csv`,
  path: `${id}.csv`,
  size: 1,
  sortAtMs: 0
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
  document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
})

describe('browser artifact downloads', () => {
  it('uses the browser path only for local Web', () => {
    document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
    expect(isLocalWebArtifactDownload()).toBe(true)
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    expect(isLocalWebArtifactDownload()).toBe(false)
  })

  it('downloads each selected exact version and retains failed selections', async () => {
    const saveManagedFile = vi
      .fn()
      .mockResolvedValueOnce({ saved: true })
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ saved: true })
    vi.stubGlobal('window', { api: { saveManagedFile } })

    await expect(
      downloadArtifactsIndividually([file('one'), file('two'), file('three')])
    ).resolves.toEqual({
      completedIds: ['one', 'three'],
      failedIds: ['two'],
      cancelled: false
    })
    expect(saveManagedFile).toHaveBeenNthCalledWith(1, {
      source: 'artifact',
      projectId: 'project',
      fileId: 'file-one',
      versionId: 'version-one',
      suggestedName: 'one.csv',
      browserDownload: true
    })
  })

  it('reuses one selected directory for every file', async () => {
    const saveManagedFile = vi.fn().mockResolvedValue({ saved: true })
    const directory = {} as BrowserDownloadDirectory
    vi.stubGlobal('window', { api: { saveManagedFile } })

    await downloadArtifactsIndividually([file('one'), file('two')], undefined, undefined, directory)

    expect(saveManagedFile).toHaveBeenNthCalledWith(2, expect.objectContaining({ directory }))
  })

  it('stops at a cancelled browser save and keeps that file plus the remainder selected', async () => {
    const saveManagedFile = vi
      .fn()
      .mockResolvedValueOnce({ saved: true })
      .mockResolvedValueOnce({ saved: false })
    vi.stubGlobal('window', { api: { saveManagedFile } })

    await expect(
      downloadArtifactsIndividually([file('one'), file('two'), file('three')])
    ).resolves.toEqual({
      completedIds: ['one'],
      failedIds: ['two', 'three'],
      cancelled: true
    })
    expect(saveManagedFile).toHaveBeenCalledTimes(2)
  })

  it('keeps only unfinished files selected when cancelled between browser downloads', async () => {
    const controller = new AbortController()
    const saveManagedFile = vi.fn().mockResolvedValue({ saved: true })
    vi.stubGlobal('window', { api: { saveManagedFile } })
    const report = vi.fn((processed: number) => {
      if (processed === 1) controller.abort()
    })
    const result = await downloadArtifactsIndividually(
      [file('one'), file('two')],
      controller.signal,
      report
    )
    expect(result).toEqual({ completedIds: ['one'], failedIds: ['two'], cancelled: true })
    expect(saveManagedFile).toHaveBeenCalledTimes(1)
    expect(saveManagedFile).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal })
    )
  })

  it('encodes a selected browser file and sends exported bytes to the browser save adapter', async () => {
    const saveBlobFile = vi.fn().mockResolvedValue({ saved: true })
    vi.stubGlobal('window', { api: { saveBlobFile } })
    const fileToImport = new File([new Uint8Array([0, 1, 255])], 'lock.zip')
    await expect(fileToBase64(fileToImport, 10)).resolves.toBe('AAH/')
    await saveBrowserExport({
      dataBase64: 'AAH/',
      suggestedName: 'receipt.zip',
      mimeType: 'application/zip'
    })
    expect(saveBlobFile).toHaveBeenCalledWith({
      suggestedName: 'receipt.zip',
      mimeType: 'application/zip',
      data: new Uint8Array([0, 1, 255]).buffer
    })
  })
})
