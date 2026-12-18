export { restrictWindowsFolderWrites } from './platform/windows-appcontainer.js'
export {
  NotebookNetworkRuntime,
  installWindows,
  setWindowsRuntimeAccess,
  getWindowsRuntimeAccess,
  preflightWindowsFilesystem,
  isWindowsProtectionConfigured,
  removeWindows,
  statusForPlatform,
  type NetworkAskCallback,
  type NetworkRuntimeConfig,
  type NetworkWrapRequest,
  type SandboxDependencyCheck,
  type WindowsShell,
  type WindowsAclPreflightRequest,
  type WindowsAclPreflightResult,
  type WindowsRuntimeVerification
} from './notebook-runtime.js'
