import {
  BarChart3,
  BookOpen,
  ChartNoAxesCombined,
  ClipboardCheck,
  FileSearch,
  FlaskConical,
  GitCompare,
  Lightbulb,
  ListChecks,
  Search,
  ShieldCheck,
  TriangleAlert
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import type {
  ScheduleAction,
  ScheduleDraft,
  ScheduleRule
} from '../../../../../shared/session-schedules'

type MessageExample = ScheduleDraft & {
  action: Extract<ScheduleAction, { kind: 'send_session_message' }>
  rule: Extract<ScheduleRule, { kind: 'daily' | 'weekly' }>
}

type ExampleDefinition = {
  icon: LucideIcon
  name: string
  message: string
  rule: Extract<ScheduleRule, { kind: 'daily' | 'weekly' }>
}

export function ScheduleExamples({
  onChoose
}: {
  onChoose: (example: MessageExample) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const examples: ExampleDefinition[] = [
    {
      icon: FlaskConical,
      name: t('Weekly clinical question'),
      message: t(
        'Starting from a common outpatient or ward observation, propose one clinical question that can be answered by reviewing medical records. Explain the comparison groups, outcome, and factors that may affect interpretation.'
      ),
      rule: { kind: 'weekly', weekdays: [2], time: '12:30', timeZone }
    },
    {
      icon: BookOpen,
      name: t('Review this week’s literature'),
      message: t(
        'From PubMed papers indexed in the last seven days, select one clinical study involving patients. Filter by EDAT, use only the abstract, summarize the population, main result, and one limitation, and include the title, journal, indexing date, and PubMed link.'
      ),
      rule: { kind: 'weekly', weekdays: [5], time: '16:00', timeZone }
    },
    {
      icon: ClipboardCheck,
      name: t('Three medical English expressions'),
      message: t(
        'Teach me three common expressions from medical papers, each with a Chinese explanation and a bilingual example. Practice background, methods, results, discussion, and cover-letter writing from Monday to Friday, then reviewer responses on weekends.'
      ),
      rule: { kind: 'daily', time: '08:15', timeZone }
    },
    {
      icon: Search,
      name: t('Weekly PubMed search query'),
      message: t(
        'Choose a common clinical question and write a copy-ready English PubMed query using two or three keyword groups with [tiab]. Explain each group and say which group to remove first if there are too few results.'
      ),
      rule: { kind: 'weekly', weekdays: [3], time: '08:30', timeZone }
    },
    {
      icon: ListChecks,
      name: t('Organize this week’s follow-up list'),
      message: t(
        'Using only the latest de-identified follow-up table in this project, exclude completed and withdrawn records. List overdue items and this week’s due items in date order, keeping only study IDs and due dates.'
      ),
      rule: { kind: 'weekly', weekdays: [1], time: '08:00', timeZone }
    },
    {
      icon: BarChart3,
      name: t('Summarize enrollment by site'),
      message: t(
        'Using only the latest de-identified enrollment table, summarize by site the new enrollments last week, cumulative enrollments, and remaining target, including sites with zero new enrollments and a total row.'
      ),
      rule: { kind: 'weekly', weekdays: [1], time: '09:00', timeZone }
    },
    {
      icon: GitCompare,
      name: t('Check numbers in the paper'),
      message: t(
        'Using only the latest manuscript, check whether participant counts, percentages, and P values agree across the abstract, body, and tables. List discrepancies with their locations, or reply that none were found.'
      ),
      rule: { kind: 'weekly', weekdays: [4], time: '16:00', timeZone }
    },
    {
      icon: TriangleAlert,
      name: t('Summarize bioinformatics progress and issues'),
      message: t(
        'Review the latest bioinformatics runs against sample lists, logs, and result files. Summarize completed, running, and failed steps, include result filenames and errors, and identify today’s highest-priority issues.'
      ),
      rule: { kind: 'daily', time: '08:00', timeZone }
    },
    {
      icon: FileSearch,
      name: t('Build the Methods section'),
      message: t(
        'Update the English Methods draft with Chinese translation paragraph by paragraph. Include only steps completed this week and supported by project records, cite source filenames, mark unclear or missing details for confirmation, and attach the latest draft.'
      ),
      rule: { kind: 'weekly', weekdays: [0], time: '20:00', timeZone }
    },
    {
      icon: Lightbulb,
      name: t('Weekly paper color palette'),
      message: t(
        'Recommend a four-color palette for white-background paper figures. Provide color names, hex codes, suitable data groups, and distinct line styles or markers that remain readable in black and white.'
      ),
      rule: { kind: 'weekly', weekdays: [3], time: '15:00', timeZone }
    },
    {
      icon: ShieldCheck,
      name: t('Follow up on reviewer comments'),
      message: t(
        'Using only project files, compare reviewer comments, the response letter, and the latest revision. List unanswered comments and promised changes missing from the manuscript, with reviewer and comment numbers, and include the revision deadline.'
      ),
      rule: { kind: 'weekly', weekdays: [2], time: '09:00', timeZone }
    },
    {
      icon: ChartNoAxesCombined,
      name: t('Capture work experience as a reusable capability'),
      message: t(
        'Find recurring, stable, effective work in this week’s project conversations and tasks. Reuse an existing capability when possible, otherwise create and save a new personal capability, then report its name, use cases, and a reusable command.'
      ),
      rule: { kind: 'weekly', weekdays: [5], time: '17:00', timeZone }
    }
  ]
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {examples.map(({ icon: Icon, name, message, rule }) => {
        const example: MessageExample = {
          name,
          action: { kind: 'send_session_message', message },
          rule
        }
        return (
          <Button
            key={name}
            variant="outline"
            className="h-auto justify-start gap-3 px-4 py-3 text-start whitespace-normal"
            type="button"
            onClick={() => onChoose(example)}
          >
            <Icon className="text-primary" />
            <span>
              <span className="block">{example.name}</span>
              <span className="block text-xs font-normal text-muted-foreground">
                {rule.kind === 'weekly'
                  ? t('Every {{weekday}} at {{time}}', {
                      weekday: rule.weekdays
                        .map((weekday) =>
                          new Intl.DateTimeFormat(i18n.language, {
                            weekday: 'long',
                            timeZone: 'UTC'
                          }).format(new Date(Date.UTC(2024, 0, 7 + weekday)))
                        )
                        .join(', '),
                      time: rule.time
                    })
                  : t('Daily at {{time}}', { time: rule.time })}
              </span>
            </span>
          </Button>
        )
      })}
    </div>
  )
}
