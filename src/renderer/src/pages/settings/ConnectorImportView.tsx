import { ErrorNotice } from '@/components/error-notice'
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 */

import { AlertTriangle, FileJson, Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type {
  ConnectorTemplateDefinition,
  ConnectorTemplateDiagnostic,
  ConnectorTemplateSelectionResult
} from '../../../../shared/settings'
import { isDesktopRenderer } from '@/lib/interface-scale'
import { useSettingsStore } from '@/stores/settings-store'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../../../shared/settings-runtime'
import { FileDropOverlay } from '@/components/FileDropOverlay'
import { Button } from '@/components/ui/button'
import { useFileDropZone } from '@/hooks/useFileDropZone'
import { localizeConnectorError } from './connector-error-message'

type ConnectorImportViewProps = {
  onViewExisting?: (name: string) => void
  initialSelection?: ConnectorTemplateSelectionResult
  onUse: (definition: ConnectorTemplateDefinition) => void
  onCancel: () => void
}

const kb = (bytes: number): string => `${Math.round(bytes / 1024)} KB`

const diagnosticClassName = (diagnostic: ConnectorTemplateDiagnostic): string =>
  diagnostic.severity === 'warning'
    ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground'
    : 'text-destructive'

const transportLabel = (
  definition: ConnectorTemplateDefinition,
  t: (key: string) => string
): string =>
  definition.transport === 'stdio'
    ? t('Local command')
    : definition.transport === 'streamable_http'
      ? t('Streamable HTTP')
      : t('SSE')

export function ConnectorImportView({
  initialSelection,
  onViewExisting,
  onUse,
  onCancel
}: ConnectorImportViewProps): React.JSX.Element {
  const { t } = useTranslation()

  const fileInput = useRef<HTMLInputElement>(null)
  const [selection, setSelection] = useState<ConnectorTemplateSelectionResult | undefined>(
    initialSelection
  )
  const [selectedDefinitionIndex, setSelectedDefinitionIndex] = useState(0)
  const [selecting, setSelecting] = useState(false)
  const [error, setError] = useState<string>()

  const applySelection = async (file?: File): Promise<void> => {
    setSelecting(true)
    setError(undefined)
    try {
      const request = file && { fileName: file.name, contents: await file.text() }
      let result: ConnectorTemplateSelectionResult
      if (isDesktopRenderer()) {
        result = await window.api.settings.selectCustomServerTemplate(request)
      } else {
        if (!request) return
        const { parseConnectorTemplate } = await import('../../../../shared/connector-template')
        const { connectors, customServers } = useSettingsStore.getState()
        const preview = parseConnectorTemplate(request.contents, {
          existingNames: customServers.map((server) => server.name),
          bundledIds: connectors.map((connector) => connector.id)
        })
        result = { cancelled: false, fileName: request.fileName, preview }
      }
      if (!result.cancelled) {
        setSelection(result)
        setSelectedDefinitionIndex(0)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not validate the configuration.'))
    } finally {
      setSelecting(false)
    }
  }

  const handleFiles = async (files: File[]): Promise<void> => {
    if (selecting || files.length === 0) return
    setSelection(undefined)
    if (files.length !== 1) {
      setError(t('Choose one Connector configuration at a time.'))
      return
    }
    const file = files[0]
    if (!file.name.toLowerCase().endsWith('.json')) {
      setError(t('Connector configurations must be JSON files.'))
      return
    }
    if (file.size > CONNECTOR_TEMPLATE_MAX_BYTES) {
      setError(
        t('Connector configuration files must be {{size}} or smaller.', {
          size: kb(CONNECTOR_TEMPLATE_MAX_BYTES)
        })
      )
      return
    }
    await applySelection(file)
  }

  const { isDragging, dropZoneProps } = useFileDropZone({
    enabled: !selecting,
    onFiles: (files) => void handleFiles(files)
  })

  const preview = selection && !selection.cancelled ? selection.preview : undefined
  const definitions = preview?.definitions ?? (preview?.definition ? [preview.definition] : [])
  const definition = definitions[selectedDefinitionIndex]
  const secretNames = [
    ...(definition?.requiredSecrets?.environment ?? []),
    ...(definition?.requiredSecrets?.headers ?? [])
  ]

  return (
    <div className="p-5">
      <div className="flex w-full flex-col gap-5">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {t('Import Connector or MCP configuration')}
          </h2>
          <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">
            {t(
              'Import an Open-Science Connector or MCP client configuration. You will review one server and enter any required credentials before it is added.'
            )}
          </p>
        </div>

        {!isDesktopRenderer() && (
          <input
            ref={fileInput}
            hidden
            type="file"
            accept=".json,application/json"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void handleFiles([file])
            }}
          />
        )}
        {!initialSelection && (
          <button
            type="button"
            {...dropZoneProps}
            disabled={selecting}
            onClick={() =>
              isDesktopRenderer() ? void applySelection() : fileInput.current?.click()
            }
            className="relative flex w-full cursor-pointer flex-col items-center gap-3 rounded-lg border border-dashed border-border bg-muted/20 px-6 py-10 text-center transition-colors motion-reduce:transition-none hover:bg-muted/40 disabled:cursor-default disabled:opacity-60"
          >
            {isDragging ? (
              <FileDropOverlay label={t('Drop to validate')} className="rounded-lg" />
            ) : null}
            <span className="inline-flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <Upload className="size-5" aria-hidden="true" />
            </span>
            <span className="text-sm font-medium text-foreground">
              {selecting ? t('Validating…') : t('Drag and drop or click to choose')}
            </span>
            <span className="max-w-sm text-xs text-muted-foreground">
              {t(
                'Choose one .json file up to {{size}}. Credential values are never imported from the file.',
                { size: kb(CONNECTOR_TEMPLATE_MAX_BYTES) }
              )}
            </span>
          </button>
        )}

        {selection && !selection.cancelled ? (
          <p className="-mt-3 truncate text-center text-xs text-muted-foreground">
            {selection.fileName}
          </p>
        ) : null}

        {error ? <ErrorNotice inline role="alert" tone="amber" description={error} /> : null}

        {definition ? (
          <div>
            <div className="mb-2 flex items-center gap-2">
              <FileJson className="size-4 text-muted-foreground" aria-hidden="true" />
              <h3 className="text-sm font-medium text-foreground">{t('Configuration preview')}</h3>
            </div>
            {definitions.length > 1 ? (
              <label className="mb-3 grid gap-1.5 text-sm">
                <span className="font-medium text-foreground">{t('MCP server')}</span>
                <select
                  value={selectedDefinitionIndex}
                  onChange={(event) => setSelectedDefinitionIndex(Number(event.target.value))}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
                >
                  {definitions.map((item, index) => (
                    <option key={item.name} value={index}>
                      {item.displayName}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <dl className="divide-y divide-border border-y border-border text-sm">
              <div className="grid grid-cols-[8rem_1fr] gap-3 py-2.5">
                <dt className="text-muted-foreground">{t('Display name')}</dt>
                <dd className="min-w-0 break-words text-foreground">{definition.displayName}</dd>
              </div>
              <div className="grid grid-cols-[8rem_1fr] gap-3 py-2.5">
                <dt className="text-muted-foreground">{t('Connector ID')}</dt>
                <dd className="min-w-0 break-words text-foreground">{definition.name}</dd>
              </div>
              <div className="grid grid-cols-[8rem_1fr] gap-3 py-2.5">
                <dt className="text-muted-foreground">{t('Transport')}</dt>
                <dd className="text-foreground">{transportLabel(definition, t)}</dd>
              </div>
              <div className="grid grid-cols-[8rem_1fr] gap-3 py-2.5">
                <dt className="text-muted-foreground">
                  {definition.transport === 'stdio' ? t('Command') : t('Server URL')}
                </dt>
                <dd className="min-w-0 break-all font-mono text-xs text-foreground">
                  {definition.transport === 'stdio'
                    ? [definition.command, ...(definition.args ?? [])].filter(Boolean).join(' ')
                    : definition.url}
                </dd>
              </div>
              <div className="grid grid-cols-[8rem_1fr] gap-3 py-2.5">
                <dt className="text-muted-foreground">{t('Credentials')}</dt>
                <dd className="text-foreground">
                  {definition.oauth
                    ? t('OAuth browser sign-in after adding')
                    : secretNames.length
                      ? t('Enter locally: {{names}}', { names: secretNames.join(', ') })
                      : t('None declared')}
                </dd>
              </div>
            </dl>
          </div>
        ) : null}

        {preview?.diagnostics.length ? (
          <div className="space-y-2" aria-label={t('Configuration diagnostics')}>
            {preview.diagnostics.map((item) => (
              <div
                key={`${item.code}:${item.path ?? ''}`}
                className={`flex items-start gap-2 text-xs ${diagnosticClassName(item)}`}
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{localizeConnectorError(item.message, t)}</span>
                {onViewExisting && item.existingConnectorName && (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    aria-label={t('View details for {{name}}', {
                      name: item.existingConnectorName
                    })}
                    onClick={() => onViewExisting(item.existingConnectorName!)}
                  >
                    {t('View details')}
                  </Button>
                )}
              </div>
            ))}
          </div>
        ) : null}

        <div className={selection ? 'flex items-center justify-end gap-2' : 'text-center'}>
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t('Cancel')}
          </Button>
          {selection ? (
            <Button
              type="button"
              disabled={!preview?.ready || !definition}
              onClick={() => definition && onUse(definition)}
            >
              {t('Use configuration')}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
