import { useRef } from 'react'
import { Upload, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from './ui/button'
import {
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

export function PackageAttachmentResourceTab({
  kind,
  resources,
  excluded,
  disabled,
  onToggle,
  onRemoveUpload,
  onUpload,
  onError
}: {
  kind: PackageResourceKind
  resources: (PackageResource | PackageResourceUpload)[]
  excluded: ReadonlySet<string>
  disabled: boolean
  onToggle: (key: string, selected: boolean) => void
  onRemoveUpload: (key: string) => void
  onUpload: (file: File) => void
  onError: (message: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <div className="shrink-0 p-2">
        <Button
          type="button"
          className="w-full"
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
          {resources.map((resource) => {
            const key = packageResourceKey(resource)
            return (
              <li key={key} className="flex min-h-8 items-center rounded-md bg-background">
                <label className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-2 py-1 text-xs">
                  <input
                    type="checkbox"
                    className="accent-primary"
                    checked={!excluded.has(key)}
                    disabled={disabled}
                    onChange={(event) => onToggle(key, event.currentTarget.checked)}
                  />
                  <span className="min-w-0 truncate" title={resource.name}>
                    {resource.name}
                  </span>
                </label>
                {'pendingId' in resource && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="mr-1"
                    aria-label={t('Remove {{name}}', { name: resource.name })}
                    disabled={disabled}
                    onClick={() => onRemoveUpload(key)}
                  >
                    <X aria-hidden="true" />
                  </Button>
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
