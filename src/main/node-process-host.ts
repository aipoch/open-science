import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process'

// Already-resolved spawn inputs: env and args come from prepareModelConfig merged over the base
// process env; configFiles are written by the runtime before this call.
export type AgentProcessSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio & { stdio: 'pipe' }
) => ChildProcessWithoutNullStreams

// A desktop helper reuses Electron's Node mode; a standalone helper runs the current ordinary Node
// executable. An explicit undefined removes an inherited Electron flag from spawn environments.
export const nodeRuntimeEnvironment = (): NodeJS.ProcessEnv => ({
  ELECTRON_RUN_AS_NODE: process.versions.electron ? '1' : undefined,
  ...Object.fromEntries(
    [
      'OPEN_SCIENCE_INSTALLATION_OWNER',
      'OPEN_SCIENCE_INSTALLATION_STATE_ROOT',
      'OPEN_SCIENCE_E2E_STORAGE_ROOT',
      'OPEN_SCIENCE_CONFIG_ROOT',
      'OPEN_SCIENCE_STORAGE_ROOT',
      'OPEN_SCIENCE_HOST_HOME',
      'OPEN_SCIENCE_APPLICATION_PATH',
      'OPEN_SCIENCE_RESOURCES_PATH',
      'OPEN_SCIENCE_APPLICATION_VERSION',
      'OPEN_SCIENCE_HOST_PACKAGED'
    ].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))
  )
})

export const nodeRuntimeEnvironmentEntries = (): Array<{ name: string; value: string }> =>
  Object.entries(nodeRuntimeEnvironment()).flatMap(([name, value]) =>
    value === undefined ? [] : [{ name, value }]
  )
