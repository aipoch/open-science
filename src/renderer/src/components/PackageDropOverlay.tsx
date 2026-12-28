import { FolderOpen, Upload } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { SciencePackageIcon } from '@/components/app-icons/custom-glyphs'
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
          <SciencePackageIcon className="size-24 text-primary" aria-hidden="true" />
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
