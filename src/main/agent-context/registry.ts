// Inventory of model-facing context as it is delivered today. See README.md.

import {
  AGENT_BEHAVIOR_SYSTEM_PROMPT_APPEND,
  ARTIFACT_FILE_SYSTEM_PROMPT_APPEND,
  AUTHORIZED_DIRECTORIES_PROMPT,
  IMAGE_TOOL_GUIDANCE,
  LARGE_DATA_FILE_SYSTEM_PROMPT_APPEND,
  NOTEBOOK_SYSTEM_PROMPT_APPEND,
  REMOTE_COMPUTE_AWARENESS_SYSTEM_PROMPT_APPEND,
  SESSION_PLAN_SYSTEM_PROMPT_APPEND,
  SKILL_IMPORT_SYSTEM_PROMPT_APPEND,
  TURN_CONTINUITY_SYSTEM_PROMPT_APPEND,
  renderProjectAgentContext,
  renderSessionPlanFileInstructions,
  renderShellRuntimeInstructions,
  renderSpecialistIdentity,
  renderUserSkillDirectories
} from '../../shared/agent-context/primary-system'
import { LOCATED_CONTEXT_SEGMENTS } from './located-segments'

/** Where the segment lands in the provider request. */
export type ContextSlot = 'instructions' | 'messages' | 'tools' | 'tool-results' | 'side-channel'

/** How often the fact changes. Determines where it may live and when it is re-sent. */
export type ContextLifetime = 'static' | 'session' | 'turn' | 'event'

/** Who authors the fact, which also decides whether it is an instruction or data. */
export type ContextSource = 'harness' | 'host-app' | 'user' | 'tool' | 'environment' | 'model'

/** How the fact reaches the model. */
export type ContextMode = 'pushed' | 'on-demand'

type ContextSegmentMetadata = Readonly<{
  id: string
  slot: ContextSlot
  lifetime: ContextLifetime
  source: ContextSource
  mode: ContextMode
  /** One sentence describing when the segment is included. */
  when: string
}>

export type LocatedContextSegment = ContextSegmentMetadata &
  Readonly<{ location: string; content?: never }>

export type ContextSegment =
  | LocatedContextSegment
  | (ContextSegmentMetadata &
      Readonly<{
        content: string | ((...args: never[]) => string)
        location?: never
      }>)

export const CONTEXT_SEGMENTS: readonly ContextSegment[] = Object.freeze([
  {
    id: 'primary.system.agent-behavior',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, independent of tooling.',
    content: AGENT_BEHAVIOR_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.authorized-directories-rule',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Included as part of the primary Agent behavior instructions.',
    content: AUTHORIZED_DIRECTORIES_PROMPT
  },
  {
    id: 'primary.system.turn-continuity',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, independent of tooling.',
    content: TURN_CONTINUITY_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.large-file',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, independent of tooling.',
    content: LARGE_DATA_FILE_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.remote-compute',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, whether or not a Compute Host is configured.',
    content: REMOTE_COMPUTE_AWARENESS_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.artifact',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session tooling includes artifacts.',
    content: ARTIFACT_FILE_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.notebook',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session tooling includes Notebook tools.',
    content: NOTEBOOK_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.image-tools',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session tooling includes image tools.',
    content: IMAGE_TOOL_GUIDANCE
  },
  {
    id: 'primary.system.skill-import',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session tooling includes the Skill import action.',
    content: SKILL_IMPORT_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.session-plan',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'The session has a Plan service.',
    content: SESSION_PLAN_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.plan-file',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'The session has a Plan service, notebook tools, and an artifacts data root.',
    content: renderSessionPlanFileInstructions
  },
  {
    id: 'primary.system.shell-runtime',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session with notebook tools and a resolved shell runtime contract.',
    content: renderShellRuntimeInstructions
  },
  {
    id: 'primary.system.project-agent-context',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'The project supplies non-empty Agent Context.',
    content: renderProjectAgentContext
  },
  {
    id: 'primary.system.specialist-identity',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'A bound Specialist has a non-empty system prompt, delivered through the framework session append or prompt prefix.',
    content: renderSpecialistIdentity
  },
  {
    id: 'primary.system.user-skill-directories',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'An external framework supports Skills and backend resolution includes Skill and connector context.',
    content: renderUserSkillDirectories
  },
  ...LOCATED_CONTEXT_SEGMENTS
])
