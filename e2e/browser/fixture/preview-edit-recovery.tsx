import '@/assets/main.css'
import { createRoot } from 'react-dom/client'
import { initI18n } from '@/i18n'
import { PreviewFileSurface } from '@/pages/workspace/PreviewFileSurface'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { createManagedPreviewTestTransport } from '@/pages/workspace/previews/managed-preview-test-support'
import type { ManagedFileVersionSaveTextEditRequest } from '../../../src/shared/managed-file-versions'

initI18n('en')
const json = new URLSearchParams(location.search).has('json')
const name = json ? 'example.json' : 'README.md'
const text = new URLSearchParams(location.search).has('footnotes')
  ? '# Scroll preview\n\n' +
    'A paragraph before the end.\n\n'.repeat(100) +
    'Document end[^1]\n\n[^1]: Final footnote.\n'
  : json
    ? '{"sample":true}'
    : '# Current\n'
const version = {
  id: 'v1',
  source: 'upload' as const,
  fileId: 'file',
  versionNumber: 1,
  displayName: name,
  originKind: 'user_upload' as const,
  basedOnVersionId: null,
  contentType: json ? 'application/json' : 'text/markdown',
  sizeBytes: text.length,
  checksum: '1',
  createdAt: '2026-09-10T00:00:00.000Z'
}
const inspect = {
  source: 'upload',
  projectId: 'project',
  fileId: 'file',
  sessionId: 'standalone-uploads',
  displayName: name,
  headVersionId: 'v1',
  selectedVersionId: 'v1',
  versions: [version],
  canEdit: true,
  canDiff: false,
  text,
  textFormat: { hasUtf8Bom: false, newline: 'lf', hasTrailingNewline: true }
}
const transport = createManagedPreviewTestTransport({
  read: async () => ({ content: text, encoding: 'utf8', size: text.length, truncated: false })
})
const saves: ManagedFileVersionSaveTextEditRequest[] = []
Object.assign(window, { previewEditRecovery: { saves } })
window.api = {
  previewResources: transport,
  managedFileVersions: {
    inspect: async () => ({ ok: true, value: inspect }),
    saveTextEdit: async (request: ManagedFileVersionSaveTextEditRequest) => {
      saves.push(request)
      return {
        ok: true,
        value: {
          kind: 'conflict',
          expectedHeadVersionId: 'v1',
          actualHead: { ...version, id: 'v2', versionNumber: 2 }
        }
      }
    }
  }
} as unknown as typeof window.api
window.fetch = transport.fetch
usePreviewWorkbenchStore.getState().activateProject('project')
createRoot(document.getElementById('root')!).render(
  <main style={{ height: '100vh' }}>
    <PreviewFileSurface
      item={{
        id: 'upload:file',
        managedFileId: 'file',
        selectedVersionId: 'v1',
        projectId: 'project',
        sessionId: 'standalone-uploads',
        type: 'file',
        title: name,
        name: name,
        path: 'upload-version:project/standalone-uploads/v1',
        format: json ? 'json' : 'markdown',
        source: 'upload'
      }}
      onClose={() => {}}
    />
  </main>
)
