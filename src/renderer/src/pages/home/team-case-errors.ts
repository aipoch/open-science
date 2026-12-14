import type { TFunction } from 'i18next'
import type { TeamView } from '../../../../shared/team'
import type { TeamCaseDownloadSnapshot, TeamCaseErrorCode } from '../../../../shared/team-cases'
import type { NoticeLevel } from '@/components/ui/notice-chrome'

export type TeamCaseErrorPresentation = {
  level: NoticeLevel
  title: string
  description: string
  canOpenTeamSettings: boolean
  canRetry: boolean
}

export function resolveTeamCaseAccessError(team: TeamView | undefined): TeamCaseErrorCode | null {
  if (!team || team.state === 'unconfigured') return 'unconfigured'
  if (team.state === 'expired') return 'expired'
  if (team.state === 'unreachable') return 'network'
  if (team.state === 'blocked') {
    const code = team.error?.code
    if (
      code === 'license-inactive' ||
      code === 'seat-required' ||
      code === 'org-inactive' ||
      code === 'account-disabled'
    ) {
      return code
    }
    return 'signed-out'
  }
  if (team.state !== 'authenticated') return 'signed-out'
  return null
}

export function describeTeamCaseError(
  errorCode: TeamCaseErrorCode,
  t: TFunction
): TeamCaseErrorPresentation {
  switch (errorCode) {
    case 'unconfigured':
      return {
        level: 'info',
        title: t('Connect to your team'),
        description: t(
          'Configure and sign in to a team server in Settings to browse and import team cases.'
        ),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'signed-out':
      return {
        level: 'info',
        title: t('Sign in to team'),
        description: t(
          'Sign in to your team account in Settings to view cases shared in your team.'
        ),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'expired':
      return {
        level: 'warning',
        title: t('Your team session expired'),
        description: t(
          'Sign in again in team Settings to continue searching and importing team cases.'
        ),
        canOpenTeamSettings: true,
        canRetry: true
      }
    case 'storage-not-configured':
      return {
        level: 'warning',
        title: t('Case sharing is not configured'),
        description: t(
          'Object storage for team case sharing is not configured on this team server yet.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'storage-unavailable':
      return {
        level: 'warning',
        title: t('Case storage is temporarily unavailable'),
        description: t(
          'The team case storage service could not be reached. Please try again shortly.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'not-found':
      return {
        level: 'warning',
        title: t('team case not found'),
        description: t('This case may have been deleted or may no longer be visible to your team.'),
        canOpenTeamSettings: false,
        canRetry: false
      }
    case 'license-inactive':
      return {
        level: 'error',
        title: t('team license inactive'),
        description: t('Your team does not have an active license for case sharing.'),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'seat-required':
      return {
        level: 'error',
        title: t('team seat required'),
        description: t('An assigned team seat is required before you can access team cases.'),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'org-inactive':
      return {
        level: 'error',
        title: t('team inactive'),
        description: t('Your team is currently inactive. Contact your administrator.'),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'account-disabled':
      return {
        level: 'error',
        title: t('Account disabled'),
        description: t(
          'Your team account is disabled. Contact your team administrator for access.'
        ),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'no-organization':
      return {
        level: 'warning',
        title: t('No team assigned'),
        description: t('Join a team before browsing or importing shared cases.'),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'forbidden':
      return {
        level: 'error',
        title: t('Permission denied'),
        description: t('Your role does not have permission to access team cases.'),
        canOpenTeamSettings: true,
        canRetry: false
      }
    case 'rate-limited':
      return {
        level: 'warning',
        title: t('Too many requests'),
        description: t('Please wait a moment before searching or downloading again.'),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'package-too-large':
      return {
        level: 'error',
        title: t('Package exceeds upload limit'),
        description: t(
          'This Session package exceeds the maximum upload size allowed by your team server.'
        ),
        canOpenTeamSettings: false,
        canRetry: false
      }
    case 'package-invalid':
      return {
        level: 'error',
        title: t('Invalid package or case details'),
        description: t(
          'team rejected the package or case details. Check the case name and try again.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'unsupported-package':
      return {
        level: 'error',
        title: t('Unsupported package format'),
        description: t(
          'This team server rejected the package format as unsupported. Check the server version or package contents.'
        ),
        canOpenTeamSettings: false,
        canRetry: false
      }
    case 'upload-in-progress':
      return {
        level: 'warning',
        title: t('Upload still processing'),
        description: t(
          'team is still processing this upload. Wait a moment and refresh team cases before retrying.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'upload-timeout':
      return {
        level: 'warning',
        title: t('Upload timed out'),
        description: t(
          'Uploading or validating the team case timed out. Check your connection and try again.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'url-expired':
      return {
        level: 'warning',
        title: t('Download link expired'),
        description: t(
          'The temporary download link expired before completion. Please try importing again.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'verification-failed':
      return {
        level: 'error',
        title: t('Package verification failed'),
        description: t(
          'The downloaded .science package did not match the expected size or SHA-256 checksum, so import did not start.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'capacity':
      return {
        level: 'error',
        title: t('Not enough disk space'),
        description: t(
          'Free up disk space or check package size limits before importing this team case.'
        ),
        canOpenTeamSettings: false,
        canRetry: false
      }
    case 'import-busy':
      return {
        level: 'warning',
        title: t('Another download or import is already in progress'),
        description: t('Finish or cancel the current case transfer before starting another one.'),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'timeout':
      return {
        level: 'warning',
        title: t('Request timed out'),
        description: t(
          'The team server took too long to respond. Check your connection and try again.'
        ),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'network':
      return {
        level: 'warning',
        title: t('Could not connect to team'),
        description: t(
          'Check your network connection and team server address in Settings, then try again.'
        ),
        canOpenTeamSettings: true,
        canRetry: true
      }
    case 'invalid-response':
      return {
        level: 'error',
        title: t('Unexpected response from team'),
        description: t('The team server returned an invalid team case response.'),
        canOpenTeamSettings: false,
        canRetry: true
      }
    case 'cancelled':
      return {
        level: 'info',
        title: t('Operation cancelled'),
        description: t('The team case request was cancelled.'),
        canOpenTeamSettings: false,
        canRetry: true
      }
    default:
      return {
        level: 'error',
        title: t('Could not load team cases'),
        description: t('An unexpected error occurred while communicating with team.'),
        canOpenTeamSettings: false,
        canRetry: true
      }
  }
}

export function teamCaseErrorNoticeActions(
  presentation: TeamCaseErrorPresentation,
  t: TFunction,
  options: {
    onOpenTeamSettings?: () => void
    onRetry?: () => void
  }
): {
  primaryButton?: { label: string; onClick: () => void }
  secondaryButton?: { label: string; onClick: () => void }
} {
  const settingsButton =
    presentation.canOpenTeamSettings && options.onOpenTeamSettings
      ? { label: t('Open team Settings'), onClick: options.onOpenTeamSettings }
      : undefined
  const retryButton =
    presentation.canRetry && options.onRetry
      ? { label: t('Retry'), onClick: options.onRetry }
      : undefined
  return {
    primaryButton: settingsButton ?? retryButton,
    secondaryButton: settingsButton && retryButton ? retryButton : undefined
  }
}

export function formatTeamCaseDownloadLabel(
  snapshot: TeamCaseDownloadSnapshot,
  t: TFunction
): string {
  if (snapshot.state === 'verifying') return t('Verifying download…')
  if (snapshot.state === 'downloading' && snapshot.totalBytes && snapshot.totalBytes > 0) {
    const percent = Math.min(
      100,
      Math.max(0, Math.round((snapshot.completedBytes / snapshot.totalBytes) * 100))
    )
    return t('Downloading {{percent}}%', { percent })
  }
  return t('Preparing download…')
}
