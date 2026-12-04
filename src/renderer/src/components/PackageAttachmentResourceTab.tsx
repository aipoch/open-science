import { useId, useRef } from 'react'
import { Check, Upload, X } from 'lucide-react'
import { Checkbox } from 'radix-ui'
import { useTranslation } from 'react-i18next'
import { Button } from './ui/button'
import {
  isLocalPackageResourceId,
  packageResourceKey,
  type PackageResource,
  type PackageResourceKind,
  type PackageResourceUpload
} from '../../../shared/package-attachment'
import {
  packageResourceAccept,
  packageResourceInputLimit
} from '../../../shared/package-resource-input'
import { formatPackageBytes } from '../../../shared/session-package'
import { getFileExtension } from '../pages/workspace/preview-support'

export function PackageAttachmentResourceTab({
  kind,
  resources,
  excluded,
  renderSavedRemoval,
  disabled,
  onToggle,
  onRemove,
  onUpload,
  onError
}: {
  kind: PackageResourceKind
  resources: ((PackageResource & { size?: number; fileName?: string }) | PackageResourceUpload)[]
  excluded: ReadonlySet<string>
  renderSavedRemoval: (resource: PackageResource) => React.ReactNode
  disabled: boolean
  onToggle: (key: string, selected: boolean) => void
  onRemove: (key: string) => void
  onUpload: (file: File) => void
  onError: (message: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const metadataIdPrefix = useId()
  return (
    <>
      <div className="flex shrink-0 items-start p-2">
        <Button
          type="button"
          size="sm"
          className="h-auto min-h-7 max-w-full border-0 whitespace-normal"
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          <Upload aria-hidden="true" />
          {t('Upload local file')}
        </Button>
        <input
          ref={input}
          type="file"
          accept={packageResourceAccept(kind)}
          disabled={disabled}
          hidden
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (!file) return
            const limit = packageResourceInputLimit(kind, file.name)
            if (limit === undefined) {
              onError(t('This file format is not supported for this resource.'))
              return
            }
            if (file.size > limit) {
              onError(
                t('Choose a smaller file. The per-file limit is {{limit}}.', {
                  limit: formatPackageBytes(limit)
                })
              )
              return
            }
            onUpload(file)
          }}
        />
      </div>
      {resources.length ? (
        <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-2 pb-2">
          {resources.map((resource, index) => {
            const key = packageResourceKey(resource)
            const included = !excluded.has(key)
            const metadataId = `${metadataIdPrefix}-${index}`
            const size =
              resource.size === undefined
                ? t('Size unavailable')
                : formatPackageBytes(resource.size)
            const format = resource.fileName && getFileExtension(resource.fileName).toUpperCase()
            const source = isLocalPackageResourceId(resource.id)
              ? t('Local upload')
              : t('From this session')
            return (
              <li
                key={key}
                className="flex min-w-0 items-center rounded-md pe-1 transition-colors hover:bg-background motion-reduce:transition-none"
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 px-2 py-1 text-xs has-[:disabled]:cursor-default [@media(pointer:coarse)]:min-h-11">
                  <Checkbox.Root
                    aria-label={resource.name}
                    aria-describedby={metadataId}
                    className="grid size-3.5 shrink-0 place-items-center rounded-sm bg-background ring-1 ring-muted-foreground/70 ring-inset focus-visible:keyboard-focus disabled:opacity-50 data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground data-[state=checked]:ring-0 forced-colors:border"
                    checked={included}
                    disabled={disabled}
                    onCheckedChange={(checked) => onToggle(key, checked === true)}
                  >
                    <Checkbox.Indicator>
                      <Check className="size-3" aria-hidden="true" />
                    </Checkbox.Indicator>
                  </Checkbox.Root>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium" title={resource.name}>
                      {resource.name}
                    </span>
                    <span id={metadataId} className="block text-muted-foreground tabular-nums">
                      {[size, format, source].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </label>
                {'pendingId' in resource ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="text-muted-foreground [@media(pointer:coarse)]:size-11"
                    aria-label={t('Remove {{name}}', { name: resource.name })}
                    disabled={disabled}
                    onClick={() => onRemove(key)}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </Button>
                ) : (
                  renderSavedRemoval(resource)
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {
            {
              skill: t('No skills recorded in this session.'),
              connector: t('No connectors recorded in this session.'),
              specialist: t('No specialists recorded in this session.')
            }[kind]
          }
        </p>
      )}
    </>
  )
}
