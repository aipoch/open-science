import { Eye, EyeOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

export const fieldLabelClassName = 'text-xs font-medium text-muted-foreground'

export function ModelServiceKey({
  id,
  value,
  stored,
  required,
  readOnly,
  maxLength,
  visible,
  setVisible,
  onChange
}: {
  id: string
  value: string
  stored?: string
  required: boolean
  readOnly?: boolean
  maxLength: number
  visible: boolean
  setVisible: (value: boolean) => void
  onChange: (value: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <>
      <Label className={fieldLabelClassName} htmlFor={id}>
        {t('API key')}
      </Label>
      <div className="relative">
        <Input
          id={id}
          type={readOnly || visible ? 'text' : 'password'}
          autoComplete="new-password"
          value={value}
          readOnly={readOnly}
          maxLength={maxLength}
          className="pe-9"
          placeholder={
            stored
              ? t('{{masked}} — leave blank to keep', { masked: stored })
              : required
                ? t('Paste API key')
                : t('Leave blank for a local server')
          }
          required={required}
          onChange={(event) => onChange(event.target.value)}
        />
        {!readOnly && (
          <button
            type="button"
            aria-label={visible ? t('Hide API key') : t('Show API key')}
            aria-pressed={visible}
            onClick={() => setVisible(!visible)}
            className="absolute inset-y-0 end-0 flex w-9 items-center justify-center rounded-e-lg text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
          >
            {visible ? (
              <EyeOff className="size-4" aria-hidden="true" />
            ) : (
              <Eye className="size-4" aria-hidden="true" />
            )}
          </button>
        )}
      </div>
    </>
  )
}
