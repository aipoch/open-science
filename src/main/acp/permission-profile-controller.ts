import type { SessionModeState } from '@agentclientprotocol/sdk'

import {
  PERMISSION_PROFILE_IDS,
  type PermissionProfileId,
  type SessionPermissionProfileState
} from '../../shared/permission-profiles'

const DEFAULT_MODE_ID = 'default'
const AUTO_MODE_ID = 'auto'
const FULL_ACCESS_MODE_ID = 'bypassPermissions'

type PermissionProfileApplication = {
  modeId?: string
  state: SessionPermissionProfileState
}

class PermissionProfileUnavailableError extends Error {
  constructor(profile: PermissionProfileId) {
    super(
      profile === 'full'
        ? 'Full access is not available for the current Agent session.'
        : `Permission profile is not available: ${profile}`
    )
    this.name = 'PermissionProfileUnavailableError'
  }
}

const availableModeIds = (modes: SessionModeState | null | undefined): string[] =>
  modes?.availableModes.map((mode) => mode.id) ?? []

// Claude Code and CodeBuddy ask the host for permission in default mode. A resumed
// session can still be in a native auto-approval mode, even for an app Full profile.
export const resolveBrokerDefaultProfile = (
  profile: PermissionProfileId,
  modes: SessionModeState | null | undefined
): PermissionProfileApplication => {
  const ids = availableModeIds(modes)
  if (modes && !ids.includes(DEFAULT_MODE_ID)) {
    throw new PermissionProfileUnavailableError(profile)
  }
  return {
    ...(modes && modes.currentModeId !== DEFAULT_MODE_ID ? { modeId: DEFAULT_MODE_ID } : {}),
    state: {
      selectedProfile: profile,
      effectiveProfile: profile,
      currentModeId: modes ? DEFAULT_MODE_ID : undefined,
      availableModeIds: ids,
      ...(profile === 'auto' ? { autoReviewStrategy: 'conservative' as const } : {}),
      fullAccessAvailable: true
    }
  }
}

// Maps stable application semantics onto the modes advertised by the active Agent. Auto has a
// conservative application fallback; Full access is offered only when bypass is genuinely available.
type ResolveOptions = {
  // Frameworks with no native bypass mode (e.g. opencode) can still offer Full access when the app
  // owns the permission decision: the agent is configured to delegate every prompt to the client and
  // the broker auto-approves them. Set this so 'full' is offered and enforced app-side, not natively.
  brokerEnforcesFullAccess?: boolean
  // Some adapters expose a native bypass under a different id (CodeBuddy: `fullAccess`).
  fullAccessModeId?: string
}

const resolvePermissionProfileApplication = (
  profile: PermissionProfileId,
  modes: SessionModeState | null | undefined,
  options: ResolveOptions = {}
): PermissionProfileApplication => {
  const modeIds = availableModeIds(modes)
  const hasMode = (modeId: string): boolean => modeIds.includes(modeId)
  const fullAccessModeId = options.fullAccessModeId ?? FULL_ACCESS_MODE_ID
  const nativeBypass = hasMode(fullAccessModeId)
  const fullAccessAvailable = nativeBypass || options.brokerEnforcesFullAccess === true

  if (profile === 'full' && !fullAccessAvailable) {
    throw new PermissionProfileUnavailableError(profile)
  }

  // Broker fallback cannot downgrade a provider that remains in native bypass.
  if (
    profile !== 'full' &&
    modes?.currentModeId === fullAccessModeId &&
    !hasMode(DEFAULT_MODE_ID) &&
    !(profile === 'auto' && hasMode(AUTO_MODE_ID))
  ) {
    throw new PermissionProfileUnavailableError(profile)
  }

  if (profile === 'auto') {
    const nativeAuto = hasMode(AUTO_MODE_ID)
    const modeId = nativeAuto
      ? AUTO_MODE_ID
      : hasMode(DEFAULT_MODE_ID)
        ? DEFAULT_MODE_ID
        : undefined

    return {
      modeId,
      state: {
        selectedProfile: profile,
        effectiveProfile: profile,
        currentModeId: modeId ?? modes?.currentModeId,
        availableModeIds: modeIds,
        autoReviewStrategy: nativeAuto ? 'native' : 'conservative',
        fullAccessAvailable,
        ...(!nativeAuto
          ? {
              message:
                'This model does not provide native auto review. Open-Science will auto-approve only clearly low-risk workspace operations.'
            }
          : {})
      }
    }
  }

  const modeId = profile === 'full' ? fullAccessModeId : DEFAULT_MODE_ID
  const canSetMode = hasMode(modeId)

  return {
    modeId: canSetMode ? modeId : undefined,
    state: {
      selectedProfile: profile,
      effectiveProfile: profile,
      currentModeId: canSetMode ? modeId : modes?.currentModeId,
      availableModeIds: modeIds,
      fullAccessAvailable
    }
  }
}

export const restrictPermissionProfile = (
  profile: PermissionProfileId,
  ceiling?: PermissionProfileId
): PermissionProfileId =>
  ceiling && PERMISSION_PROFILE_IDS.indexOf(profile) > PERMISSION_PROFILE_IDS.indexOf(ceiling)
    ? ceiling
    : profile

// A mode notification has no user request identity. It may tighten the current selection,
// but only a confirmed application request can raise it, even after a failed mode change.
const applyCurrentModeUpdate = (
  state: SessionPermissionProfileState,
  currentModeId: string,
  options: Pick<ResolveOptions, 'fullAccessModeId'> = {}
): SessionPermissionProfileState => {
  // A default-mode echo carries no change to the app's broker-owned profile.
  if (currentModeId === DEFAULT_MODE_ID && state.currentModeId === DEFAULT_MODE_ID) return state
  if (currentModeId === (options.fullAccessModeId ?? FULL_ACCESS_MODE_ID)) {
    if (state.selectedProfile !== 'full') return state
    return {
      ...state,
      selectedProfile: 'full',
      effectiveProfile: 'full',
      currentModeId,
      autoReviewStrategy: undefined,
      message: undefined
    }
  }

  if (currentModeId === AUTO_MODE_ID) {
    if (state.selectedProfile === 'ask') return state
    return {
      ...state,
      selectedProfile: 'auto',
      effectiveProfile: 'auto',
      currentModeId,
      autoReviewStrategy: 'native',
      message: undefined
    }
  }

  if (currentModeId === DEFAULT_MODE_ID && state.autoReviewStrategy !== 'conservative') {
    return {
      ...state,
      selectedProfile: 'ask',
      effectiveProfile: 'ask',
      currentModeId,
      autoReviewStrategy: undefined,
      message: undefined
    }
  }

  return { ...state, currentModeId }
}

export {
  AUTO_MODE_ID,
  DEFAULT_MODE_ID,
  FULL_ACCESS_MODE_ID,
  PermissionProfileUnavailableError,
  applyCurrentModeUpdate,
  resolvePermissionProfileApplication
}
export type { PermissionProfileApplication }
