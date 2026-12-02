import { useCallback, useState, type RefObject, type ReactElement } from 'react'
import { DropdownMenu as Menu, Popover } from 'radix-ui'
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Baseline,
  Bold,
  Check,
  ChevronDown,
  ChevronRight,
  Heading,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link2,
  Sparkles,
  Strikethrough,
  Type,
  Underline,
  type LucideIcon
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { ManuscriptBlockStyle } from './block-format'
import { ManuscriptLinkForm } from './ManuscriptLinkForm'
import { blockIcons as icons } from './block-icons'
import { alignCommands, markCommands } from './toolbar-commands'
import { ManuscriptColors } from './ManuscriptColors'

export type ToolbarPanel = 'format' | 'layout' | 'link' | 'color' | null
export type StyleChoice = { label: string; value: ManuscriptBlockStyle }
const alignIcons = [AlignLeft, AlignCenter, AlignRight, AlignJustify]
const markIcons = [Bold, Strikethrough, Italic, Underline]
type Props = {
  toolbarRef: RefObject<HTMLDivElement | null>
  block: ManuscriptBlockStyle | 'mixed' | null
  choices: StyleChoice[]
  marks: string[]
  panel: ToolbarPanel
  setPanel: (panel: ToolbarPanel) => void
  link: string | null
  ink: string
  fill: string
  dark: boolean
  indentState: { indent: boolean; outdent: boolean }
  markdownOnly?: boolean
  changeStyle: (style: ManuscriptBlockStyle) => void
  command: (name: string, value?: string) => void
  editLink: (value: string | null) => void
  restore: () => void
  askAI?: () => void
}

function Hint({ label, children }: { label: string; children: ReactElement }): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        asChild
        onFocus={(event) => {
          if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export default function ManuscriptToolbar({
  toolbarRef,
  block,
  choices,
  marks,
  panel,
  setPanel,
  link,
  ink,
  fill,
  dark,
  indentState,
  markdownOnly = false,
  changeStyle,
  command,
  editLink,
  restore,
  askAI
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const alignLabels = [t('Align left'), t('Align center'), t('Align right'), t('Justify')]
  const markLabels = [t('Bold'), t('Strikethrough'), t('Italic'), t('Underline')]
  const markEntries = markCommands
    .map((cmd, i) => ({ cmd, Icon: markIcons[i], label: markLabels[i] }))
    .filter(({ cmd }) => !markdownOnly || cmd !== 'underline')
  const index = alignCommands.findIndex((cmd) => marks.includes(cmd))
  const AlignIcon = alignIcons[Math.max(index, 0)]
  const BlockIcon = block && block !== 'mixed' ? icons[block] : Type
  const blockLabel = choices.find((choice) => choice.value === block)?.label ?? t('Mixed styles')
  // Portal into our own toolbar: menu/submenu and palette focus belong to the retained
  // selection, but their fixed Popper layers don't change the toolbar's measured footprint.
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const mountToolbar = useCallback(
    (node: HTMLDivElement | null) => {
      toolbarRef.current = node
      setContainer(node)
    },
    [toolbarRef]
  )
  const boundary = container?.closest<HTMLElement>('.ms-editor-viewport') ?? undefined
  const placement = {
    collisionBoundary: boundary,
    collisionPadding: 6,
    sideOffset: 5,
    align: 'start' as const
  }
  const menuTrigger = (
    label: string,
    Icon: LucideIcon,
    disabled = false,
    description?: string
  ): React.JSX.Element => (
    <Hint label={description ?? label}>
      <Menu.Trigger
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-description={description}
      >
        <Icon size={16} aria-hidden="true" />
        <ChevronDown size={12} aria-hidden="true" />
      </Menu.Trigger>
    </Hint>
  )
  const styleRow = (value: ManuscriptBlockStyle): React.JSX.Element => {
    const Icon = icons[value]
    return (
      <Menu.RadioItem
        key={value}
        value={value}
        className="ms-menu-item"
        onSelect={() => changeStyle(value)}
      >
        <Icon />
        <span>{choices.find((style) => style.value === value)?.label}</span>
        <Menu.ItemIndicator>
          <Check />
        </Menu.ItemIndicator>
      </Menu.RadioItem>
    )
  }
  // A command has already returned focus to the editor; never let the closing menu
  // move it back to a now-hidden trigger. Escape/cancel explicitly restores the range.
  const dismiss = {
    onCloseAutoFocus: (event: Event) => event.preventDefault(),
    onEscapeKeyDown: () => restore()
  }
  return (
    <TooltipProvider>
      <div
        ref={mountToolbar}
        hidden
        className="ms-editor-tools"
        data-link-dialog={panel === 'link' || undefined}
        role={panel === 'link' ? 'dialog' : 'toolbar'}
        aria-label={panel === 'link' ? t('Link') : t('Text formatting')}
      >
        {panel === 'link' ? (
          <ManuscriptLinkForm
            link={link}
            onApply={editLink}
            onCancel={() => {
              setPanel(null)
              restore()
            }}
          />
        ) : (
          <div className="ms-tool-row">
            {askAI && (
              <>
                <button
                  className="ms-tool-ai"
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={askAI}
                >
                  <Sparkles size={15} />
                  {t('Send to chat')}
                </button>
                <i className="ms-tool-divider" />
              </>
            )}
            <Menu.Root
              modal={false}
              open={panel === 'format'}
              onOpenChange={(open) => setPanel(open ? 'format' : null)}
            >
              {menuTrigger(t('Block style'), BlockIcon, !block, blockLabel)}
              <Menu.Portal container={container}>
                <Menu.Content
                  {...placement}
                  {...dismiss}
                  className="ms-tool-popup ms-tool-menu"
                  aria-label={t('Block style')}
                >
                  <Menu.RadioGroup value={block ?? ''}>
                    {(['p', 'h1', 'h2', 'h3'] as const).map(styleRow)}
                    <Menu.Sub>
                      <Menu.SubTrigger className="ms-menu-item">
                        <Heading />
                        <span>{t('More headings')}</span>
                        <ChevronRight />
                      </Menu.SubTrigger>
                      <Menu.Portal container={container}>
                        <Menu.SubContent {...placement} className="ms-tool-popup ms-tool-menu">
                          {(['h4', 'h5', 'h6'] as const).map(styleRow)}
                        </Menu.SubContent>
                      </Menu.Portal>
                    </Menu.Sub>
                    {(['ol', 'ul', 'task', 'pre'] as const).map(styleRow)}
                    <Menu.Separator className="ms-menu-sep" />
                    {styleRow('blockquote')}
                  </Menu.RadioGroup>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
            {!markdownOnly && (
              <Menu.Root
                modal={false}
                open={panel === 'layout'}
                onOpenChange={(open) => setPanel(open ? 'layout' : null)}
              >
                {menuTrigger(t('Alignment and indentation'), AlignIcon)}
                <Menu.Portal container={container}>
                  <Menu.Content
                    {...placement}
                    {...dismiss}
                    className="ms-tool-popup ms-tool-menu"
                    aria-label={t('Alignment and indentation')}
                  >
                    <Menu.RadioGroup value={alignCommands[index] ?? ''}>
                      {alignCommands.map((cmd, i) => {
                        const Icon = alignIcons[i]
                        return (
                          <Menu.RadioItem
                            key={cmd}
                            value={cmd}
                            className="ms-menu-item"
                            onSelect={() => command(cmd)}
                          >
                            <Icon />
                            <span>{alignLabels[i]}</span>
                            <Menu.ItemIndicator>
                              <Check />
                            </Menu.ItemIndicator>
                          </Menu.RadioItem>
                        )
                      })}
                    </Menu.RadioGroup>
                    <Menu.Separator className="ms-menu-sep" />
                    <Menu.Item
                      className="ms-menu-item"
                      disabled={!indentState.indent}
                      onSelect={() => command('indent')}
                    >
                      <IndentIncrease />
                      <span>{t('Increase indent')}</span>
                    </Menu.Item>
                    <Menu.Item
                      className="ms-menu-item"
                      disabled={!indentState.outdent}
                      onSelect={() => command('outdent')}
                    >
                      <IndentDecrease />
                      <span>{t('Decrease indent')}</span>
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            )}
            <i className="ms-tool-divider" />
            {markEntries.map(({ cmd, Icon, label }) => (
              <Hint key={cmd} label={label}>
                <button
                  type="button"
                  aria-label={label}
                  aria-pressed={marks.includes(cmd)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => command(cmd)}
                >
                  <Icon size={16} />
                </button>
              </Hint>
            ))}
            <Hint label={t('Link')}>
              <button
                type="button"
                aria-label={t('Link')}
                aria-haspopup="dialog"
                aria-pressed={link !== null}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setPanel('link')
                }}
              >
                <Link2 size={16} />
              </button>
            </Hint>
            {!markdownOnly && (
              <Popover.Root
                modal={false}
                open={panel === 'color'}
                onOpenChange={(open) => setPanel(open ? 'color' : null)}
              >
                <Hint label={t('Text and background color')}>
                  <Popover.Trigger type="button" aria-label={t('Text and background color')}>
                    <Baseline
                      size={17}
                      style={{ color: ink || undefined, backgroundColor: fill || undefined }}
                    />
                    <ChevronDown size={12} />
                  </Popover.Trigger>
                </Hint>
                <Popover.Portal container={container}>
                  <Popover.Content
                    {...placement}
                    {...dismiss}
                    align="end"
                    className="ms-tool-popup ms-color-popup"
                    aria-label={t('Text and background color')}
                  >
                    <ManuscriptColors
                      ink={ink}
                      fill={fill}
                      dark={dark}
                      apply={command}
                      reset={() => command('resetColors')}
                    />
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            )}
          </div>
        )}
      </div>
    </TooltipProvider>
  )
}
