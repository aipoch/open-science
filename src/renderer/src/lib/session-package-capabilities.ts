import { isDesktopRenderer } from './interface-scale'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../shared/web-event-connection'

export const isLocalWebSurface = (): boolean =>
  typeof document !== 'undefined' &&
  document.documentElement.getAttribute(WEB_EVENT_SURFACE_ATTRIBUTE) === 'true' &&
  document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE) === 'local'

export const isRemoteWebSurface = (): boolean =>
  typeof document !== 'undefined' &&
  document.documentElement.getAttribute(WEB_EVENT_SURFACE_ATTRIBUTE) === 'true' &&
  document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE) !== 'local'

// Local Web may import because it can stage an uploaded package; remote Web stays hidden.
export const sessionPackageImportAvailable = (): boolean =>
  Boolean(window.api?.sessions?.importPackage) && !isRemoteWebSurface()

// Team cases use LOCAL IPC routes: available in Electron desktop and Local Web, hidden in Remote Web.
export const teamCaseSharingAvailable = (): boolean =>
  Boolean(window.api?.sessions?.orgCasesList) && !isRemoteWebSurface()

// A remote Web contract can install a rejecting stub. Check the caller as well as the methods.
export const localSettingsCommandsAvailable = (
  ...methods: (keyof Window['api']['settings'])[]
): boolean =>
  isDesktopRenderer() ||
  (!isRemoteWebSurface() &&
    methods.every((method) => typeof window.api?.settings?.[method] === 'function'))

export const teamSettingsAvailable = (): boolean => localSettingsCommandsAvailable('labSetServer')

export const speechSettingsAvailable = (): boolean =>
  !isRemoteWebSurface() && typeof window.api?.settings?.getSpeechModels === 'function'

export const speechAnswerAvailable = (): boolean =>
  typeof window !== 'undefined' &&
  !isRemoteWebSurface() &&
  typeof window.api?.speech?.readAnswerSegment === 'function' &&
  typeof window.api?.speech?.cancelReadAnswer === 'function'
