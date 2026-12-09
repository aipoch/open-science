import type { ScheduleDraft, ScheduleRule } from './session-schedules'

export function scheduleEndExtended(previous: ScheduleDraft, next: ScheduleDraft): boolean {
  return previous.endAt !== undefined && (next.endAt === undefined || next.endAt > previous.endAt)
}

const dayMs = 86_400_000
const minuteMs = 60_000
const maxInstant = 8_640_000_000_000_000
const localDateTimePattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

export const SCHEDULE_DATETIME_MIN = '1970-01-01T00:00'
export const SCHEDULE_DATETIME_MAX = '9999-12-31T23:59'

export type ScheduleLocalDateTimeParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function parseScheduleLocalDateTime(local: string): ScheduleLocalDateTimeParts | null {
  const match = localDateTimePattern.exec(local)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  if (year < 1969 || year > 9999 || month < 1 || month > 12) return null
  if (day < 1 || day > daysInMonth(year, month)) return null
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { year, month, day, hour, minute }
}

function calendarParts(formatter: Intl.DateTimeFormat, instant: number): Record<string, string> {
  return Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, part.value]))
}

// Calendar arithmetic uses a UTC scalar for the wall clock. Offsets are resolved
// on both sides of a transition so a repeated local minute has a single identity.
function wallClock(formatter: Intl.DateTimeFormat, instant: number): number {
  const fields = calendarParts(formatter, instant)
  return Date.UTC(
    Number(fields.year),
    Number(fields.month) - 1,
    Number(fields.day),
    Number(fields.hour),
    Number(fields.minute)
  )
}

function calendarFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}
export function formatScheduleLocalDateTime(instant: number, zone: string): string {
  if (!Number.isFinite(instant) || instant < 0 || instant > maxInstant) return ''
  const fields = calendarParts(calendarFormatter(zone), instant)
  return `${fields.year.padStart(4, '0')}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}`
}
export function scheduleLocalInstants(local: string, zone: string): number[] {
  const parts = parseScheduleLocalDateTime(local)
  if (!parts) return []
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
  try {
    return matchingInstants(calendarFormatter(zone), wall).filter(
      (candidate) => candidate >= 0 && candidate <= maxInstant
    )
  } catch {
    return []
  }
}
function matchingInstants(formatter: Intl.DateTimeFormat, wall: number): number[] {
  const matches = []
  for (const probe of [wall - dayMs, wall, wall + dayMs]) {
    const candidate = wall - (wallClock(formatter, probe) - probe)
    if (wallClock(formatter, candidate) === wall) matches.push(candidate)
  }
  return [...new Set(matches)].sort((a, b) => a - b)
}

// Strictly after the supplied instant. Used by both editor previews and dispatch.
export function nextScheduleTime(rule: ScheduleRule, after: number): number | null {
  if (rule.kind === 'once') return rule.at > after ? rule.at : null
  if (rule.kind === 'interval') {
    const period = rule.minutes * minuteMs
    return rule.anchor + Math.max(0, Math.floor((after - rule.anchor) / period) + 1) * period
  }
  const formatter = calendarFormatter(rule.timeZone)
  const [hour, minute] = rule.time.split(':').map(Number)
  const today = Math.floor(wallClock(formatter, after) / dayMs) * dayMs
  // Two weeks includes a skipped DST day followed by the next weekly slot.
  for (let delta = 0; delta <= 14; delta++) {
    const day = today + delta * dayMs
    if (rule.kind === 'weekly' && !rule.weekdays.includes(new Date(day).getUTCDay())) continue
    const [due] = matchingInstants(formatter, day + (hour * 60 + minute) * minuteMs)
    if (due !== undefined && due > after) return due
  }
  return null
}
