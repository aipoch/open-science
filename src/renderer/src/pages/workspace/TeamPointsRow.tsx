import { formatDisplayNumber } from '@/lib/locale-format'
import { useSettingsStore } from '@/stores/settings-store'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

type PointsReference = string | readonly string[]

const TeamPointsValue = ({ reference }: { reference?: PointsReference }): React.JSX.Element => {
  const [points, setPoints] = useState<number>()
  useEffect(() => {
    if (!reference) return
    const lookup = window.api?.settings?.teamCallPoints
    if (!lookup) return
    let active = true
    // Moving across the chart should not start one request per bar.
    const timer = window.setTimeout(() => {
      void lookup(reference)
        .then((value) => {
          if (active) setPoints(value)
        })
        .catch(() => undefined)
    }, 150)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [reference])

  return (
    <span className="font-medium tabular-nums text-foreground">
      {points === undefined ? '—' : formatDisplayNumber(points, { maximumFractionDigits: 3 })}
    </span>
  )
}

export const TeamPointsRow = ({
  reference,
  className,
  wholeTurn
}: {
  reference?: PointsReference
  className?: string
  wholeTurn?: boolean
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const team = useSettingsStore((state) => state.team)
  if (team?.state !== 'authenticated' || !window.api?.settings?.teamCallPoints) return null

  return (
    <div className={className}>
      <div className="flex items-baseline justify-between gap-4">
        <span>{wholeTurn ? t('Team points used this turn') : t('Team points used')}</span>
        <TeamPointsValue
          key={JSON.stringify([team.serverUrl, team.orgId, team.accountId, reference])}
          reference={reference}
        />
      </div>
    </div>
  )
}
