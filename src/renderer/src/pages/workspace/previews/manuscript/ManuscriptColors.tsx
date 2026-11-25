import { useTranslation } from 'react-i18next'

// Document colors (not application chrome). The two background rows are soft and strong tints.
const tones = [
  ['#777777', '#eeeeee', '#bbbbbb', '#adadad', '#383838', '#555555'],
  ['#c34045', '#ffbfc1', '#f99497', '#ff787e', '#65383b', '#95464b'],
  ['#af5c16', '#ffdaa8', '#ffc074', '#ffa55c', '#614932', '#825832'],
  ['#967218', '#fff1b2', '#f8da70', '#fbd65d', '#555033', '#74672f'],
  ['#168366', '#ade3c9', '#6dcca2', '#7cce85', '#35543a', '#467345'],
  ['#3776c9', '#bad9ff', '#88b9f6', '#83acfa', '#384968', '#49628e'],
  ['#8a53bc', '#e2c9ff', '#cda2f2', '#bc94f7', '#504062', '#71518a']
]

function matches(css: string, hex: string): boolean {
  const rgb = hex
    .slice(1)
    .match(/../g)
    ?.map((n) => parseInt(n, 16))
    .join(', ')
  return css === hex || css === `rgb(${rgb})`
}

export function ManuscriptColors({
  ink,
  fill,
  dark,
  apply,
  reset
}: {
  ink: string
  fill: string
  dark: boolean
  apply: (name: string, value: string) => void
  reset: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const names = [t('Gray'), t('Red'), t('Orange'), t('Yellow'), t('Green'), t('Blue'), t('Purple')]
  const colors = tones.map((row) => row.slice(dark ? 3 : 0, dark ? 6 : 3))
  const fontSwatches = [
    { name: t('Default'), value: 'inherit' },
    ...colors.map(([value], i) => ({ name: names[i], value }))
  ]
  const backgrounds = [
    { name: t('Transparent'), value: 'transparent' },
    ...colors.map(([, value], i) => ({ name: names[i], value })),
    { name: dark ? t('Black') : t('White'), value: dark ? '#222222' : '#ffffff' },
    ...colors.map(([, , value], i) => ({
      name: t('{{color}} (strong)', { color: names[i] }),
      value
    }))
  ]
  return (
    <>
      {(
        [
          ['foreColor', t('Text color'), fontSwatches],
          ['hiliteColor', t('Background color'), backgrounds]
        ] as const
      ).map(([cmd, heading, swatches]) => (
        <div key={cmd} role="group" aria-label={heading} className="ms-palette-group">
          <div className="ms-palette-heading">{heading}</div>
          <div className="ms-palette-grid">
            {swatches.map(({ name, value }) => {
              const font = cmd === 'foreColor'
              const selected =
                value === 'inherit'
                  ? !ink
                  : value === 'transparent'
                    ? !fill
                    : matches(font ? ink : fill, value)
              return (
                <button
                  type="button"
                  key={value}
                  className={value === 'transparent' ? 'ms-no-fill' : undefined}
                  aria-label={name}
                  title={name}
                  aria-pressed={selected}
                  style={font ? { color: value } : { backgroundColor: value }}
                  onClick={() => apply(cmd, value)}
                >
                  {font && <span aria-hidden="true" className="ms-glyph-a" />}
                </button>
              )
            })}
          </div>
        </div>
      ))}
      <button type="button" className="ms-reset-colors" onClick={reset}>
        {t('Reset colors')}
      </button>
    </>
  )
}
