import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RadioGroup } from 'radix-ui'
import { Calendar, ChevronLeft, ChevronRight, Clock3 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import {
  SCHEDULE_DATETIME_MAX,
  SCHEDULE_DATETIME_MIN,
  formatScheduleLocalDateTime,
  parseScheduleLocalDateTime
} from '../../../../../shared/schedule-time'

const inputShellClassName =
  'flex h-8 items-center rounded-lg border border-input bg-transparent transition-colors duration-150 motion-reduce:transition-none focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 has-[[aria-invalid=true]]:border-destructive has-[[aria-invalid=true]]:ring-3 has-[[aria-invalid=true]]:ring-destructive/20 has-[input:disabled]:bg-input/50 has-[input:disabled]:opacity-50 dark:bg-input/30 dark:has-[[aria-invalid=true]]:border-destructive/50 dark:has-[[aria-invalid=true]]:ring-destructive/40 dark:has-[input:disabled]:bg-input/80'

const innerInputClassName =
  'h-full min-w-0 flex-1 border-0 bg-transparent pr-0 tabular-nums shadow-none focus-visible:ring-0 [&::-webkit-calendar-picker-indicator]:hidden'

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function parseTimeParts(value: string): { hour: string; minute: string } {
  const match = /^(\d{2}):(\d{2})/.exec(value)
  if (!match) return { hour: '', minute: '' }
  const hourNum = Number(match[1])
  const minuteNum = Number(match[2])
  return {
    hour: hourNum >= 0 && hourNum <= 23 ? match[1] : '',
    minute: minuteNum >= 0 && minuteNum <= 59 ? match[2] : ''
  }
}

function ScheduleTimePickerColumns({
  hour,
  minute,
  minTime,
  onValueChange
}: {
  hour: string
  minute: string
  minTime?: string
  onValueChange: (value: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const listRefs = useRef<Array<HTMLDivElement | null>>([])
  const minParts = minTime ? parseTimeParts(minTime) : { hour: '', minute: '' }
  const minHour = minParts.hour ? Number(minParts.hour) : null
  const minMinute = minParts.minute ? Number(minParts.minute) : null
  const currentHour = Number(hour || '00')

  function emitTime(nextTime: string): void {
    onValueChange(minTime && nextTime < minTime ? minTime : nextTime)
  }

  useLayoutEffect(() => {
    for (const list of listRefs.current) {
      const checked = list?.querySelector<HTMLElement>('[data-state="checked"]')
      if (list && checked) {
        list.scrollTop = Math.max(0, checked.offsetTop - list.offsetTop - 64)
      }
    }
  }, [])

  return (
    <div className="grid min-h-0 flex-1 grid-cols-2 gap-2">
      {[
        { label: t('Hours'), count: 24, value: hour },
        { label: t('Minutes'), count: 60, value: minute }
      ].map((column, index) => (
        <div key={column.label} className="flex min-h-0 min-w-0 flex-col">
          <div className="shrink-0 pb-2 text-center text-xs text-muted-foreground">
            {column.label}
          </div>
          <RadioGroup.Root
            ref={(node) => {
              listRefs.current[index] = node
            }}
            aria-label={column.label}
            orientation="vertical"
            value={column.value}
            onValueChange={(part) =>
              emitTime(index === 0 ? `${part}:${minute || '00'}` : `${hour || '00'}:${part}`)
            }
            className="scrollbar-auto-hide min-h-0 max-h-44 flex-1 space-y-1 overflow-y-auto overscroll-contain"
          >
            {Array.from({ length: column.count }, (_, number) => {
              const part = pad2(number)
              const isDisabled =
                minHour !== null &&
                minMinute !== null &&
                (index === 0
                  ? number < minHour
                  : currentHour < minHour || (currentHour === minHour && number < minMinute))
              return (
                <RadioGroup.Item
                  key={part}
                  value={part}
                  disabled={isDisabled}
                  onFocus={() => {
                    if (!isDisabled) {
                      emitTime(
                        index === 0 ? `${part}:${minute || '00'}` : `${hour || '00'}:${part}`
                      )
                    }
                  }}
                  className="relative flex h-8 w-full shrink-0 items-center justify-center rounded-md text-sm tabular-nums hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 data-[state=checked]:bg-primary/10 data-[state=checked]:font-semibold data-[state=checked]:text-primary"
                >
                  {part}
                </RadioGroup.Item>
              )
            })}
          </RadioGroup.Root>
        </div>
      ))}
    </div>
  )
}

export function ScheduleTimeInput({
  value,
  onValueChange,
  portalContainer,
  className,
  disabled,
  ...props
}: Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'type'> & {
  value: string
  onValueChange: (value: string) => void
  portalContainer?: HTMLElement | null
}): React.JSX.Element {
  const { t } = useTranslation()
  const { hour, minute } = parseTimeParts(value)
  return (
    <div className={cn(inputShellClassName, className)}>
      <Input
        {...props}
        type="time"
        disabled={disabled}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        className={cn(innerInputClassName, 'min-w-[6.25rem]')}
      />
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled}
            className="mr-1 shrink-0"
            aria-label={t('Choose time')}
          >
            <Clock3 className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverPanel
          layout="custom"
          container={portalContainer}
          align="end"
          className="flex max-h-[var(--radix-popover-content-available-height)] w-40 flex-col overflow-hidden p-2"
          aria-label={t('Choose time')}
        >
          <ScheduleTimePickerColumns
            hour={hour || '00'}
            minute={minute || '00'}
            onValueChange={onValueChange}
          />
        </PopoverPanel>
      </Popover>
    </div>
  )
}

type YearMonth = { year: number; month: number }

function clampYearMonth(year: number, month: number, minMonth: YearMonth): YearMonth {
  if (year < minMonth.year || (year === minMonth.year && month < minMonth.month)) {
    return minMonth
  }
  if (year > 9999) return { year: 9999, month: 12 }
  return { year, month }
}

function shiftMonth(current: YearMonth, delta: number, minMonth: YearMonth): YearMonth {
  const total = current.year * 12 + (current.month - 1) + delta
  const year = Math.floor(total / 12)
  const month = (total % 12) + 1
  return clampYearMonth(year, month, minMonth)
}

function buildCalendarCells(
  year: number,
  month: number,
  minDateKey: string
): Array<{
  year: number
  month: number
  day: number
  inMonth: boolean
  disabled: boolean
  dateKey: string
}> {
  const firstDayWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  const startUtc = Date.UTC(year, month - 1, 1 - firstDayWeekday)
  const cells = []
  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(startUtc + i * 86_400_000)
    const cellYear = cellDate.getUTCFullYear()
    const cellMonth = cellDate.getUTCMonth() + 1
    const cellDay = cellDate.getUTCDate()
    const dateKey = `${String(cellYear).padStart(4, '0')}-${pad2(cellMonth)}-${pad2(cellDay)}`
    cells.push({
      year: cellYear,
      month: cellMonth,
      day: cellDay,
      inMonth: cellYear === year && cellMonth === month,
      disabled: cellYear > 9999 || dateKey < minDateKey,
      dateKey
    })
  }
  return cells
}

export function ScheduleDateTimeInput({
  value,
  onValueChange,
  zone,
  defaultDateTime,
  portalContainer,
  pickerDisabled,
  className,
  disabled,
  min,
  max,
  ...props
}: Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'type'> & {
  value: string
  onValueChange: (value: string) => void
  zone: string
  defaultDateTime?: string
  portalContainer?: HTMLElement | null
  pickerDisabled?: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const parsed = parseScheduleLocalDateTime(value)
  const zoneMin = formatScheduleLocalDateTime(0, zone) || SCHEDULE_DATETIME_MIN
  const customMin = typeof min === 'string' && parseScheduleLocalDateTime(min) ? min : null
  const effectiveMin = customMin && customMin > zoneMin ? customMin : zoneMin
  const minParts = parseScheduleLocalDateTime(effectiveMin) ?? {
    year: 1970,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0
  }
  const minMonth: YearMonth = { year: minParts.year, month: minParts.month }
  const minDateKey = `${String(minParts.year).padStart(4, '0')}-${pad2(minParts.month)}-${pad2(minParts.day)}`
  const minTime = `${pad2(minParts.hour)}:${pad2(minParts.minute)}`
  const [open, setOpen] = useState(false)
  const [todayInstant, setTodayInstant] = useState(() => Date.now())
  const todayParts = parseScheduleLocalDateTime(formatScheduleLocalDateTime(todayInstant, zone))
  const fallbackParts = parseScheduleLocalDateTime(defaultDateTime ?? '') ?? todayParts

  const [viewMonth, setViewMonth] = useState<YearMonth>(() =>
    clampYearMonth(
      parsed?.year ?? fallbackParts?.year ?? 2026,
      parsed?.month ?? fallbackParts?.month ?? 1,
      minMonth
    )
  )

  const selectedDateKey = parsed
    ? `${String(parsed.year).padStart(4, '0')}-${pad2(parsed.month)}-${pad2(parsed.day)}`
    : ''
  const todayDateKey = todayParts
    ? `${String(todayParts.year).padStart(4, '0')}-${pad2(todayParts.month)}-${pad2(todayParts.day)}`
    : ''
  const defaultDateKey = fallbackParts
    ? `${String(fallbackParts.year).padStart(4, '0')}-${pad2(fallbackParts.month)}-${pad2(fallbackParts.day)}`
    : todayDateKey
  const defaultTime = fallbackParts
    ? `${pad2(fallbackParts.hour)}:${pad2(fallbackParts.minute)}`
    : '09:00'

  const hour = parsed ? pad2(parsed.hour) : fallbackParts ? pad2(fallbackParts.hour) : '09'
  const minute = parsed ? pad2(parsed.minute) : fallbackParts ? pad2(fallbackParts.minute) : '00'

  const cells = buildCalendarCells(viewMonth.year, viewMonth.month, minDateKey)
  const monthLabel = new Intl.DateTimeFormat(i18n.language, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(Date.UTC(viewMonth.year, viewMonth.month - 1, 1))

  const canPrevMonth =
    viewMonth.year > minMonth.year ||
    (viewMonth.year === minMonth.year && viewMonth.month > minMonth.month)
  const canNextMonth = viewMonth.year < 9999 || viewMonth.month < 12

  function handleOpenChange(nextOpen: boolean): void {
    if (nextOpen && pickerDisabled) return
    setOpen(nextOpen)
    if (nextOpen) {
      const currentNow = Date.now()
      setTodayInstant(currentNow)
      const anchor =
        parsed ??
        parseScheduleLocalDateTime(defaultDateTime ?? '') ??
        parseScheduleLocalDateTime(formatScheduleLocalDateTime(currentNow, zone))
      if (anchor) {
        setViewMonth(clampYearMonth(anchor.year, anchor.month, minMonth))
      }
    }
  }

  function selectDate(dateKey: string): void {
    if (pickerDisabled) return
    const timePart = parsed ? `${pad2(parsed.hour)}:${pad2(parsed.minute)}` : defaultTime
    const candidate = `${dateKey}T${timePart}`
    onValueChange(candidate < effectiveMin ? effectiveMin : candidate)
  }

  function selectTime(nextTime: string): void {
    if (pickerDisabled) return
    const datePart = selectedDateKey || defaultDateKey
    if (datePart) {
      const candidate = `${datePart}T${nextTime}`
      onValueChange(candidate < effectiveMin ? effectiveMin : candidate)
    }
  }

  function selectToday(): void {
    if (!todayParts || !todayDateKey) return
    setViewMonth(clampYearMonth(todayParts.year, todayParts.month, minMonth))
    selectDate(todayDateKey)
  }

  return (
    <div className={cn(inputShellClassName, className)}>
      <Input
        {...props}
        type="datetime-local"
        disabled={disabled}
        min={min ?? effectiveMin}
        max={max ?? SCHEDULE_DATETIME_MAX}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        className={innerInputClassName}
      />
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled || pickerDisabled}
            className="mr-1 shrink-0"
            aria-label={t('Choose date and time')}
          >
            <Calendar className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverPanel
          layout="custom"
          container={portalContainer}
          align="end"
          className="flex max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-2rem)] overflow-x-auto overflow-y-auto p-3"
          aria-label={t('Choose date and time')}
        >
          <div className="flex min-h-0 flex-col gap-3 min-[440px]:flex-row min-[440px]:items-stretch">
            <div className="flex w-full shrink-0 flex-col min-[440px]:w-[224px]">
              <div className="mb-2 flex items-center justify-between gap-1">
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  disabled={!canPrevMonth}
                  onClick={() => setViewMonth((current) => shiftMonth(current, -1, minMonth))}
                  aria-label={t('Previous month')}
                >
                  <ChevronLeft className="size-4" />
                </Button>
                <span className="text-xs font-medium text-foreground">{monthLabel}</span>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  disabled={!canNextMonth}
                  onClick={() => setViewMonth((current) => shiftMonth(current, 1, minMonth))}
                  aria-label={t('Next month')}
                >
                  <ChevronRight className="size-4" />
                </Button>
              </div>
              <div className="mb-1 grid grid-cols-7 text-center text-[11px] font-medium text-muted-foreground">
                {Array.from({ length: 7 }, (_, i) => (
                  <span key={i} className="py-1">
                    {new Intl.DateTimeFormat(i18n.language, {
                      weekday: 'narrow',
                      timeZone: 'UTC'
                    }).format(Date.UTC(2026, 10, 8 + i))}
                  </span>
                ))}
              </div>
              <div className="grid grid-cols-7 gap-y-0.5">
                {cells.map((cell) => {
                  const isSelected = cell.dateKey === selectedDateKey
                  const isToday = cell.dateKey === todayDateKey
                  return (
                    <button
                      key={cell.dateKey}
                      type="button"
                      disabled={cell.disabled}
                      aria-label={cell.dateKey}
                      aria-pressed={isSelected}
                      onClick={() => selectDate(cell.dateKey)}
                      className={cn(
                        'flex h-7 w-full items-center justify-center rounded-md text-xs tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40',
                        isSelected
                          ? 'bg-primary font-medium text-primary-foreground hover:bg-primary/90'
                          : isToday
                            ? 'border border-ring/60 font-medium text-foreground hover:bg-muted'
                            : cell.inMonth
                              ? 'text-foreground hover:bg-muted'
                              : 'text-muted-foreground/50 hover:bg-muted'
                      )}
                    >
                      {cell.day}
                    </button>
                  )
                })}
              </div>
              <div className="mt-2 flex justify-start border-t border-border pt-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={selectToday}
                  className="text-xs text-muted-foreground hover:text-foreground"
                >
                  {t('Today')}
                </Button>
              </div>
            </div>
            <div className="flex min-h-0 w-full shrink-0 flex-col border-t border-border pt-3 min-[440px]:w-36 min-[440px]:border-t-0 min-[440px]:border-l min-[440px]:pt-0 min-[440px]:pl-3">
              <ScheduleTimePickerColumns
                hour={hour}
                minute={minute}
                minTime={selectedDateKey === minDateKey ? minTime : undefined}
                onValueChange={selectTime}
              />
            </div>
          </div>
        </PopoverPanel>
      </Popover>
    </div>
  )
}
