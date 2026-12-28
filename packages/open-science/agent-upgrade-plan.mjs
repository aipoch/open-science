/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { fileURLToPath } from 'node:url'

import { resolveConfigRoot } from './config-root.mjs'
import { inspectInstallationActivity, installationRootForEntry } from './installation-startup.cjs'
import { locateBackend } from './locate-backend.mjs'
import { findNpmInstallation } from './mcp-repair.mjs'
import { requestServiceLifetime, verifyServiceConfigRoot } from './runtime-control.mjs'
import { getServiceStatus } from './service-control.mjs'

export const checkServiceUpgrade = async ({ configRoot, signal } = {}) => {
  const backend = await locateBackend({ required: false }).catch(() => undefined)
  const entry =
    backend?.entry ??
    (backend?.development
      ? fileURLToPath(new URL('../../out/backend/index.cjs', import.meta.url))
      : undefined)
  const selected = resolveConfigRoot({ override: configRoot, packaged: !backend?.development })
  const npm = await findNpmInstallation()
  const installation = {
    channel: npm ? 'npm' : backend?.development ? 'source' : 'unknown',
    packageRoot: npm?.packageRoot ?? null,
    runtimeRoot: entry ? installationRootForEntry(entry) : null
  }
  const inventory = entry ? inspectInstallationActivity(entry) : { status: 'unknown' }
  const relatedProfiles = [...new Set(inventory.occupants?.map(({ configRoot }) => configRoot))]
  const profiles = await Promise.all(
    relatedProfiles.map(async (root) => {
      const isSelected =
        root === selected ||
        (await verifyServiceConfigRoot(root, selected).then(
          () => true,
          () => false
        ))
      const owner = await requestServiceLifetime(root, 'status', undefined, signal).catch(
        () => undefined
      )
      const verified = inventory.occupants.some(
        (record) =>
          record.configRoot === root &&
          record.role !== 'helper' &&
          owner?.pid === record.pid &&
          owner.lifetime?.generation === record.generation
      )
      return {
        profile: root,
        selected: isSelected,
        activity: verified ? (owner.restartAdmission ?? 'unknown') : 'unknown',
        instance: verified ? { pid: owner.pid, generation: owner.lifetime.generation } : null
      }
    })
  )
  const selectedService = await getServiceStatus({ configRoot: selected, signal })
  signal?.throwIfAborted()
  const blockingReasons = []
  if (inventory.status !== 'observed') blockingReasons.push(inventory.status)
  if (profiles.length) blockingReasons.push('installation_in_use')
  if (selectedService.status !== 'stopped' && !profiles.some((item) => item.selected))
    blockingReasons.push('selected_service_installation_unconfirmed')
  if (!npm) blockingReasons.push('npm_installation_unconfirmed')
  return {
    status: blockingReasons.length ? 'blocked' : 'ready_for_npm',
    profile: selected,
    installation,
    profiles,
    blockingReasons,
    next: profiles.length
      ? [
          {
            action: 'review_affected_profiles',
            requiresUser: profiles.some((item) => !item.selected)
          }
        ]
      : blockingReasons.length
        ? [{ action: 'verify_installation_and_profile' }]
        : [{ action: 'update_same_npm_installation', requiresUser: true }]
  }
}
