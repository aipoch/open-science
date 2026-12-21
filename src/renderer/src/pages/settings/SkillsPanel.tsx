import { saveBrowserExport } from '@/lib/save-browser-export'
import {
  isRemoteWebSurface,
  localSettingsCommandsAvailable
} from '@/lib/session-package-capabilities'
import { useTeamSkillContext } from './team-skills/team-skill-api'
import { TeamSkillStatusText } from './team-skills/TeamSkillProvider'
import { Share2 } from 'lucide-react'
import { ResourceGroupHeader, ResourceCatalogPending } from '../marketplace/ResourceCenterModeTabs'
import {
  ResourceCardBody,
  ResourceCardFooter,
  ResourceMarketplaceIdentity
} from '../marketplace/ResourceMarketplaceIdentity'
import { ScrollText } from 'lucide-react'
import type { SkillsView } from '../../lib/settings-navigation'
import type { TFunction } from 'i18next'
import { useResourceSelection, useStickyResourceFilters } from './use-resource-selection'
import { Alert } from '@/components/ui/alert'
import {
  ChevronDown,
  Download,
  Info,
  Ellipsis,
  Globe,
  MessagesSquare,
  Pencil,
  Plus,
  Trash2
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { SkillSource } from '@aipoch/skills/document'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useSettingsStore } from '@/stores/settings-store'
import { useSpecialistStore } from '@/stores/specialist-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { useProjectStore } from '@/stores/project-store'
import { useTagStore } from '@/stores/tag-store'
import { resolveCustomizeProjectId } from '@/lib/last-opened-project'
import { SkillDetailView } from './SkillDetailView'
import { SkillEditor, SkillEditLoader, type SkillEditorLeaveState } from './SkillEditor'
import { SkillImportView } from './SkillImportView'
import { SkillUploadView } from './SkillUploadView'
import { AgentHomeImportView } from './AgentHomeImportView'
import { SkillImportMenu, SkillImportMenuItems } from './SkillImportMenu'
import { SettingsLoadNotice, SettingsRow, SettingsSection, SettingsToggle } from './SettingsLayout'
import { SettingsSearchInput } from './SettingsSearchInput'
import {
  specialistsOwningSkill,
  specialistsUsingSkill,
  type SpecialistUsage
} from './specialist-resource-scope'
import { SkillUsageAgents } from './SkillUsageAgents'
import { ResourceAssignmentControls } from './ResourceAssignmentControls'
import {
  ResourceCatalogHeader,
  ResourceCatalogFilter,
  ResourceCatalogToolbar,
  ResourceCenterModeTabs
} from '../marketplace/ResourceCenterModeTabs'
import {
  ResourceCategorySelection,
  ResourceSelectionBar,
  ResourceSelectionCheckbox
} from './ResourceCatalogSelection'
import { SkillMarketplace } from './SkillMarketplace'
import {
  ResourceTagBadges,
  ResourceTagMenu,
  ResourceTagSummary,
  TagFilter
} from './ResourceTagControls'

const skillDescription = (
  skill: { id: string; source: string; description: string },
  t: TFunction
): string => {
  if (skill.source !== 'featured') return skill.description
  switch (skill.id) {
    case 'alphafold2':
      return t('Predict protein structures and complexes.')
    case 'boltz':
    case 'chai1':
    case 'openfold3':
    case 'esmfold2':
      return t('Predict protein, nucleic-acid and ligand complexes.')
    case 'borzoi':
      return t('Predict regulatory signals from DNA sequences.')
    case 'diffdock':
      return t('Predict how small molecules bind to proteins.')
    case 'evo2':
      return t('Score, embed and generate DNA sequences.')
    case 'fair-esm2':
      return t('Embed protein sequences and score mutations.')
    case 'ligandmpnn':
      return t('Design protein sequences around ligands.')
    case 'proteinmpnn':
      return t('Design protein sequences from a backbone structure.')
    case 'solublempnn':
      return t('Design sequences for soluble protein expression.')
    case 'scgpt':
      return t('Embed and annotate single-cell expression data.')
    case 'scvi-tools':
      return t('Integrate single-cell data and compare gene expression.')
    case 'indication-dossier':
      return t('Review disease biology, care and clinical evidence.')
    case 'literature-review':
      return t('Find, verify and synthesize scientific literature.')
    case 'env-management':
      return t('Inspect and manage Notebook packages.')
    case 'compute-env-setup':
      return t('Prepare reproducible software environments on SSH hosts.')
    case 'remote-compute-ssh':
      return t('Run research jobs on SSH compute hosts.')
    case 'customize':
      return t('Create and manage Specialists and Skills.')
    case 'figure-composer':
      return t('Compose multi-panel scientific figures.')
    case 'figure-style':
      return t('Check scientific figure accuracy and readability.')
    case 'paper-narrative':
      return t('Organize figures into a clear research narrative.')
    case 'self-awareness':
      return t('Discover available app tools and research files.')
    case 'skill-creator':
      return t('Create and improve reusable Skills.')
    case '3d-assets':
      return t('Create and edit 3D assets and scenes from the current Session.')
    default:
      return skill.description
  }
}

// The skills panel sub-view, driven by the settings navigation history so each is a breadcrumb page.
export type { SkillsView } from '../../lib/settings-navigation'

type SourceFilter = 'all' | SkillSource
const MAIN_AGENT_FILTER = '__main-agent__'

const skillOperationErrorMessage = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '')
}

// Both tables hold catalog keys, not resolved strings: a module-level constant is evaluated once at
// import, so resolved text would pin the language of whichever locale happened to load first and
// never update on a language switch. `as const satisfies` keeps the literals for t()'s key check.
const FILTER_LABEL_KEYS = {
  all: 'All',
  featured: 'Featured',
  imported: 'Imported',
  personal: 'Personal'
} as const satisfies Record<SourceFilter, string>

const SOURCE_GROUPS = [
  {
    source: 'featured',
    labelKey: 'Featured'
  },
  {
    source: 'imported',
    labelKey: 'Imported'
  },
  {
    source: 'personal',
    labelKey: 'Personal'
  }
] as const satisfies ReadonlyArray<{ source: SkillSource; labelKey: string }>

type SkillsPanelProps = {
  marketplaceRevision?: number
  onMarketplaceChanged?: () => void
  onEditorLeaveStateChange?: (state: SkillEditorLeaveState | null) => void
  onSaved?: () => void
  view: SkillsView
  onNavigate: (view: SkillsView) => void
  onOpenTag?: (tagId: string) => void
  onOpenSpecialist?: (usage: SpecialistUsage) => void
  onOpenGitHubCredential?: () => void
}

const SkillsPanel = ({
  marketplaceRevision = 0,
  onMarketplaceChanged,
  view,
  onNavigate,
  onEditorLeaveStateChange,
  onSaved,
  onOpenTag,
  onOpenSpecialist,
  onOpenGitHubCredential
}: SkillsPanelProps): React.JSX.Element => {
  const canImportInstalledSkills = localSettingsCommandsAvailable(
    'listAgentHomeSkills',
    'previewAgentHomeSkill',
    'importAgentHomeSkills'
  )
  const { t } = useTranslation()
  const skills = useSettingsStore((state) => state.skills)
  const {
    local: teamSkills,
    updateCount: teamUpdateCount = 0,
    openShare,
    openTeamMarket
  } = useTeamSkillContext()
  const skillsLoaded = useSettingsStore((state) => state.skillsLoaded)
  const loadSkills = useSettingsStore((state) => state.loadSkills)
  const setSkillEnabled = useSettingsStore((state) => state.setSkillEnabled)
  const createSkill = useSettingsStore((state) => state.createSkill)
  const deleteSkill = useSettingsStore((state) => state.deleteSkill)
  const conversationSkillImportEnabled = useSettingsStore(
    (state) => state.conversationSkillImportEnabled
  )
  const setConversationSkillImportEnabled = useSettingsStore(
    (state) => state.setConversationSkillImportEnabled
  )
  const specialistItems = useSpecialistStore((state) => state.items)
  const loadSpecialists = useSpecialistStore((state) => state.load)
  const agentFrameworkId = useSettingsStore((state) => state.agentFrameworkId)
  const projects = useProjectStore((state) => state.projects)
  const [filter, setFilter] = useState<SourceFilter>('all')
  const [specialistFilter, setSpecialistFilter] = useState('all')
  const [tagFilter, setTagFilter] = useState('all')
  const tagAssignments = useTagStore((state) => state.assignments)
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Partial<Record<SkillSource, boolean>>>({})
  const [deleteError, setDeleteError] = useState<{ id: string; message: string } | undefined>()
  const [exportError, setExportError] = useState<string | undefined>()
  const [accessError, setAccessError] = useState(false)
  const [exportStatus, setExportStatus] = useState<{ id: string; message: string } | undefined>()
  const [exportingId, setExportingId] = useState<string | undefined>()
  const [catalogState, setCatalogState] = useState<'loading' | 'ready' | 'error'>(
    skillsLoaded ? 'ready' : 'loading'
  )
  const loadRequestRef = useRef(0)
  const exportInFlightRef = useRef(false)
  const { panelRef, filterRef } = useStickyResourceFilters()
  const selection = useResourceSelection({
    resources: skills
      .filter((skill) => skill.available !== false)
      .map((skill) => ({
        id: skill.id,
        name: skill.displayName,
        kind: 'skill',
        group: skill.source,
        mainEnabled: skill.enabled,
        mainRequired: skill.activationPolicy === 'always-on',
        deletable: skill.source !== 'featured'
      })),
    onSetMain: setSkillEnabled,
    onDelete: async (id) => {
      const current = useSettingsStore.getState().skills.find((skill) => skill.id === id)
      if (!current || current.available === false || current.source === 'featured')
        throw new Error('Skill unavailable')
      await deleteSkill(id, current.source, current.directoryName)
    }
  })
  const canExportSkills =
    !isRemoteWebSurface() && typeof window.api?.settings?.exportSkill === 'function'
  const chatProjectId = useMemo(
    () => resolveCustomizeProjectId(projects.filter((project) => project.archivedAt === undefined)),
    [projects]
  )

  const startChatWithAgent = (): void => {
    if (!chatProjectId) return
    useSettingsStore.getState().closeSettings()
    useNavigationStore.getState().startCustomizeConversation(chatProjectId, 'skill')
  }

  const exportSkill = async (id: string, name: string): Promise<void> => {
    if (!canExportSkills || exportInFlightRef.current) return
    exportInFlightRef.current = true
    setExportError(undefined)
    setExportStatus(undefined)
    setExportingId(id)
    try {
      const result = await window.api.settings.exportSkill({ id })
      if ('dataBase64' in result) {
        if ((await saveBrowserExport(result))?.saved)
          setExportStatus({ id, message: t('Download started') })
      } else if (result.saved) setExportStatus({ id, message: t('Exported {{name}}.', { name }) })
    } catch (error) {
      // Main-process failures arrive already worded; only the fallback is ours to translate.
      setExportError(skillOperationErrorMessage(error) || t('Could not export this Skill.'))
    } finally {
      exportInFlightRef.current = false
      setExportingId(undefined)
    }
  }

  const loadCatalog = async (): Promise<void> => {
    const requestId = ++loadRequestRef.current
    setCatalogState('loading')
    try {
      await loadSkills()
      if (loadRequestRef.current === requestId) setCatalogState('ready')
    } catch {
      if (loadRequestRef.current === requestId) setCatalogState('error')
    }
  }

  const retryCatalog = (): void => {
    void loadCatalog()
  }

  useEffect(() => {
    const requestId = ++loadRequestRef.current
    void loadSkills().then(
      () => {
        if (loadRequestRef.current === requestId) setCatalogState('ready')
      },
      () => {
        if (loadRequestRef.current === requestId) setCatalogState('error')
      }
    )
    return () => {
      loadRequestRef.current += 1
    }
  }, [loadSkills, marketplaceRevision])

  useEffect(() => {
    void loadSpecialists()
  }, [loadSpecialists])

  const specialistOptions = useMemo(
    () =>
      specialistItems
        .flatMap((item) =>
          item.kind === 'reviewer'
            ? []
            : [{ id: item.id, name: item.displayName?.trim() || item.name }]
        )
        .sort((left, right) => left.name.localeCompare(right.name)),
    [specialistItems]
  )

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    return skills.flatMap((skill) => {
      if (filter !== 'all' && skill.source !== filter) return []
      const available = skill.available !== false
      const usages = available ? specialistsUsingSkill(specialistItems, skill.id) : []
      const owners = available ? specialistsOwningSkill(specialistItems, skill.id) : []
      if (specialistFilter === MAIN_AGENT_FILTER && (!available || !skill.enabled)) return []
      if (
        specialistFilter !== 'all' &&
        specialistFilter !== MAIN_AGENT_FILTER &&
        !usages.some((usage) => usage.id === specialistFilter)
      ) {
        return []
      }
      if (
        tagFilter !== 'all' &&
        !tagAssignments.some(
          (assignment) =>
            assignment.tagId === tagFilter &&
            assignment.resourceType === 'catalog.skill' &&
            assignment.resourceId === skill.id
        )
      ) {
        return []
      }
      if (
        term &&
        !(
          skill.displayName.toLowerCase().includes(term) ||
          skill.name.toLowerCase().includes(term) ||
          skillDescription(skill, t).toLowerCase().includes(term) ||
          skill.description.toLowerCase().includes(term)
        )
      )
        return []
      return [{ skill, usages, owners }]
    })
  }, [filter, query, skills, specialistFilter, specialistItems, tagAssignments, tagFilter, t])
  const addTriggerRef = useRef<HTMLButtonElement>(null)
  const renderAddAction = (onAddSource?: () => void): React.JSX.Element => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          className="min-w-36 shrink-0 whitespace-nowrap"
          ref={addTriggerRef}
          data-settings-anchor="skills.add"
        >
          <Plus data-icon="inline-start" aria-hidden="true" />
          {t('Add skill')}
          <ChevronDown data-icon="inline-end" className="opacity-70" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          className="gap-2.5"
          disabled={!chatProjectId}
          onSelect={startChatWithAgent}
        >
          <MessagesSquare className="size-4 shrink-0" aria-hidden="true" />
          <span className="flex flex-col">
            <span>{t('Chat with agent')}</span>
            <span className="text-xs text-muted-foreground">
              {t('Describe it in a new session')}
            </span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem className="gap-2.5" onSelect={() => onNavigate({ kind: 'create' })}>
          <Pencil className="size-4 shrink-0" aria-hidden="true" />
          <span className="flex flex-col">
            <span>{t('Write from scratch')}</span>
            <span className="text-xs text-muted-foreground">{t('Open the skill creator')}</span>
          </span>
        </DropdownMenuItem>
        <SkillImportMenuItems
          onUploadSkills={() => onNavigate({ kind: 'upload' })}
          onImportFromGitHub={() => onNavigate({ kind: 'import' })}
          onImportInstalledSkills={
            canImportInstalledSkills ? () => onNavigate({ kind: 'import-agent-home' }) : undefined
          }
        />
        {onAddSource ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="gap-2.5" onSelect={onAddSource}>
              <Globe className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span className="flex min-w-0 flex-col">
                <span>{t('Add source')}</span>
                <span className="text-xs text-muted-foreground">
                  {t('Add GitHub, SkillHub, or marketplace sources')}
                </span>
              </span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
  if (
    view.kind === 'marketplace' ||
    view.kind === 'marketplace-detail' ||
    view.kind === 'marketplace-batch' ||
    view.kind === 'marketplace-sources'
  ) {
    return (
      <SkillMarketplace
        localRevisionKey={marketplaceRevision}
        onInstallationChanged={onMarketplaceChanged}
        view={view}
        renderAddAction={renderAddAction}
        addTriggerRef={addTriggerRef}
        onNavigate={onNavigate}
        onImportFromGitHub={() => onNavigate({ kind: 'import' })}
        onManageLocal={(id) => {
          if (id) onNavigate({ kind: 'detail', id })
          else onNavigate({ kind: 'list' })
        }}
      />
    )
  }
  if (view.kind === 'detail') {
    return (
      <SkillDetailView
        key={view.id}
        skillId={view.id}
        onOpenSpecialist={onOpenSpecialist}
        onOpenTag={onOpenTag}
      />
    )
  }
  if (view.kind === 'create') {
    return (
      <SkillEditor
        initial={{ name: '', description: '', body: '' }}
        onLeaveStateChange={onEditorLeaveStateChange}
        onCancel={() => onNavigate({ kind: 'list' })}
        onSave={async (draft) => {
          await createSkill({
            name: draft.name,
            description: draft.description,
            body: draft.body,
            ...(draft.metadata === undefined ? {} : { metadata: draft.metadata }),
            references: draft.references
          })
          ;(onSaved ?? (() => onNavigate({ kind: 'list' })))()
        }}
      />
    )
  }
  if (view.kind === 'edit') {
    return (
      <div>
        <ResourceTagSummary
          reference={{ resourceType: 'catalog.skill', resourceId: view.id }}
          className="px-5 pt-5"
          onOpenTag={onOpenTag}
        />
        <SkillEditLoader
          key={view.id}
          skillId={view.id}
          onLeaveStateChange={onEditorLeaveStateChange}
          onSaved={onSaved}
          onDone={() => onNavigate({ kind: 'list' })}
        />
      </div>
    )
  }
  if (view.kind === 'import') {
    return (
      <SkillImportView onImported={() => undefined} onOpenCredentials={onOpenGitHubCredential} />
    )
  }
  if (view.kind === 'import-agent-home') {
    return canImportInstalledSkills ? (
      <AgentHomeImportView key={agentFrameworkId} onImported={() => undefined} />
    ) : (
      <div className="p-5 text-sm text-muted-foreground">
        {t('Installed-skill import is available in the desktop app.')}
      </div>
    )
  }
  if (view.kind === 'upload') {
    return (
      <SkillUploadView
        onUploaded={() => onNavigate({ kind: 'list' })}
        onWriteInstead={() => onNavigate({ kind: 'create' })}
      />
    )
  }
  const groups = SOURCE_GROUPS.filter((group) => filter === 'all' || filter === group.source)

  if (skills.length === 0 && catalogState !== 'ready') {
    return (
      <ResourceCatalogPending title={t('Skills')} icon={ScrollText}>
        <SettingsLoadNotice
          state={catalogState === 'error' ? 'error' : 'loading'}
          loadingLabel={t('Loading Skills…')}
          errorMessage={t('Open-Science could not load Skills.')}
          onRetry={retryCatalog}
        />
      </ResourceCatalogPending>
    )
  }

  return (
    <div ref={panelRef} className="p-5">
      <ResourceCatalogHeader
        icon={ScrollText}
        title={t('Skills')}
        actions={renderAddAction()}
        toolbar={
          <ResourceCatalogToolbar
            onResetFilters={() => {
              setFilter('all')
              setSpecialistFilter('all')
              setTagFilter('all')
            }}
            activeFilterCount={
              Number(filter !== 'all') +
              Number(specialistFilter !== 'all') +
              Number(tagFilter !== 'all')
            }
            data-slot="skills-filter-bar"
            search={
              <SettingsSearchInput
                aria-label={t('Search skills')}
                placeholder={t('Search skills…')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            }
          >
            <ResourceCatalogFilter label={t('Resource source')}>
              <Select value={filter} onValueChange={(value) => setFilter(value as SourceFilter)}>
                <SelectTrigger aria-label={t('Filter skills by source')} className="w-36">
                  <span>{t(FILTER_LABEL_KEYS[filter])}</span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t('All')}</SelectItem>
                  <SelectItem value="featured">{t('Featured')}</SelectItem>
                  <SelectItem value="imported">{t('Imported')}</SelectItem>
                  <SelectItem value="personal">{t('Personal')}</SelectItem>
                </SelectContent>
              </Select>
            </ResourceCatalogFilter>
            <ResourceCatalogFilter label={t('Used by')}>
              <Select value={specialistFilter} onValueChange={setSpecialistFilter}>
                <SelectTrigger aria-label={t('Filter Skills by agent')} className="w-48">
                  <span>
                    {specialistFilter === 'all'
                      ? t('All Agents/Specialists')
                      : specialistFilter === MAIN_AGENT_FILTER
                        ? t('Main Agent')
                        : specialistOptions.find((item) => item.id === specialistFilter)?.name}
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t('All Agents/Specialists')}</SelectItem>
                  <SelectItem value={MAIN_AGENT_FILTER}>{t('Main Agent')}</SelectItem>
                  {specialistOptions.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </ResourceCatalogFilter>
            <ResourceCatalogFilter label={t('Tags')}>
              <TagFilter resourceType="catalog.skill" value={tagFilter} onChange={setTagFilter} />
            </ResourceCatalogFilter>
          </ResourceCatalogToolbar>
        }
        selectionBar={
          <ResourceSelectionBar
            selection={selection}
            visibleIds={visible
              .filter(({ skill }) => groups.some((group) => group.source === skill.source))
              .map(({ skill }) => skill.id)}
          />
        }
        ref={filterRef}
      >
        <ResourceCenterModeTabs
          value="installed"
          count={skills.filter((skill) => skill.available !== false).length}
          onChange={(value) => {
            if (value === 'marketplace') onNavigate({ kind: 'marketplace' })
          }}
        />
      </ResourceCatalogHeader>

      {teamUpdateCount > 0 ? (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/25 bg-primary/5 px-4 py-2.5 text-sm"
        >
          <span className="flex items-center gap-2 font-medium text-foreground">
            <Download className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <span>{t('Updates available')}</span>
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary/15 px-1.5 text-xs font-semibold tabular-nums text-primary">
              {teamUpdateCount}
            </span>
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              openTeamMarket?.()
              onNavigate({ kind: 'marketplace' })
            }}
          >
            {t('View updates')}
          </Button>
        </div>
      ) : null}

      {accessError ? (
        <Alert
          level="warning"
          variant="inline"
          role="alert"
          className="mb-3"
          description={t('Could not update resource access. Refresh and try again.')}
        />
      ) : null}
      {exportError ? (
        <Alert
          level="warning"
          variant="inline"
          role="alert"
          className="mb-3"
          description={exportError}
        />
      ) : null}

      {catalogState === 'error' && skills.length > 0 ? (
        <SettingsLoadNotice
          state="error"
          loadingLabel={t('Loading Skills…')}
          errorMessage={t('Open-Science could not load Skills.')}
          onRetry={retryCatalog}
          className="mb-3"
        />
      ) : null}

      {/* Search now lands on category selection, which replaces the separate Manage page. */}
      <div
        data-settings-anchor="skills.manage"
        role="region"
        aria-label={t('Manage skills')}
        className="flex flex-col gap-6"
      >
        {groups.map((group) => {
          const rows = visible.filter(({ skill }) => skill.source === group.source)
          const expanded = !collapsed[group.source]

          return (
            <div
              key={group.source}
              data-slot="skills-source-group"
              data-source={group.source}
              className="space-y-3"
            >
              <ResourceGroupHeader
                label={t(group.labelKey)}
                count={rows.length}
                expanded={expanded}
                onToggle={() =>
                  setCollapsed((prev) => ({ ...prev, [group.source]: !prev[group.source] }))
                }
              >
                <ResourceCategorySelection
                  selection={selection}
                  group={group.source}
                  label={t(group.labelKey)}
                  ids={rows
                    .filter(({ skill }) => skill.available !== false)
                    .map(({ skill }) => skill.id)}
                />
                {group.source === 'imported' ? (
                  <SkillImportMenu
                    onUploadSkills={() => onNavigate({ kind: 'upload' })}
                    onImportFromGitHub={() => onNavigate({ kind: 'import' })}
                    onImportInstalledSkills={
                      canImportInstalledSkills
                        ? () => onNavigate({ kind: 'import-agent-home' })
                        : undefined
                    }
                  />
                ) : null}
              </ResourceGroupHeader>

              {expanded ? (
                rows.length > 0 ? (
                  <ul className="resource-installed-grid">
                    {rows.map(({ skill, usages, owners }) => {
                      const available = skill.available !== false
                      const teamSkill = available ? teamSkills?.[skill.id] : undefined
                      const selecting = available && selection.groups.has(skill.source)
                      const deleteBlockedReason =
                        owners.length === 1
                          ? t(
                              'Owned by {{name}}. Delete this Skill when deleting that Specialist.',
                              { name: owners[0].name }
                            )
                          : owners.length > 1
                            ? t(
                                'Owned by {{count}} Specialists. Delete this Skill when deleting its final owner.',
                                { count: owners.length }
                              )
                            : usages.length === 1
                              ? t(
                                  'Used by {{name}}. Remove this Skill from that Specialist before deleting it.',
                                  { name: usages[0].name }
                                )
                              : usages.length > 1
                                ? t(
                                    'Used by {{count}} Specialists. Remove this Skill from them before deleting it.',
                                    { count: usages.length }
                                  )
                                : undefined
                      return (
                        <li
                          key={skill.catalogEntryKey ?? skill.id}
                          data-selected={selection.ids.has(skill.id) || undefined}
                          data-selecting={selecting || undefined}
                          data-slot="settings-list-row"
                          className="resource-installed-card"
                        >
                          {available ? (
                            <ResourceSelectionCheckbox
                              selection={selection}
                              resource={{
                                id: skill.id,
                                name: skill.displayName,
                                kind: 'skill',
                                group: skill.source,
                                mainEnabled: skill.enabled
                              }}
                            />
                          ) : null}
                          <div
                            inert={selecting}
                            data-slot="resource-row-content"
                            onClick={(event) => {
                              // Keep nested controls and portal events out of row navigation.
                              // Row styles preserve pointer hits on disabled buttons instead of passing through.
                              const target = event.target
                              if (
                                !available ||
                                event.defaultPrevented ||
                                !(target instanceof Element) ||
                                !event.currentTarget.contains(target) ||
                                target.closest(
                                  'button, a, input, select, textarea, [role="button"]'
                                )
                              )
                                return
                              onNavigate({ kind: 'detail', id: skill.id })
                            }}
                            className={`group/row [&_button:disabled]:pointer-events-auto flex min-w-0 flex-1 flex-col gap-3 ${available ? 'cursor-pointer' : ''}`}
                          >
                            <div className="min-w-0 flex-1">
                              <ResourceCardBody
                                identity={
                                  <ResourceMarketplaceIdentity
                                    id={skill.id}
                                    displayName={skill.displayName}
                                  />
                                }
                                name={skill.displayName}
                                summary={skillDescription(skill, t)}
                                disabled={!available}
                                onOpen={() => onNavigate({ kind: 'detail', id: skill.id })}
                              />
                              <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
                                {!available ? (
                                  <span className="shrink-0 text-xs text-destructive">
                                    {t('Identity conflict')}
                                  </span>
                                ) : null}
                                {teamSkill?.status &&
                                teamSkill.status.kind !== 'installed' &&
                                teamSkill.status.kind !== 'personal' ? (
                                  <span
                                    className={
                                      teamSkill.status.kind === 'update'
                                        ? 'inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary'
                                        : 'text-xs text-muted-foreground'
                                    }
                                  >
                                    <TeamSkillStatusText status={teamSkill.status} />
                                  </span>
                                ) : null}
                                {available ? (
                                  <ResourceTagBadges
                                    reference={{
                                      resourceType: 'catalog.skill',
                                      resourceId: skill.id
                                    }}
                                    onOpenTag={onOpenTag}
                                  />
                                ) : null}
                              </div>
                            </div>
                            {exportStatus?.id === skill.id ? (
                              <span
                                role="status"
                                className="shrink-0 text-xs text-muted-foreground"
                              >
                                {exportStatus.message}
                              </span>
                            ) : null}
                            <ResourceCardFooter
                              selectionMode={selecting}
                              leading={
                                <>
                                  {available && (skill.enabled || usages.length > 0) ? (
                                    <span className="inline-flex shrink-0 items-center gap-1">
                                      <span
                                        data-slot="skill-usage-agents-label"
                                        className="text-xs text-muted-foreground"
                                      >
                                        {t('Used by')}
                                      </span>
                                      <SkillUsageAgents
                                        mainEnabled={skill.enabled}
                                        usages={usages}
                                        onOpenSpecialist={onOpenSpecialist}
                                      />
                                    </span>
                                  ) : null}
                                </>
                              }
                              onOpen={() => onNavigate({ kind: 'detail', id: skill.id })}
                              openLabel={t('View details for {{name}}', {
                                name: skill.displayName
                              })}
                              disabled={!available}
                              primaryAction={
                                teamSkill?.status?.kind === 'update' ? (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="skill-marketplace-install-action shrink-0"
                                    onClick={() => {
                                      openTeamMarket?.(teamSkill.status?.remoteId)
                                      onNavigate({ kind: 'marketplace' })
                                    }}
                                  >
                                    <Download className="size-4" aria-hidden="true" />
                                    {t('Update')}
                                  </Button>
                                ) : undefined
                              }
                            >
                              <ResourceAssignmentControls
                                onOpenSpecialist={onOpenSpecialist}
                                resource={{
                                  id: skill.id,
                                  name: skill.displayName,
                                  kind: 'skill',
                                  group: skill.source,
                                  mainEnabled: skill.enabled,
                                  mainRequired: skill.activationPolicy === 'always-on'
                                }}
                                disabled={!available || selection.locked}
                                onErrorChange={setAccessError}
                                onSetMain={(enabled) => setSkillEnabled(skill.id, enabled)}
                              />
                              {available ? (
                                <ResourceTagMenu
                                  reference={{
                                    resourceType: 'catalog.skill',
                                    resourceId: skill.id
                                  }}
                                />
                              ) : null}
                              {skill.source !== 'featured' ? (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      disabled={exportingId !== undefined}
                                      aria-label={t('Actions for {{name}}', {
                                        name: skill.displayName
                                      })}
                                    >
                                      <Ellipsis aria-hidden="true" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    {available && canExportSkills ? (
                                      <DropdownMenuItem
                                        className="gap-2 text-xs"
                                        onSelect={() =>
                                          void exportSkill(skill.id, skill.displayName)
                                        }
                                      >
                                        <Download className="size-3.5" aria-hidden="true" />
                                        {t('Export')}
                                      </DropdownMenuItem>
                                    ) : null}
                                    {teamSkill?.share ? (
                                      <DropdownMenuItem
                                        className="gap-2 text-xs"
                                        onSelect={() => openShare?.(skill.id)}
                                      >
                                        <Share2 className="size-3.5" aria-hidden="true" />
                                        {teamSkill.share === 'update'
                                          ? t('Update for team')
                                          : t('Share with team')}
                                      </DropdownMenuItem>
                                    ) : null}
                                    {available && skill.source === 'personal' ? (
                                      <DropdownMenuItem
                                        className="gap-2 text-xs"
                                        onSelect={() => onNavigate({ kind: 'edit', id: skill.id })}
                                      >
                                        <Pencil className="size-3.5" aria-hidden="true" />{' '}
                                        {t('Edit')}
                                      </DropdownMenuItem>
                                    ) : null}
                                    <DropdownMenuSeparator />
                                    {deleteBlockedReason ? (
                                      <TooltipProvider>
                                        <Tooltip>
                                          <TooltipTrigger asChild>
                                            <DropdownMenuItem
                                              aria-disabled="true"
                                              data-slot="skill-delete-blocked"
                                              className="gap-2 text-xs text-muted-foreground hover:text-muted-foreground data-[highlighted]:text-muted-foreground"
                                              onSelect={(event) => event.preventDefault()}
                                            >
                                              <Trash2
                                                className="size-3.5 shrink-0"
                                                aria-hidden="true"
                                              />
                                              <span className="min-w-0 flex-1">{t('Delete')}</span>
                                              <Info
                                                data-slot="skill-delete-blocked-tip"
                                                className="size-3.5 shrink-0"
                                                aria-hidden="true"
                                              />
                                            </DropdownMenuItem>
                                          </TooltipTrigger>
                                          <TooltipContent side="left" className="max-w-64">
                                            {deleteBlockedReason}
                                          </TooltipContent>
                                        </Tooltip>
                                      </TooltipProvider>
                                    ) : (
                                      <DropdownMenuItem
                                        className="gap-2 text-xs text-destructive"
                                        onSelect={() => {
                                          if (skill.source === 'featured') return
                                          setDeleteError(undefined)
                                          void deleteSkill(
                                            skill.id,
                                            skill.source,
                                            skill.directoryName
                                          ).catch((error) =>
                                            setDeleteError({
                                              id: skill.id,
                                              message:
                                                skillOperationErrorMessage(error) ||
                                                t('This Skill is protected and cannot be deleted.')
                                            })
                                          )
                                        }}
                                      >
                                        <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
                                        <span>{t('Delete')}</span>
                                      </DropdownMenuItem>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              ) : null}
                            </ResourceCardFooter>
                            {deleteError?.id === skill.id ? (
                              <Alert
                                level="warning"
                                variant="inline"
                                role="alert"
                                className="basis-full"
                                description={deleteError.message}
                              />
                            ) : null}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="py-3 text-sm text-muted-foreground">
                    {group.source === 'personal'
                      ? t('Create a skill to teach the Agent a workflow you use.')
                      : group.source === 'imported'
                        ? t('No imported skills yet.')
                        : t('No skills match your search.')}
                  </p>
                )
              ) : null}
            </div>
          )
        })}
      </div>
      <SettingsSection
        data-settings-anchor="skills.conversation-imports"
        title={t('Conversation imports')}
        description={t('Choose what conversations can import into Open-Science.')}
        aria-label={t('Conversation imports')}
        className="mt-6 border-t border-border pt-4"
        contentClassName="mt-2"
      >
        <SettingsRow
          label={t('Skill packages')}
          description={
            <span className="line-clamp-2">
              {t(
                'Let the agent detect attached .zip and .skill packages and ask before importing them.'
              )}
            </span>
          }
          className="min-h-0 py-1.5"
        >
          <div className="flex justify-end">
            <SettingsToggle
              enabled={conversationSkillImportEnabled}
              aria-label={t('Toggle conversation Skill imports')}
              onToggle={() =>
                void setConversationSkillImportEnabled(!conversationSkillImportEnabled)
              }
            />
          </div>
        </SettingsRow>
      </SettingsSection>
    </div>
  )
}

export { SkillsPanel }
