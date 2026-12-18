import { FolderOpen, Upload } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

export function PackageDropOverlay({
  label,
  home = false,
  projectName
}: {
  label: string
  home?: boolean
  projectName?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div
      data-testid={home ? 'home-package-overlay' : 'workspace-package-overlay'}
      className={cn(
        'pointer-events-none absolute inset-0 z-40 overflow-hidden bg-bg-10/60 text-center text-foreground backdrop-blur-[1px]',
        home && 'motion-safe:animate-in motion-safe:fade-in motion-safe:duration-[140ms]'
      )}
    >
      <div className="absolute inset-0 bg-radial from-bg-10 from-15% via-bg-10/95 via-35% to-primary/5 to-80%" />
      <div
        role="status"
        className={cn(
          'absolute inset-[10px] flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-ring/70 p-4',
          // Desktop work panes already sit inside the shell's 10px vertical padding.
          !home && 'md:inset-y-0'
        )}
      >
        {home || projectName ? (
          <svg
            aria-hidden="true"
            className="h-24 w-28 text-primary"
            viewBox="0 0 116 96"
            fill="none"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeLinecap="round"
          >
            <ellipse
              cx="58"
              cy="88"
              rx="38"
              ry="4"
              fill="currentColor"
              opacity=".09"
              stroke="none"
            />
            <g strokeWidth="2.2">
              <path d="M25 47 58 30 91 47 58 65Z" fill="var(--bg-000)" />
              <path d="M25 47 58 30 91 47 58 65Z" fill="currentColor" fillOpacity=".16" />
              <g transform="rotate(-9 57 30)">
                <path d="M41 47V10Q41 5 46 5H67L77 15V48L58 59Z" fill="var(--bg-000)" />
                <path d="M67 5V13Q67 16 70 16H77" fill="currentColor" fillOpacity=".12" />
                <path d="M59 20V39M51 31 59 39 67 31" strokeWidth="3.3" />
              </g>
              <path
                d="M25 47V70Q25 73 28 75L55 88Q58 90 61 88L88 75Q91 73 91 70V47L58 62Z"
                fill="var(--bg-000)"
              />
              <path d="M25 47V70Q25 73 28 75L58 89V62Z" fill="currentColor" fillOpacity=".08" />
              <path d="M58 62 91 47V70Q91 73 88 75L58 89Z" fill="currentColor" fillOpacity=".19" />
              <path
                d="M25 47 15 57Q14 59 17 60L44 73Q46 74 48 72L58 62 68 72Q70 74 72 73L99 60Q102 59 101 57L91 47 58 62Z"
                fill="var(--bg-000)"
              />
              <path d="m16 28 7 4m3-14 4 7m67 7 6-4m-16-6 3-6" opacity=".55" />
            </g>
          </svg>
        ) : (
          <Upload className="size-8 text-primary" aria-hidden="true" />
        )}
        <span className="text-xl font-semibold text-balance">{label}</span>
        {projectName && (
          <div className="flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            {t('Destination project')}
            <strong className="flex min-w-0 items-center gap-1.5 font-semibold text-primary">
              <FolderOpen className="size-4 shrink-0" aria-hidden="true" />
              <span className="line-clamp-2 wrap-anywhere">{projectName}</span>
            </strong>
          </div>
        )}
      </div>
    </div>
  )
}
