import { rm } from 'node:fs/promises'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { assertUsableSkillName, type SkillAuthoringCatalog } from '@aipoch/skills'
import { HostSkillsService } from './host-skills-service'

const log = createLogger('codebuddy-skill-authoring')

export type SkillDraft = { name?: string; publishedId?: string; dispose?: () => Promise<void> }
export type SkillAuthoringScope = { draft: SkillDraft; publish: boolean }

export class CodeBuddySkillAuthoring {
  private readonly roots = new Map<SkillDraft, { path: string; pending: Set<Promise<unknown>> }>()

  async shutdown(): Promise<void> {
    await Promise.all([...this.roots.keys()].map((draft) => draft.dispose?.()))
  }

  constructor(
    private readonly options: {
      storageRoot: string
      catalog: SkillAuthoringCatalog
      refresh: () => Promise<void> | void
    }
  ) {}

  bind(
    { draft, publish }: SkillAuthoringScope,
    current: () => boolean
  ): Pick<HostSkillsService, 'dispatch'> {
    const { catalog, storageRoot, refresh } = this.options
    // A private draft root prevents name collisions from opening another Session's draft.
    const root = this.roots.get(draft) ?? {
      path: join(storageRoot, 'skill-authoring', randomUUID()),
      pending: new Set<Promise<unknown>>()
    }
    if (!draft.dispose) {
      this.roots.set(draft, root)
      draft.dispose = async () => {
        if (!this.roots.delete(draft)) return
        try {
          // Revoke first, then let already-started filesystem operations settle.
          await Promise.allSettled(root.pending)
          await rm(root.path, { recursive: true, force: true, maxRetries: 3 })
        } catch (error) {
          log.warn('Private Skill draft cleanup failed', diagnosticErrorFields(error))
        }
      }
    }
    const check = (): void => {
      if (!current() || !this.roots.has(draft))
        throw new Error('Skill creation authorization expired.')
    }
    const service = new HostSkillsService({
      storageRoot: root.path,
      // An edit queued behind a publication may outlive the invocation or the draft.
      beforeMutation: () => {
        check()
        if (draft.publishedId) throw new Error('This Skill has already been published.')
      },
      catalog: {
        list: async () =>
          (await catalog.list()).filter(
            (skill) =>
              (!draft.publishedId && skill.source === 'featured' && skill.id === 'skill-creator') ||
              (skill.source === 'personal' && skill.id === draft.publishedId)
          ),
        withSkillRead: (id, read) => catalog.withSkillRead(id, read),
        publishPersonalDirectory: async (name, path, overwrite) => {
          check()
          if (overwrite || draft.publishedId || name !== draft.name || !publish) {
            throw new Error('Publication requires confirmation from the user for this draft.')
          }
          const id = await catalog.publishPersonalDirectory(name, path, false)
          draft.publishedId = id
          return id
        },
        deletePublished: async () => {
          throw new Error('Deletion is unavailable during Skill creation.')
        }
      },
      onPublishedSkillsChanged: refresh
    })
    const dispatch: HostSkillsService['dispatch'] = async (request) => {
      const operation = service.dispatch(request)
      root.pending.add(operation)
      try {
        return await operation
      } finally {
        root.pending.delete(operation)
      }
    }
    return {
      dispatch: async (request: unknown) => {
        check()
        const { op, params } = request as { op: string; params: Record<string, unknown> }
        const name = typeof params.name === 'string' ? params.name : ''
        if (op === 'list') return dispatch(request)
        // Resolve the original name only to this turn's committed personal ID.
        if (op === 'read' && draft.publishedId && name === draft.name) {
          return dispatch({ op, params: { ...params, name: draft.publishedId } })
        }
        if (op === 'read' && name === (draft.publishedId ?? 'skill-creator'))
          return dispatch(request)
        if (op === 'publish' && !publish) {
          throw new Error(
            'Ask the user to reply "Publish <draft-name>" in a new message before publishing.'
          )
        }
        if (op === 'edit' && publish) {
          throw new Error('The confirmed draft cannot be edited during publication.')
        }
        if (!draft.name && op === 'edit' && name !== 'skill-creator') {
          assertUsableSkillName(name)
          draft.name = name
        }
        if (
          !draft.publishedId &&
          name === draft.name &&
          ['read', 'edit', 'validate', 'publish'].includes(op) &&
          params.overwrite !== true
        ) {
          return dispatch(request)
        }
        throw new Error(
          'Only the current new Skill can be authored. Overwrite and deletion are unavailable.'
        )
      }
    }
  }
}
