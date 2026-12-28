import { ownRuntimeDataDirectory } from '../runtime-ownership'
import { isAbsolute, resolve } from 'node:path'
import {
  DataDirectoryUnavailableError,
  isDataDirectoryUnavailable
} from './data-directory-availability'
import { initDataRoot, resolveDataRoot, samePath } from '../storage-root'
import { SettingsDocumentStore } from '../settings/document-store'
import { SettingsRepository } from '../settings/repository'

// A saved root is authoritative. Completed installs without one retain historical routing;
// incomplete onboarding only offers the new default and never saves a root.
export const initializeDataLocation = async (
  repository: SettingsRepository,
  expectedDataRoot?: string
): Promise<void> => {
  const settings = await repository.getSettings()
  initDataRoot(settings.dataRoot, settings.onboardingCompletedAt)
  const root = resolveDataRoot()
  if (
    expectedDataRoot !== undefined &&
    (!isAbsolute(expectedDataRoot) || !samePath(resolve(root), resolve(expectedDataRoot)))
  )
    throw new Error('The saved data location changed after restart preflight.')
  if (
    (settings.dataRoot !== undefined || settings.onboardingCompletedAt !== undefined) &&
    (await isDataDirectoryUnavailable(root))
  )
    throw new DataDirectoryUnavailableError(root)
  await ownRuntimeDataDirectory(root)
  if (settings.dataRoot === undefined && settings.onboardingCompletedAt !== undefined) {
    await repository.persistLegacyDataRoot(root, settings.onboardingCompletedAt)
    initDataRoot(root, settings.onboardingCompletedAt)
  }
}

export const prepareApplicationLocations = async (
  configRoot: string,
  expectedDataRoot?: string
): Promise<{ settingsStore: SettingsDocumentStore; repository: SettingsRepository }> => {
  const settingsStore = new SettingsDocumentStore(configRoot)
  const repository = new SettingsRepository(settingsStore)
  await initializeDataLocation(repository, expectedDataRoot)
  return { settingsStore, repository }
}
