import { useId, useRef } from 'react'
import { Check, ChevronDown, FolderUp, Upload } from 'lucide-react'
import { Checkbox } from 'radix-ui'
import { useTranslation } from 'react-i18next'
import { DropdownMenuItem } from './ui/dropdown-menu'
import {
  SplitButton,
  SplitButtonContent,
  SplitButtonGroup,
  SplitButtonPrimary,
  SplitButtonTrigger
} from './ui/split-button'
import {
  attachmentItemContentClassName,
  attachmentItemRowClassName,
  PackageAttachmentRowText
} from './PackageAttachmentRow'
import { cn } from '@/lib/utils'
import {
  isLocalPackageResourceId,
  packageNoteResourceDestination,
  packageResourceKey,
  type PackageResource,
  type PackageResourceCandidate,
  type PackageResourceKind
} from '../../../shared/package-attachment'
import { packageResourceAccept } from '../../../shared/package-resource-input'
import { formatPackageBytes } from '../../../shared/session-package'
import { getFileExtension } from '../pages/workspace/preview-support'

export function PackageAttachmentResourceTab({
  kind,
  resources,
  excluded,
  renderRemoval,
  disabled,
  onToggle,
  onUpload
}: {
  kind: PackageResourceKind
  resources: (PackageResourceCandidate & { size?: number; fileName?: string })[]
  excluded: ReadonlySet<string>
  renderRemoval: (resource: PackageResource) => React.ReactNode
  disabled: boolean
  onToggle: (key: string, selected: boolean) => void
  onUpload: (selection: File | File[]) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const metadataIdPrefix = useId()
  const acceptedFormats = packageResourceAccept(kind)
  return (
    <>
      <div className="flex shrink-0 items-start p-2">
        <SplitButton disabled={disabled}>
          <SplitButtonGroup>
            <SplitButtonPrimary
              size="sm"
              className="h-auto min-h-7 shrink border-0 whitespace-normal"
              onClick={() => input.current?.click()}
            >
              <Upload aria-hidden="true" />
              {t('Upload local file')}
            </SplitButtonPrimary>
            <SplitButtonTrigger
              size="icon-sm"
              className="h-auto min-h-7 border-0"
              aria-label={t('Upload options')}
            >
              <ChevronDown className="size-3.5" aria-hidden="true" />
            </SplitButtonTrigger>
          </SplitButtonGroup>
          <SplitButtonContent matchWidth>
            <DropdownMenuItem onSelect={() => folderInput.current?.click()}>
              <FolderUp aria-hidden="true" />
              {t('Upload folder')}
            </DropdownMenuItem>
          </SplitButtonContent>
        </SplitButton>
        <input
          ref={input}
          type="file"
          accept={acceptedFormats}
          disabled={disabled}
          hidden
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) onUpload(file)
          }}
        />
        <input
          type="file"
          hidden
          disabled={disabled}
          ref={(element) => {
            folderInput.current = element
            element?.setAttribute('webkitdirectory', '')
          }}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            onUpload(files)
          }}
        />
      </div>
      {resources.length ? (
        <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-2 pb-2">
          {resources.map((resource, index) => {
            const key = packageResourceKey(resource)
            const included = !excluded.has(key)
            const metadataId = `${metadataIdPrefix}-${index}`
            const size = resource.size === undefined ? undefined : formatPackageBytes(resource.size)
            const packaging = resource.referenceOnly ? t('Reference only') : size
            const format =
              (resource.fileName && getFileExtension(resource.fileName).toUpperCase()) ||
              resource.archiveFormat
            const source = isLocalPackageResourceId(resource.id)
              ? t('Local upload')
              : t('From this session')
            return (
              <li
                key={key}
                tabIndex={-1}
                data-package-note-row={packageNoteResourceDestination(resource)}
                className={attachmentItemRowClassName}
              >
                <label
                  className={cn(
                    attachmentItemContentClassName,
                    'cursor-pointer has-[:disabled]:cursor-default'
                  )}
                >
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
                  <PackageAttachmentRowText
                    name={resource.name}
                    metadata={[packaging, format, source]}
                    metadataId={metadataId}
                  />
                </label>
                {renderRemoval(resource)}
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="px-3 pt-1 pb-2 text-xs text-muted-foreground">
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
