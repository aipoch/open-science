import { createInstance } from 'i18next'
import { expect, it } from 'vitest'
import {
  packageResourceCommandProblem,
  packageResourceUploadError
} from './package-resource-upload-error'

const i18n = createInstance()
await i18n.init({ lng: 'en', fallbackLng: false, keySeparator: false, nsSeparator: false })

it.each([
  ['skill', 'SKILL_NOT_FOUND', 'This ZIP does not contain a Skill.'],
  ['skill', 'SKILL_NAME_MISSING', 'SKILL.md is missing a Skill name.'],
  ['skill', 'ZIP_UNREADABLE', 'This ZIP could not be opened.'],
  ['connector', 'CONNECTOR_JSON_INVALID', 'This file is not valid JSON.'],
  ['connector', 'CONNECTOR_CONFIG_INVALID', 'This JSON does not describe a usable Connector.'],
  [
    'specialist',
    'SPECIALIST_PACKAGE_INCOMPLETE',
    'This ZIP does not contain a complete Specialist package.'
  ],
  [
    'specialist',
    'RESOURCE_TYPE_UNSUPPORTED',
    'This file does not meet the Specialist format requirements.'
  ],
  [
    'connector',
    'RESOURCE_FORMAT_INVALID',
    'This file does not meet the Connector format requirements.'
  ],
  ['skill', 'RESOURCE_FORMAT_INVALID', 'This file does not meet the Skill format requirements.'],
  ['skill', 'RESOURCE_CHECK_FAILED', 'Could not check this file.'],
  ['skill', 'RESOURCE_TOO_LARGE', 'The per-file limit is 2.0 KiB.']
] as const)('maps %s %s to user copy and preserves technical information', (kind, code, text) => {
  const notice = packageResourceUploadError(i18n.t, kind, 2048, code, 'backend diagnostic')
  expect(notice.message).toContain(text)
  expect(notice.message).not.toContain('backend diagnostic')
  expect(notice.details).toBe(`${code}\nbackend diagnostic`)
})

it.each([
  ['No Skills found in the bundle.', 'SKILL_NOT_FOUND'],
  ['No resource inspection command.', 'RESOURCE_CHECK_FAILED']
] as const)('interprets the legacy diagnostic %s', (technicalInfo, code) => {
  expect(packageResourceCommandProblem(new Error(technicalInfo))).toEqual({ code, technicalInfo })
})
