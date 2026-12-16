import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { describeInvalidLocalPath, validateLocalPath } from '../../../shared/local-fs'
import { Alert } from '@/components/ui/alert'
import { Button } from './ui/button'
import * as Dialog from './ui/dialog'
import {
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from './ui/dialog-chrome'
import { Input } from './ui/input'

type HostPathButtonProps = {
  label: string
  title: string
  disabled?: boolean
  onSelect: (path: string) => void
}

export function HostPathButton({
  label,
  title,
  disabled,
  onSelect
}: HostPathButtonProps): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) {
          setValue('')
          setError('')
        }
      }}
    >
      <Dialog.Trigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={disabled}>
          {label}
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName('w-[min(440px,calc(100vw-2rem))]')}
          aria-describedby={undefined}
        >
          <Dialog.Title className={dialogTitleClassName}>{title}</Dialog.Title>
          <form
            className="mt-4 space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              event.stopPropagation()
              const path = value.trim()
              const invalid = validateLocalPath(path, window.api.platform)
              if (invalid) {
                setError(t(describeInvalidLocalPath(invalid, window.api.platform)))
                return
              }
              setOpen(false)
              onSelect(path)
            }}
          >
            <Input
              aria-label={t('Path')}
              spellCheck={false}
              placeholder={t('Path')}
              value={value}
              onChange={(event) => {
                setValue(event.target.value)
                setError('')
              }}
            />
            {error && <Alert level="warning" role="alert" title={error} />}
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button type="button" variant="outline">
                  {t('Cancel')}
                </Button>
              </Dialog.Close>
              <Button type="submit" disabled={disabled || !value.trim()}>
                {t('Select')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
