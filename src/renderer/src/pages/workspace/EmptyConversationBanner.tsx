import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowRight,
  BookOpen,
  Bug,
  ChartNoAxesCombined,
  ChartScatter,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Database,
  FileSearch,
  Files,
  GitFork,
  Info,
  Languages,
  MessageSquareReply,
  NotebookPen,
  Sparkles
} from 'lucide-react'
import { SciencePackageIcon } from '@/components/app-icons/custom-glyphs'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { sessionPackageImportAvailable } from '@/lib/session-package-capabilities'
import { importSessionPackage } from '@/lib/session-package-import'

import { FlaskLogo } from '@/components/flask-logo'

const SessionPackageEntryRow = ({
  projectId,
  compact = false
}: {
  projectId: string
  compact?: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  const pickerRef = useRef<HTMLInputElement>(null)
  const [guideOpen, setGuideOpen] = useState(false)
  const browse = (): void => pickerRef.current?.click()

  return (
    <div
      data-testid="session-package-entry"
      className={
        compact
          ? 'pointer-events-auto mx-auto mt-4 flex w-fit max-w-full items-center gap-1.5 text-text-100'
          : 'pointer-events-auto mt-2.5 flex w-[420px] max-w-full items-center gap-3 rounded-[10px] border-[1.5px] border-dashed border-bg-400 bg-transparent px-4 py-3 text-left transition-colors hover:border-text-300 hover:bg-bg-200/50'
      }
    >
      <input
        ref={pickerRef}
        type="file"
        accept=".science"
        tabIndex={-1}
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void importSessionPackage(projectId, file)
        }}
      />
      {!compact && (
        <span className="flex size-[30px] shrink-0 items-center justify-center rounded-lg bg-bg-200 text-text-200 transition-colors">
          <SciencePackageIcon className="size-[15px]" aria-hidden="true" />
        </span>
      )}
      <button
        type="button"
        aria-label={t('Choose a .science file')}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md p-1 text-left transition-colors hover:text-text-000 focus-visible:keyboard-focus"
        onClick={browse}
      >
        {compact && <SciencePackageIcon className="size-3.5 shrink-0" aria-hidden="true" />}
        <span>
          <span
            className={compact ? 'block text-xs' : 'block text-[13px] font-medium text-text-000'}
          >
            {t('Import previous research')}
          </span>
          <span className={compact ? 'sr-only' : 'mt-0.5 block text-xs text-text-100'}>
            {t('Drag a .science research package onto this page, or choose a file')}
          </span>
        </span>
      </button>
      <TooltipProvider>
        <Tooltip open={guideOpen} onOpenChange={setGuideOpen}>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t('What is a .science research package?')}
              className="flex size-[22px] shrink-0 cursor-help items-center justify-center rounded-full text-text-300 transition-colors hover:bg-bg-300 hover:text-text-100 focus-visible:keyboard-focus"
              onClick={(event) => {
                event.stopPropagation()
                // Keep tap access without pinning ordinary mouse or keyboard activation.
                if (
                  'pointerType' in event.nativeEvent &&
                  event.nativeEvent.pointerType === 'touch'
                ) {
                  event.preventDefault()
                  setGuideOpen(true)
                }
              }}
            >
              <Info className="size-3.5" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            align="center"
            sideOffset={10}
            className="w-[330px] max-w-[calc(100vw-1rem)] rounded-[10px] border border-border bg-bg-000 p-3 text-text-000 shadow-menu"
          >
            <p className="text-[12.5px] font-semibold text-text-000">
              {t('What is a .science research package?')}
            </p>
            <p className="mt-1.5 text-xs leading-normal text-text-100">
              {t(
                'A .science research package contains the exported research history and any files included at export. Import opens read-only history; fork the imported history to continue researching in your own copy.'
              )}
            </p>
            <div className="mt-2.5 flex items-center gap-2 border-t border-bg-300 pt-2.5">
              <span className="flex items-center gap-1.5">
                <SciencePackageIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span>
                  <span className="block whitespace-nowrap text-xs font-medium text-text-000">
                    {t('Import')}
                  </span>
                  <span className="block whitespace-nowrap text-[11.5px] text-text-300">
                    {t('read-only history')}
                  </span>
                </span>
              </span>
              <ArrowRight className="size-3.5 shrink-0 text-text-300" aria-hidden="true" />
              <span className="flex items-center gap-1.5">
                <GitFork className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span>
                  <span className="block whitespace-nowrap text-xs font-medium text-text-000">
                    {t('Fork')}
                  </span>
                  <span className="block whitespace-nowrap text-[11.5px] text-text-300">
                    {t('continue research')}
                  </span>
                </span>
              </span>
            </div>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  )
}

const EmptyConversationBanner = ({
  onStartResearch,
  researchTitle,
  sessionImport
}: {
  onStartResearch?: (prompt: string) => void
  researchTitle?: string
  sessionImport?: { projectId: string; canImport: boolean }
}): React.JSX.Element => {
  const { t } = useTranslation()

  return (
    <div
      data-testid="empty-conversation-banner"
      className="pointer-events-none absolute inset-x-0 top-[42%] flex -translate-y-1/2 flex-col items-center gap-4 px-6 text-center"
    >
      <FlaskLogo className="size-28 text-text-300 opacity-40 md:size-32 dark:opacity-80" />
      <div className="flex flex-col gap-2">
        <h2 className="text-balance text-lg font-normal text-text-000 md:text-xl">
          {researchTitle
            ? t('What would you like to understand about this research?')
            : t('What will you research in Open-Science?')}
        </h2>
        <p className="text-xs text-text-100">
          {researchTitle
            ? t('Play the replay on the right, or ask about the archived methods and results.')
            : t('Attach data or papers, then describe what you want to find out.')}
        </p>
      </div>
      {onStartResearch ? (
        <div className="pointer-events-auto flex flex-wrap justify-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onStartResearch(t('Analyze my data and explain the main findings.'))}
          >
            {t('Analyze data')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onStartResearch(t('Compare these papers and summarize their evidence.'))}
          >
            {t('Compare papers')}
          </Button>
        </div>
      ) : null}
      {sessionImport?.canImport && sessionImport.projectId && sessionPackageImportAvailable() ? (
        <SessionPackageEntryRow projectId={sessionImport.projectId} />
      ) : null}
    </div>
  )
}

// Native scrolling preserves trackpad/touch behavior and the user's position while editing.
const NewConversationStart = ({
  onStartResearch,
  onPreviewResearch
}: {
  onStartResearch?: (prompt: string) => void
  onPreviewResearch?: (prompt: string | null) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const railRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ start: true, end: true })
  const scenarios = [
    {
      label: t('Find literature'),
      prompt: t(
        'Search for the 5 most relevant representative biomedical papers from the past [[5 years]] on [[research topic]]. List the title, year, study subject, main findings, and DOI or source link, and briefly explain why each paper is worth reading; if fewer than 5 are found, state so honestly.'
      ),
      Icon: FileSearch
    },
    {
      label: t('Deep paper reading'),
      prompt: t(
        'Read [[paper title or pasted content]] in depth, outline its research question, study design, and main findings, and explain the evidence using key figures and tables. Point out the main limitations and implications for future research, and cite the corresponding locations in the original text.'
      ),
      Icon: BookOpen
    },
    {
      label: t('Statistical analysis'),
      prompt: t(
        'Analyze [[data file or description]], select appropriate statistical methods for [[research question]], and run the analysis. Output result tables, necessary figures, and reproducible code, and explain the main findings and their scope of applicability.'
      ),
      Icon: ChartNoAxesCombined
    },
    {
      label: t('Scientific plotting'),
      prompt: t(
        'Create a clear scientific figure based on [[data file or description]] and [[relationship to show]]. Choose an appropriate plot type, label groups, units, and necessary legends, include a brief caption, and save both the image and plotting code.'
      ),
      Icon: ChartScatter
    },
    {
      label: t('Academic translation'),
      prompt: t(
        'Translate [[paste scientific text to translate]] between Chinese and English (Chinese to English, English to Chinese). Accurately preserve technical terms, numerical values, units, figure and table numbers, and the original strength of evidence, and include the original term in parentheses on first occurrence of key terminology.'
      ),
      Icon: Languages
    },
    {
      label: t('Paper polishing'),
      prompt: t(
        'Polish [[paste manuscript text to polish]] into accurate, concise academic English, improving logical flow and terminology consistency while preserving the original meaning, data, and strength of evidence. Provide the revised text, briefly explain the main changes, and flag any phrasing that needs confirmation.'
      ),
      Icon: Sparkles
    },
    {
      label: t('Compare papers'),
      prompt: t(
        'Compare [[2–3 paper titles or attachments]] in a concise table listing study subjects, study design, key methods, main conclusions, and limitations. Focus on explaining agreements and discrepancies in their conclusions with source citations, and note any metrics that cannot be directly compared.'
      ),
      Icon: Files
    },
    {
      label: t('Method Q&A'),
      prompt: t(
        'Based on [[research method or question]], explain the basic principles, applicability conditions, and interpretation of results of the relevant research method in plain language. Give a simple example from biomedical research and point out the most common misconceptions.'
      ),
      Icon: CircleHelp
    },
    {
      label: t('Public datasets'),
      prompt: t(
        'Find [[3]] relevant public biomedical datasets for [[research topic]]. List the database, accession number, study subject, data type, sample size and grouping, and source link, note access conditions and details still needing verification, and focus on candidate screening first.'
      ),
      Icon: Database
    },
    {
      label: t('Debug code'),
      prompt: t(
        'Inspect [[Python or R code and error message]], identify the root cause, and make the necessary fixes for the current issue. Provide the corrected code and verification steps, briefly explain the changes, and report the results of any checks actually run.'
      ),
      Icon: Bug
    },
    {
      label: t('Reviewer response'),
      prompt: t(
        'Draft a polite, clear point-by-point response based on [[reviewer comments, original manuscript, and revision notes]]. List each comment, response, and revision location separately; mark any unfinished experiments, analyses, or revisions as pending rather than stating them as completed.'
      ),
      Icon: MessageSquareReply
    },
    {
      label: t('Draft a report'),
      prompt: t(
        'Draft a concise report for [[lab meeting or progress update]] based on [[research progress, experimental notes, or analysis materials]]. Summarize completed work, key results, current issues, and planned next steps, and mark any unsupported items as to be added.'
      ),
      Icon: NotebookPen
    }
  ]
  const updateEdges = (): void => {
    const rail = railRef.current
    if (rail)
      setEdges({
        start: rail.scrollLeft <= 1,
        end: rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1
      })
  }
  useEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const observer = new ResizeObserver(updateEdges)
    observer.observe(rail)
    updateEdges()
    return () => observer.disconnect()
  }, [t])
  const scroll = (direction: number): void => {
    const rail = railRef.current
    rail?.scrollBy({
      left: direction * rail.clientWidth * 0.75,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
    })
  }
  return (
    <section data-testid="new-conversation-start" className="mb-3 px-1 md:px-3">
      <h2 className="text-2xl font-medium tracking-tight text-text-000">
        {t('What would you like to research?')}
      </h2>
      <p className="mt-2 text-sm text-text-100">
        {t('Attach data or papers, then describe what you want to find out.')}
      </p>
      <div className="relative mt-6 min-w-0">
        <div
          ref={railRef}
          data-testid="research-scenario-rail"
          onScroll={updateEdges}
          onMouseLeave={() => onPreviewResearch?.(null)}
          className="flex min-w-0 scroll-px-12 gap-2 overflow-x-auto overscroll-x-contain py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {scenarios.map(({ label, prompt, Icon }) => (
            <Button
              key={label}
              type="button"
              variant="outline"
              size="sm"
              disabled={!onStartResearch}
              className="h-9 shrink-0 gap-2 rounded-lg px-3 whitespace-nowrap focus-visible:outline-offset-[-2px]"
              onFocus={(event) =>
                event.currentTarget.scrollIntoView({
                  block: 'nearest',
                  inline: 'nearest',
                  behavior: 'instant'
                })
              }
              onMouseEnter={() => {
                if (onStartResearch) onPreviewResearch?.(prompt)
              }}
              onMouseLeave={() => onPreviewResearch?.(null)}
              onClick={() => {
                onPreviewResearch?.(null)
                onStartResearch?.(prompt)
              }}
            >
              <Icon className="size-4 text-text-300" aria-hidden="true" />
              {label}
            </Button>
          ))}
        </div>
        {/* Overlay controls do not reserve layout space. Keep a keyboard-focused arrow
            visible at its boundary until focus leaves, rather than dropping focus to body. */}
        <div
          className={cn(
            'pointer-events-none absolute inset-y-0 left-0 flex w-12 items-center justify-start bg-gradient-to-r from-bg-10 via-bg-10/90 to-bg-10/0',
            edges.start && 'invisible has-[:focus-visible]:visible'
          )}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('Previous research ideas')}
            aria-disabled={edges.start}
            tabIndex={edges.start ? -1 : 0}
            onClick={() => {
              if (!edges.start) scroll(-1)
            }}
            className="pointer-events-auto rounded-full bg-bg-200 text-text-100 hover:bg-bg-300 focus-visible:outline-offset-[-2px] aria-disabled:opacity-50"
          >
            <ChevronLeft className="size-4" aria-hidden="true" />
          </Button>
        </div>
        <div
          className={cn(
            'pointer-events-none absolute inset-y-0 right-0 flex w-12 items-center justify-end bg-gradient-to-l from-bg-10 via-bg-10/90 to-bg-10/0',
            edges.end && 'invisible has-[:focus-visible]:visible'
          )}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('Next research ideas')}
            aria-disabled={edges.end}
            tabIndex={edges.end ? -1 : 0}
            onClick={() => {
              if (!edges.end) scroll(1)
            }}
            className="pointer-events-auto rounded-full bg-bg-200 text-text-100 hover:bg-bg-300 focus-visible:outline-offset-[-2px] aria-disabled:opacity-50"
          >
            <ChevronRight className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </section>
  )
}

export { EmptyConversationBanner, NewConversationStart, SessionPackageEntryRow }
