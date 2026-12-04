type ActiveProjectListener = (projectId: string | undefined) => void

// Keeps project ownership available to renderer stores without importing the navigation graph.
let activeProjectId: string | undefined
const listeners = new Set<ActiveProjectListener>()

export const getActiveProjectId = (): string | undefined => activeProjectId

export const subscribeActiveProject = (listener: ActiveProjectListener): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const setActiveProjectId = (projectId: string | undefined): void => {
  if (projectId === activeProjectId) return
  activeProjectId = projectId
  for (const listener of listeners) listener(projectId)
}
