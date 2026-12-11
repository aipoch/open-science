// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConnectorExportView } from './ConnectorExportView'
import { ConnectorImportView } from './ConnectorImportView'
import { parseConnectorTemplate } from '../../../../shared/connector-template'

let container: HTMLDivElement
let root: Root

const definition = {
  schemaVersion: 1 as const,
  kind: 'open-science.connector' as const,
  name: 'example-research',
  displayName: 'Example Research',
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', '@example/research-mcp'],
  requiredSecrets: { environment: ['API_TOKEN'] }
}

const buttonNamed = (name: string): HTMLButtonElement | undefined =>
  Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === name
  )

const buttonContaining = (name: string): HTMLButtonElement | undefined =>
  Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
    button.textContent?.includes(name)
  )

const dropFile = async (file: File): Promise<void> => {
  const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(dropEvent, 'dataTransfer', {
    value: { types: ['Files'], files: [file], dropEffect: 'none' }
  })
  await act(async () => {
    buttonContaining('Drag and drop or click to choose')?.dispatchEvent(dropEvent)
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  document.documentElement.removeAttribute('data-open-science-web-events')
  document.documentElement.removeAttribute('data-open-science-web-caller-location')
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

describe('Connector configuration transfer views', () => {
  it('validates a locally selected Web file before prefilling the connector form', async () => {
    document.documentElement.setAttribute('data-open-science-web-events', 'true')
    document.documentElement.setAttribute('data-open-science-web-caller-location', 'local')
    const onUse = vi.fn()
    act(() => root.render(<ConnectorImportView onUse={onUse} onCancel={vi.fn()} />))
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const select = async (contents: string): Promise<void> => {
      const file = new File([contents], 'research.json', { type: 'application/json' })
      Object.defineProperty(file, 'text', { value: async () => contents })
      Object.defineProperty(input, 'files', { configurable: true, value: [file] })
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }))
        await vi.dynamicImportSettled()
      })
    }
    await select('not json')
    expect(buttonNamed('Use configuration')?.disabled).toBe(true)
    await select(JSON.stringify({ mcpServers: { research: { command: 'research-cli' } } }))
    expect(onUse).not.toHaveBeenCalled()
    act(() => buttonNamed('Use configuration')?.click())
    expect(onUse).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'research-cli', transport: 'stdio' })
    )
  })

  it('shows a validated import preview before handing it to the Add form', async () => {
    const contents = JSON.stringify(definition)
    const selectCustomServerTemplate = vi.fn().mockResolvedValue({
      cancelled: false,
      fileName: 'example.json',
      preview: { ready: true, diagnostics: [], definition }
    })
    window.api = {
      settings: { selectCustomServerTemplate }
    } as unknown as Window['api']
    const onUse = vi.fn()
    act(() => {
      root.render(<ConnectorImportView onUse={onUse} onCancel={vi.fn()} />)
    })
    const file = new File([contents], 'example.json', { type: 'application/json' })
    Object.defineProperty(file, 'text', { value: vi.fn().mockResolvedValue(contents) })

    await dropFile(file)

    expect(selectCustomServerTemplate).toHaveBeenCalledWith({
      fileName: 'example.json',
      contents
    })
    expect(document.body.textContent).toContain('example.json')
    expect(document.body.textContent).toContain('example-research')
    expect(document.body.textContent).toContain('Enter locally: API_TOKEN')
    expect(container.firstElementChild?.firstElementChild?.className).toContain('w-full')
    act(() => buttonNamed('Use configuration')?.click())
    expect(onUse).toHaveBeenCalledWith(definition)
  })

  it.each([false, true])(
    'links the installed connector alongside any addable candidates (mixed: %s)',
    (mixed) => {
      const servers = {
        'local-id': { command: 'new-command' },
        ...(mixed ? { another: { command: 'other-command' } } : {})
      }
      const preview = parseConnectorTemplate(JSON.stringify({ mcpServers: servers }), {
        existingNames: ['local-id']
      })
      const onViewExisting = vi.fn()
      const onUse = vi.fn()
      act(() =>
        root.render(
          <ConnectorImportView
            initialSelection={{ cancelled: false, fileName: 'research.json', preview }}
            onViewExisting={onViewExisting}
            onUse={onUse}
            onCancel={vi.fn()}
          />
        )
      )
      act(() => buttonNamed('View details')!.click())
      expect(onViewExisting).toHaveBeenCalledWith('local-id')
      expect(onUse).not.toHaveBeenCalled()
      const use = buttonNamed('Use configuration')!
      expect(use.disabled).toBe(!mixed)
      if (mixed) {
        act(() => use.click())
        expect(onUse).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'another', command: 'other-command' })
        )
      }
    }
  )

  it('shows import diagnostics and keeps invalid configurations unusable', async () => {
    window.api = {
      settings: {
        selectCustomServerTemplate: vi.fn().mockResolvedValue({
          cancelled: false,
          fileName: 'invalid.json',
          preview: {
            ready: false,
            diagnostics: [
              {
                severity: 'error',
                code: 'connector-template.url-secret',
                message: 'Server URL contains a credential-like query parameter.',
                path: 'url'
              }
            ]
          }
        })
      }
    } as unknown as Window['api']
    act(() => {
      root.render(<ConnectorImportView onUse={vi.fn()} onCancel={vi.fn()} />)
    })

    await act(async () => buttonContaining('Drag and drop or click to choose')?.click())

    expect(document.body.textContent).toContain('credential-like query parameter')
    expect(buttonNamed('Use configuration')?.disabled).toBe(true)
  })

  it('selects one server from a multi-server MCP client configuration', async () => {
    const remoteDefinition = {
      ...definition,
      name: 'remote-research',
      displayName: 'Remote Research',
      transport: 'streamable_http' as const,
      command: undefined,
      args: undefined,
      url: 'https://mcp.example.test/mcp'
    }
    window.api = {
      settings: {
        selectCustomServerTemplate: vi.fn().mockResolvedValue({
          cancelled: false,
          fileName: 'mcp.json',
          preview: {
            ready: true,
            sourceFormat: 'mcp-client',
            definition,
            definitions: [definition, remoteDefinition],
            diagnostics: []
          }
        })
      }
    } as unknown as Window['api']
    const onUse = vi.fn()
    act(() => root.render(<ConnectorImportView onUse={onUse} onCancel={vi.fn()} />))

    await act(async () => buttonContaining('Drag and drop or click to choose')?.click())
    const select = document.body.querySelector('select')!
    await act(async () => {
      select.value = '1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => buttonNamed('Use configuration')?.click())

    expect(document.body.textContent).toContain('Remote Research')
    expect(onUse).toHaveBeenCalledWith(remoteDefinition)
  })

  it('uses the shared inline notice for import failures', async () => {
    window.api = {
      settings: {
        selectCustomServerTemplate: vi.fn().mockRejectedValue(new Error('Could not read file'))
      }
    } as unknown as Window['api']
    act(() => {
      root.render(<ConnectorImportView onUse={vi.fn()} onCancel={vi.fn()} />)
    })

    await act(async () => buttonContaining('Drag and drop or click to choose')?.click())

    const alert = document.body.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('Could not read file')
    expect(alert?.closest('section')?.getAttribute('data-notice-inline')).toBe('true')
  })

  it('keeps a local-only path warning importable', async () => {
    const localDefinition = {
      ...definition,
      command: 'node',
      args: ['/Users/example/bin/server.mjs', '--stdio']
    }
    window.api = {
      settings: {
        selectCustomServerTemplate: vi.fn().mockResolvedValue({
          cancelled: false,
          fileName: 'local.json',
          preview: {
            ready: true,
            definition: localDefinition,
            diagnostics: [
              {
                severity: 'warning',
                code: 'connector-template.local-argument',
                message:
                  'args[0] uses a local path and may need to be changed on another computer.',
                path: 'args[0]'
              }
            ]
          }
        })
      }
    } as unknown as Window['api']
    act(() => {
      root.render(<ConnectorImportView onUse={vi.fn()} onCancel={vi.fn()} />)
    })

    await act(async () => buttonContaining('Drag and drop or click to choose')?.click())

    expect(document.body.textContent).toContain('may need to be changed on another computer')
    expect(buttonNamed('Use configuration')?.disabled).toBe(false)
  })

  it('saves only with the digest returned by the export preview', async () => {
    const previewCustomServerTemplateExport = vi.fn().mockResolvedValue({
      connectorId: 'server-id',
      ready: true,
      diagnostics: [],
      definition,
      digest: 'preview-digest',
      suggestedFileName: 'open-science-connector-example-research.json',
      mcpClientDigest: 'mcp-preview-digest',
      mcpClientSuggestedFileName: 'mcp-example-research.json'
    })
    const exportCustomServerTemplate = vi.fn().mockResolvedValue({ saved: true })
    window.api = {
      settings: { previewCustomServerTemplateExport, exportCustomServerTemplate }
    } as unknown as Window['api']
    act(() => {
      root.render(<ConnectorExportView id="server-id" onDone={vi.fn()} />)
    })
    await act(async () => undefined)

    expect(container.firstElementChild?.firstElementChild?.className).toContain('w-full')
    expect(document.body.textContent).toContain('Names only: API_TOKEN')
    await act(async () => buttonNamed('Save configuration')?.click())

    expect(exportCustomServerTemplate).toHaveBeenCalledWith({
      id: 'server-id',
      expectedDigest: 'preview-digest',
      format: 'open-science'
    })
    expect(document.body.textContent).toContain('Configuration saved.')
  })

  it('exports the MCP client configuration with its own preview digest', async () => {
    window.api = {
      settings: {
        previewCustomServerTemplateExport: vi.fn().mockResolvedValue({
          connectorId: 'server-id',
          ready: true,
          diagnostics: [],
          definition,
          digest: 'preview-digest',
          suggestedFileName: 'open-science-connector-example-research.json',
          mcpClientDigest: 'mcp-preview-digest',
          mcpClientSuggestedFileName: 'mcp-example-research.json'
        }),
        exportCustomServerTemplate: vi.fn().mockResolvedValue({ saved: true })
      }
    } as unknown as Window['api']
    act(() => root.render(<ConnectorExportView id="server-id" onDone={vi.fn()} />))
    await act(async () => undefined)

    act(() => buttonNamed('MCP client config')?.click())
    await act(async () => buttonNamed('Save configuration')?.click())

    expect(window.api.settings.exportCustomServerTemplate).toHaveBeenCalledWith({
      id: 'server-id',
      expectedDigest: 'mcp-preview-digest',
      format: 'mcp-client'
    })
  })

  it.each(['open-science', 'mcp-client'])(
    'rechecks the %s digest before downloading its reviewed JSON on Web',
    async (format) => {
      document.documentElement.setAttribute('data-open-science-web-events', 'true')
      document.documentElement.setAttribute('data-open-science-web-caller-location', 'local')
      const current = {
        connectorId: 'server-id',
        ready: true,
        diagnostics: [],
        definition,
        digest: 'v2',
        mcpClientDigest: 'mcp-v2',
        contents: '{"kind":"open-science.connector"}',
        mcpClientContents: '{"mcpServers":{}}',
        suggestedFileName: 'portable.json',
        mcpClientSuggestedFileName: 'mcp.json'
      }
      const previewCustomServerTemplateExport = vi
        .fn()
        .mockResolvedValue(current)
        .mockResolvedValueOnce({ ...current, digest: 'v1', mcpClientDigest: 'mcp-v1' })
      const saveBlobFile = vi.fn().mockResolvedValue({ saved: true })
      window.api = {
        settings: { previewCustomServerTemplateExport },
        saveBlobFile
      } as unknown as Window['api']
      await act(async () => root.render(<ConnectorExportView id="server-id" onDone={vi.fn()} />))
      const mcp = format === 'mcp-client'
      if (mcp) act(() => buttonNamed('MCP client config')!.click())
      await act(async () => buttonNamed('Save configuration')!.click())
      expect(saveBlobFile).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      await act(async () => buttonNamed('Save configuration')!.click())
      const [file] = saveBlobFile.mock.calls[0]!
      expect(file.suggestedName).toBe(
        mcp ? current.mcpClientSuggestedFileName : current.suggestedFileName
      )
      expect(new TextDecoder().decode(file.data)).toBe(
        mcp ? current.mcpClientContents : current.contents
      )
      expect(container.textContent).toContain('Download started')
    }
  )

  it('re-enables Connector export after the user cancels Save As', async () => {
    const previewCustomServerTemplateExport = vi.fn().mockResolvedValue({
      connectorId: 'server-id',
      ready: true,
      diagnostics: [],
      definition,
      digest: 'preview-digest',
      suggestedFileName: 'open-science-connector-example-research.json'
    })
    const exportCustomServerTemplate = vi.fn().mockResolvedValue({ saved: false })
    window.api = {
      settings: { previewCustomServerTemplateExport, exportCustomServerTemplate }
    } as unknown as Window['api']
    act(() => {
      root.render(<ConnectorExportView id="server-id" onDone={vi.fn()} />)
    })
    await act(async () => undefined)

    await act(async () => buttonNamed('Save configuration')?.click())

    expect(buttonNamed('Save configuration')?.disabled).toBe(false)
    await act(async () => buttonNamed('Save configuration')?.click())
    expect(exportCustomServerTemplate).toHaveBeenCalledTimes(2)
  })

  it('uses the shared inline notice for export failures', async () => {
    window.api = {
      settings: {
        previewCustomServerTemplateExport: vi
          .fn()
          .mockRejectedValue(new Error('Could not prepare export'))
      }
    } as unknown as Window['api']
    act(() => {
      root.render(<ConnectorExportView id="server-id" onDone={vi.fn()} />)
    })
    await act(async () => undefined)

    const alert = document.body.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('Could not prepare export')
    expect(alert?.closest('section')?.getAttribute('data-notice-inline')).toBe('true')
  })
})
