// @vitest-environment jsdom
import { act } from 'react'
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer'
import PackageResourceImportDialog from '../workspace/PackageResourceImportDialog'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConnectorAddForm } from './ConnectorAddForm'
import { ConnectorResourcePanel } from './ConnectorResourcePanel'
import {
  parseConnectorTemplate,
  buildConnectorTemplateExport
} from '../../../../main/settings/connector-template'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = (): boolean => false
  Element.prototype.setPointerCapture = (): void => undefined
  Element.prototype.releasePointerCapture = (): void => undefined
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = (): void => undefined
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  useSettingsStore.setState({
    ...createInitialSettingsState(),
    encryptionAvailable: true,
    // This component fixture starts from a successfully loaded credential catalog.
    deviceCredentialsLoaded: true,
    loadDeviceCredentials: vi.fn().mockResolvedValue(undefined),
    addCustomServer: vi.fn().mockResolvedValue(undefined)
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

const setValueForInput = (field: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  const proto =
    field instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  act(() => {
    setter?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

// Sets a controlled input/textarea value the way React expects (native setter + input event).
const setValue = (label: string, value: string): void => {
  let editorModeLabel: string | undefined
  if (label === 'Environment variables' || label === 'Headers') {
    editorModeLabel =
      label === 'Environment variables' ? 'Environment variable editor mode' : 'Header editor mode'
    const textMode = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        `[role="radiogroup"][aria-label="${editorModeLabel}"] [role="radio"]`
      )
    ).find((radio) => radio.textContent?.trim() === 'Text')
    if (textMode?.getAttribute('data-state') !== 'checked') act(() => textMode?.click())
  }
  const field = document.body.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[aria-label="${label}"]`
  )
  if (field) setValueForInput(field, value)
  if (editorModeLabel) {
    const fieldsMode = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        `[role="radiogroup"][aria-label="${editorModeLabel}"] [role="radio"]`
      )
    ).find((radio) => radio.textContent?.trim() === 'Fields')
    act(() => fieldsMode?.click())
  }
}

const checkTrust = (): void => {
  const checkbox = document.body.querySelector<HTMLInputElement>(
    '[aria-label="I trust this connector"]'
  )
  act(() => checkbox?.click())
}

const addButton = (): HTMLButtonElement | undefined =>
  Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
    ['Add connector', 'Add and sign in'].includes(button.textContent?.trim() ?? '')
  )

const advancedButton = (): HTMLButtonElement | null =>
  document.body.querySelector<HTMLButtonElement>(
    'button[aria-controls="connector-advanced-settings"]'
  )

const openAdvancedSettings = (): void => {
  const button = advancedButton()
  if (button?.getAttribute('aria-expanded') === 'false') act(() => button.click())
}

const selectOption = (label: string, option: string): void => {
  const trigger = document.body.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
  act(() => {
    trigger?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (candidate) => candidate.textContent?.includes(option)
  )
  act(() => {
    item?.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
    item?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

const staticCredential = {
  id: 'credential-static',
  displayName: 'Example API token',
  kind: 'token' as const,
  status: 'stored' as const,
  needsSecret: false,
  consumerCount: 0,
  consumerNames: [],
  createdAt: 1,
  updatedAt: 1
}

const oauthCredential = {
  id: 'credential-oauth',
  displayName: 'Example OAuth',
  kind: 'oauth' as const,
  status: 'connected' as const,
  needsSecret: false,
  resourceUri: 'https://mcp.example.test/',
  transport: 'streamable_http' as const,
  oauth: {
    authorizationServerUrl: 'https://auth.example.test/',
    clientId: 'registered-client',
    redirectUri: 'http://127.0.0.1:8080/callback'
  },
  hasClientSecret: true,
  consumerCount: 0,
  consumerNames: [],
  createdAt: 1,
  updatedAt: 1
}

it('protects the attachment draft during save and keeps a failed save actionable', async () => {
  const previousApi = window.api
  const save = Promise.withResolvers<never>()
  const addCustomServer = vi.fn(() => save.promise)
  const contents = JSON.stringify({ mcpServers: { research: { command: 'node' } } })
  const bytes = new TextEncoder().encode(contents)
  const onClose = vi.fn()
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('File', NodeFile)
  window.api = {
    previewResources: {
      acquire: async () => ({ resourceId: 'attachment', size: bytes.length }),
      readRange: async () => ({ data: bytes }),
      release: async () => {}
    },
    settings: {
      selectCustomServerTemplate: async (request: { fileName: string; contents: string }) => ({
        cancelled: false,
        fileName: request.fileName,
        preview: parseConnectorTemplate(request.contents)
      })
    }
  } as unknown as Window['api']
  useSettingsStore.setState({ connectorsLoaded: true, addCustomServer })
  const button = (label: string): HTMLButtonElement =>
    Array.from(document.querySelectorAll('button')).find(
      (element) => element.textContent === label
    )!
  const escape = (): void => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  }
  try {
    await act(async () =>
      root.render(
        <PackageResourceImportDialog
          projectId="p"
          sessionId="s"
          path="att_research"
          fileName="research.json"
          kind="connector"
          onClose={onClose}
        />
      )
    )
    await act(async () => button('Use configuration').click())
    checkTrust()
    const close = document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
    await act(async () => addButton()!.click())
    expect(addCustomServer).toHaveBeenCalledTimes(1)
    expect(close.disabled).toBe(true)
    await act(async () => {
      escape()
      close.click()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    await act(async () => save.reject(new Error('Fixture write failed')))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Fixture write failed')
    expect(close.disabled).toBe(false)
    await act(async () => escape())
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
    await act(async () => button('Keep editing').click())
    expect(addButton()?.disabled).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => close.click())
    await act(async () => button('Discard changes').click())
    expect(onClose).toHaveBeenCalledOnce()
  } finally {
    window.api = previousApi
    vi.unstubAllGlobals()
  }
})

describe('ConnectorAddForm (local command)', () => {
  it('uses one Connector type Tab stop and switches mode with ArrowRight', async () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    const radios = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[role="radiogroup"][aria-label="Connector type"] [role="radio"]'
      )
    )
    const group = document.body.querySelector<HTMLElement>(
      '[role="radiogroup"][aria-label="Connector type"]'
    )
    expect(group?.tabIndex).toBe(0)
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1])

    act(() => {
      group?.focus()
    })
    expect(document.activeElement).toBe(radios[0])
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1])

    await act(async () => {
      radios[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(document.body.querySelector('[aria-label="Server URL"]')).not.toBeNull()
    expect(document.activeElement).toBe(radios[1])
  })

  it('does not let an unbound hidden local environment draft block remote submission', async () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Remote after local')
    openAdvancedSettings()
    setValue('Environment variables', 'API_TOKEN=placeholder')
    const remote = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    ).find((radio) => radio.textContent?.trim() === 'Remote server')
    act(() => remote?.click())
    setValue('Server URL', 'https://mcp.example.test')
    checkTrust()

    expect(addButton()?.disabled).toBe(false)
    await act(async () => addButton()?.click())
    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Remote after local',
        transport: 'streamable_http',
        url: 'https://mcp.example.test'
      })
    )
    expect(
      vi.mocked(useSettingsStore.getState().addCustomServer).mock.calls[0]?.[0]
    ).not.toHaveProperty('oauth')
  })

  it('does not let an unbound hidden remote header draft block local submission', async () => {
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    setValue('Display name', 'Local after remote')
    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'Static headers')
    setValue('Headers', 'Authorization: placeholder')
    const local = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    ).find((radio) => radio.textContent?.trim() === 'Local command')
    act(() => local?.click())
    checkTrust()

    expect(addButton()?.disabled).toBe(false)
    await act(async () => addButton()?.click())
    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Local after remote',
        transport: 'stdio',
        command: 'npx'
      })
    )
  })

  it('adds a stdio server with the default npx command, then calls onDone', async () => {
    const onDone = vi.fn()
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={onDone} onCancel={vi.fn()} />)
    })

    expect(container.firstElementChild?.firstElementChild?.className).toContain('w-full')
    expect(advancedButton()?.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[aria-label="Arguments"]')).toBeNull()
    setValue('Display name', 'Memory')
    checkTrust()

    await act(async () => {
      addButton()?.click()
    })

    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'memory',
        displayName: 'Memory',
        transport: 'stdio',
        command: 'npx'
      })
    )
    expect(onDone).toHaveBeenCalled()
  })

  it('submits multiline arguments without splitting spaces', async () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Header Server')
    openAdvancedSettings()
    setValue('Arguments', '--header\nAuthorization: Bearer plaintext-secret')
    checkTrust()

    await act(async () => addButton()?.click())

    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ['--header', 'Authorization: Bearer plaintext-secret']
      })
    )
  })

  it('previews an ID from the name and submits a valid user override', async () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'RNA Reviewer')
    openAdvancedSettings()

    const idInput = document.body.querySelector<HTMLInputElement>('[aria-label="Connector ID"]')
    expect(idInput?.value).toBe('rna-reviewer')

    setValue('Connector ID', 'transcriptomics-reviewer')
    checkTrust()
    await act(async () => addButton()?.click())

    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'transcriptomics-reviewer',
        name: 'rna-reviewer',
        displayName: 'RNA Reviewer'
      })
    )
  })

  it('validates a user-provided ID while typing', () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'RNA Reviewer')
    openAdvancedSettings()
    setValue('Connector ID', 'hello ee')

    const idInput = document.body.querySelector<HTMLInputElement>('[aria-label="Connector ID"]')
    expect(idInput?.getAttribute('aria-invalid')).toBe('true')
    expect(document.body.textContent).toContain(
      'ID may only contain lowercase letters, numbers, and hyphens.'
    )

    setValue('Connector ID', 'hello-ee')

    expect(idInput?.getAttribute('aria-invalid')).toBeNull()
    expect(document.body.textContent).not.toContain(
      'ID may only contain lowercase letters, numbers, and hyphens.'
    )
  })

  it('treats a pending-deletion Connector ID as reserved', () => {
    useSettingsStore.setState({ reservedCustomServerIds: ['rna-reviewer'] })
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'RNA Reviewer')
    openAdvancedSettings()

    const idInput = document.body.querySelector<HTMLInputElement>('[aria-label="Connector ID"]')
    expect(idInput?.value).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )

    setValue('Connector ID', 'rna-reviewer')

    expect(idInput?.getAttribute('aria-invalid')).toBe('true')
    expect(document.body.textContent).toContain('ID is already in use.')
  })

  it('previews and submits a UUID when the name cannot produce a safe ID', async () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'MCP Research')
    openAdvancedSettings()

    const generatedId = document.body.querySelector<HTMLInputElement>(
      '[aria-label="Connector ID"]'
    )!.value
    expect(generatedId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )

    checkTrust()
    await act(async () => addButton()?.click())

    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({ id: generatedId, name: 'mcp-research' })
    )
  })

  it('keeps Add connector disabled until the trust checkbox is checked', () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    expect(
      document.body.querySelector('[aria-label="Display name"]')?.getAttribute('aria-required')
    ).toBe('true')
    expect(
      document.body.querySelector('[aria-label="Command"]')?.getAttribute('aria-required')
    ).toBe('true')
    expect(
      document.body
        .querySelector('[aria-label="I trust this connector"]')
        ?.getAttribute('aria-required')
    ).toBe('true')

    setValue('Display name', 'Memory')
    expect(addButton()?.disabled).toBe(true)

    checkTrust()
    expect(addButton()?.disabled).toBe(false)
  })

  it('uses full-width stacked fields and reveals optional fields from Advanced settings', () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    expect(document.body.querySelectorAll('[data-slot="settings-row"]')).toHaveLength(0)
    expect(
      document.body
        .querySelector('[aria-label="Display name"]')
        ?.closest('[data-slot="settings-editor-field"]')
    ).not.toBeNull()
    expect(
      document.body
        .querySelector('[aria-label="Command"]')
        ?.closest('[data-slot="settings-editor-field"]')
    ).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Connector name"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Description"]')).toBeNull()

    openAdvancedSettings()

    expect(advancedButton()?.getAttribute('aria-expanded')).toBe('true')
    for (const label of ['Connector name', 'Connector ID', 'Description', 'Arguments']) {
      expect(
        document.body
          .querySelector(`[aria-label="${label}"]`)
          ?.closest('[data-slot="settings-editor-field"]')
      ).not.toBeNull()
    }
    expect(
      document.body
        .querySelector('[data-slot="environment-credential-editor"]')
        ?.closest('[data-slot="settings-editor-field"]')
    ).not.toBeNull()
  })

  it('reveals a generated Connector name error instead of hiding it in Advanced settings', () => {
    useSettingsStore.setState({
      connectors: [
        {
          id: 'memory',
          name: 'memory',
          displayName: 'Memory',
          description: 'Built-in memory connector.',
          sources: ['Open-Science'],
          requiresNcbi: false,
          enabled: true,
          autoAllow: false,
          group: 'featured'
        }
      ]
    })
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Memory')

    expect(advancedButton()?.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[aria-label="Connector name"]')).not.toBeNull()
    expect(document.body.textContent).toContain('This name is reserved by a built-in Connector.')
  })

  it('round-trips parsed literal template arguments through the editor and both exports', async () => {
    const args = ['  two words  ', '', '--label', 'first', '--label', 'second', 'first\nsecond']
    const parsed = parseConnectorTemplate(
      JSON.stringify({
        schema_version: 1,
        kind: 'open-science.connector',
        name: 'literal',
        display_name: 'Literal',
        transport: 'stdio',
        command: 'node',
        args
      })
    )
    expect(parsed.ready).toBe(true)
    act(() =>
      root.render(
        <ConnectorAddForm initialTemplate={parsed.definition} onDone={vi.fn()} onCancel={vi.fn()} />
      )
    )
    checkTrust()
    await act(async () => addButton()?.click())
    const submitted = vi.mocked(useSettingsStore.getState().addCustomServer).mock.calls[0][0]
    expect(submitted.args).toEqual(args)
    const exported = buildConnectorTemplateExport({ ...submitted, id: 'literal' })
    expect(exported.preview.ready).toBe(true)
    for (const contents of [exported.contents, exported.mcpClientContents]) {
      const reparsed = parseConnectorTemplate(contents!)
      expect((reparsed.definition ?? reparsed.definitions?.[0])?.args).toEqual(args)
    }
  })

  it('prefills an imported template and requires a device credential binding', async () => {
    useSettingsStore.setState({ deviceCredentials: [staticCredential] })
    act(() => {
      root.render(
        <ConnectorAddForm
          initialTemplate={{
            schemaVersion: 1,
            kind: 'open-science.connector',
            name: 'example-research',
            displayName: 'Example Research',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@example/research-mcp', '--label', 'two words', ''],
            requiredSecrets: { environment: ['API_TOKEN'] }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    expect(
      document.body.querySelector<HTMLInputElement>('[aria-label="Display name"]')?.value
    ).toBe('Example Research')
    const environment = document.body.querySelector<HTMLInputElement>(
      '[aria-label="Variable name"]'
    )
    expect(environment?.value).toBe('API_TOKEN')
    expect(environment?.getAttribute('aria-required')).toBe('true')
    expect(environment?.getAttribute('aria-describedby')).toBe('connector-env-help')
    expect(document.body.querySelector('#connector-env-help')?.textContent).toContain(
      'Required: API_TOKEN.'
    )
    checkTrust()
    expect(addButton()?.disabled).toBe(true)

    selectOption('Credential for API_TOKEN', 'Example API token')
    expect(document.body.textContent).toContain('Example API token Access token')
    expect(addButton()?.disabled).toBe(false)
    await act(async () => addButton()?.click())

    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'example-research',
        displayName: 'Example Research',
        command: 'npx',
        args: ['-y', '@example/research-mcp', '--label', 'two words', ''],
        envCredentialIds: { API_TOKEN: 'credential-static' }
      })
    )
  })

  it('does not offer an unreadable static credential binding', () => {
    useSettingsStore.setState({
      deviceCredentials: [{ ...staticCredential, needsSecret: true }]
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          initialTemplate={{
            schemaVersion: 1,
            kind: 'open-science.connector',
            name: 'example-research',
            displayName: 'Example Research',
            transport: 'stdio',
            command: 'npx',
            requiredSecrets: { environment: ['API_TOKEN'] }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    const trigger = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Credential for API_TOKEN"]'
    )
    act(() => {
      trigger?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(document.body.textContent).not.toContain('Example API token')
    expect(document.body.textContent).toContain('No matching credentials')
  })

  it('binds a newly created static Credential to the active environment row', async () => {
    const createdCredential = {
      ...staticCredential,
      id: 'credential-created',
      displayName: 'Created API key',
      kind: 'api_key' as const
    }
    useSettingsStore.setState({
      createDeviceCredential: vi.fn().mockImplementation(async () => {
        useSettingsStore.setState({ deviceCredentials: [createdCredential] })
        return createdCredential
      })
    })
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    openAdvancedSettings()
    setValue('Variable name', 'API_TOKEN')
    selectOption('Credential for API_TOKEN', 'New credential')

    const [credentialName, secret] = Array.from(
      document.body.querySelectorAll<HTMLInputElement>('input')
    )
    setValueForInput(credentialName!, 'Created API key')
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: { getData: vi.fn(() => 'raw-secret'), setData: vi.fn() }
    })
    act(() => secret!.dispatchEvent(paste))

    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Save'
    )
    await act(async () => save?.click())

    expect(
      document.body.querySelector('[aria-label="Credential for API_TOKEN"]')?.textContent
    ).toContain('Created API key')
  })
})

describe('ConnectorAddForm (remote server)', () => {
  it('renders a Server URL field in remote mode', () => {
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    expect(
      document.body.querySelector('[aria-label="Server URL"]')?.getAttribute('aria-required')
    ).toBe('true')
  })

  it('associates imported required header names with the Headers field', () => {
    act(() => {
      root.render(
        <ConnectorAddForm
          initialTemplate={{
            schemaVersion: 1,
            kind: 'open-science.connector',
            name: 'header-auth',
            displayName: 'Header Auth',
            transport: 'streamable_http',
            url: 'https://mcp.example.test',
            requiredSecrets: { headers: ['Authorization'] }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    const headers = document.body.querySelector('[aria-label="Header name"]')
    expect(headers?.getAttribute('aria-required')).toBe('true')
    expect(headers?.getAttribute('aria-describedby')).toBe('connector-headers-help')
    expect(document.body.querySelector('#connector-headers-help')?.textContent).toContain(
      'Required: Authorization.'
    )
  })

  it('adds static header credentials without legacy OAuth fields', async () => {
    useSettingsStore.setState({ deviceCredentials: [staticCredential] })
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    setValue('Display name', 'Header MCP')
    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'Static headers')
    setValue('Headers', 'Authorization:')
    selectOption('Credential for Authorization', 'Example API token')
    checkTrust()
    await act(async () => addButton()?.click())

    const request = vi.mocked(useSettingsStore.getState().addCustomServer).mock.calls[0]?.[0]
    expect(request).toEqual(
      expect.objectContaining({
        headerCredentialIds: { Authorization: staticCredential.id },
        transport: 'streamable_http'
      })
    )
    expect(request).not.toHaveProperty('oauth')
  })

  it('reveals uncommon OAuth registration settings only when selected', () => {
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    openAdvancedSettings()
    selectOption('Authentication', 'OAuth')

    const scopesField = document.body.querySelector('[aria-label="OAuth scopes"]')
    expect(scopesField).not.toBeNull()
    expect(scopesField?.closest('[data-slot="settings-editor-field"]')?.textContent).not.toContain(
      '(optional)'
    )
    expect(document.body.querySelector('[aria-label="Authorization server URL"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Client metadata URL"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Client ID"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Client secret"]')).toBeNull()

    const discoveryButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Configure OAuth discovery')
    act(() => discoveryButton?.click())
    const authorizationServer = document.body.querySelector(
      '[aria-label="Authorization server URL"]'
    )
    expect(authorizationServer).not.toBeNull()
    expect(
      authorizationServer?.closest('[data-slot="settings-editor-field"]')?.textContent
    ).not.toContain('(optional)')
    expect(document.body.querySelector('[aria-label="Client metadata URL"]')).not.toBeNull()

    const preRegistered = document.body.querySelector<HTMLInputElement>(
      '[aria-label="Use a pre-registered OAuth client"]'
    )
    expect(preRegistered?.checked).toBe(false)
    act(() => preRegistered?.click())

    expect(document.body.textContent).not.toContain(
      'Authorization server URL is required for a pre-registered client.'
    )
    expect(document.body.querySelector('[aria-label="Client metadata URL"]')).toBeNull()
    for (const label of ['Authorization server URL', 'Client ID', 'Client secret']) {
      const field = document.body.querySelector(`[aria-label="${label}"]`)
      expect(field).not.toBeNull()
      expect(field?.closest('[data-slot="settings-editor-field"]')?.textContent).not.toContain(
        '(optional)'
      )
    }
    expect(authorizationServer?.getAttribute('aria-required')).toBe('true')
    const clientId = document.body.querySelector('[aria-label="Client ID"]')
    expect(clientId?.getAttribute('aria-required')).toBe('true')

    setValue('Client secret', 'configured-secret')
    expect(authorizationServer?.getAttribute('aria-invalid')).toBe('true')
    expect(authorizationServer?.getAttribute('aria-describedby')).toBe(
      'connector-oauth-server-error'
    )
    expect(clientId?.getAttribute('aria-invalid')).toBe('true')
    expect(clientId?.getAttribute('aria-describedby')).toBe('connector-oauth-client-id-error')
    expect(document.body.querySelector('#connector-oauth-server-error')).not.toBeNull()
    expect(document.body.querySelector('#connector-oauth-client-id-error')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Default callback URI"]')).not.toBeNull()
  })

  it('selects a contextual OAuth credential after creating and connecting it', async () => {
    const createdCredential = {
      ...oauthCredential,
      id: 'credential-new-oauth',
      displayName: 'Notion credential'
    }
    useSettingsStore.setState({
      createDeviceCredential: vi.fn().mockImplementation(async () => {
        useSettingsStore.setState({ deviceCredentials: [createdCredential] })
        return createdCredential
      }),
      authenticateDeviceCredential: vi.fn().mockResolvedValue(undefined)
    })
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'OAuth')
    const newCredential = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'New credential')
    act(() => newCredential?.click())

    expect(document.body.querySelector('[aria-label="Credential type"]')?.textContent).toContain(
      'OAuth'
    )
    expect(
      document.body.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com/"]')
        ?.value
    ).toBe('https://mcp.example.test')

    const name = Array.from(document.body.querySelectorAll<HTMLInputElement>('input')).find(
      (input) => input.closest('label')?.textContent?.includes('Name')
    )
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    act(() => {
      setter?.call(name, 'Notion credential')
      name?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveAndSignIn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent === 'Save and sign in')
    await act(async () => saveAndSignIn?.click())

    expect(useSettingsStore.getState().authenticateDeviceCredential).toHaveBeenCalledWith({
      id: createdCredential.id
    })
    expect(document.body.querySelector('[aria-label="OAuth credential"]')?.textContent).toContain(
      'Notion credential'
    )
  })

  it('adds a remote OAuth server with a matching device credential', async () => {
    const created = {
      id: 'oauth-mcp',
      name: 'oauth-mcp',
      displayName: 'OAuth MCP',
      transport: 'streamable_http' as const,
      enabled: false,
      url: 'https://mcp.example.test',
      oauth: { hasTokens: false }
    }
    const onDone = vi.fn()
    useSettingsStore.setState({
      deviceCredentials: [oauthCredential],
      addCustomServer: vi.fn().mockResolvedValue(created),
      authenticateCustomServer: vi.fn().mockResolvedValue(undefined),
      cancelCustomServerAuthentication: vi.fn().mockResolvedValue(undefined)
    })
    act(() => {
      root.render(<ConnectorAddForm initialTransport="remote" onDone={onDone} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'OAuth MCP')
    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'OAuth')
    selectOption('OAuth credential', 'Example OAuth')
    for (const label of ['Connector name', 'Authentication', 'OAuth credential']) {
      expect(
        document.body
          .querySelector(`[aria-label="${label}"]`)
          ?.closest('[data-slot="settings-editor-field"]')
      ).not.toBeNull()
    }
    checkTrust()
    expect(addButton()?.textContent).toContain('Add connector')

    await act(async () => {
      addButton()?.click()
    })

    expect(useSettingsStore.getState().addCustomServer).toHaveBeenCalledWith({
      name: 'oauth-mcp',
      displayName: 'OAuth MCP',
      description: undefined,
      transport: 'streamable_http',
      url: 'https://mcp.example.test',
      oauthCredentialId: 'credential-oauth'
    })
    expect(useSettingsStore.getState().authenticateCustomServer).not.toHaveBeenCalled()
    expect(onDone).toHaveBeenCalledOnce()
  })

  it('keeps Cancel disabled while an OAuth server is being added', async () => {
    const created = {
      id: 'oauth-mcp',
      name: 'oauth-mcp',
      displayName: 'OAuth MCP',
      transport: 'streamable_http' as const,
      enabled: false,
      url: 'https://mcp.example.test',
      oauth: { hasTokens: false }
    }
    let resolveAdd!: (server: typeof created) => void
    const onCancel = vi.fn()
    useSettingsStore.setState({
      deviceCredentials: [{ ...oauthCredential, status: 'disconnected' }],
      addCustomServer: vi.fn(
        () =>
          new Promise<typeof created>((resolve) => {
            resolveAdd = resolve
          })
      ),
      authenticateCustomServer: vi.fn().mockResolvedValue(undefined),
      cancelCustomServerAuthentication: vi.fn().mockResolvedValue(undefined)
    })
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={onCancel} />
      )
    })

    setValue('Display name', 'OAuth MCP')
    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'OAuth')
    selectOption('OAuth credential', 'Example OAuth')
    checkTrust()
    act(() => addButton()?.click())

    const cancel = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Cancel'
    )
    expect(cancel?.disabled).toBe(true)
    act(() => cancel?.click())
    expect(onCancel).not.toHaveBeenCalled()

    await act(async () => resolveAdd(created))
    expect(useSettingsStore.getState().authenticateCustomServer).toHaveBeenCalledWith({
      id: 'oauth-mcp'
    })
  })

  it('shows the default callback before revealing a different registered URI', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    openAdvancedSettings()
    selectOption('Authentication', 'OAuth')
    const preRegistered = document.body.querySelector<HTMLInputElement>(
      '[aria-label="Use a pre-registered OAuth client"]'
    )
    act(() => preRegistered?.click())
    setValue('Client ID', 'registered-client')

    expect(document.body.querySelector('[aria-label="Redirect URI"]')).toBeNull()
    expect(
      document.body.querySelector<HTMLInputElement>('[aria-label="Default callback URI"]')?.value
    ).toBe('http://127.0.0.1/oauth/callback')

    const copy = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Copy'
    )
    await act(async () => copy?.click())
    expect(writeText).toHaveBeenCalledWith('http://127.0.0.1/oauth/callback')

    const useDifferentUri = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.includes('Already registered a different callback URI?'))
    act(() => useDifferentUri?.click())

    expect(document.body.querySelector('[aria-label="Redirect URI"]')).not.toBeNull()
  })

  it('binds an imported OAuth Connector to a matching device credential', async () => {
    useSettingsStore.setState({
      encryptionAvailable: true,
      deviceCredentials: [oauthCredential]
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          initialTemplate={{
            schemaVersion: 1,
            kind: 'open-science.connector',
            name: 'oauth-import',
            displayName: 'OAuth Import',
            transport: 'streamable_http',
            url: 'https://mcp.example.test',
            oauth: {
              authorizationServerUrl: 'https://auth.example.test',
              clientId: 'registered-client',
              redirectUri: 'http://127.0.0.1:8080/callback'
            },
            requiredSecrets: { oauthClientSecret: true }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    expect(document.body.querySelector<HTMLInputElement>('[aria-label="Client ID"]')?.value).toBe(
      'registered-client'
    )
    expect(
      document.body.querySelector<HTMLInputElement>('[aria-label="Redirect URI"]')?.value
    ).toBe('http://127.0.0.1:8080/callback')
    expect(
      document.body.querySelector('[aria-label="Client secret"]')?.getAttribute('aria-required')
    ).toBe('true')
    checkTrust()
    expect(addButton()?.disabled).toBe(true)
    selectOption('OAuth credential', 'Example OAuth')
    expect(addButton()?.disabled).toBe(false)

    await act(async () => addButton()?.click())
    const request = vi.mocked(useSettingsStore.getState().addCustomServer).mock.calls[0]?.[0]
    expect(request).toEqual(expect.objectContaining({ oauthCredentialId: 'credential-oauth' }))
    expect(request).not.toHaveProperty('oauth')
  })

  it.each([
    ['without a required client secret', { hasClientSecret: false }],
    ['when its stored secret is unreadable', { needsSecret: true }]
  ])('does not offer a shared OAuth credential %s', (_case, credentialOverrides) => {
    useSettingsStore.setState({
      encryptionAvailable: true,
      deviceCredentials: [{ ...oauthCredential, ...credentialOverrides }]
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          initialTemplate={{
            schemaVersion: 1,
            kind: 'open-science.connector',
            name: 'oauth-import',
            displayName: 'OAuth Import',
            transport: 'streamable_http',
            url: 'https://mcp.example.test',
            oauth: {
              authorizationServerUrl: 'https://auth.example.test',
              clientId: 'registered-client'
            },
            requiredSecrets: { oauthClientSecret: true }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    checkTrust()
    expect(addButton()?.disabled).toBe(true)
    const credentialField = document.body
      .querySelector('[aria-label="OAuth credential"]')
      ?.closest('[data-slot="settings-editor-field"]')
    const credentialTrigger = credentialField?.querySelector<HTMLButtonElement>(
      '[aria-label="OAuth credential"]'
    )
    act(() => {
      credentialTrigger?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      credentialTrigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const emptyOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]')
    ).find((option) => option.textContent?.includes('No matching credentials'))
    expect(emptyOption?.getAttribute('aria-disabled')).toBe('true')
    expect(credentialField?.lastElementChild?.textContent).toContain(
      "No OAuth credential matches this Connector's resource URL, transport, and registration."
    )
    expect(document.body.textContent).toContain(
      "No OAuth credential matches this Connector's resource URL, transport, and registration."
    )
  })

  it('does not offer a shared OAuth credential with an incompatible redirect URI', () => {
    useSettingsStore.setState({
      encryptionAvailable: true,
      deviceCredentials: [
        {
          ...oauthCredential,
          oauth: { ...oauthCredential.oauth, redirectUri: 'http://127.0.0.1:9090/other' }
        }
      ]
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          initialTemplate={{
            schemaVersion: 1,
            kind: 'open-science.connector',
            name: 'oauth-import',
            displayName: 'OAuth Import',
            transport: 'streamable_http',
            url: 'https://mcp.example.test',
            oauth: {
              authorizationServerUrl: 'https://auth.example.test',
              clientId: 'registered-client',
              redirectUri: 'http://127.0.0.1:8080/callback'
            }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    checkTrust()
    expect(addButton()?.disabled).toBe(true)
    expect(document.body.textContent).toContain(
      "No OAuth credential matches this Connector's resource URL, transport, and registration."
    )
  })
})

describe('ConnectorAddForm (edit)', () => {
  const editServer = {
    id: 'srv-1',
    name: 'my-mem',
    displayName: 'my-mem',
    description: 'Memory server',
    transport: 'stdio' as const,
    enabled: true,
    command: 'npx',
    args: ['-y', 'old-pkg']
  }

  it('C04 preserves argv boundaries when saving an unchanged existing connector', async () => {
    const args = ['/path/My Project/server.js', '--label', 'hello world', '']
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ updateCustomServer })
    await act(async () => {
      root.render(
        <ConnectorAddForm
          editServer={{ ...editServer, args }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    expect(save?.disabled).toBe(false)
    await act(async () => {
      save!.click()
    })
    expect(updateCustomServer).toHaveBeenCalledOnce()
    expect(updateCustomServer).toHaveBeenCalledWith(expect.objectContaining({ args }))
  })

  it('C04 edits arguments in one multiline field and can clear the saved argv', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ updateCustomServer })
    await act(async () =>
      root.render(
        <ConnectorAddForm
          editServer={{ ...editServer, args: ['original', ''] }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    )
    const field = document.body.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Arguments"]'
    )
    expect(field).not.toBeNull()
    expect(field!.value).toBe('original\n')
    expect(document.body.textContent).not.toContain('Add argument')
    setValue('Arguments', '  /path/My Project/server.js  \n\n--label\nhello world\n')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )!
    await act(async () => save.click())
    expect(updateCustomServer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        args: ['  /path/My Project/server.js  ', '', '--label', 'hello world', '']
      })
    )
    setValue('Arguments', '')
    await act(async () => save.click())
    expect(updateCustomServer).toHaveBeenLastCalledWith(expect.objectContaining({ args: [] }))
  })

  it('preserves original arguments with embedded line breaks unless the text is edited', async () => {
    const args = ['first\nsecond', '', ' repeated ']
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ updateCustomServer })
    await act(async () =>
      root.render(
        <ConnectorAddForm
          editServer={{ ...editServer, args }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    )
    setValue('Display name', 'Renamed')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )!
    await act(async () => save.click())
    expect(updateCustomServer).toHaveBeenCalledWith(expect.objectContaining({ args }))
  })

  it('clears a saved empty argument when Delete is pressed in the empty field', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ updateCustomServer })
    await act(async () =>
      root.render(
        <ConnectorAddForm
          editServer={{ ...editServer, args: [''] }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    )
    const field = document.body.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Arguments"]'
    )!
    expect(field.value).toBe('')
    act(() => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })))
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )!
    await act(async () => save.click())
    expect(updateCustomServer).toHaveBeenCalledWith(expect.objectContaining({ args: [] }))
  })

  it('omits unavailable argv when it has not been edited', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ updateCustomServer })
    await act(async () =>
      root.render(
        <ConnectorAddForm
          editServer={{ ...editServer, args: undefined }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    )
    setValue('Display name', 'Renamed')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )!
    await act(async () => save.click())
    expect(updateCustomServer.mock.calls[0][0].args).toBeUndefined()
  })

  it('pre-fills fields, locks the name, and updates on save', async () => {
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      updateCustomServer: vi.fn().mockResolvedValue(undefined)
    })
    const onDone = vi.fn()
    act(() => {
      root.render(<ConnectorAddForm editServer={editServer} onDone={onDone} onCancel={vi.fn()} />)
    })

    const nameInput = document.body.querySelector<HTMLInputElement>('[aria-label="Connector name"]')
    expect(nameInput?.value).toBe('my-mem')
    expect(nameInput?.disabled).toBe(true) // name is immutable and visibly disabled
    const idInput = document.body.querySelector<HTMLInputElement>('[aria-label="Connector ID"]')
    expect(idInput?.value).toBe('srv-1')
    expect(idInput?.disabled).toBe(true)
    const displayNameInput = document.body.querySelector<HTMLInputElement>(
      '[aria-label="Display name"]'
    )
    expect(displayNameInput?.value).toBe('my-mem')
    expect(displayNameInput?.readOnly).toBe(false)
    // The command Select shows the pre-filled runtime.
    expect(document.body.querySelector('[aria-label="Command"]')?.textContent).toContain('npx')

    // Edit a non-secret field.
    setValue('Display name', 'My Memory')
    setValue('Description', 'Updated memory')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Save changes'
    )
    expect(save).not.toBeUndefined()

    await act(async () => {
      save?.click()
    })

    expect(useSettingsStore.getState().updateCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'srv-1',
        displayName: 'My Memory',
        transport: 'stdio',
        command: 'npx',
        description: 'Updated memory'
      })
    )
    // No `name` is sent on edit — the name is immutable.
    const call = (useSettingsStore.getState().updateCustomServer as ReturnType<typeof vi.fn>).mock
      .calls[0][0]
    expect(call).not.toHaveProperty('name')
    expect(onDone).toHaveBeenCalled()
  })

  it('shows saved environment names and can explicitly clear them', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ ...createInitialSettingsState(), updateCustomServer })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            ...editServer,
            hasEnv: true,
            environmentNames: ['API_TOKEN', 'ORG_ID']
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    openAdvancedSettings()
    expect(document.body.textContent).toContain('API_TOKEN, ORG_ID')
    selectOption('Environment variable action', 'Clear saved variables')

    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    await act(async () => save?.click())

    expect(updateCustomServer).toHaveBeenCalledWith(expect.objectContaining({ env: {} }))
  })

  it('rebinds saved environment variables through device Credentials', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      deviceCredentials: [staticCredential],
      updateCustomServer
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{ ...editServer, hasEnv: true, environmentNames: ['API_TOKEN'] }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    openAdvancedSettings()
    selectOption('Environment variable action', 'Replace saved variables')
    setValue('Environment variables', 'API_TOKEN=')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    expect(document.body.querySelector('[aria-label="Credential for API_TOKEN"]')).not.toBeNull()
    expect(save?.disabled).toBe(true)

    selectOption('Credential for API_TOKEN', 'Example API token')
    expect(save?.disabled).toBe(false)
    await act(async () => save?.click())

    expect(updateCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: editServer.id,
        envCredentialIds: { API_TOKEN: staticCredential.id }
      })
    )
    expect(updateCustomServer.mock.calls[0]?.[0]).not.toHaveProperty('env')
  })

  it('preserves named environment variables when their encrypted values are unavailable', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ ...createInitialSettingsState(), updateCustomServer })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            ...editServer,
            hasEnv: false,
            environmentNames: ['API_TOKEN']
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    openAdvancedSettings()
    expect(document.body.textContent).toContain('API_TOKEN')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    await act(async () => save?.click())

    const request = updateCustomServer.mock.calls[0]?.[0]
    expect(request).not.toHaveProperty('env')
  })

  it('reports malformed environment lines instead of silently dropping them', () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Memory')
    openAdvancedSettings()
    setValue('Environment variables', 'GOOD=value\nBROKEN')
    checkTrust()

    expect(document.body.textContent).toContain('Line 2: use KEY=.')
    expect(addButton()?.disabled).toBe(true)
  })

  it('reports malformed header lines instead of silently dropping them', () => {
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    setValue('Display name', 'Remote memory')
    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'Static headers')
    setValue('Headers', 'Authorization: Bearer secret\nBROKEN')
    checkTrust()

    expect(document.body.textContent).toContain('Line 2: use Name: Value.')
    expect(addButton()?.disabled).toBe(true)
  })

  it('reports duplicate environment names instead of overwriting them', () => {
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Memory')
    openAdvancedSettings()
    setValue('Environment variables', 'API_TOKEN=first\nAPI_TOKEN=second')
    checkTrust()

    expect(document.body.textContent).toContain('Line 2: API_TOKEN is duplicated.')
    expect(addButton()?.disabled).toBe(true)
  })

  it('reports environment names that collide case-insensitively on Windows', () => {
    const originalApi = window.api
    window.api = { ...originalApi, platform: 'win32' } as Window['api']
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Memory')
    openAdvancedSettings()
    setValue('Environment variables', 'API_TOKEN=first\napi_token=second')
    checkTrust()

    expect(document.body.textContent).toContain('Line 2: api_token is duplicated.')
    expect(addButton()?.disabled).toBe(true)
    window.api = originalApi
  })

  it('keeps case-distinct environment names valid on Unix', () => {
    const originalApi = window.api
    window.api = { ...originalApi, platform: 'darwin' } as Window['api']
    useSettingsStore.setState({
      deviceCredentials: [
        staticCredential,
        { ...staticCredential, id: 'credential-static-2', displayName: 'Second API token' }
      ]
    })
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Memory')
    openAdvancedSettings()
    setValue('Environment variables', 'API_TOKEN=first\napi_token=second')
    selectOption('Credential for API_TOKEN', 'Example API token')
    selectOption('Credential for api_token', 'Second API token')
    checkTrust()

    expect(document.body.textContent).not.toContain('Line 2: api_token is duplicated.')
    window.api = originalApi
  })

  it('reports duplicate header names instead of overwriting them', () => {
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })
    setValue('Display name', 'Remote memory')
    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'Static headers')
    setValue('Headers', 'Authorization: first\nAuthorization: second')
    checkTrust()

    expect(document.body.textContent).toContain('Line 2: Authorization is duplicated.')
    expect(addButton()?.disabled).toBe(true)
  })

  it('requires stored credential bindings instead of accepting inline environment secrets', () => {
    useSettingsStore.setState({ encryptionAvailable: false })
    act(() => {
      root.render(<ConnectorAddForm initialTransport="local" onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    setValue('Display name', 'Local memory')
    openAdvancedSettings()
    setValue('Environment variables', 'API_TOKEN=secret')
    checkTrust()

    expect(document.body.textContent).not.toContain('Secure credential storage is unavailable')
    expect(addButton()?.disabled).toBe(true)
  })

  it('requires stored credential bindings instead of accepting inline header secrets', () => {
    useSettingsStore.setState({ encryptionAvailable: false })
    act(() => {
      root.render(
        <ConnectorAddForm initialTransport="remote" onDone={vi.fn()} onCancel={vi.fn()} />
      )
    })

    setValue('Display name', 'Remote memory')
    setValue('Server URL', 'https://mcp.example.test')
    openAdvancedSettings()
    selectOption('Authentication', 'Static headers')
    setValue('Headers', 'Authorization: Bearer secret')
    checkTrust()

    expect(document.body.textContent).not.toContain('Secure credential storage is unavailable')
    expect(addButton()?.disabled).toBe(true)
  })

  it('keeps a legacy Connector editable when its name matches another stored ID', () => {
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      customServers: [
        editServer,
        {
          ...editServer,
          id: 'my-mem',
          name: 'other-server',
          displayName: 'Other server'
        }
      ],
      updateCustomServer: vi.fn().mockResolvedValue(undefined)
    })
    act(() => {
      root.render(<ConnectorAddForm editServer={editServer} onDone={vi.fn()} onCancel={vi.fn()} />)
    })

    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    expect(document.body.textContent).not.toContain(
      'A custom Connector with this name already exists.'
    )
    expect(save?.disabled).toBe(false)
  })

  it('reveals a stored Connector name error instead of hiding it in Advanced settings', () => {
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      connectors: [
        {
          id: 'my-mem',
          name: 'my-mem',
          displayName: 'Built-in memory',
          description: 'Built-in memory connector.',
          sources: ['Open-Science'],
          requiresNcbi: false,
          enabled: true,
          autoAllow: false,
          group: 'featured'
        }
      ]
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{ ...editServer, description: '', args: [] }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    expect(advancedButton()?.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[aria-label="Connector name"]')).not.toBeNull()
    expect(document.body.textContent).toContain('This name is reserved by a built-in Connector.')
  })

  it.each(['connected', 'disconnected'] as const)(
    'binds a %s shared credential when switching a remote server to OAuth',
    async (credentialStatus) => {
      const updateCustomServer = vi.fn().mockResolvedValue(undefined)
      const authenticateCustomServer = vi.fn().mockResolvedValue(undefined)
      const onDone = vi.fn()
      useSettingsStore.setState({
        ...createInitialSettingsState(),
        deviceCredentials: [{ ...oauthCredential, status: credentialStatus }],
        updateCustomServer,
        authenticateCustomServer
      })
      act(() => {
        root.render(
          <ConnectorAddForm
            editServer={{
              id: 'remote-1',
              name: 'remote',
              displayName: 'Remote',
              transport: 'streamable_http',
              enabled: true,
              url: 'https://mcp.example.test',
              hasHeaders: true
            }}
            onDone={onDone}
            onCancel={vi.fn()}
          />
        )
      })

      selectOption('Authentication', 'OAuth')
      expect(document.body.querySelector('[aria-label="OAuth credential"]')).not.toBeNull()
      selectOption('OAuth credential', 'Example OAuth')
      const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Save changes'
      )
      await act(async () => save?.click())

      expect(updateCustomServer).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'remote-1',
          headers: {},
          oauthCredentialId: oauthCredential.id
        })
      )
      if (credentialStatus === 'connected') {
        expect(authenticateCustomServer).not.toHaveBeenCalled()
      } else {
        expect(authenticateCustomServer).toHaveBeenCalledWith({ id: 'remote-1' })
      }
      expect(onDone).toHaveBeenCalledOnce()
    }
  )

  it('preselects the shared OAuth credential on Configure', () => {
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      deviceCredentials: [oauthCredential]
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            id: 'remote-shared',
            name: 'remote-shared',
            displayName: 'Remote shared',
            transport: 'streamable_http',
            enabled: true,
            url: 'https://mcp.example.test',
            oauthCredentialId: oauthCredential.id,
            oauth: { ...oauthCredential.oauth, hasTokens: true, sharedCredential: true }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    expect(document.body.querySelector('[aria-label="OAuth credential"]')?.textContent).toContain(
      'Example OAuth'
    )
    expect(
      document.body.querySelector('[aria-label="OAuth scopes"]')?.closest('.hidden')
    ).not.toBeNull()
  })

  it('preserves shared header bindings when their values are unavailable and untouched', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ ...createInitialSettingsState(), updateCustomServer })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            id: 'remote-shared-header',
            name: 'remote-shared-header',
            displayName: 'Remote shared header',
            transport: 'streamable_http',
            enabled: true,
            url: 'https://mcp.example.test',
            hasHeaders: false,
            headerNames: ['Authorization'],
            availability: 'credential_unavailable'
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    setValue('Display name', 'Renamed shared header')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    await act(async () => save?.click())

    const request = updateCustomServer.mock.calls[0]?.[0]
    expect(request).toMatchObject({
      id: 'remote-shared-header',
      displayName: 'Renamed shared header'
    })
    expect(request).not.toHaveProperty('headers')
  })

  it('replaces saved headers with device credential bindings', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    const replacement = {
      ...staticCredential,
      id: 'credential-static-2',
      displayName: 'Second API token'
    }
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      deviceCredentials: [staticCredential, replacement],
      updateCustomServer
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            id: 'remote-shared-header',
            name: 'remote-shared-header',
            displayName: 'Remote shared header',
            transport: 'streamable_http',
            enabled: true,
            url: 'https://mcp.example.test',
            hasHeaders: true,
            headerNames: ['Authorization']
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    selectOption('Header credential action', 'Replace saved headers')
    setValue('Headers', 'Authorization:')
    selectOption('Credential for Authorization', 'Second API token')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    await act(async () => save?.click())

    expect(updateCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'remote-shared-header',
        headerCredentialIds: { Authorization: replacement.id }
      })
    )
    expect(updateCustomServer.mock.calls[0]?.[0]).not.toHaveProperty('headers')
  })

  it('clears saved header bindings explicitly', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ ...createInitialSettingsState(), updateCustomServer })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            id: 'remote-shared-header',
            name: 'remote-shared-header',
            displayName: 'Remote shared header',
            transport: 'streamable_http',
            enabled: true,
            url: 'https://mcp.example.test',
            hasHeaders: true,
            headerNames: ['Authorization']
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    selectOption('Header credential action', 'Clear saved headers')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    await act(async () => save?.click())

    expect(updateCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'remote-shared-header', headers: {} })
    )
    expect(updateCustomServer.mock.calls[0]?.[0]).not.toHaveProperty('headerCredentialIds')
  })

  it('clears OAuth state when switching a remote server to static headers', async () => {
    const updateCustomServer = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      encryptionAvailable: true,
      deviceCredentials: [staticCredential],
      updateCustomServer
    })
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            id: 'remote-1',
            name: 'remote',
            displayName: 'Remote',
            transport: 'streamable_http',
            enabled: true,
            url: 'https://mcp.example.test',
            oauth: { hasTokens: true }
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    selectOption('Authentication', 'Static headers')
    setValue('Headers', 'Authorization:')
    selectOption('Credential for Authorization', 'Example API token')
    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save changes'
    )
    await act(async () => save?.click())

    expect(updateCustomServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'remote-1',
        headerCredentialIds: { Authorization: staticCredential.id },
        oauth: null
      })
    )
  })

  it.each(['os', 'file'] as const)(
    'keeps and accurately describes a saved OAuth client secret in %s mode',
    async (credentialStore) => {
      const updateCustomServer = vi.fn().mockResolvedValue(undefined)
      useSettingsStore.setState({
        ...createInitialSettingsState(),
        updateCustomServer,
        credentialStore
      })
      const oauthServer = {
        id: 'remote-static',
        name: 'remote-static',
        displayName: 'Remote static',
        transport: 'streamable_http' as const,
        enabled: false,
        url: 'https://mcp.example.test',
        oauth: {
          authorizationServerUrl: 'https://auth.example.test',
          clientId: 'registered-client',
          hasTokens: false,
          hasClientSecret: true
        }
      }
      act(() => {
        root.render(
          <ConnectorAddForm editServer={oauthServer} onDone={vi.fn()} onCancel={vi.fn()} />
        )
      })

      expect(document.body.textContent?.includes('A client secret is saved securely.')).toBe(
        credentialStore === 'os'
      )
      expect(
        document.body.textContent?.includes('stored unencrypted in local application files')
      ).toBe(credentialStore === 'file')

      const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Save changes'
      )
      await act(async () => save?.click())
      expect(updateCustomServer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          oauth: expect.not.objectContaining({ clientSecret: expect.anything() })
        })
      )

      updateCustomServer.mockClear()
      setValue('Client secret', 'replacement-that-must-not-be-saved')
      const remove = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Remove saved client secret'
      )
      act(() => remove?.click())
      await act(async () => save?.click())
      expect(updateCustomServer).toHaveBeenCalledWith(
        expect.objectContaining({ oauth: expect.objectContaining({ clientSecret: null }) })
      )
    }
  )

  it('shows None without a headers field for a remote server that has no authentication', () => {
    act(() => {
      root.render(
        <ConnectorAddForm
          editServer={{
            id: 'remote-1',
            name: 'remote',
            displayName: 'Remote',
            transport: 'streamable_http',
            enabled: true,
            url: 'https://mcp.example.test',
            hasHeaders: false
          }}
          onDone={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    })

    expect(advancedButton()?.getAttribute('aria-expanded')).toBe('false')
    openAdvancedSettings()

    expect(document.body.querySelector('[aria-label="Authentication"]')?.textContent).toContain(
      'None'
    )
    expect(document.body.querySelector('[aria-label="Headers"]')).toBeNull()
  })
})

describe('Connector draft leave state', () => {
  it('tracks changes and reversions without treating detail expansion as an edit', async () => {
    const onLeaveStateChange = vi.fn()
    await act(async () =>
      root.render(
        <ConnectorAddForm
          initialTransport="remote"
          onDone={vi.fn()}
          onCancel={vi.fn()}
          onLeaveStateChange={onLeaveStateChange}
        />
      )
    )
    expect(onLeaveStateChange).toHaveBeenLastCalledWith({ dirty: false, busy: false })
    setValue('Display name', 'Research source')
    expect(onLeaveStateChange).toHaveBeenLastCalledWith({ dirty: true, busy: false })
    setValue('Display name', '')
    expect(onLeaveStateChange).toHaveBeenLastCalledWith({ dirty: false, busy: false })
  })
})

it.each(['closed', 'replaced'] as const)(
  'does not clear another editor guard or navigate after a pending Connector save is %s',
  async (exit) => {
    let resolve!: () => void
    const add = vi.fn(
      () =>
        new Promise<void>((done) => {
          resolve = done
        })
    )
    useSettingsStore.setState({ addCustomServer: add as never })
    const onDone = vi.fn()
    const onLeaveStateChange = vi.fn()
    const render = (key: string, active = true): void =>
      root.render(
        <ConnectorAddForm
          key={key}
          active={active}
          initialTransport="remote"
          onDone={onDone}
          onCancel={vi.fn()}
          onLeaveStateChange={onLeaveStateChange}
        />
      )
    await act(async () => render('old'))
    setValue('Display name', 'Saved research server')
    setValue('Server URL', 'https://example.com/mcp')
    checkTrust()
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.trim() === 'Add connector')!
        .click()
    )
    expect(add).toHaveBeenCalledOnce()
    expect(onLeaveStateChange).toHaveBeenLastCalledWith({ dirty: true, busy: true })
    await act(async () => render(exit === 'closed' ? 'old' : 'new', exit !== 'closed'))
    if (exit === 'replaced') setValue('Display name', 'New draft')
    onLeaveStateChange.mockClear()
    await act(async () => resolve())
    expect(onLeaveStateChange).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    if (exit === 'replaced')
      expect(document.querySelector<HTMLInputElement>('[aria-label="Display name"]')?.value).toBe(
        'New draft'
      )
  }
)

it.each(['refresh', 'save-race'] as const)(
  'preserves an edited Connector draft when deletion is detected by %s',
  async (deletion) => {
    const server = {
      id: 'custom-server-uuid',
      name: 'my-mcp',
      displayName: 'My MCP',
      transport: 'stdio' as const,
      enabled: true,
      command: 'npx'
    }
    const update = vi
      .fn()
      .mockRejectedValue(new Error('Unknown custom connector: custom-server-uuid'))
    const add = vi.fn()
    const onDone = vi.fn()
    const originalUpdate = useSettingsStore.getState().updateCustomServer
    useSettingsStore.setState({ updateCustomServer: update, addCustomServer: add })
    const render = (present: boolean): void =>
      root.render(
        <ConnectorAddForm
          editServerId={server.id}
          editServer={present ? server : undefined}
          onDone={onDone}
          onCancel={vi.fn()}
        />
      )
    try {
      await act(async () => render(true))
      setValue('Display name', 'Unsaved research server')
      if (deletion === 'refresh') await act(async () => render(false))
      const save = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent?.trim() === 'Save changes'
      )!
      if (deletion === 'refresh') {
        expect(save.disabled).toBe(true)
        expect(document.body.textContent).toContain(
          'This Connector no longer exists. Your draft has not been saved.'
        )
        expect(update).not.toHaveBeenCalled()
      } else {
        await act(async () => save.click())
        expect(update).toHaveBeenCalledWith(
          expect.objectContaining({ id: server.id, displayName: 'Unsaved research server' })
        )
        expect(document.body.textContent).toContain('Unknown custom connector: custom-server-uuid')
      }
      expect(document.querySelector<HTMLInputElement>('[aria-label="Display name"]')?.value).toBe(
        'Unsaved research server'
      )
      expect(add).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
    } finally {
      useSettingsStore.setState({ updateCustomServer: originalUpdate })
    }
  }
)

it('retains Connector fields when the parent returns from nested credential creation', async () => {
  const onCredentialViewChange = vi.fn()
  const render = (credentialViewOpen: boolean): void =>
    root.render(
      <ConnectorAddForm
        initialTransport="local"
        credentialViewOpen={credentialViewOpen}
        onCredentialViewChange={onCredentialViewChange}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />
    )
  await act(async () => render(false))
  setValue('Display name', 'Draft research server')
  openAdvancedSettings()
  setValue('Variable name', 'API_TOKEN')
  selectOption('Credential for API_TOKEN', 'New credential')
  expect(onCredentialViewChange).toHaveBeenLastCalledWith(true)
  await act(async () => render(true))
  expect(document.querySelector('[aria-label="Display name"]')).toBeNull()
  await act(async () => render(false))
  expect(document.querySelector<HTMLInputElement>('[aria-label="Display name"]')?.value).toBe(
    'Draft research server'
  )
  expect(document.querySelector<HTMLInputElement>('[aria-label="Variable name"]')?.value).toBe(
    'API_TOKEN'
  )
})

it('resolves a custom Connector reference after the catalog finishes loading', async () => {
  let finish!: () => void
  const loadConnectors = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      })
  )
  useSettingsStore.setState({ connectorsLoaded: false, customServers: [], loadConnectors })
  const onNavigate = vi.fn()
  await act(async () =>
    root.render(
      <ConnectorResourcePanel
        view={{ kind: 'detail', id: 'research-connector' }}
        onNavigate={onNavigate}
        onCancel={vi.fn()}
      />
    )
  )
  expect(container.textContent).toContain('Loading Connectors')
  expect(onNavigate).not.toHaveBeenCalled()
  await act(async () => {
    useSettingsStore.setState({
      connectorsLoaded: true,
      customServers: [
        {
          id: 'custom-record',
          name: 'research-connector',
          displayName: 'Research',
          transport: 'stdio',
          enabled: true
        }
      ]
    })
    finish()
  })
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: 'edit', id: 'custom-record' })
  const onRetainedNavigate = vi.fn()
  await act(async () =>
    root.render(
      <ConnectorResourcePanel
        view={{ kind: 'detail', id: 'research-connector' }}
        onNavigate={onRetainedNavigate}
        onCancel={vi.fn()}
      />
    )
  )
  expect(onRetainedNavigate).not.toHaveBeenCalled()
})
