/* eslint-disable @typescript-eslint/explicit-function-return-type */

import * as acp from '@agentclientprotocol/sdk'
import optimizationFixture from '../../test/fixtures/prompt-optimization/plain-draft.json' with { type: 'json' }
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import JSZip from 'jszip'
import { utils as spreadsheetUtils, write as writeSpreadsheet } from 'styled-exceljs'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile
} from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { macAcceptance } from './macos-acceptance.mjs'
import { researchPrompt, runResearchAnalysis } from './research-analysis.mjs'
import { kernelRecoveryRequest, exerciseKernelRecovery } from './kernel-fence.mjs'

// A provider-boundary fault used by the Resume recovery journey. Application state and IPC stay real.
const failResumeAttachmentWhenRequested = async (cwd) => {
  let message
  try {
    message = await readFile(join(cwd, '.e2e-resume-attachment-failure'), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  throw acp.RequestError.internalError({}, message)
}
const coldRecoverySessions = new Set()
const planRecoveryScenarios = new Set()
const PLAN_DISMISS_PROMPT = 'Create the live dismissal regression Plan.'
const PLAN_RECOVERY_PROMPT = 'Create the feedback Stop Resume regression Plan.'
const PLAN_RECOVERY_FEEDBACK = 'Revise this Plan for the feedback Stop Resume regression.'
const VERSION = '1.0.0'
const WSL_SETUP_DIAGNOSTICS_PROMPT = 'Verify WSL setup diagnostic tools.'
const WSL_SETUP_UNAVAILABLE_PROMPT = 'Verify WSL setup tools are unavailable.'
const PERMISSION_PROMPT = 'Request fixture permission.'
const MEMORY_DENIAL_PROMPT = '请把测试用的周报格式保存到项目记忆里。'
const PARTIAL_MEMORY_PROMPT = '请先读取记忆分类，再把测试用的周报格式保存到项目记忆里。'
const SKILL_PERMISSION_PROMPT = 'Request fixture skill permission.'
const MEMORY_RECALL_PROMPT = 'Verify automatic memory recall.'
const MEMORY_RECALL_ENTRY = 'Keep every response concise and welcoming.'
const PROVIDER_BRIDGE_PROMPT = 'Verify the provider bridge.'
const PROVIDER_RUNTIME_FAILURE_PROMPT = 'Verify runtime provider failure synchronization.'
const NOTEBOOK_LIFECYCLE_PROMPT = 'Verify the notebook lifecycle.'
const PERFORMANCE_NOTEBOOK_LIFECYCLE_PROMPT = 'Profile the notebook lifecycle.'
const NOTEBOOK_MUTATION_CANCELLATION_PROMPT = 'Verify Notebook mutation cancellation.'
const NOTEBOOK_LONG_MUTATION_PROMPT = 'Verify a long Notebook mutation.'
const NOTEBOOK_REAL_ENVIRONMENT_PROMPT = 'Verify a real Notebook environment.'
const NOTEBOOK_PACKAGE_CANCELLATION_PROMPT = 'Verify Notebook package cancellation.'
const ARTIFACT_PROVENANCE_PROMPT = 'Create a provenance artifact.'
const PDF_CHART_ARTIFACTS_PROMPT = 'Create the PDF chart preview fixtures.'
const PREVIEW_CONTEXT_MENU_ARTIFACTS_PROMPT = 'Create preview context menu artifacts.'
const SPREADSHEET_SEARCH_ARTIFACT_PROMPT = 'Create spreadsheet search fixture.'
const PREVIEW_CONTEXT_MENU_DOCX_BASE64 =
  'UEsDBAoAAAAIABQ7HF15bjPX6AAAAK0BAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH1QyU7DMBD9FWuuKHHggBCK0wPLETiUDxjZk8SqN3nc0v49Tlt6QIXjzFv1+tXeO7GjzDYGBbdtB4KCjsaGScHn+rV5AMEFg0EXAyk4EMNq6NeHRCyqNrCCuZT0KCXrmTxyGxOFiowxeyz1zJNMqDc4kbzrunupYygUSlMWDxj6Zxpx64p42df3qUcmxyCeTsQlSwGm5KzGUnG5C+ZXSnNOaKvyyOHZJr6pBJBXExbk74Cz7r0Ok60h8YG5vKGvLPkVs5Em6q2vyvZ/mys94zhaTRf94pZy1MRcF/euvSAebfjpL49zD99QSwMECgAAAAAAFDscXQAAAAAAAAAAAAAAAAYAAABfcmVscy9QSwMECgAAAAgAFDscXZv9N+qtAAAAKQEAAAsAAABfcmVscy8ucmVsc43POw7CMAwG4KtE3mlaBoRQ0y4IqSsqB7ASN61oHkrCo7cnAwNFDIy2f3+W6/ZpZnanECdnBVRFCYysdGqyWsClP232wGJCq3B2lgQsFKFt6jPNmPJKHCcfWTZsFDCm5A+cRzmSwVg4TzZPBhcMplwGzT3KK2ri27Lc8fBpwNpknRIQOlUB6xdP/9huGCZJRydvhmz6ceIrkWUMmpKAhwuKq3e7yCzwpuarF5sXUEsDBAoAAAAAABQ7HF0AAAAAAAAAAAAAAAAFAAAAd29yZC9QSwMECgAAAAgAFDscXX5QYG+1AAAA9wAAABEAAAB3b3JkL2RvY3VtZW50LnhtbEWOO27DMAxAryJob+R2KALDdraszdAeQJHoRIBFGiQdO7ev5AxZHsHfI7vTlifzAJZE2NvPQ2MNYKCY8Nbbv9/zx9EaUY/RT4TQ2yeIPQ3d2kYKSwZUUwQo7drbu+rcOifhDtnLgWbA0huJs9eS8s2txHFmCiBS/HlyX03z7bJPaKvySvFZ41zBFTpcGB4JVhMIFTY15eRifsYxBTBj2nRh6FwdrOSd+7pA0Au7vfDyuvfPwz9QSwECFAAKAAAACAAUOxxdeW4z1+gAAACtAQAAEwAAAAAAAAAAAAAAAAAAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAAoAAAAAABQ7HF0AAAAAAAAAAAAAAAAGAAAAAAAAAAAAEAAAABkBAABfcmVscy9QSwECFAAKAAAACAAUOxxdm/036q0AAAApAQAACwAAAAAAAAAAAAAAAAA9AQAAX3JlbHMvLnJlbHNQSwECFAAKAAAAAAAUOxxdAAAAAAAAAAAAAAAABQAAAAAAAAAAABAAAAATAgAAd29yZC9QSwECFAAKAAAACAAUOxxdflBgb7UAAAD3AAAAEQAAAAAAAAAAAAAAAAA2AgAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAUABQAgAQAAGgMAAAAA'

const createPreviewContextMenuXlsxBase64 = async () => {
  const archive = new JSZip()
  archive.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
  )
  archive.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
  )
  archive.file(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Results" sheetId="1" r:id="rId1"/></sheets></workbook>'
  )
  archive.file(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
  )
  archive.file(
    'xl/worksheets/sheet1.xml',
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Gene</t></is></c><c r="B1" t="inlineStr"><is><t>log2FC</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>GENE0001</t></is></c><c r="B2"><v>-1.25</v></c></row></sheetData></worksheet>'
  )
  return archive.generateAsync({ type: 'base64', compression: 'DEFLATE' })
}
const DELEGATION_TERMINAL_PROMPT = 'Run the production delegation terminal journey.'
const DELEGATION_ARTIFACT_VERSION_INPUT_PROMPT =
  'Run the production Artifact Version input delegation journey.'
const DELEGATION_BOUNDED_COLLECT_PROMPT = 'Run the production bounded collect journey.'
const DELEGATION_BOUNDED_RECOLLECT_PROMPT = 'Collect the running Subagent in Turn B.'
const DELEGATION_SCROLL_INTENT_PROMPT = 'Run the production Subagent scroll intent journey.'
const DELEGATED_SCROLL_INTENT_TASK = 'Stream the delegated scroll intent fixture.'
const DELEGATION_PERMISSION_PROMPT = 'Run the production delegated permission journey.'
const DELEGATION_USER_QUESTION_PROMPT = 'Run the production delegated user question journey.'
const DELEGATION_STOP_PROMPT = 'Run the production delegation Stop journey.'
const DELEGATION_BRANCH_A_PROMPT = 'Start the inactive-branch Stop certification journey.'
const DELEGATION_BRANCH_B_PROMPT = 'Start the active-branch partial Stop certification journey.'
const DELEGATION_UNAVAILABLE_PROMPT = 'Verify unsupported delegation admission.'
const DELEGATION_STRUCTURED_OUTPUT_PROMPT = 'Run the production structured output journey.'
const RELIABLE_MESSAGING_PROMPT = 'Run the production reliable messaging journey.'
const RELIABLE_FAILURE_PROMPT = 'Start the reliable messaging post-fence failure journey.'
const RELIABLE_FAILURE_OBSERVE_PROMPT = 'Observe the reliable messaging post-fence failure.'
const RELIABLE_FAIRNESS_PROMPT = 'Start the reliable messaging fairness journey.'
const LONG_STREAM_PROMPT = 'Stream the long scroll journey.'
const RUNTIME_RESOURCE_STRESS_PROMPT = 'Run the runtime resource stress journey.'
const OFFICIAL_SCIENCE_UI_STREAM_PROMPT = 'Run the official science UI storage stream.'
const MARKDOWN_PARSER_PROMPT = 'Run the native Markdown parser journey.'
const QUEUE_GATE_PROMPT = 'Hold the queue until the reveal finishes.'
const TOOL_ORDER_PROMPT = 'Run the ordered slow tool journey.'
const TOOL_LAYOUT_SHIFT_PROMPT = 'Run the tool layout stability journey.'
const MERMAID_BLOCK_PROMPT = 'Render the mermaid block journey.'
const TOOL_STATUS_LAYOUT_SHIFT_PROMPT = 'Run the status-bearing layout stability journey.'
const BUFFERED_TEXT_TOOL_LAYOUT_SHIFT_PROMPT =
  'Run the buffered text tool layout stability journey.'
const RELIABLE_FAIRNESS_USER_PROMPT = 'Run the concurrent real user prompt.'
const DELEGATION_INHERITED_SPECIALIST_PROMPT =
  'Run the production inherited Specialist delegation journey.'
const SUBAGENT_MODEL_BATCH_PROMPT = 'Run the Subagent model batch journey.'
const SUBAGENT_MODEL_CONTINUATION_START_PROMPT = 'Start the Subagent model continuation journey.'
const SUBAGENT_MODEL_CONTINUATION_FINISH_PROMPT = 'Finish the Subagent model continuation journey.'
const SUBAGENT_MODEL_UNAVAILABLE_PROMPT = 'Verify the Subagent model unavailable journey.'
const SUBAGENT_MODEL_INHERITED_PROMPT = 'Run the inherited Subagent model journey.'
const SUBAGENT_MODEL_HOLDER_PROMPT = 'Create the global Active model holder.'
const DELEGATED_TERMINAL_TASK = 'Complete the certified delegated terminal fixture.'
const DELEGATED_TERMINAL_NAME = 'Certified delegated terminal'
const DELEGATED_ARTIFACT_VERSION_INPUT_TASK = 'Read the delegated immutable Artifact Version input.'
const DELEGATED_ARTIFACT_VERSION_INPUT_NAME = 'Artifact Version input child'
const DELEGATED_ARTIFACT_VERSION_PRODUCER_NAME = 'Artifact Version producer child'
const DELEGATED_MODEL_CONTINUATION_NAME = 'Model continuation child'
const DELEGATED_INHERITED_SPECIALIST_NAME = 'Inherited specialist terminal'
const DELEGATED_BOUNDED_SLOW_TASK = 'Complete the bounded fixture after a delay.'
const DELEGATED_PERMISSION_TASK = 'Request the delegated fixture permission.'
const DELEGATED_USER_QUESTION_TASK = 'Ask the user for the delegated fixture scope.'
const DELEGATED_USER_QUESTION_NAME = 'Delegated scope researcher'
const DELEGATED_USER_QUESTION_TASK_TWO = 'Ask the user for the delegated citation style.'
const DELEGATED_USER_QUESTION_NAME_TWO = 'Delegated citation reviewer'
const DELEGATED_WAIT_MARKER = 'Wait until the Main Agent stops'
const DELEGATED_WAIT_TASK = `${DELEGATED_WAIT_MARKER} delegated fixture A.`
const DELEGATED_WAIT_TASK_TWO = `${DELEGATED_WAIT_MARKER} delegated fixture B.`
const DELEGATED_WAIT_NAME = 'Delegated fixture A'
const DELEGATED_WAIT_NAME_TWO = 'Delegated fixture B'
const DELEGATED_STRUCTURED_OUTPUT_TASK = 'Create certified structured evidence.'
const DELEGATED_RELIABLE_MESSAGING_TASK = 'Send a reliable question to Main.'
const DELEGATED_RELIABLE_FAILURE_TASK = 'Queue a reliable question for post-fence failure.'
const DELEGATED_RELIABLE_FAILURE_NAME = 'Post-fence reliable question'
const DELEGATED_RELIABLE_FAIRNESS_TASK_A = 'Queue reliable fairness question A.'
const DELEGATED_RELIABLE_FAIRNESS_TASK_B = 'Queue reliable fairness question B.'
const RELIABLE_CHILD_DIRECTIVE = 'Use the renderer-visible reliable evidence.'
const DELEGATION_SETTLEMENT_PROMPT =
  'Delegated work settlement update (application-owned context, not a user message).'
const RELIABLE_CONTROL_MARKERS = [
  DELEGATION_SETTLEMENT_PROMPT,
  DELEGATION_TERMINAL_PROMPT,
  DELEGATION_BOUNDED_COLLECT_PROMPT,
  DELEGATION_BOUNDED_RECOLLECT_PROMPT,
  DELEGATION_PERMISSION_PROMPT,
  DELEGATION_STOP_PROMPT,
  RELIABLE_CHILD_DIRECTIVE,
  DELEGATION_INHERITED_SPECIALIST_PROMPT,
  'Child reliable question reached Main',
  'Main answered the reliable child question',
  'Parked reliable child question',
  'Trigger reliable post-fence persistence failure',
  'Reliable fairness child A',
  'Reliable fairness child B'
]
const DELEGATED_BRANCH_A_TASK = `${DELEGATED_WAIT_MARKER} inactive branch child A.`
const DELEGATED_BRANCH_B_TASK = `${DELEGATED_WAIT_MARKER} active branch child B1.`
const DELEGATED_BRANCH_B_TASK_TWO = `${DELEGATED_WAIT_MARKER} active branch child B2.`
const DELEGATED_BRANCH_A_NAME = 'Inactive branch child A'
const DELEGATED_BRANCH_B_NAME = 'Active branch child B1'
const DELEGATED_BRANCH_B_NAME_TWO = 'Active branch child B2'
const CONTEXT_COMPACTION_PROMPT = 'Preview context compaction.'
const CITATION_PREVIEW_PROMPT = 'Preview a cited source.'

const sessionRoutes = new Map()
const sessionCancellationResolvers = new Map()
const notebookMemoryContinuationGates = new Map()

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

const waitForReleaseFile = async (releaseFile, timeout = 30_000) => {
  const deadline = Date.now() + timeout
  while (true) {
    try {
      await readFile(releaseFile)
      break
    } catch (error) {
      if (error.code !== 'ENOENT' || Date.now() >= deadline) throw error
      await delay(50)
    }
  }
}

// Claim the one-shot gate across provider processes; a follow-up create must remain unblocked.
const holdFirstSessionCreateWhenRequested = async (sessionId) => {
  const storageRoot = process.env.OPEN_SCIENCE_STORAGE_ROOT
  if (!storageRoot) return undefined
  const control = join(storageRoot, 'e2e-session-create-gate.json')
  const claimed = `${control}.claimed`
  try {
    await rename(control, claimed)
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  const gate = JSON.parse(await readFile(claimed, 'utf8'))
  await writeFile(gate.started, sessionId, 'utf8')
  await waitForReleaseFile(gate.release)
  return gate.closed
}

const suspendSessionWrites = async () => {
  const storageRoot = process.env.OPEN_SCIENCE_STORAGE_ROOT
  if (
    !storageRoot ||
    storageRoot !== process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT ||
    !storageRoot.includes('open-science-electron-e2e-')
  )
    throw new Error('Session write faults require isolated E2E storage.')
  const sessionsRoot = join(storageRoot, 'sessions')
  for (const path of [storageRoot, sessionsRoot]) {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Session write faults require real E2E storage directories.')
  }
  const projects = await readdir(sessionsRoot, { withFileTypes: true })
  const directories = []
  const files = []
  for (const project of projects) {
    if (project.isSymbolicLink()) throw new Error('Session write faults cannot follow symlinks.')
    if (!project.isDirectory()) continue
    const directory = join(sessionsRoot, project.name)
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Session write faults cannot follow symlinks.')
    directories.push({ path: directory, mode: stat.mode & 0o7777, dev: stat.dev, ino: stat.ino })
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('Session write faults cannot follow symlinks.')
      if (!entry.isFile()) continue
      const path = join(directory, entry.name)
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error('Session write faults require regular Session files.')
      files.push({ path, mode: stat.mode & 0o7777, dev: stat.dev, ino: stat.ino })
    }
  }
  const changed = []
  let restored = false
  const restore = async () => {
    if (restored) return
    const errors = []
    for (const original of [...changed].reverse()) {
      try {
        const current = await lstat(original.path)
        // Never apply an old file's permissions to a replacement or a symlink target.
        if (
          !current.isSymbolicLink() &&
          current.dev === original.dev &&
          current.ino === original.ino
        )
          await chmod(original.path, original.mode)
      } catch (error) {
        if (error.code !== 'ENOENT') errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to restore E2E Session modes.')
    restored = true
  }
  try {
    // Directory permissions block replacement/new generations. Existing JSONL files must also
    // lose their write bits, because append does not require a writable parent directory.
    for (const target of [...directories, ...files]) {
      await chmod(target.path, target.mode & ~0o222)
      changed.push(target)
    }
  } catch (error) {
    try {
      await restore()
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], 'E2E Session write fault setup failed.')
    }
    throw error
  }
  return restore
}

// A fixture gate occupies one line. The provider may receive more context after the user text.
const releaseGateFromPrompt = (prompt, marker) => {
  const start = prompt.indexOf(marker)
  if (start < 0) throw new Error(`Missing fixture gate: ${marker.trim()}`)
  return JSON.parse(prompt.slice(start + marker.length).split(/\r?\n/u, 1)[0])
}

const stringEnvironment = (overrides = []) => {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter((entry) => entry[1] !== undefined)
  )
  for (const entry of overrides) environment[entry.name] = entry.value
  return environment
}

const toolResult = (name, result, { allowToolError = false } = {}) => {
  const text = result.content
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')
  if (result.isError && !allowToolError) throw new Error(`${name} failed: ${text}`)
  return JSON.parse(text)
}

const frameworkServerName = (name) => name.replaceAll('-', '_')

const submitReviewerPass = async (sessionId, prompt = '') => {
  const server = sessionRoutes
    .get(sessionId)
    ?.mcpServers?.find(
      (candidate) =>
        candidate.name === 'open-science-reviewer' ||
        candidate.name === frameworkServerName('open-science-reviewer')
    )
  if (!server) return false
  return withMcpClient(sessionId, 'open-science-reviewer', async (client) => {
    const callTool = async (name, args) => {
      const result = await client.callTool({ name, arguments: args })
      if (result.isError) throw new Error(result.content?.[0]?.text ?? name + ' returned an error')
      return result
    }
    const turn = await callTool('read_turn', {})
    const blocks = JSON.parse(turn.content?.[0]?.text ?? '[]')
    const retryFixture = blocks.find(
      (block) => block.role === 'user' && block.content?.startsWith('Reviewer retry fixture: ')
    )
    if (retryFixture) {
      const marker = releaseGateFromPrompt(retryFixture.content, 'Reviewer retry fixture: ')
      if (existsSync(`${marker}-submit`)) {
        await callTool('submit_findings', { checks: [] })
      } else if (
        prompt.startsWith('The previous turn ended without an accepted review submission.')
      ) {
        await writeFile(`${marker}-recovery`, 'ready')
        await waitForReleaseFile(`${marker}-release`)
      }
      return true
    }
    const reproBlock = blocks.find(
      (block) => block.role === 'agent' && block.content?.startsWith('AUTO_REVIEW_REPRO_')
    )
    if (reproBlock) {
      await callTool('submit_findings', {
        checks: [
          {
            status: 'fail',
            claim: reproBlock.content,
            evidence: 'Controlled reviewer finding for Stop / Resume reproduction.',
            locator: {
              blockRef: { blockIndex: reproBlock.blockIndex },
              contentHash: reproBlock.contentHash
            }
          }
        ]
      })
      return true
    }
    const trackedIds = [...prompt.matchAll(/"sourceFindingId":"([^"]+)"/gu)].map(
      (match) => match[1]
    )
    if (trackedIds.length > 0) {
      const unresolvedBlock = blocks.find(
        (block) => block.content === 'Recovered execution still needs correction.'
      )
      await callTool('submit_findings', {
        checks: [...new Set(trackedIds)].map((sourceFindingId) => ({
          sourceFindingId,
          ...(unresolvedBlock
            ? {
                locator: {
                  blockRef: { blockIndex: unresolvedBlock.blockIndex },
                  contentHash: unresolvedBlock.contentHash
                }
              }
            : {}),
          status: blocks.some(
            (block) => block.content === 'Recovered execution still needs correction.'
          )
            ? 'fail'
            : 'pass',
          claim: blocks.some(
            (block) => block.content === 'Recovered execution still needs correction.'
          )
            ? 'AUTO_REVIEW_REPRO_REFLAG: remaining issue'
            : 'The controlled correction completed.',
          evidence: 'The corrected answer is present in the frozen turn.'
        }))
      })
      return true
    }
    await callTool('submit_findings', {
      checks: [
        {
          status: 'pass',
          claim: 'The completed turn follows the requested production path.',
          evidence: 'The Reviewer read the frozen turn through its scoped evidence server.'
        }
      ]
    })
    return true
  })
}

const recordMutationStage = async (stage) => {
  const path = process.env.OPEN_SCIENCE_E2E_MICROMAMBA_EVENTS
  if (path && path !== 'enabled') {
    await appendFile(path, JSON.stringify({ at: new Date().toISOString(), stage }) + '\n')
  }
}

const withMcpClient = async (sessionId, serverName, operation) => {
  const route = sessionRoutes.get(sessionId)
  const server = route?.mcpServers?.find(
    (candidate) =>
      candidate.name === serverName || candidate.name === frameworkServerName(serverName)
  )
  if (!route || (!server?.command && !(server?.type === 'http' && server.url))) {
    const routed = route?.mcpServers?.map((candidate) => candidate.name).join(', ') || 'none'
    throw new Error(`${serverName} was not routed to ${sessionId}; routed servers: ${routed}.`)
  }

  const transport =
    server.type === 'http'
      ? new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: {
            headers: Object.fromEntries(
              (server.headers ?? []).map(({ name, value }) => [name, value])
            )
          }
        })
      : new StdioClientTransport({
          command: server.command,
          args: server.args ?? [],
          cwd: route.cwd,
          env: stringEnvironment(server.env)
        })
  const client = new Client({ name: 'open-science-e2e-agent', version: VERSION })
  await recordMutationStage('mcp-connect-start')
  await client.connect(transport)
  await recordMutationStage('mcp-connected')
  try {
    return await operation(client)
  } finally {
    await recordMutationStage('mcp-close-start')
    await client.close()
    await recordMutationStage('mcp-closed')
  }
}

const isCodeBuddyAcp = process.argv.includes('--acp')

const cliArgValue = (flag) => {
  const prefix = `${flag}=`
  for (let index = 2; index < process.argv.length; index += 1) {
    const arg = process.argv[index]
    if (arg === flag && index + 1 < process.argv.length) return process.argv[index + 1]
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
  }
  return undefined
}

const codeBuddyRequestedSessionId = isCodeBuddyAcp ? cliArgValue('--session-id') : undefined
const codeBuddyPermissionMode = isCodeBuddyAcp
  ? (cliArgValue('--permission-mode') ?? 'default')
  : undefined
const codeBuddyTools = isCodeBuddyAcp
  ? (cliArgValue('--tools')
      ?.split(',')
      .map((tool) => tool.trim())
      .filter(Boolean) ?? [])
  : []
const codeBuddySelectedModels = new Map()

const resolveEnvTemplate = (value) =>
  typeof value === 'string'
    ? value.replace(/\$\{([A-Za-z0-9_]+)\}/gu, (_, name) => process.env[name] ?? '')
    : undefined

const readCodeBuddyConfig = async () => {
  const configDir = process.env.CODEBUDDY_CONFIG_DIR
  if (!configDir) return { models: [], availableModels: [] }
  try {
    const parsed = JSON.parse(await readFile(join(configDir, 'models.json'), 'utf8'))
    return {
      models: Array.isArray(parsed?.models) ? parsed.models : [],
      availableModels: Array.isArray(parsed?.availableModels) ? parsed.availableModels : []
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { models: [], availableModels: [] }
    throw error
  }
}

const codeBuddyModelOptions = async (selectedModelId) => {
  const { models, availableModels } = await readCodeBuddyConfig()
  const ids = [
    ...new Set([
      ...models.map((entry) => entry?.id).filter((id) => typeof id === 'string' && id.length > 0),
      ...availableModels.filter((id) => typeof id === 'string' && id.length > 0),
      ...(process.env.CODEBUDDY_MODEL ? [process.env.CODEBUDDY_MODEL] : [])
    ])
  ]
  if (ids.length === 0) return []
  const currentValue = selectedModelId && ids.includes(selectedModelId) ? selectedModelId : ids[0]
  return [
    {
      type: 'select',
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue,
      options: ids.map((id) => ({ value: id, name: id }))
    }
  ]
}

const codeBuddyModes = () => {
  const baseModes = [
    { id: 'default', name: 'Default' },
    { id: 'auto', name: 'Auto' },
    { id: 'fullAccess', name: 'Full access' }
  ]
  const currentModeId = codeBuddyPermissionMode ?? 'default'
  const availableModes = baseModes.some((mode) => mode.id === currentModeId)
    ? baseModes
    : [...baseModes, { id: currentModeId, name: currentModeId }]
  return { currentModeId, availableModes }
}

// CodeBuddy waits for discovery on each published Notebook route before dispatching a prompt.
const discoverCodeBuddyNotebook = async (sessionId, servers) => {
  if (!isCodeBuddyAcp) return
  if (servers.some((server) => server.name === 'open-science-notebook' && server.type === 'http'))
    await withMcpClient(sessionId, 'open-science-notebook', (client) => client.listTools())
}

// Deterministic provider; discovery, binding admission and Python/R execution remain production code.
const verifyRuntimeApproval = async (context, prompt) =>
  withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
    const language = prompt.includes(' R ') ? 'r' : 'python'
    const continued = prompt.includes('continued')
    const implicit = prompt.includes('implicit')
    if (prompt.includes('risky')) {
      try {
        const result = toolResult(
          'notebook_execute',
          await client.callTool(
            {
              name: 'notebook_execute',
              arguments: {
                language,
                code:
                  language === 'python'
                    ? "import os\nos.remove('runtime-approval-protected.txt')"
                    : "unlink('runtime-approval-protected.txt')"
              }
            },
            undefined,
            { timeout: 120_000 }
          )
        )
        if (result.kernelDispatched === false) return 'Risky code denied before execution.'
        throw new Error(`Unexpected dangerous-code result: ${JSON.stringify(result)}`)
      } catch (error) {
        if (String(error).includes('Notebook execution declined'))
          return 'Risky code denied before execution.'
        throw error
      }
    }
    const call = async (name, args = {}) =>
      toolResult(
        name,
        await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })
      )
    const listed = await call('list_notebook_runtimes')
    const target = listed.runtimes.find(
      (runtime) =>
        runtime.language === language && runtime.provenance === 'app-managed' && runtime.runnable
    )
    if (!target) throw new Error(`No ready default ${language}: ${JSON.stringify(listed)}`)
    if (!implicit) {
      const toolCall = {
        toolCallId: `runtime-binding-${randomUUID()}`,
        title: 'open_science_notebook_notebook_bind_runtime',
        kind: 'other',
        rawInput: { language, runtimeId: target.runtimeId },
        _meta: { toolName: 'open_science_notebook_notebook_bind_runtime' }
      }
      await context.client.notify(acp.methods.client.session.update, {
        sessionId: context.params.sessionId,
        update: { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' }
      })
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: context.params.sessionId,
          toolCall,
          options: [
            { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
            { kind: 'allow_always', name: 'Allow for this conversation', optionId: 'allow-always' },
            { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
          ]
        }
      )
      if (!['allow-once', 'allow-always'].includes(permission.outcome.optionId))
        return 'Runtime binding denied.'
      await call('notebook_bind_runtime', toolCall.rawInput)
      await context.client.notify(acp.methods.client.session.update, {
        sessionId: context.params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: toolCall.toolCallId,
          status: 'completed'
        }
      })
    }
    const code =
      language === 'python'
        ? continued
          ? 'runtime_approval_value += 1\nprint(runtime_approval_value)'
          : 'runtime_approval_value = 41\nprint(runtime_approval_value)'
        : continued
          ? 'runtime_approval_value <- runtime_approval_value + 1; cat(runtime_approval_value)'
          : 'runtime_approval_value <- 41; cat(runtime_approval_value)'
    const run = await call('notebook_execute', { language, code })
    if (run.status !== 'completed' || !run.stdout?.includes(continued ? '42' : '41')) {
      throw new Error(`Runtime execution failed: ${JSON.stringify(run)}`)
    }
    return `Runtime ${language} ${continued ? 'continued' : 'first'} cell verified: ${continued ? '42' : '41'}.`
  })

const executeControlCode = async (sessionId, code, options) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) =>
    toolResult(
      'repl_execute',
      await client.callTool({
        name: 'repl_execute',
        arguments: { code, timeoutMs: 120_000 }
      }),
      options
    )
  )

// Keep only this deterministic provider task's progress across real process restarts. The calls
// themselves still use production durable provider permission and Notebook execution paths.
const permissionHandoffTask = async (context, prompt) => {
  const sessionId = context.params.sessionId
  const captureRoot = process.env.OPEN_SCIENCE_E2E_HANDOFF_CAPTURE_ROOT
  if (!captureRoot) return undefined
  const progressPath = join(captureRoot, `permission-handoff-${sessionId}.json`)
  let progress
  try {
    progress = JSON.parse(await readFile(progressPath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!progress && !prompt.includes('Verify consecutive permissions after restart.'))
    return undefined
  if (!progress) {
    progress = { firstCompleted: false, secondCompleted: false }
    await mkdir(captureRoot, { recursive: true })
    await writeFile(progressPath, JSON.stringify(progress))
  }
  if (prompt.includes('The user explicitly denied this operation.')) {
    if (!progress.firstCompleted || progress.secondCompleted)
      throw new Error('The denied handoff did not stop before the second operation.')
    return 'Permission handoff: second call denied without execution.'
  }
  const executeApprovedCode = async (code) => {
    const toolCall = {
      toolCallId: `permission-handoff-${randomUUID()}`,
      // Notebook execution is admitted by the host; use a provider-owned fixture tool to
      // exercise durable provider approval independently of Notebook code-risk review.
      title: 'mcp__e2e-permission__execute',
      kind: 'other',
      rawInput: { code, timeoutMs: 120_000 }
    }
    await context.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' }
    })
    const permission = await context.client.request(acp.methods.client.session.requestPermission, {
      sessionId,
      toolCall,
      options: [
        { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
        { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
      ]
    })
    if (permission.outcome.outcome !== 'selected' || permission.outcome.optionId !== 'allow-once')
      throw new Error('The fixture execution was not explicitly approved.')
    const value = controlResultValue(await executeControlCode(sessionId, code))
    await context.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolCall.toolCallId,
        status: 'completed'
      }
    })
    return value
  }
  if (!progress.firstCompleted) {
    const first = await executeApprovedCode('return { marker: "permission-handoff-first" }')
    if (first.marker !== 'permission-handoff-first') throw new Error('First call did not execute.')
    progress.firstCompleted = true
    await writeFile(progressPath, JSON.stringify(progress))
  }
  if (!progress.secondCompleted) {
    const second = await executeApprovedCode('return { marker: "permission-handoff-second" }')
    if (second.marker !== 'permission-handoff-second')
      throw new Error('Second call did not execute.')
    progress.secondCompleted = true
    await writeFile(progressPath, JSON.stringify(progress))
  }
  return 'Permission handoff: both calls executed once.'
}

const controlResultValue = (execution) => {
  if (execution?.status !== 'completed') {
    throw new Error(`Control REPL execution failed: ${JSON.stringify(execution)}`)
  }
  const text = execution.outputs
    ?.map((output) => output?.data?.['text/plain'])
    .find((value) => typeof value === 'string')
  if (typeof text !== 'string') {
    throw new Error(`Control REPL returned no display value: ${JSON.stringify(execution)}`)
  }
  return JSON.parse(text)
}

const runProductionDelegationRequest = async (sessionId, request, wait) =>
  executeControlCode(
    sessionId,
    `return await host.delegate(${JSON.stringify(request)}, { wait: ${String(wait)} })`
  )

const runProductionDelegation = async (sessionId, task, name, wait) =>
  runProductionDelegationRequest(sessionId, { task, name }, wait)

const runProductionTimedDelegationRequest = async (sessionId, request) =>
  executeControlCode(
    sessionId,
    `return await host.delegate(${JSON.stringify(request)}, { timeoutSeconds: 0 })`
  )

const waitForSessionCancellation = (sessionId) =>
  new Promise((resolve) => {
    sessionCancellationResolvers.set(sessionId, resolve)
  })

const planRecoveryJourney = async (context, prompt) => {
  const sessionId = context.params.sessionId
  const notify = async (update) =>
    context.client.notify(acp.methods.client.session.update, { sessionId, update })
  const say = async (text) =>
    notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: `e2e-plan-lifecycle-message-${randomUUID()}`,
      content: { type: 'text', text }
    })
  if (prompt.includes('Continue the interrupted turn from where it stopped.')) {
    const result = controlResultValue(
      await executeControlCode(sessionId, 'return { value: 6 * 7 }')
    )
    await notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'e2e-plan-recovery-continued',
      title: 'Finish pending approved Plan work',
      kind: 'other',
      status: 'in_progress',
      rawInput: { checkpoint: 'after-completed-tool' }
    })
    await notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'e2e-plan-recovery-continued',
      status: 'completed'
    })
    await say(`Plan recovery: Notebook returned ${result.value} after Resume.`)
    return { stopReason: 'end_turn' }
  }
  if (prompt.includes('The user rejected the pending Session Plan.')) {
    await say('Plan dismissal acknowledged; the rejected Plan was not executed.')
    return { stopReason: 'end_turn' }
  }
  if (prompt.includes('The user approved the pending Session Plan.')) {
    const result = controlResultValue(
      await executeControlCode(sessionId, 'return { value: 6 * 6 }')
    )
    await notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'e2e-plan-recovery-checkpoint',
      title: 'Read approved Plan checkpoint',
      kind: 'read',
      status: 'in_progress',
      rawInput: { checkpoint: 'approved-plan' }
    })
    await notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'e2e-plan-recovery-checkpoint',
      status: 'completed'
    })
    await notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'e2e-plan-recovery-pending',
      title: 'Continue approved Plan execution',
      kind: 'other',
      status: 'in_progress',
      rawInput: { checkpoint: 'after-completed-tool' }
    })
    await say(`Plan recovery: Notebook returned ${result.value} before Stop.`)
    await waitForSessionCancellation(sessionId)
    return { stopReason: 'cancelled' }
  }

  const revised = prompt.includes(PLAN_RECOVERY_FEEDBACK)
  const argumentsForPlan = {
    task_summary: revised ? 'Revised feedback recovery Plan' : 'Session Plan lifecycle regression',
    phases: [
      {
        name: 'Verification',
        delegations: [
          {
            name: 'Main',
            steps: [
              {
                title: 'Verify approved execution',
                description: 'Complete a checkpoint, then continue the pending execution.'
              }
            ]
          }
        ]
      }
    ],
    desired_outputs: ['Plan lifecycle confirmation'],
    feasibility: { confidence: 'high', rationale: 'Deterministic local regression fixture.' }
  }
  const toolCallId = revised ? 'e2e-plan-recovery-revised' : 'e2e-plan-recovery-initial'
  await notify({
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'open_science_plan_generate_plan',
    kind: 'other',
    status: 'in_progress',
    rawInput: argumentsForPlan
  })
  // A healthy MCP wait stays live. Initial cancellation leaves a durable pending Plan so
  // feedback can start independently; Approve/Dismiss can also return through this live wait.
  const outcome = await Promise.race([
    withMcpClient(sessionId, 'open-science-plan', async (client) =>
      toolResult(
        'generate_plan',
        await client.callTool({ name: 'generate_plan', arguments: argumentsForPlan })
      )
    ).then((result) => ({ kind: 'reviewed', result })),
    waitForSessionCancellation(sessionId).then(() => ({ kind: 'cancelled' }))
  ])
  sessionCancellationResolvers.delete(sessionId)
  await notify({
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: outcome.kind === 'cancelled' ? 'failed' : 'completed'
  })
  if (outcome.kind === 'cancelled') return { stopReason: 'cancelled' }
  if (outcome.result.decision === 'rejected') {
    await say('Plan dismissal acknowledged; the rejected Plan was not executed.')
    return { stopReason: 'end_turn' }
  }
  if (outcome.result.decision === 'approved') {
    return planRecoveryJourney(context, 'The user approved the pending Session Plan.')
  }
  throw new Error('The Plan regression fixture expected an explicit review decision.')
}

const captureProviderPrompt = async (sessionId, prompt) => {
  const captureRoot = process.env.OPEN_SCIENCE_E2E_HANDOFF_CAPTURE_ROOT
  if (!captureRoot) return
  await mkdir(captureRoot, { recursive: true })
  await appendFile(
    join(captureRoot, 'provider-prompts.jsonl'),
    `${JSON.stringify({ sessionId, prompt })}\n`,
    'utf8'
  )
}

const verifyProviderBridge = () => {
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}')
  const providers = Object.values(config.provider ?? {})
  const route = providers.find((provider) => provider?.models?.['e2e-model'])
  const credentialName = route?.options?.apiKey?.match(/^\{env:([^}]+)\}$/)?.[1]
  const credential = credentialName ? process.env[credentialName] : undefined
  if (!route?.options?.baseURL || !credential)
    throw new Error('The persisted provider route did not reach the Agent process.')
  const direct = route.options.baseURL === 'http://127.0.0.1:9/v1' && credential === 'e2e-key'
  const url = new URL(route.options.baseURL)
  const bridged = url.hostname === '127.0.0.1' && url.pathname === '/v1' && url.port !== '9'
  if (!direct && !bridged)
    throw new Error(
      `The persisted provider route did not reach the Agent process ` +
        `(base URL: ${route.options.baseURL}, credential: present).`
    )
  return 'Provider bridge verified through the Agent process.'
}

// Opt-in integration probe: use the real app-provided loopback transport instead of manufacturing
// an ACP error. This exercises the app bridge's original-status observation before terminalizing.
const rejectThroughProviderBridge = async () => {
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}')
  const route = Object.values(config.provider ?? {}).find(
    (provider) => provider?.models?.['runtime-health-model']
  )
  const credentialName = route?.options?.apiKey?.match(/^\{env:([^}]+)\}$/)?.[1]
  const credential = credentialName ? process.env[credentialName] : undefined
  if (!route?.options?.baseURL || !credential)
    throw new Error('Runtime health fixture route missing.')
  const url = new URL(route.options.baseURL)
  if (url.hostname !== '127.0.0.1') throw new Error('Runtime health fixture requires loopback.')
  const response = await fetch(`${route.options.baseURL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'runtime-health-model',
      messages: [{ role: 'user', content: 'synthetic runtime health probe' }]
    })
  })
  await response.text()
  if (
    response.status !== 400 ||
    !['401', '403'].includes(response.headers.get('x-open-science-upstream-status') ?? '')
  ) {
    throw new Error('Runtime health fixture did not receive the bridged upstream 401/403.')
  }
  throw acp.RequestError.internalError(
    { errorKind: 'provider-error' },
    'Synthetic upstream authentication rejected.'
  )
}

const assertValidModelLimits = () => {
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}')
  for (const [providerId, provider] of Object.entries(config.provider ?? {})) {
    for (const [modelId, model] of Object.entries(provider?.models ?? {})) {
      if (model?.limit === undefined) continue
      const { context, input, output } = model.limit
      const valid = (value) => Number.isSafeInteger(value) && value > 0
      if (!valid(context) || !valid(output) || (input !== undefined && !valid(input))) {
        throw new Error(
          `Invalid OpenCode model limits for ${providerId}/${modelId}: ${JSON.stringify(model.limit)}`
        )
      }
    }
  }
}

const inlineThinkingModelOptions = (reviewerSession = false) => {
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}')
  const route = Object.entries(config.provider ?? {}).find(
    ([, provider]) => provider?.models?.['MiniMax-M3']
  )
  const value = reviewerSession ? config.model : route && `${route[0]}/MiniMax-M3`
  if (!value) return []
  return [
    {
      type: 'select',
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue: value,
      options: [{ value, name: value.slice(value.indexOf('/') + 1) }]
    }
  ]
}

// Only the provider is deterministic; the MCP bridge, runtimes, monitor and cleanup are real.
const verifyComputeMonitor = async (sessionId, feedback = false) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    if (feedback) {
      const response = await client.callTool({ name: 'notebook_state', arguments: {} })
      const text = response.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      if (!text.includes('Use smaller batches') || !text.includes('"status":"stopped"'))
        throw new Error(`Missing settled user stop feedback: ${text}`)
      return 'Compute stop feedback received: Use smaller batches; stopped.'
    }
    const call = async (name, args = {}) =>
      toolResult(
        name,
        await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })
      )
    const listed = await call('list_notebook_runtimes')
    for (const language of ['python', 'r']) {
      const runtime = listed.runtimes.find((row) => row.language === language && row.runnable)
      if (!runtime) continue
      await call('notebook_bind_runtime', { language, runtimeId: runtime.runtimeId })
      const result = await call('notebook_execute', {
        language,
        code:
          language === 'r'
            ? '# Compute monitor preview\n'.repeat(40) +
              'monitor_values <- c(19, 23); print(sum(monitor_values))'
            : 'monitor_values = [19, 23]\nprint(sum(monitor_values))'
      })
      if (result.status !== 'completed' || !result.stdout?.includes('42'))
        throw new Error(`Compute ${language} failed: ${JSON.stringify(result)}`)
    }
    await call('repl_execute', {
      code: "var monitorValues = [19, 23]; console.log('monitor REPL', monitorValues)"
    })
    await call('bash_execute', { command: "printf 'monitor shell\\n'" })
    return 'Compute kernels ready.'
  })

const verifyNotebookLifecycle = async (sessionId, delayMs = 0) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    const initial = toolResult(
      'notebook_state',
      await client.callTool({ name: 'notebook_state', arguments: {} })
    )
    const execution = toolResult(
      'bash_execute',
      await client.callTool({
        name: 'bash_execute',
        arguments: {
          command: `node -e "setTimeout(() => console.log('notebook-lifecycle-e2e'), ${delayMs})"`
        }
      })
    )
    const after = toolResult(
      'notebook_state',
      await client.callTool({ name: 'notebook_state', arguments: {} })
    )
    const shutdown = toolResult(
      'notebook_shutdown',
      await client.callTool({ name: 'notebook_shutdown', arguments: {} })
    )
    if (
      initial.sessionId !== after.sessionId ||
      !execution.stdout?.includes('notebook-lifecycle-e2e') ||
      shutdown.status !== 'shutdown'
    ) {
      throw new Error('The Notebook lifecycle did not preserve its session and output.')
    }
    return `Notebook lifecycle verified for ${initial.sessionId}.`
  })

const verifyWindowsReplLifecycle = async (sessionId) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    // Hosted runners need 30-80s per AppContainer launch; the MCP SDK's default per-request
    // timeout (-32001) is far below the certification's per-cell budget.
    const call = async (name, arguments_ = {}, options) =>
      toolResult(
        name,
        await client.callTool({ name, arguments: arguments_ }, undefined, { timeout: 240_000 }),
        options
      )
    const execute = async (code) =>
      controlResultValue(await call('repl_execute', { code, timeoutMs: 180_000 }))
    const first = await execute(`
      globalThis.certificationState = 'first-cell';
      return { marker: globalThis.certificationState, electron: Boolean(process.versions.electron) };
    `)
    if (first.marker !== 'first-cell') throw new Error('First REPL cell did not execute.')
    if (process.env.OPEN_SCIENCE_WINDOWS_APPCONTAINER_CERT === '1') {
      if (first.electron) throw new Error('Protected REPL did not use the prepared Node runtime.')
      const deniedPath = process.env.OPEN_SCIENCE_E2E_APPCONTAINER_DENIED_FILE
      if (!deniedPath) throw new Error('Missing AppContainer filesystem isolation witness.')
      const denied = await execute(`
        try { require('node:fs').readFileSync(${JSON.stringify(deniedPath)}); return { denied: false }; }
        catch (error) { return { denied: ['EACCES', 'EPERM'].includes(error.code) }; }
      `)
      if (!denied.denied) throw new Error('AppContainer allowed reading outside the granted roots.')
    }
    const restarted = await call('notebook_restart', { kernel: 'repl' })
    if (restarted.status !== 'restarted') throw new Error('REPL restart did not confirm cleanup.')
    const second = await execute(`
      return { marker: 'second-cell', reset: typeof globalThis.certificationState === 'undefined' };
    `)
    if (second.marker !== 'second-cell' || !second.reset)
      throw new Error('REPL restart did not produce a fresh interpreter.')
    // Exercise an actual child exit, then verify cleanup does not fence the next Shell run.
    const exited = await call(
      'repl_execute',
      { code: 'process.exit(23)', timeoutMs: 180_000 },
      { allowToolError: true }
    )
    const kernel = exited.recovery?.kernel
    if (
      exited.status !== 'failed' ||
      kernel?.kind !== 'repl' ||
      kernel.exitCode !== 23 ||
      exited.recovery?.retryAfter !== 'runtime-ready'
    )
      throw new Error(`Unexpected result for the deliberate REPL exit: ${JSON.stringify(exited)}`)
    const shell = await call('bash_execute', { command: "Write-Output 'REPL_CLEANUP_SHELL_OK'" })
    if (shell.exitCode !== 0 || !shell.stdout?.includes('REPL_CLEANUP_SHELL_OK'))
      throw new Error('Shell remained blocked after REPL exit.')
    for (let attempt = 0; attempt < 2; attempt++) {
      const shutdown = await call('notebook_shutdown')
      if (shutdown.status !== 'shutdown') throw new Error('Repeated Notebook cleanup failed.')
    }
    return 'Windows REPL lifecycle verified: first cell, fresh restart, second cell, process exit, Shell recovery, repeated cleanup.'
  })

const verifyGlobalNpmTools = async (sessionId, mode) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    // Hosted Windows runners can spend 30-80s launching each AppContainer-backed
    // Shell operation. Keep the MCP request alive for the certification cell budget.
    const execute = async (command) => {
      const result = toolResult(
        'bash_execute',
        await client.callTool(
          {
            name: 'bash_execute',
            arguments: { command }
          },
          undefined,
          { timeout: 240_000 }
        )
      )
      if (result.exitCode !== 0)
        throw new Error(`npm application check failed: ${JSON.stringify(result)}`)
      return result.stdout ?? ''
    }
    const node = (code) =>
      `node -e "eval(Buffer.from('${Buffer.from(code).toString('base64')}','base64').toString())"`
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const invoke = process.platform === 'win32' ? 'os-npm-app-fixture.cmd' : 'os-npm-app-fixture'
    if (mode !== 'restart') {
      await execute(
        node(`
        const fs = require('node:fs');
        fs.mkdirSync('npm-fixture', { recursive: true });
        fs.writeFileSync('npm-fixture/package.json', JSON.stringify({ name: 'os-npm-app-fixture', version: '1.0.0', bin: { 'os-npm-app-fixture': 'cli.js' } }));
        fs.writeFileSync('npm-fixture/cli.js', '#!/usr/bin/env node\\nprocess.stdout.write("npm-application-tool");\\n');
      `)
      )
      await execute(`${npm} pack ./npm-fixture --offline --ignore-scripts`)
      await execute(
        `${npm} install ${mode === 'install' ? '-g ' : ''}./os-npm-app-fixture-1.0.0.tgz --offline --ignore-scripts --no-audit --no-fund`
      )
      if (mode === 'local') {
        await execute(
          node(
            `if (!require('node:fs').existsSync('node_modules/os-npm-app-fixture/package.json')) throw new Error('Local npm package escaped the project');`
          )
        )
      }
    }
    if (!(await execute(invoke)).includes('npm-application-tool')) {
      throw new Error('The global npm command was not available in this Session.')
    }
    return `Application npm ${mode} verified through sandboxed Shell.`
  })

const readMicromambaEvents = async (path) =>
  readFile(path, 'utf8')
    .catch(() => '')
    .then((content) =>
      content
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [kind, prefix, pid, descendantPid] = line.split('\t')
          return {
            kind,
            prefix,
            pid: Number(pid),
            descendantPid: descendantPid ? Number(descendantPid) : undefined
          }
        })
    )

const waitForMicromambaEvent = async (path, predicate, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = (await readMicromambaEvents(path)).find(predicate)
    if (match) return match
    await delay(50)
  }
  throw new Error('Timed out waiting for the fake micromamba process event.')
}

const processIsAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const waitForProcessesToExit = async (pids, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pids.every((pid) => !processIsAlive(pid))) return
    await delay(50)
  }
  throw new Error(
    `Fake micromamba processes remained alive: ${pids.filter(processIsAlive).join(', ')}`
  )
}

const verifyNotebookMutationCancellation = async (sessionId) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    await recordMutationStage('warmup-start')
    const warmup = toolResult(
      'manage_environments',
      await client
        .callTool(
          {
            name: 'manage_environments',
            arguments: { action: 'create', language: 'python', name: 'e2e-warm' }
          },
          undefined,
          { timeout: 60_000 }
        )
        .catch(async (error) => {
          await recordMutationStage('warmup-failed')
          throw new Error(`Mutation warm-up failed: ${String(error)}`, { cause: error })
        })
    )
    await recordMutationStage('warmup-complete')
    if (warmup.created?.runnable !== true) {
      throw new Error(`Mutation warm-up did not succeed: ${JSON.stringify(warmup)}`)
    }
    const state = toolResult(
      'notebook_state',
      await client.callTool({ name: 'notebook_state', arguments: {} })
    )
    const eventPath = join(
      state.dataRoot,
      '..',
      '..',
      '..',
      '..',
      'runtime',
      'envs',
      'e2e-cxl',
      '.fake-micromamba-events.tsv'
    )
    const request = {
      name: 'manage_environments',
      arguments: {
        action: 'create',
        language: 'python',
        name: 'e2e-cxl',
        packages: ['e2e-hang']
      }
    }
    const first = client.callTool(request, undefined, { timeout: 30_000 }).then(
      (result) => {
        try {
          toolResult('manage_environments', result)
          return new Error('The timed Notebook mutation unexpectedly completed.')
        } catch (error) {
          return error
        }
      },
      (error) => error
    )
    const started = await Promise.race([
      waitForMicromambaEvent(
        eventPath,
        (event) => event.kind === 'start' && event.prefix.includes('e2e-cxl'),
        35_000
      ),
      first.then((error) => {
        throw new Error(`Mutation settled before micromamba started: ${String(error)}`)
      })
    ])
    if (!started.descendantPid) throw new Error('Fake micromamba did not start its descendant.')

    let duplicateError
    try {
      toolResult(
        'manage_environments',
        await client.callTool(request, undefined, { timeout: 5_000 })
      )
    } catch (error) {
      duplicateError = error
    }
    if (!String(duplicateError).includes('ENVIRONMENT_MUTATION_ALREADY_PENDING')) {
      throw new Error(`Duplicate mutation was not rejected: ${String(duplicateError)}`)
    }

    const timeoutError = await first
    if (!String(timeoutError).toLowerCase().includes('timed out')) {
      throw new Error(`First mutation did not reach its MCP deadline: ${String(timeoutError)}`)
    }
    await waitForProcessesToExit([started.pid, started.descendantPid])

    const retryRequest = { ...request, arguments: { ...request.arguments, packages: [] } }
    const retryDeadline = Date.now() + 30_000
    let retry
    while (Date.now() < retryDeadline) {
      try {
        retry = toolResult(
          'manage_environments',
          await client.callTool(retryRequest, undefined, { timeout: 20_000 })
        )
        break
      } catch (error) {
        if (!String(error).includes('ENVIRONMENT_MUTATION_ALREADY_PENDING')) throw error
        await delay(100)
      }
    }
    if (retry?.created?.name !== 'e2e-cxl' || retry.created?.runnable !== true) {
      throw new Error(`Mutation retry did not succeed: ${JSON.stringify(retry)}`)
    }
    return `Notebook mutation cancellation verified; stopped PIDs ${started.pid} and ${started.descendantPid}.`
  })

const verifyLongNotebookMutation = async (sessionId) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    let heartbeats = 0
    const startedAt = Date.now()
    const result = toolResult(
      'manage_environments',
      await client.callTool(
        {
          name: 'manage_environments',
          arguments: { action: 'create', language: 'python', name: 'e2e-lng' }
        },
        undefined,
        {
          timeout: 60_000,
          resetTimeoutOnProgress: true,
          onprogress: () => {
            heartbeats += 1
          }
        }
      )
    )
    const elapsedMs = Date.now() - startedAt
    if (elapsedMs < 60_000 || heartbeats < 2 || result.created?.runnable !== true) {
      throw new Error(
        `Long mutation verification failed: ${JSON.stringify({ elapsedMs, heartbeats, result })}`
      )
    }
    return `Long Notebook mutation verified after ${elapsedMs}ms with ${heartbeats} heartbeats.`
  })

const verifyRealNotebookEnvironment = async (sessionId) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    let heartbeats = 0
    const startedAt = Date.now()
    const created = toolResult(
      'manage_environments',
      await client.callTool(
        {
          name: 'manage_environments',
          arguments: { action: 'create', language: 'python', name: 'e2e-real' }
        },
        undefined,
        {
          timeout: 60_000,
          resetTimeoutOnProgress: true,
          onprogress: () => {
            heartbeats += 1
          }
        }
      )
    ).created
    if (created?.runnable !== true || !created.runtimeId) {
      throw new Error(`Real environment creation failed: ${JSON.stringify(created)}`)
    }
    const createdAt = Date.now()
    toolResult(
      'notebook_bind_runtime',
      await client.callTool({
        name: 'notebook_bind_runtime',
        arguments: { language: 'python', runtimeId: created.runtimeId }
      })
    )
    const installed = toolResult(
      'manage_packages',
      await client.callTool(
        {
          name: 'manage_packages',
          arguments: { language: 'python', packages: ['python-docx'] }
        },
        undefined,
        {
          timeout: 900_000,
          resetTimeoutOnProgress: true,
          onprogress: () => {
            heartbeats += 1
          }
        }
      )
    )
    if (installed?.ok !== true) {
      throw new Error(`Real package installation failed: ${JSON.stringify(installed)}`)
    }
    const installedAt = Date.now()
    const execution = toolResult(
      'notebook_execute',
      await client.callTool(
        {
          name: 'notebook_execute',
          arguments: {
            language: 'python',
            code: "import sys, docx\nprint('real-micromamba-python', sys.version_info[:3], 'python-docx', docx.__version__, docx.__file__, 'no-user-site', sys.flags.no_user_site)"
          }
        },
        undefined,
        { timeout: 120_000, resetTimeoutOnProgress: true, onprogress: () => undefined }
      )
    )
    if (
      !execution.stdout?.includes('real-micromamba-python') ||
      !execution.stdout?.includes('python-docx') ||
      !execution.stdout?.includes('e2e-real')
    ) {
      throw new Error(`Real environment execution failed: ${JSON.stringify(execution)}`)
    }
    const executedAt = Date.now()
    return (
      `Real Notebook environment verified after ${executedAt - startedAt}ms with ${heartbeats} heartbeats; ` +
      `create ${createdAt - startedAt}ms, install ${installedAt - createdAt}ms, ` +
      `execute ${executedAt - installedAt}ms; ${execution.stdout.trim()}`
    )
  })

const verifyNotebookPackageCancellation = async (sessionId) =>
  withMcpClient(sessionId, 'open-science-notebook', async (client) => {
    const created = toolResult(
      'manage_environments',
      await client.callTool({
        name: 'manage_environments',
        arguments: { action: 'create', language: 'python', name: 'e2e-pkg' }
      })
    ).created
    if (created?.runnable !== true || !created.runtimeId) {
      throw new Error(`Package environment creation failed: ${JSON.stringify(created)}`)
    }
    toolResult(
      'notebook_bind_runtime',
      await client.callTool({
        name: 'notebook_bind_runtime',
        arguments: { language: 'python', runtimeId: created.runtimeId }
      })
    )

    const state = toolResult(
      'notebook_state',
      await client.callTool({ name: 'notebook_state', arguments: {} })
    )
    const eventPath = join(
      state.dataRoot,
      '..',
      '..',
      '..',
      '..',
      'runtime',
      'envs',
      'e2e-pkg',
      '.fake-micromamba-events.tsv'
    )
    const request = {
      name: 'manage_packages',
      arguments: { language: 'python', packages: ['e2e-hang'], usePip: true }
    }
    const first = client.callTool(request, undefined, { timeout: 20_000 }).then(
      (result) => {
        try {
          toolResult('manage_packages', result)
          return new Error('The timed package mutation unexpectedly completed.')
        } catch (error) {
          return error
        }
      },
      (error) => error
    )
    const started = await Promise.race([
      waitForMicromambaEvent(eventPath, (event) => event.kind === 'package-start', 15_000),
      first.then((error) => {
        throw new Error(`Package mutation settled before its worker started: ${String(error)}`)
      })
    ])
    if (!started.descendantPid) throw new Error('Fake package worker did not start its descendant.')

    const timeoutError = await first
    if (!String(timeoutError).toLowerCase().includes('timed out')) {
      throw new Error(`Package mutation did not reach its MCP deadline: ${String(timeoutError)}`)
    }
    await waitForProcessesToExit([started.pid, started.descendantPid])

    const retryDeadline = Date.now() + 15_000
    let retry
    while (Date.now() < retryDeadline) {
      retry = toolResult(
        'manage_packages',
        await client.callTool(
          {
            name: 'manage_packages',
            arguments: { language: 'python', packages: ['e2e-ok'], usePip: true }
          },
          undefined,
          { timeout: 5_000 }
        )
      )
      if (retry.ok === true) break
      if (!String(retry.error).includes('ENVIRONMENT_MUTATION_ALREADY_PENDING')) break
      await delay(100)
    }
    if (retry?.ok !== true) {
      throw new Error(`Package mutation retry did not succeed: ${JSON.stringify(retry)}`)
    }
    return `Notebook package cancellation verified; stopped PIDs ${started.pid} and ${started.descendantPid}.`
  })

const createProvenanceArtifact = async (sessionId, markdown = false, withoutExecution = false) => {
  const producerRunId = withoutExecution
    ? undefined
    : await withMcpClient(sessionId, 'open-science-notebook', async (client) => {
        const before = toolResult(
          'notebook_state',
          await client.callTool({ name: 'notebook_state', arguments: {} })
        )
        const existingRunIds = new Set(
          before.recentRuns?.map((candidate) => candidate.runId).filter(Boolean) ?? []
        )
        const execution = toolResult(
          'bash_execute',
          await client.callTool({
            name: 'bash_execute',
            arguments: { command: "echo 'artifact-provenance-e2e'" }
          })
        )
        const state = toolResult(
          'notebook_state',
          await client.callTool({ name: 'notebook_state', arguments: {} })
        )
        const run = state.recentRuns
          ?.toReversed()
          .find(
            (candidate) =>
              candidate.kernelKind === 'bash' &&
              candidate.status === 'completed' &&
              !existingRunIds.has(candidate.runId)
          )
        if (!execution.stdout?.includes('artifact-provenance-e2e') || !run?.runId) {
          throw new Error(
            `The Notebook did not persist the Bash producer run: ${JSON.stringify({ execution, recentRuns: state.recentRuns })}`
          )
        }
        return run.runId
      })
  const stored = await withMcpClient(sessionId, 'open-science-artifacts', async (client) =>
    toolResult(
      'write_artifact_file',
      await client.callTool({
        name: 'write_artifact_file',
        arguments: {
          filename: markdown ? 'publication-policy.md' : 'provenance-evidence.txt',
          mimeType: markdown ? 'text/markdown' : 'text/plain',
          source: {
            kind: 'inline',
            content: markdown
              ? '# Publication report\n\nOriginal result.\n'
              : 'artifact provenance e2e',
            encoding: 'utf8'
          },
          producerRunId
        }
      })
    )
  )
  if (
    !stored.artifact?.version_id ||
    (producerRunId && stored.artifact.producer_run_id !== producerRunId)
  ) {
    throw new Error('The artifact Version did not retain its Notebook producer run.')
  }
  return `Artifact provenance verified for session ${sessionId}, artifact ${stored.artifact.artifact_id}, version ${stored.artifact.version_id}.`
}

const createLongFilenameArtifacts = async (sessionId) => {
  await withMcpClient(sessionId, 'open-science-artifacts', async (client) => {
    const stem = '非小细胞肺癌免疫治疗耐药与肿瘤相关巨噬细胞_综述'
    for (const filename of [
      stem + '.md',
      stem + '.docx',
      '研究'.repeat(30) + '.md',
      'a'.repeat(252) + '.md',
      'demo_chart.md',
      'study_analysis_results.docx'
    ]) {
      const word = filename.endsWith('.docx')
      const stored = toolResult(
        'write_artifact_file',
        await client.callTool({
          name: 'write_artifact_file',
          arguments: {
            filename,
            mimeType: word
              ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
              : 'text/markdown',
            source: {
              kind: 'inline',
              content: word
                ? PREVIEW_CONTEXT_MENU_DOCX_BASE64
                : '# Long filename report\n\n中文附件完整内容。\n',
              encoding: word ? 'base64' : 'utf8'
            }
          }
        })
      )
      if (!stored.artifact?.version_id) throw new Error('Long filename artifact was not staged.')
    }
  })
  return 'Long filename artifacts published.'
}

const createPdfChartArtifacts = async (sessionId) => {
  const { PDFDocument, rgb } = await import('pdf-lib')
  await withMcpClient(sessionId, 'open-science-artifacts', async (client) => {
    for (const [filename, dotCount] of [
      ['dense-scatter-a.pdf', 12150],
      ['dense-scatter-b.pdf', 11125],
      ['ordinary-scatter.pdf', 120]
    ]) {
      const pdf = await PDFDocument.create()
      const page = pdf.addPage([600, 400])
      for (let i = 0; i < dotCount; i++) {
        page.drawCircle({
          x: 20 + ((i * 2117) % 56000) / 100,
          y: 20 + ((i * 1013) % 36000) / 100,
          size: 1.4,
          color: i % 2 ? rgb(0.15, 0.4, 0.7) : rgb(0.65, 0.2, 0.25)
        })
      }
      const result = toolResult(
        'write_artifact_file',
        await client.callTool({
          name: 'write_artifact_file',
          arguments: {
            filename,
            mimeType: 'application/pdf',
            source: { kind: 'inline', content: await pdf.saveAsBase64(), encoding: 'base64' }
          }
        })
      )
      if (!result.artifact?.version_id) throw new Error('PDF chart was not staged.')
    }
  })
  return 'PDF chart files published.'
}

const createPreviewContextMenuArtifacts = async (sessionId) => {
  const stored = await withMcpClient(sessionId, 'open-science-artifacts', async (client) => {
    const html = toolResult(
      'write_artifact_file',
      await client.callTool({
        name: 'write_artifact_file',
        arguments: {
          filename: 'context-menu.html',
          mimeType: 'text/html',
          source: {
            kind: 'inline',
            content:
              '<!doctype html><html><body><main><h1>HTML context menu fixture</h1><p data-preview-context-menu-passthrough>Managed native context area</p><p>Managed frame content.</p></main></body></html>',
            encoding: 'utf8'
          }
        }
      })
    )
    const office = toolResult(
      'write_artifact_file',
      await client.callTool({
        name: 'write_artifact_file',
        arguments: {
          filename: 'context-menu.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          source: { kind: 'inline', content: PREVIEW_CONTEXT_MENU_DOCX_BASE64, encoding: 'base64' }
        }
      })
    )
    const spreadsheet = toolResult(
      'write_artifact_file',
      await client.callTool({
        name: 'write_artifact_file',
        arguments: {
          filename: 'context-menu.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          source: {
            kind: 'inline',
            content: await createPreviewContextMenuXlsxBase64(),
            encoding: 'base64'
          }
        }
      })
    )
    return { html, office, spreadsheet }
  })
  if (
    !stored.html.artifact?.version_id ||
    !stored.office.artifact?.version_id ||
    !stored.spreadsheet.artifact?.version_id
  ) {
    throw new Error('Preview context menu artifacts were not finalized.')
  }
  return 'Preview context menu artifacts created.'
}

const createSpreadsheetSearchArtifacts = async (sessionId) => {
  const workbook = spreadsheetUtils.book_new()
  const firstSheet = spreadsheetUtils.aoa_to_sheet([['Overview']])
  spreadsheetUtils.sheet_add_aoa(firstSheet, [['CaseProbe'], ['caseprobe'], ['CaseProbeSuffix']], {
    origin: 'A2'
  })
  spreadsheetUtils.sheet_add_aoa(firstSheet, [['Needle in far row']], { origin: 'A551' })
  spreadsheetUtils.book_append_sheet(workbook, firstSheet, 'Deep')
  spreadsheetUtils.book_append_sheet(
    workbook,
    spreadsheetUtils.aoa_to_sheet([['Overview'], ['Needle in another sheet']]),
    'Other'
  )
  spreadsheetUtils.book_append_sheet(
    workbook,
    spreadsheetUtils.aoa_to_sheet([['Needle in hidden sheet']]),
    'Hidden'
  )
  spreadsheetUtils.book_set_sheet_visibility(workbook, 'Hidden', 1)
  const stored = await withMcpClient(sessionId, 'open-science-artifacts', async (client) => {
    const versions = []
    for (const file of [
      {
        filename: 'search-feasibility.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        bookType: 'xlsx'
      },
      {
        filename: 'search-feasibility.xls',
        mimeType: 'application/vnd.ms-excel',
        bookType: 'biff8'
      }
    ]) {
      const content = Buffer.from(
        writeSpreadsheet(workbook, { type: 'buffer', bookType: file.bookType })
      ).toString('base64')
      versions.push(
        toolResult(
          'write_artifact_file',
          await client.callTool({
            name: 'write_artifact_file',
            arguments: {
              filename: file.filename,
              mimeType: file.mimeType,
              source: { kind: 'inline', content, encoding: 'base64' }
            }
          })
        )
      )
    }
    return versions
  })
  if (stored.some((item) => !item.artifact?.version_id))
    throw new Error('Spreadsheet search artifacts were not finalized.')
  return 'Spreadsheet search fixture created.'
}

const runArtifactVersionInputDelegation = async (sessionId) => {
  const produced = controlResultValue(
    await runProductionDelegationRequest(
      sessionId,
      {
        task: DELEGATED_STRUCTURED_OUTPUT_TASK,
        name: DELEGATED_ARTIFACT_VERSION_PRODUCER_NAME,
        outputSchema: {
          type: 'object',
          required: ['count'],
          properties: { count: { type: 'number' } },
          additionalProperties: false
        }
      },
      true
    )
  )
  const producer = produced.children?.[0]
  const versionId = producer?.artifactsCreated?.[0]?.versionId
  if (producer?.status !== 'completed' || !versionId) {
    throw new Error(
      `The producer child returned no immutable versionId: ${JSON.stringify(produced)}`
    )
  }
  const delegated = await runProductionDelegationRequest(
    sessionId,
    {
      task: DELEGATED_ARTIFACT_VERSION_INPUT_TASK,
      name: DELEGATED_ARTIFACT_VERSION_INPUT_NAME,
      inputs: [versionId]
    },
    true
  )
  if (delegated.status !== 'completed') {
    throw new Error(`Artifact Version input delegation failed: ${JSON.stringify(delegated)}`)
  }
  return 'Artifact Version input delegation completed.'
}

if (process.argv.includes('--version')) {
  process.stdout.write(`${VERSION}\n`)
} else {
  assertValidModelLimits()
  // OpenCode Sessions can run in separate processes. Keep their Session, message, and tool-call
  // identities distinct across processes, including after the app restarts.
  const fixtureInstanceId = `${randomUUID()}-`
  let nextMessageId = 1
  let nextSessionId = 1
  let nextToolCallId = 1

  const makeToolCallId = (kind) => `e2e-${kind}-${fixtureInstanceId}${nextToolCallId++}`

  const runCodeBuddyProbeChallenge = async (context, prompt) => {
    const config = await readCodeBuddyConfig()
    const model =
      codeBuddySelectedModels.get(context.params.sessionId) ??
      config.models[0]?.id ??
      config.availableModels[0] ??
      process.env.CODEBUDDY_MODEL
    const modelEntry = config.models.find((entry) => entry?.id === model) ?? config.models[0]
    const chatCompletionsUrl =
      resolveEnvTemplate(modelEntry?.url) ||
      process.env.OPEN_SCIENCE_CODEBUDDY_CHAT_COMPLETIONS_URL ||
      (process.env.CODEBUDDY_BASE_URL
        ? `${process.env.CODEBUDDY_BASE_URL.replace(/\/+$/u, '')}/chat/completions`
        : undefined)
    const apiKey = resolveEnvTemplate(modelEntry?.apiKey) || process.env.CODEBUDDY_API_KEY
    if (!model || !chatCompletionsUrl || !apiKey) {
      throw new Error('CodeBuddy probe requires configured model, URL, and API key.')
    }
    const tools = codeBuddyTools.map((name) => ({
      type: 'function',
      function: { name, parameters: { type: 'object', properties: {} } }
    }))
    const sseText = await new Promise((resolve, reject) => {
      const request = httpRequest(
        chatCompletionsUrl,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`
          }
        },
        (response) => {
          let data = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            data += chunk
          })
          response.on('end', () => {
            if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
              reject(new Error(`CodeBuddy probe model request failed: ${response.statusCode}`))
              return
            }
            resolve(data)
          })
          response.on('error', reject)
        }
      )
      request.on('error', reject)
      request.end(
        JSON.stringify({
          model,
          stream: true,
          messages: [{ role: 'user', content: prompt }],
          tools
        })
      )
    })
    const toolCalls = new Map()
    for (const line of sseText.split(/\r?\n/u)) {
      if (!line.startsWith('data: ')) continue
      const payload = line.slice(6).trim()
      if (!payload || payload === '[DONE]') continue
      const parsed = JSON.parse(payload)
      const deltaTools = parsed.choices?.[0]?.delta?.tool_calls
      if (!Array.isArray(deltaTools)) continue
      for (const call of deltaTools) {
        const index = call.index ?? 0
        const existing = toolCalls.get(index) ?? { id: '', name: '', arguments: '' }
        if (typeof call.id === 'string') existing.id = call.id
        if (typeof call.function?.name === 'string') existing.name += call.function.name
        if (typeof call.function?.arguments === 'string')
          existing.arguments += call.function.arguments
        toolCalls.set(index, existing)
      }
    }
    for (const call of toolCalls.values()) {
      const rawInput = call.arguments ? JSON.parse(call.arguments) : {}
      const toolCall = {
        toolCallId: call.id || makeToolCallId('codebuddy-probe'),
        title: call.name,
        kind: call.name === 'Write' || call.name === 'Edit' ? 'edit' : 'read',
        rawInput,
        _meta: { 'codebuddy.ai/toolName': call.name }
      }
      await context.client.notify(acp.methods.client.session.update, {
        sessionId: context.params.sessionId,
        update: { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' }
      })
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: context.params.sessionId,
          toolCall,
          options: [
            { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
            { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
          ]
        }
      )
      const approved =
        permission.outcome?.outcome === 'selected' && permission.outcome?.optionId === 'allow-once'
      await context.client.notify(acp.methods.client.session.update, {
        sessionId: context.params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: toolCall.toolCallId,
          status: approved ? 'completed' : 'failed'
        }
      })
      if (!approved) {
        return {
          stopReason: permission.outcome?.outcome === 'cancelled' ? 'cancelled' : 'end_turn'
        }
      }
    }
    return { stopReason: 'end_turn' }
  }

  const app = acp
    .agent({ name: 'open-science-e2e-agent' })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: isCodeBuddyAcp,
        ...(isCodeBuddyAcp ? { mcpCapabilities: { http: true } } : {}),
        sessionCapabilities: { close: {}, resume: {} }
      },
      authMethods:
        isCodeBuddyAcp && process.env.CODEBUDDY_INTERNET_ENVIRONMENT
          ? [
              {
                id: process.env.CODEBUDDY_INTERNET_ENVIRONMENT,
                name: process.env.CODEBUDDY_INTERNET_ENVIRONMENT
              }
            ]
          : []
    }))
    .onRequest(acp.methods.agent.authenticate, () => ({}))
    .onRequest(acp.methods.agent.session.new, async (context) => {
      await failResumeAttachmentWhenRequested(context.params.cwd)
      const sessionId =
        isCodeBuddyAcp &&
        codeBuddyRequestedSessionId &&
        !sessionRoutes.has(codeBuddyRequestedSessionId)
          ? codeBuddyRequestedSessionId
          : `e2e-session-${fixtureInstanceId}${nextSessionId++}`
      const createGateClosedFile = await holdFirstSessionCreateWhenRequested(sessionId)
      const mcpServers = context.params.mcpServers ?? []
      sessionRoutes.set(sessionId, {
        cwd: context.params.cwd,
        createGateClosedFile,
        mcpServers
      })
      await discoverCodeBuddyNotebook(sessionId, mcpServers)
      const reviewerSession = mcpServers.some(
        (server) => server.name.replaceAll('_', '-') === 'open-science-reviewer'
      )
      const configOptions = isCodeBuddyAcp
        ? await codeBuddyModelOptions(codeBuddySelectedModels.get(sessionId))
        : inlineThinkingModelOptions(reviewerSession)
      if (isCodeBuddyAcp && configOptions[0]?.currentValue) {
        codeBuddySelectedModels.set(sessionId, configOptions[0].currentValue)
      }
      return {
        sessionId,
        configOptions,
        ...(isCodeBuddyAcp ? { modes: codeBuddyModes() } : {})
      }
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async (context) => {
      if (isCodeBuddyAcp) {
        const value =
          context.params.configId === 'model' && typeof context.params.value === 'string'
            ? context.params.value
            : codeBuddySelectedModels.get(context.params.sessionId)
        if (value) codeBuddySelectedModels.set(context.params.sessionId, value)
        return { configOptions: await codeBuddyModelOptions(value) }
      }
      return { configOptions: inlineThinkingModelOptions() }
    })
    .onRequest(acp.methods.agent.session.setMode, ({ params: { sessionId, modeId } }) => {
      if (isCodeBuddyAcp && ['default', 'auto', 'fullAccess'].includes(modeId)) {
        return {}
      }
      const session = sessionRoutes.get(sessionId)
      const hasReviewerServer = session?.mcpServers.some(
        (server) => server.name.replaceAll('_', '-') === 'open-science-reviewer'
      )
      if (modeId !== 'open-science-reviewer' || !hasReviewerServer) {
        throw acp.RequestError.invalidParams({}, 'Unknown session mode')
      }
      return {}
    })
    .onRequest(acp.methods.agent.session.resume, async (context) => {
      await failResumeAttachmentWhenRequested(context.params.cwd)
      const mcpServers = context.params.mcpServers ?? []
      sessionRoutes.set(context.params.sessionId, {
        cwd: context.params.cwd,
        mcpServers
      })
      await discoverCodeBuddyNotebook(context.params.sessionId, mcpServers)
      if (isCodeBuddyAcp) {
        return {
          configOptions: await codeBuddyModelOptions(
            codeBuddySelectedModels.get(context.params.sessionId)
          ),
          modes: codeBuddyModes()
        }
      }
      return {}
    })
    .onRequest(acp.methods.agent.session.prompt, async (context) => {
      const rawPrompt = context.params.prompt
        .map((content) => (content.type === 'text' ? content.text : ''))
        .join('')
      // Continuation prompts replay the originating turn so the provider can retain context. Keep
      // the latest reliable-message control marker as the routing input; otherwise its historical
      // delegate task text wins the first matching branch and the continuation starts a duplicate
      // child instead of handling the delivered message.
      const controlStart = Math.max(
        ...RELIABLE_CONTROL_MARKERS.map((marker) => rawPrompt.lastIndexOf(marker))
      )
      const specialistCheck = rawPrompt.lastIndexOf(
        'Verify specialist switch runtime remains usable.'
      )
      const prompt =
        specialistCheck >= 0 &&
        specialistCheck > rawPrompt.lastIndexOf('Continue the original user task as ')
          ? rawPrompt.slice(specialistCheck)
          : controlStart >= 0
            ? rawPrompt.slice(controlStart)
            : rawPrompt
      await captureProviderPrompt(context.params.sessionId, prompt)
      if (isCodeBuddyAcp && prompt === 'Local permission check') {
        return runCodeBuddyProbeChallenge(context, prompt)
      }
      const storageFollowup = rawPrompt.match(/Continue storage conversation \d+\./gu)?.at(-1)
      if (storageFollowup) {
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-storage-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text: `Saved reply: ${storageFollowup}` }
          }
        })
        return { stopReason: 'end_turn' }
      }
      // Keep real imported history in the request, but route this opt-in performance turn before
      // any historical text can match another fixture. This branch never executes a tool.
      if (rawPrompt.includes(OFFICIAL_SCIENCE_UI_STREAM_PROMPT)) {
        const concurrentSession = rawPrompt.match(
          /(Session \d+\.) Run the official science UI storage stream\./u
        )?.[1]
        const completion = concurrentSession
          ? `Official science UI stream complete. ${concurrentSession}`
          : 'Official science UI stream complete.'
        const messageId = `e2e-official-ui-${fixtureInstanceId}${nextMessageId++}`
        for (let chunk = 0; chunk < 64; chunk += 1) {
          const prefix =
            chunk === 0
              ? 'Official science UI stream begins.\n\n'
              : `### Observation ${chunk + 1}\n\n`
          const suffix = chunk === 63 ? `\n\n${completion}\n` : '\n\n'
          const sentence = 'The recorded analysis remains available while this response is saved. '
          const text =
            prefix + sentence.repeat(10).slice(0, 512 - prefix.length - suffix.length) + suffix
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId,
              content: { type: 'text', text }
            }
          })
          await delay(250)
        }
        return { stopReason: 'end_turn' }
      }
      if (prompt.includes('Run the framework Resume acceptance journey.')) {
        const resumed = prompt.includes('Continue the interrupted turn from where it stopped.')
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: {
              type: 'text',
              text: resumed ? 'Framework Resume completed.' : 'Framework execution ready for Stop.'
            }
          }
        })
        if (!resumed) await waitForSessionCancellation(context.params.sessionId)
        return { stopReason: resumed ? 'end_turn' : 'cancelled' }
      }
      if (
        !prompt.includes('Generate Session metadata only from the following JSON data:') &&
        (prompt.includes(PLAN_DISMISS_PROMPT) ||
          prompt.includes(PLAN_RECOVERY_PROMPT) ||
          prompt.includes(PLAN_RECOVERY_FEEDBACK))
      ) {
        planRecoveryScenarios.add(context.params.sessionId)
      }
      if (planRecoveryScenarios.has(context.params.sessionId)) {
        return planRecoveryJourney(context, prompt)
      }
      if (prompt.includes('Cold recovery held child.')) {
        await waitForSessionCancellation(context.params.sessionId)
        return { stopReason: 'cancelled' }
      }
      const continueChild =
        coldRecoverySessions.has(context.params.sessionId) &&
        prompt.includes('Continue the cold recovery child.')
      if (continueChild || prompt.includes('Run delegated cold recovery regression.')) {
        const reportOnly =
          !continueChild && prompt.includes('Continue the interrupted turn from where it stopped.')
        if (reportOnly) coldRecoverySessions.add(context.params.sessionId)
        const code = continueChild
          ? 'const children = await host.children(); const child = children.find(c => c.name === "Cold recovery child"); if (!child) throw new Error("missing original child"); const receipt = await host.sendFrameMessage(child.frameId, "Continue explicitly after application restart."); return { before: child.status, receipt };'
          : 'return await host.delegate({ task: "Cold recovery held child.", name: "Cold recovery child" }, { wait: false })'
        let text = 'Cold recovery is waiting for a new user instruction.'
        if (!reportOnly) {
          const value = controlResultValue(await executeControlCode(context.params.sessionId, code))
          text = continueChild
            ? 'Cold recovery resumed: ' + JSON.stringify(value)
            : 'Cold recovery ready for exit.'
        }
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: {
              type: 'text',
              text
            }
          }
        })
        if (!reportOnly && !continueChild) {
          await waitForSessionCancellation(context.params.sessionId)
          return { stopReason: 'cancelled' }
        }
        return { stopReason: 'end_turn' }
      }

      if (prompt.includes('Delegation resume held child task.')) {
        await waitForSessionCancellation(context.params.sessionId)
        return { stopReason: 'cancelled' }
      }
      if (
        prompt.includes('Audit delegation after Stop Resume.') ||
        prompt.includes('Audit delegation without Stop.') ||
        prompt.includes('Audit delegation explicit continuation.')
      ) {
        const resumed = prompt.includes('Continue the interrupted turn from where it stopped.')
        const continuation = prompt.includes('Audit delegation explicit continuation.')
        const shouldDelegate = resumed || prompt.includes('Audit delegation without Stop.')
        let text = 'Delegation audit ready for Stop.'
        if (continuation && !resumed) {
          const created = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              'return await host.delegate({ task: "Delegation resume held child task.", name: "Interrupted child" }, { wait: false })'
            )
          )
          if (!created.children?.[0]) throw new Error('Delegation resume child was not created.')
        }
        if (shouldDelegate) {
          const code = continuation
            ? 'const before = await host.children(); const child = before.find(child => child.name === "Interrupted child"); if (!child) throw new Error("missing original child"); const receipt = await host.sendFrameMessage(child.frameId, "Finish the explicitly continued task."); return { outcome: "continued", before, receipt };'
            : 'const value = await host.delegate({ task: "Return a short confirmation for the resume audit.", name: "Resume audit child" }, { wait: false }); return { outcome: "admitted", value };'
          const result = await executeControlCode(
            context.params.sessionId,
            `try { ${code} } catch (error) { return { outcome: "rejected", code: error.code, message: error.message }; }`
          )
          text = 'Delegation audit result: ' + JSON.stringify(controlResultValue(result))
        }
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text }
          }
        })
        if (!shouldDelegate) {
          await waitForSessionCancellation(context.params.sessionId)
          return { stopReason: 'cancelled' }
        }
        return { stopReason: 'end_turn' }
      }

      const reviewerRoute = sessionRoutes
        .get(context.params.sessionId)
        ?.mcpServers?.some((server) => server.name.replaceAll('_', '-') === 'open-science-reviewer')
      const reproScenario =
        !reviewerRoute &&
        (prompt.includes('Run auto review ordinary stop scenario.') ||
          prompt.includes('Run auto review correction stop scenario.') ||
          prompt.includes('Run auto review correction complete scenario.') ||
          prompt.includes('Run auto review correction repeat stop scenario.') ||
          prompt.includes('Run auto review correction disabled stop scenario.') ||
          prompt.includes('Run auto review correction reflag stop scenario.') ||
          prompt.includes('AUTO_REVIEW_REPRO_'))
      if (reproScenario) {
        const resumed = prompt.includes('Continue the interrupted turn from where it stopped.')
        const correction = prompt.includes('[Auditor] A fresh-context reviewer')
        // Provider replacement changes both process globals and provider Session IDs.
        const counterPath = join(
          sessionRoutes.get(context.params.sessionId).cwd,
          '.e2e-review-resumes'
        )
        const previousResumes = await readFile(counterPath, 'utf8').then(Number, (error) => {
          if (error.code === 'ENOENT') return 0
          throw error
        })
        const resumeCount = previousResumes + (resumed ? 1 : 0)
        if (resumed) await writeFile(counterPath, String(resumeCount))
        const repeatedStop =
          resumed && prompt.includes('AUTO_REVIEW_REPRO_REPEAT_STOP') && resumeCount === 1
        const waitForStop =
          repeatedStop ||
          (!resumed &&
            (prompt.includes('Run auto review ordinary stop scenario.') ||
              (correction &&
                /AUTO_REVIEW_REPRO_(?:REPEAT_|DISABLED_|REFLAG_)?STOP/u.test(prompt) &&
                !(prompt.includes('AUTO_REVIEW_REPRO_REFLAG_STOP') && resumeCount > 0))))
        const text = resumed
          ? repeatedStop
            ? 'Recovered correction is running; ready for Stop.'
            : prompt.includes('AUTO_REVIEW_REPRO_REFLAG_STOP')
              ? 'Recovered execution still needs correction.'
              : 'Recovered execution completed successfully.'
          : correction
            ? waitForStop
              ? 'Correction is running; ready for Stop.'
              : 'Correction completed successfully.'
            : waitForStop
              ? 'Ordinary execution is running; ready for Stop.'
              : prompt.includes('Run auto review correction repeat stop scenario.')
                ? 'AUTO_REVIEW_REPRO_REPEAT_STOP: this controlled answer needs a correction.'
                : prompt.includes('Run auto review correction disabled stop scenario.')
                  ? 'AUTO_REVIEW_REPRO_DISABLED_STOP: this controlled answer needs a correction.'
                  : prompt.includes('Run auto review correction reflag stop scenario.')
                    ? 'AUTO_REVIEW_REPRO_REFLAG_STOP: this controlled answer needs a correction.'
                    : prompt.includes('Run auto review correction stop scenario.')
                      ? 'AUTO_REVIEW_REPRO_STOP: this controlled answer needs a correction.'
                      : 'AUTO_REVIEW_REPRO_COMPLETE: this controlled answer needs a correction.'
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text }
          }
        })
        if (waitForStop) {
          await waitForSessionCancellation(context.params.sessionId)
          return { stopReason: 'cancelled' }
        }
        return { stopReason: 'end_turn' }
      }
      if (prompt.includes(PROVIDER_RUNTIME_FAILURE_PROMPT)) await rejectThroughProviderBridge()
      // Outcome journeys escape the ordinary successful-reply catch below. These checkpoints
      // let the isolated Electron fixture arm an exact write fault before a terminal response.
      if (
        prompt.includes('Fail the turn outcome fixture.') &&
        !prompt.includes('Continue the interrupted turn from where it stopped.')
      ) {
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text: 'Turn outcome failure checkpoint.' }
          }
        })
        throw acp.RequestError.internalError({}, 'Synthetic turn outcome failure.')
      }
      if (prompt.includes('Hold the turn outcome fixture.')) {
        const resumed = prompt.includes('Continue the interrupted turn from where it stopped.')
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: {
              type: 'text',
              text: resumed
                ? 'Turn outcome resumed successfully.'
                : 'Turn outcome cancellation checkpoint.'
            }
          }
        })
        if (resumed) return { stopReason: 'end_turn' }
        await waitForSessionCancellation(context.params.sessionId)
        return { stopReason: 'cancelled' }
      }
      if (prompt.includes('Create the turn outcome retry artifact.')) {
        const publication = await createProvenanceArtifact(context.params.sessionId)
        const captureRoot = process.env.OPEN_SCIENCE_E2E_HANDOFF_CAPTURE_ROOT
        if (!captureRoot) throw new Error('The outcome fixture capture root is unavailable.')
        const gate = join(captureRoot, 'turn-outcome-artifact-release.json')
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text: `${publication}\nTurn outcome artifact checkpoint.` }
          }
        })
        let gateClosed = false
        const result = await Promise.race([
          (async () => {
            // A finite wait also permits fixture shutdown when a failed test never releases it.
            for (let attempt = 0; attempt < 1_800 && !gateClosed; attempt++) {
              try {
                if (JSON.parse(await readFile(gate, 'utf8')).sessionId === context.params.sessionId)
                  return 'released'
              } catch (error) {
                if (error.code !== 'ENOENT') throw error
              }
              await delay(100)
            }
            if (!gateClosed) throw new Error('The outcome Artifact gate was not released.')
            return 'cancelled'
          })(),
          waitForSessionCancellation(context.params.sessionId).then(() => 'cancelled')
        ]).finally(() => {
          gateClosed = true
        })
        return { stopReason: result === 'cancelled' ? 'cancelled' : 'end_turn' }
      }
      // Use the supported mid-response interruption wrapper: generic provider errors are terminal
      // failures and intentionally do not offer Resume. Let this escape the reply fixture catch.
      if (
        prompt.includes('Create a PNG after provider execution failure.') &&
        !prompt.includes('Continue the interrupted turn from where it stopped.')
      ) {
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text: 'PNG recovery checkpoint reached.' }
          }
        })
        await delay(2_000)
        throw acp.RequestError.internalError(
          { errorKind: 'provider-error' },
          'API Error: Connection closed mid-response'
        )
      }

      if (prompt.includes(DELEGATED_WAIT_MARKER)) {
        await waitForSessionCancellation(context.params.sessionId)
        return { stopReason: 'cancelled' }
      }

      if (prompt.includes(DELEGATED_ARTIFACT_VERSION_INPUT_TASK)) {
        const route = sessionRoutes.get(context.params.sessionId)
        if (!route?.cwd) throw new Error('The delegated working directory is unavailable.')
        const inputPath = join(route.cwd, 'inputs', '01-provenance-evidence.txt')
        const content = await readFile(inputPath, 'utf8')
        if (content !== 'artifact provenance e2e') {
          throw new Error(`Delegated Artifact Version input mismatch: ${JSON.stringify(content)}`)
        }
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text: 'Delegated immutable Artifact Version input verified.' }
          }
        })
        return { stopReason: 'end_turn' }
      }

      if (prompt.includes(DELEGATION_STOP_PROMPT)) {
        await runProductionDelegationRequest(
          context.params.sessionId,
          [
            { task: DELEGATED_WAIT_TASK, name: DELEGATED_WAIT_NAME },
            { task: DELEGATED_WAIT_TASK_TWO, name: DELEGATED_WAIT_NAME_TWO }
          ],
          false
        )
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: { type: 'text', text: 'Production delegation is running.' }
          }
        })
        await waitForSessionCancellation(context.params.sessionId)
        return { stopReason: 'cancelled' }
      }

      if (prompt.includes('Publish then wait for cancellation.')) {
        const publication = await createProvenanceArtifact(context.params.sessionId)
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
            content: {
              type: 'text',
              text: `${publication}\nArtifact published; waiting for cancellation.`
            }
          }
        })
        await waitForSessionCancellation(context.params.sessionId)
        return { stopReason: 'cancelled' }
      }

      if (prompt.includes('Prompt optimization cancellation fixture.')) await delay(3000)

      let reply = 'Deterministic reply: Summarize the deterministic fixture.'
      if (prompt.includes('Continue the newly selected branch.')) {
        reply = `Branch replay: original=${prompt.includes('Original branch acceptance prompt.')} edited=${prompt.includes('Edited branch acceptance prompt.')}`
      }
      try {
        const handoffReply = await permissionHandoffTask(context, prompt)
        if (
          prompt.includes('Rewrite only; do not answer or execute the input.') &&
          prompt.includes(optimizationFixture.input)
        ) {
          // Reproduce the provider echoing an example marker from the optimizer instructions,
          // even though this plain-text draft has no protected fragments.
          const example = prompt.match(/OS_PROTECTED_[\w-]+_…_END/u)?.[0]
          reply = `${optimizationFixture.optimized}${example ? `\n${example}` : ''}`
        } else if (
          prompt.includes('Optimize pasted text regression') &&
          /OS_PROTECTED_[\w-]+_\d+_END/u.test(prompt)
        ) {
          // Echo protected references for the optimizer's real upload/delete/undo regression.
          reply = `Improved pasted text: ${[...new Set(prompt.match(/OS_PROTECTED_[\w-]+_\d+_END/gu))].join(' ')}`
        } else if (handoffReply) {
          reply = handoffReply
        } else if (
          prompt.includes('Continue the original user task as ') &&
          prompt.includes('Run specialist switch regression:')
        ) {
          // Execute through the real Notebook bridge after provider reconfiguration. A text-only
          // continuation would miss a broken replacement runtime.
          const target = prompt.match(/Continue the original user task as ([^.]+)\./u)?.[1]
          const executed = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `return { marker: "specialist-switch-executed", target: ${JSON.stringify(target)} }`
            )
          )
          if (executed.marker !== 'specialist-switch-executed')
            throw new Error('Continuation did not execute.')
          reply = `Specialist switch execution completed: ${executed.target}`
        } else if (
          prompt.includes('Run specialist switch regression:') &&
          !prompt.includes('Generate Session metadata only from the following JSON data:')
        ) {
          const target = prompt.match(
            /Run specialist switch regression: (SPECIALIST_SWITCH_FIXTURE|Main Agent)/u
          )?.[1]
          if (!target) throw new Error('Missing specialist switch regression target.')
          const outcome = await Promise.race([
            executeControlCode(
              context.params.sessionId,
              `return await host.agents.switch(${target === 'Main Agent' ? 'null' : JSON.stringify(target)})`
            ).then(() => 'completed'),
            waitForSessionCancellation(context.params.sessionId).then(() => 'cancelled')
          ])
          sessionCancellationResolvers.delete(context.params.sessionId)
          if (outcome === 'cancelled') return { stopReason: 'cancelled' }
          reply = 'Specialist switch outer tool completed.'
        } else if (
          prompt.includes('Verify specialist switch runtime remains usable.') &&
          !prompt.includes('Generate Session metadata only from the following JSON data:')
        ) {
          const executed = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              'return { marker: "specialist-switch-runtime-usable" }'
            )
          )
          if (executed.marker !== 'specialist-switch-runtime-usable')
            throw new Error('Final Notebook execution did not complete.')
          reply = 'Specialist switch runtime remains usable.'
        } else if (prompt.includes('WORKSPACE_TRANSLATION_PDF_BASE64:')) {
          const content = prompt.match(/WORKSPACE_TRANSLATION_PDF_BASE64:([A-Za-z0-9+/=]+)/u)?.[1]
          if (!content) throw new Error('Missing workspace translation PDF fixture.')
          const stored = await withMcpClient(
            context.params.sessionId,
            'open-science-artifacts',
            async (client) =>
              toolResult(
                'write_artifact_file',
                await client.callTool({
                  name: 'write_artifact_file',
                  arguments: {
                    filename: 'workspace-paired.pdf',
                    mimeType: 'application/pdf',
                    source: {
                      kind: 'inline',
                      content,
                      encoding: 'base64'
                    }
                  }
                })
              )
          )
          if (!stored.artifact?.version_id)
            throw new Error('Workspace PDF Version was not finalized.')
          reply = 'Workspace translation PDF created.'
        } else if (prompt.includes('PAIR_PDF_ACCEPTANCE')) {
          // Controlled inference only; PDF generation, IPC and reader remain production code.
          await delay(prompt.includes('PAIR_PDF_ACCEPTANCE_SLOW_CANCEL') ? 3500 : 1500)
          reply =
            (prompt.includes('PAIR_PDF_INLINE_LINK') ? 'Methods: ' : '') +
            '测量受控实验室培养物中的细胞生长。' +
            (prompt.includes('PAIR_PDF_INLINE_LINK') ? '[1][2]' : '')
        } else if (prompt.includes('Verify interaction follow-up.')) {
          reply = 'Interaction follow-up completed.'
        } else if (prompt.includes('Request restart verification permission.')) {
          const toolCall = {
            toolCallId: 'restart-permission-tool',
            title: 'mcp__skills__load_skill',
            kind: 'read',
            rawInput: { skill: 'fixture-skill' }
          }
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' }
          })
          const permission = await context.client.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId: context.params.sessionId,
              toolCall,
              options: [
                { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
                { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
              ]
            }
          )
          reply =
            permission.outcome.optionId === 'allow-once'
              ? 'Restart verification: Permission approval delivered.'
              : 'Restart verification: Permission denial delivered.'
        } else if (prompt.includes('The user approved the pending tool permission')) {
          reply = 'Restart verification: Permission approval delivered.'
        } else if (prompt.includes('The user explicitly denied this operation.')) {
          reply = 'Restart verification: Permission denial delivered.'
        } else if (prompt.includes('The user approved the pending Session Plan.')) {
          reply = 'Restart verification: Plan approval delivered.'
        } else if (prompt.includes('The user rejected the pending Session Plan.')) {
          reply = 'Restart verification: Plan dismissal delivered.'
        } else if (
          prompt.includes('The user provided review feedback for the pending Session Plan.')
        ) {
          reply = 'Restart verification: Plan feedback delivered.'
        } else if (
          prompt.includes(
            'The user answered the pending question: Restart verification dataset?'
          ) ||
          (prompt.includes('The user responded to the pending questions:') &&
            prompt.includes('Restart verification dataset?'))
        ) {
          reply = 'Restart verification: Question answer delivered.'
        } else if (prompt.includes('Create a restart verification Plan.')) {
          const argumentsForPlan = {
            task_summary: 'Restart verification Plan',
            phases: [
              {
                name: 'Analysis',
                delegations: [
                  {
                    name: 'Main',
                    steps: [
                      {
                        title: 'Verify delivery',
                        description: 'Produce one confirmation and verify its persistence.'
                      }
                    ]
                  }
                ]
              }
            ],
            desired_outputs: ['Delivery confirmation'],
            feasibility: { confidence: 'high', rationale: 'Deterministic local fixture.' }
          }
          const toolCallId = 'e2e-restart-plan-generation'
          // Real providers publish the tool activity before the MCP call waits for approval.
          // Keep that transcript witness so restart tests also exercise Plan history rendering.
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: 'open_science_plan_generate_plan',
              kind: 'other',
              status: 'in_progress',
              rawInput: argumentsForPlan
            }
          })
          const outcome = await Promise.race([
            withMcpClient(context.params.sessionId, 'open-science-plan', async (client) =>
              toolResult(
                'generate_plan',
                await client.callTool({ name: 'generate_plan', arguments: argumentsForPlan })
              )
            ).then(() => 'reviewed'),
            waitForSessionCancellation(context.params.sessionId).then(() => 'cancelled')
          ])
          sessionCancellationResolvers.delete(context.params.sessionId)
          if (outcome === 'cancelled') {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }
            })
            return { stopReason: 'cancelled' }
          }
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' }
          })
          reply = 'Restart verification: Plan review returned.'
        } else if (prompt.includes('Ask which dataset to analyze.')) {
          const response = await context.client.request(acp.methods.client.elicitation.create, {
            mode: 'form',
            sessionId: context.params.sessionId,
            toolCallId: 'e2e-live-dataset',
            message: 'Which dataset should I analyze?',
            requestedSchema: {
              type: 'object',
              properties: {
                dataset: {
                  type: 'string',
                  title: 'Dataset',
                  oneOf: [
                    { const: 'alpha', title: 'Dataset Alpha' },
                    { const: 'beta', title: 'Dataset Beta' }
                  ]
                }
              },
              required: ['dataset']
            }
          })
          if (response.action !== 'accept') {
            reply = `Dataset selection: ${response.action}.`
          } else if (prompt.includes('Then ask for the period.')) {
            const period = await context.client.request(acp.methods.client.elicitation.create, {
              mode: 'form',
              sessionId: context.params.sessionId,
              toolCallId: 'e2e-live-period',
              message: 'How should I group the data?',
              requestedSchema: {
                type: 'object',
                properties: {
                  period: {
                    type: 'string',
                    title: 'Period',
                    oneOf: [
                      { const: 'monthly', title: 'Monthly' },
                      { const: 'yearly', title: 'Yearly' }
                    ]
                  }
                },
                required: ['period']
              }
            })
            reply =
              period.action === 'accept'
                ? `Analyzing dataset ${response.content.dataset} ${period.content.period}.`
                : `Period selection: ${period.action}.`
          } else {
            reply = `Analyzing dataset ${response.content.dataset}.`
          }
        } else if (prompt.lastIndexOf('你好？') > prompt.lastIndexOf('Monthly, please.')) {
          reply = 'Monthly or yearly?'
        } else if (
          prompt.includes('Ask a restart verification question. Include four questions.')
        ) {
          const response = await context.client.request(acp.methods.client.elicitation.create, {
            mode: 'form',
            sessionId: context.params.sessionId,
            toolCallId: 'e2e-four-native-questions',
            message: 'Please answer the following questions.',
            requestedSchema: {
              type: 'object',
              properties: Object.fromEntries(
                Array.from({ length: 4 }, (_, index) => [
                  [
                    `question_${index}`,
                    {
                      type: 'string',
                      title: `Dataset ${index + 1}`,
                      description:
                        index === 0
                          ? 'Restart verification dataset?'
                          : `Restart verification dataset ${index + 1}?`,
                      oneOf: [
                        { const: 'Dataset Alpha', title: 'Dataset Alpha' },
                        { const: 'Dataset Beta', title: 'Dataset Beta' }
                      ]
                    }
                  ],
                  [`question_${index}_custom`, { type: 'string', title: 'Other' }]
                ]).flat()
              )
            }
          })
          reply =
            response.action === 'accept'
              ? 'Restart verification: Question answer delivered.'
              : 'Restart verification: Question declined.'
        } else if (prompt.includes('Ask a restart verification question.')) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) =>
            toolResult(
              'ask_user_question',
              await client.callTool({
                name: 'ask_user_question',
                arguments: {
                  questions: [
                    {
                      question: 'Restart verification dataset?',
                      options: [{ label: 'Dataset Alpha' }, { label: 'Dataset Beta' }]
                    }
                  ]
                }
              })
            )
          )
          reply = 'Restart verification: Waiting for the answer.'
        } else if (prompt.includes('Discuss alternatives without approving main.')) {
          reply = 'Deterministic reply: Discuss alternatives without approving main.'
        } else if (prompt.includes(MERMAID_BLOCK_PROMPT)) {
          // A wide left-to-right flowchart: intrinsic width exceeds the conversation column, so
          // zooming must stay clipped by the block, and the source view must keep its frame.
          reply = [
            'Here is the diagram.',
            '',
            '```mermaid',
            'graph LR',
            '  A[begin] --> B[a node with a fairly long label] --> C[another node with an even longer label here] --> D[end]',
            '```'
          ].join('\n')
        } else if (prompt.includes('Verify application npm global install.')) {
          reply = await verifyGlobalNpmTools(context.params.sessionId, 'install')
        } else if (prompt.includes('Verify application npm shared tool and local install.')) {
          reply = await verifyGlobalNpmTools(context.params.sessionId, 'local')
        } else if (prompt.includes('Verify application npm tool after restart.')) {
          reply = await verifyGlobalNpmTools(context.params.sessionId, 'restart')
        } else if (prompt.includes('Verify WSL background cancellation.')) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            // Compute lists persistent kernels, not stateless Shell Runs. Keep a real REPL
            // alive beside WSL so the inbox consumer can be verified through actual events.
            toolResult(
              'repl_execute',
              await client.callTool({
                name: 'repl_execute',
                arguments: { code: "console.log('wsl-event-inbox')" }
              })
            )
            const run = toolResult(
              'bash_execute',
              await client.callTool({
                name: 'bash_execute',
                arguments: {
                  command: "printf 'background-completion-e2e\\n'; sleep 60",
                  background: true
                }
              })
            )
            if (!run.runId) throw new Error('WSL background admission has no runId')
          })
          reply = 'WSL background task submitted for cancellation.'
        } else if (/Verify strict Notebook network port (\d+) (blocked|allowed)/u.test(prompt)) {
          const [, port, expected] =
            /Verify strict Notebook network port (\d+) (blocked|allowed)/u.exec(prompt)
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const listed = toolResult(
              'list_notebook_runtimes',
              await client.callTool({ name: 'list_notebook_runtimes', arguments: {} })
            )
            const python = listed.runtimes.find(
              (runtime) =>
                runtime.language === 'python' && runtime.source === 'external' && runtime.runnable
            )
            if (!python) throw new Error('No runnable external Python')
            toolResult(
              'notebook_bind_runtime',
              await client.callTool({
                name: 'notebook_bind_runtime',
                arguments: { language: 'python', runtimeId: python.runtimeId }
              })
            )
            const code = `import urllib.request, urllib.error\ntry:\n    print(urllib.request.urlopen("http://localhost:${port}/", timeout=10).read().decode())\nexcept urllib.error.HTTPError as error:\n    print(error.read().decode())`
            const result = toolResult(
              'notebook_execute',
              await client.callTool(
                { name: 'notebook_execute', arguments: { language: 'python', code } },
                undefined,
                { timeout: 120000, resetTimeoutOnProgress: true }
              ),
              { allowToolError: true }
            )
            const output = JSON.stringify(result)
            if (
              !output.includes(
                expected === 'allowed' ? 'strict-e2e-ok' : 'OPEN_SCIENCE_NETWORK_POLICY_BLOCKED'
              )
            )
              throw new Error(`Unexpected strict Notebook result: ${output}`)
          })
          reply = `Strict Notebook ${expected} verified.`
        } else if (/Verify network destination approval port (\d+)/u.test(prompt)) {
          const port = /Verify network destination approval port (\d+)/u.exec(prompt)[1]
          const command = `/usr/bin/curl --noproxy '' --max-time 10 --silent --show-error --fail -X POST http://127.0.0.1:${port}/`
          let retried = false
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const run = async (options) =>
              toolResult(
                'bash_execute',
                await client.callTool({ name: 'bash_execute', arguments: { command } }),
                options
              )
            // A blocked curl exits nonzero. Its structured stderr carries the trusted record.
            const first = await run({ allowToolError: true })
            if (first.exitCode === 0) return
            const recordId = /OPEN_SCIENCE_NETWORK_BLOCK_RECORD: ([^\s]+)/u.exec(
              first.stderr ?? ''
            )?.[1]
            if (!recordId) throw new Error(`No trusted block record: ${JSON.stringify(first)}`)
            const decision = toolResult(
              'request_network_access',
              await client.callTool({
                name: 'request_network_access',
                arguments: {
                  recordId,
                  reason: 'Send the requested test payload to the local fixture.'
                }
              })
            )
            if (
              decision.status !== 'allowed' &&
              decision.status !== 'allowedOnce' &&
              decision.status !== 'alreadyAllowed' &&
              decision.status !== 'projectAllowed' &&
              decision.status !== 'alwaysAllowed'
            ) {
              throw new Error(`Destination was not approved: ${JSON.stringify(decision)}`)
            }
            // The test server confirmed no payload was received before consent. The Agent now
            // explicitly retries this known fixture command; the application never replays it.
            const retry = await run()
            if (retry.exitCode !== 0)
              throw new Error(`Explicit retry failed: ${JSON.stringify(retry)}`)
            retried = true
          })
          reply = retried
            ? 'Network destination explicit retry verified.'
            : 'Network destination saved access verified.'
        } else if (prompt.includes('Verify real WSL Bash execution.')) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const execution = toolResult(
              'bash_execute',
              await client.callTool({
                name: 'bash_execute',
                arguments: { command: "printf 'wsl-bash-live\\n'; uname -s; id -u" }
              })
            )
            if (
              execution.exitCode !== 0 ||
              !/^wsl-bash-live\r?\nLinux\r?\n[1-9][0-9]*\s*$/u.test(execution.stdout ?? '')
            ) {
              throw new Error('The application did not execute Bash as a non-root Linux user.')
            }
          })
          reply = 'Real WSL Bash execution passed: Linux, non-root user, exit code 0.'
        } else if (prompt.includes(WSL_SETUP_UNAVAILABLE_PROMPT)) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const catalog = await client.listTools()
            if (catalog.tools.some((tool) => tool.name.startsWith('wsl_setup_'))) {
              throw new Error('Ordinary Session unexpectedly received WSL setup tools.')
            }
          })
          reply = 'WSL setup tools are unavailable in this ordinary conversation.'
        } else if (prompt.includes(WSL_SETUP_DIAGNOSTICS_PROMPT)) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const catalog = await client.listTools()
            if (!catalog.tools.some((tool) => tool.name === 'wsl_setup_diagnostics')) {
              throw new Error('Setup Session is missing its WSL diagnostics tool.')
            }
            const shell = catalog.tools.find((tool) => tool.name === 'bash_execute')
            if (!shell?.description?.includes('Windows PowerShell 5.1')) {
              throw new Error('Setup Session did not retain its Windows PowerShell binding.')
            }
            const execution = toolResult(
              'bash_execute',
              await client.callTool({
                name: 'bash_execute',
                arguments: {
                  command:
                    "Write-Output ('wsl-setup-powershell-' + $PSVersionTable.PSVersion.Major + '.' + $PSVersionTable.PSVersion.Minor)"
                }
              })
            )
            if (!execution.stdout?.includes('wsl-setup-powershell-5.1')) {
              throw new Error(
                'Setup Session did not execute its command in Windows PowerShell 5.1.'
              )
            }
            const diagnostics = toolResult(
              'wsl_setup_diagnostics',
              await client.callTool({ name: 'wsl_setup_diagnostics', arguments: {} })
            )
            if (
              diagnostics.schemaVersion !== 1 ||
              !diagnostics.capturedAt ||
              !diagnostics.windows ||
              !diagnostics.checks ||
              Object.hasOwn(diagnostics, 'setupSessionToken')
            ) {
              throw new Error('WSL diagnostics are incomplete or expose the setup token.')
            }
          })
          reply = 'WSL setup diagnostics completed through the application tools.'
        } else if (prompt.includes(MEMORY_RECALL_PROMPT)) {
          if (!prompt.includes('<memory_records>') || !prompt.includes(MEMORY_RECALL_ENTRY)) {
            throw new Error('Automatic memory recall did not reach the provider prompt.')
          }
          reply = 'Automatic memory recall reached the provider.'
        } else if (prompt.includes(BUFFERED_TEXT_TOOL_LAYOUT_SHIFT_PROMPT)) {
          const intentMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: intentMessageId,
              content: { type: 'text', text: 'Next step.' }
            }
          })
          // Leave the text fragment as the trailing item long enough for its presentation buffer
          // to drain while the Thinking row remains visible, matching a real model that pauses
          // before issuing its tool call.
          await delay(2_000)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'e2e-buffered-layout-tool',
              title: 'Buffered layout probe',
              kind: 'other',
              status: 'in_progress'
            }
          })
          await delay(2_000)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'e2e-buffered-layout-tool',
              title: 'Buffered layout probe',
              status: 'completed'
            }
          })
          reply = ''
        } else if (
          prompt.includes(TOOL_LAYOUT_SHIFT_PROMPT) ||
          prompt.includes(TOOL_STATUS_LAYOUT_SHIFT_PROMPT)
        ) {
          // Keep the completed tool group on screen before streaming the final Markdown so the
          // renderer test can observe whether the existing row moves while the next row mounts.
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'e2e-layout-tool-1',
              title: 'Prepare layout fixture',
              kind: 'other',
              status: 'in_progress'
            }
          })
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'e2e-layout-tool-1',
              title: 'Layout probe completed',
              status: 'completed'
            }
          })
          if (prompt.includes(TOOL_STATUS_LAYOUT_SHIFT_PROMPT)) {
            process.stderr.write('Layout fixture status.\n')
          }
          await delay(prompt.includes(TOOL_STATUS_LAYOUT_SHIFT_PROMPT) ? 2_000 : 750)

          const finalMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: finalMessageId,
              content: { type: 'text', text: 'Layout fixture complete.' }
            }
          })
          reply = ''
        } else if (prompt.includes('Run the tool collapse scroll probe.')) {
          const gatesPayload = prompt.match(/Probe gates: (\{[^\r\n]+\})/u)?.[1]
          if (!gatesPayload) throw new Error('Missing collapse probe gates.')
          const gates = JSON.parse(gatesPayload)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
              content: {
                type: 'text',
                text: Array.from(
                  { length: 60 },
                  (_, i) =>
                    `Collapse probe paragraph ${i}. Keep this reading context above the running tool.\n\n`
                ).join('')
              }
            }
          })
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'e2e-collapse-probe',
              title: 'Running collapse probe',
              kind: 'other',
              status: 'in_progress',
              rawInput: Object.fromEntries(
                Array.from({ length: 18 }, (_, i) => [
                  `parameter_${i}`,
                  `Deterministic tool input ${i}`
                ])
              )
            }
          })
          await waitForReleaseFile(gates.grow, 180_000)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
              content: {
                type: 'text',
                text: Array.from(
                  { length: 8 },
                  (_, i) => `After collapse growth ${i}. The tool is still running.\n\n`
                ).join('')
              }
            }
          })
          await waitForReleaseFile(gates.finish, 180_000)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'e2e-collapse-probe',
              status: 'completed'
            }
          })
          reply = 'Collapse probe complete.'
        } else if (prompt.includes(TOOL_ORDER_PROMPT)) {
          // Mirrors a real agent turn: intent text, a slow tool call, then follow-up text.
          const intentMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          const layoutGate = prompt.match(/^Layout completion gate: (.+)$/m)
          // The layout sampling variant needs the complete intent before the tool. The order
          // assertion instead samples a tool emitted during the stream, before the remaining
          // intent chunks arrive, so it does not depend on renderer scheduling speed.
          const intentChunksBeforeTool = layoutGate ? 30 : 1
          for (let chunk = 0; chunk < intentChunksBeforeTool; chunk += 1) {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: intentMessageId,
                content: {
                  type: 'text',
                  text: `Intent paragraph ${chunk}: I will now run the slow tool for you.\n\n`
                }
              }
            })
            await delay(30)
          }
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'e2e-order-tool',
              title: 'Slow ordered tool',
              kind: 'other',
              status: 'in_progress'
            }
          })
          await delay(2_000)
          if (layoutGate) {
            const gatePath = JSON.parse(layoutGate[1])
            const deadline = Date.now() + 30_000
            while (true) {
              try {
                await readFile(gatePath)
                break
              } catch (error) {
                if (error.code !== 'ENOENT') throw error
                if (Date.now() >= deadline) throw new Error('Layout sampling gate timed out.')
                await delay(25)
              }
            }
          }
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'e2e-order-tool',
              title: 'Slow ordered tool',
              status: 'completed'
            }
          })
          if (!layoutGate) {
            for (let chunk = intentChunksBeforeTool; chunk < 30; chunk += 1) {
              await context.client.notify(acp.methods.client.session.update, {
                sessionId: context.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: intentMessageId,
                  content: {
                    type: 'text',
                    text: `Intent paragraph ${chunk}: I will now run the slow tool for you.\n\n`
                  }
                }
              })
            }
          }
          const followUpMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: followUpMessageId,
              content: { type: 'text', text: 'The slow tool has finished running.' }
            }
          })
          // Paint the final fragment before the prompt-completion response reaches the renderer.
          await delay(150)
          reply = ''
        } else if (prompt.includes(MARKDOWN_PARSER_PROMPT)) {
          // Exercise parser cost with bounded rich text, independently of the resource soak.
          // Keep the turn open until the test observes a real nonempty Worker response.
          const parserMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          for (let chunk = 0; chunk < 8; chunk += 1) {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: parserMessageId,
                content: { type: 'text', text: '**sample** and `code` '.repeat(64) + '\n' }
              }
            })
            await delay(50)
          }
          await waitForReleaseFile(releaseGateFromPrompt(prompt, 'Release file: '))
          reply = 'Native Markdown parser journey complete.'
        } else if (prompt.includes(RUNTIME_RESOURCE_STRESS_PROMPT)) {
          const stressMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          const payload = 'x'.repeat(2_048)
          for (let chunk = 0; chunk < 90; chunk += 1) {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: stressMessageId,
                content: {
                  type: 'text',
                  text: `Resource stress chunk ${chunk}: ${payload}\n`
                }
              }
            })
            await delay(30)
          }
          reply = 'Runtime resource stress journey complete.'
        } else if (prompt.includes('Render the sanitized message images.')) {
          // The fixture is generated 1024 × 1024 geometry, with no user content or metadata.
          const stored = await withMcpClient(
            context.params.sessionId,
            'open-science-artifacts',
            async (client) =>
              toolResult(
                'write_artifact_file',
                await client.callTool({
                  name: 'write_artifact_file',
                  arguments: {
                    filename: 'sanitized-performance.png',
                    mimeType: 'image/png',
                    source: {
                      kind: 'inline',
                      content: (
                        await readFile(new URL('./sanitized-performance.png', import.meta.url))
                      ).toString('base64'),
                      encoding: 'base64'
                    }
                  }
                })
              )
          )
          reply = [1, 2, 3]
            .map(
              (index) =>
                `Synthetic figure ${index}. This image contains generated geometry only.\n\n![Sanitized message figure ${index}]({{artifact:${stored.artifact.artifact_id}}})`
            )
            .join('\n\n')
        } else if (prompt.includes(LONG_STREAM_PROMPT)) {
          // Mirror a real agent turn: text segment -> tool call -> second text segment ->
          // tool completion -> trailing segment, with separate message ids per segment.
          const streamSegment = async (segment, paragraphs) => {
            const streamMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
            for (let chunk = 0; chunk < paragraphs; chunk += 1) {
              await context.client.notify(acp.methods.client.session.update, {
                sessionId: context.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: streamMessageId,
                  content: {
                    type: 'text',
                    text: `Segment ${segment} paragraph ${chunk}. The quick brown fox jumps over the lazy dog.\n\n`
                  }
                }
              })
              await delay(50)
            }
          }

          await streamSegment(1, 12)
          // Let scroll-intent tests release the remaining stream after real reader input.
          if (prompt.includes('Release file: '))
            await waitForReleaseFile(releaseGateFromPrompt(prompt, 'Release file: '))
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'e2e-scroll-tool-mid',
              title: 'Mid-turn tool call',
              kind: 'other',
              status: 'in_progress'
            }
          })
          await delay(200)
          await streamSegment(2, 16)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'e2e-scroll-tool-mid',
              title: 'Mid-turn tool call',
              status: 'completed'
            }
          })
          await streamSegment(3, 8)
          reply = ''
        } else if (prompt.includes(QUEUE_GATE_PROMPT)) {
          // Regression journey for queue dispatch gating: a slow lead-in, then one large final
          // chunk so the renderer's paced reveal trails the store-complete state by seconds.
          // An ungated queue would dispatch the next message mid-reveal.
          const gateMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          for (let chunk = 0; chunk < 4; chunk += 1) {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: gateMessageId,
                content: { type: 'text', text: `Queue gate lead-in chunk ${chunk}.\n\n` }
              }
            })
            await delay(50)
          }
          // Hold only the fake stream until the test has queued the follow-up through the UI.
          const releaseFile = releaseGateFromPrompt(prompt, 'Release file: ')
          await waitForReleaseFile(releaseFile)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: gateMessageId,
              content: {
                type: 'text',
                text: 'Queue gate backlog paragraph: the reveal keeps pacing after the store completes. '.repeat(
                  200
                )
              }
            }
          })
          reply = ''
        } else if (prompt.includes(CITATION_PREVIEW_PROMPT)) {
          reply =
            'The fixture evidence supports this claim ([Torre et al. 2026](https://citation.example/paper "Fixture study")), with an independent replication ([Chen et al. 2026](https://citation.example/replication "Replication study")).'
        } else if (prompt.includes('Expand distinct tables.')) {
          reply =
            '| First header | Value |\n| --- | --- |\n| alpha | 1 |\n\n| Second header | Value |\n| --- | --- |\n| beta | 2 |'
        } else if (prompt.includes('Expand a table with source links.')) {
          reply =
            '| PMID | Journal |\n| --- | --- |\n| [42668673](https://citation.example/paper) | Bioact Mater |\n| [42537459](https://unadmitted.example/paper) | Biomaterials |'
        } else if (await submitReviewerPass(context.params.sessionId, prompt)) {
          reply = ''
        } else if (prompt.includes(CONTEXT_COMPACTION_PROMPT)) {
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'e2e-context-compaction',
              title: 'Context compacting',
              kind: 'other',
              status: 'in_progress',
              _meta: { contextCompaction: true }
            }
          })
          await delay(1_500)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'e2e-context-compaction',
              title: 'Context compacted',
              status: 'completed',
              _meta: { contextCompaction: true }
            }
          })
          reply = 'Compaction preview complete.'
        } else if (prompt.includes('MACOS_ACCEPTANCE_REQUEST:')) {
          reply = await macAcceptance(context.params.sessionId, prompt, withMcpClient, toolResult)
        } else if (prompt.includes('Verify Runtime approval ')) {
          reply = await verifyRuntimeApproval(context, prompt)
        } else if (prompt.includes('Verify risky code Home wait status.')) {
          try {
            const run = await withMcpClient(
              context.params.sessionId,
              'open-science-notebook',
              async (client) =>
                toolResult(
                  'bash_execute',
                  await client.callTool(
                    {
                      name: 'bash_execute',
                      arguments: {
                        // Inline code triggers production risk review, but approval only prints text.
                        command: `node -e "console.log('risky-code-home-completed')"`
                      }
                    },
                    undefined,
                    { timeout: 120_000 }
                  )
                )
            )
            if (run.exitCode !== 0 || !run.stdout?.includes('risky-code-home-completed')) {
              throw new Error(`Approved risky code did not complete: ${JSON.stringify(run)}`)
            }
            reply = 'Risky code approved and completed.'
          } catch (error) {
            if (!String(error).includes('Notebook execution declined')) throw error
            reply = 'Risky code denied before execution.'
          }
        } else if (prompt.includes(PROVIDER_BRIDGE_PROMPT)) {
          reply = verifyProviderBridge()
        } else if (
          prompt.includes('Background execution outcomes are now available for this Session.')
        ) {
          if (!prompt.includes('background-completion-e2e'))
            throw new Error('Missing background output')
          reply = 'Background completion received with execution output.'
        } else if (prompt.includes('Verify Python background completion delivery.')) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const listed = toolResult(
              'list_notebook_runtimes',
              await client.callTool({ name: 'list_notebook_runtimes', arguments: {} })
            )
            const python = listed.runtimes.find(
              (runtime) =>
                runtime.language === 'python' && runtime.source === 'external' && runtime.runnable
            )
            if (!python) throw new Error(`No runnable external Python: ${JSON.stringify(listed)}`)
            toolResult(
              'notebook_bind_runtime',
              await client.callTool({
                name: 'notebook_bind_runtime',
                arguments: { language: 'python', runtimeId: python.runtimeId }
              })
            )
            const run = toolResult(
              'notebook_execute',
              await client.callTool({
                name: 'notebook_execute',
                arguments: {
                  language: 'python',
                  code: "import time\ntime.sleep(3)\nprint('background-completion-e2e')",
                  background: true
                }
              })
            )
            if (!run.runId) throw new Error('Python background admission has no runId')
          })
          reply = 'Background execution submitted.'
        } else if (prompt.includes('Verify SSH background completion delivery.')) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const submitted = controlResultValue(
              toolResult(
                'repl_execute',
                await client.callTool({
                  name: 'repl_execute',
                  arguments: {
                    code: `
                    const hosts = await host.compute.listHosts();
                    if (hosts.length !== 1) throw new Error('Expected one enabled SSH test host');
                    return await host.compute.create(hosts[0].provider_id).submitJob(
                      'background-completion-e2e',
                      "sleep 3; printf 'background-completion-e2e\\n'",
                      { timeoutSeconds: 30 }
                    );
                  `
                  }
                })
              )
            )
            if (!submitted?.job_id) throw new Error('SSH background submission has no job ID')
          })
          reply = 'Background execution submitted.'
        } else if (prompt.includes('Verify background completion delivery.')) {
          const run = await withMcpClient(
            context.params.sessionId,
            'open-science-notebook',
            async (client) =>
              toolResult(
                'bash_execute',
                await client.callTool({
                  name: 'bash_execute',
                  arguments: {
                    command:
                      process.platform === 'win32'
                        ? "Start-Sleep -Seconds 3; Write-Output 'background-completion-e2e'"
                        : "sleep 3; printf 'background-completion-e2e\\n'",
                    background: true
                  }
                })
              )
          )
          if (!run.runId) throw new Error('Background admission has no runId')
          reply = 'Background execution submitted.'
        } else if (prompt.includes(researchPrompt)) {
          reply = await runResearchAnalysis(
            context.params.sessionId,
            prompt,
            withMcpClient,
            toolResult
          )
        } else if (prompt.includes('Prepare Notebook for Windows update.')) {
          reply = await withMcpClient(
            context.params.sessionId,
            'open-science-notebook',
            async (client) => {
              const call = async (name, args) =>
                toolResult(
                  name,
                  await client.callTool({ name, arguments: args }, undefined, { timeout: 240_000 })
                )
              const repl = controlResultValue(
                await call('repl_execute', {
                  code: 'globalThis.updateWitness = 42; return { pid: process.pid, value: globalThis.updateWitness };',
                  timeoutMs: 180_000
                })
              )
              const shell = await call('bash_execute', {
                command: "Write-Output ('UPDATE_SHELL_PID=' + $PID)",
                timeoutMs: 180_000
              })
              const shellPid = Number(shell.stdout?.match(/UPDATE_SHELL_PID=(\d+)/)?.[1])
              if (
                repl.value !== 42 ||
                !Number.isSafeInteger(repl.pid) ||
                shell.exitCode !== 0 ||
                !shellPid
              )
                throw new Error(
                  `Notebook update preparation failed: ${JSON.stringify({ repl, shell })}`
                )
              return `Notebook update ready: ${JSON.stringify({ replPid: repl.pid, shellPid })}`
            }
          )
        } else if (prompt.includes(kernelRecoveryRequest)) {
          if (prompt.includes('Release Notebook call: '))
            await waitForReleaseFile(
              releaseGateFromPrompt(prompt, 'Release Notebook call: '),
              90_000
            )
          reply = await withMcpClient(context.params.sessionId, 'open-science-notebook', (client) =>
            exerciseKernelRecovery(client, prompt, toolResult)
          )
        } else if (prompt.includes('Hold the Notebook Shell stop fixture.')) {
          const sessionId = context.params.sessionId
          const outcome = await Promise.race([
            waitForSessionCancellation(sessionId).then(() => 'cancelled'),
            withMcpClient(sessionId, 'open-science-notebook', async (client) => {
              await client.callTool(
                {
                  name: 'bash_execute',
                  arguments: {
                    command:
                      "Set-Content -LiteralPath (Join-Path $env:TEMP 'e2e-held-file.txt') -Value 'Notebook stop E2E'; Start-Sleep -Seconds 120"
                  }
                },
                undefined,
                { timeout: 130_000 }
              )
              return 'end_turn'
            })
          ])
          return { stopReason: outcome }
        } else if (prompt.includes('Check the Notebook Shell recovered.')) {
          reply = await withMcpClient(
            context.params.sessionId,
            'open-science-notebook',
            async (client) => {
              const result = await client.callTool(
                {
                  name: 'bash_execute',
                  arguments: { command: "Write-Output 'NOTEBOOK_SHELL_RECOVERED'" }
                },
                undefined,
                { timeout: 120_000 }
              )
              if (result.isError) throw new Error(JSON.stringify(result.content))
              return 'NOTEBOOK_SHELL_RECOVERED'
            }
          )
        } else if (prompt.includes('Verify Windows REPL lifecycle.')) {
          reply = await verifyWindowsReplLifecycle(context.params.sessionId)
        } else if (prompt.includes('Start busy Compute kernel.')) {
          reply = await withMcpClient(
            context.params.sessionId,
            'open-science-notebook',
            async (client) => {
              const response = await client.callTool(
                {
                  name: 'bash_execute',
                  arguments: { command: "printf 'busy monitor kernel\\n'; sleep 120" }
                },
                undefined,
                { timeout: 150_000 }
              )
              const text = response.content
                .filter((block) => block.type === 'text')
                .map((block) => block.text)
                .join('\n')
              if (
                !text.includes('Use smaller batches') ||
                !text.includes('User manually requested kernel termination.')
              )
                throw new Error(`Missing in-flight stop feedback: ${text}`)
              return 'Compute running stop feedback received.'
            }
          )
        } else if (prompt.includes('Warm the Notebook benchmark kernel.')) {
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const call = async (name, args = {}) =>
              toolResult(name, await client.callTool({ name, arguments: args }))
            const { runtimes } = await call('list_notebook_runtimes')
            const runtime = runtimes.find(
              (row) => row.language === 'python' && row.source === 'external' && row.runnable
            )
            if (!runtime) throw new Error('Benchmark Python is unavailable.')
            await call('notebook_bind_runtime', {
              language: 'python',
              runtimeId: runtime.runtimeId
            })
            const run = await call('notebook_execute', { language: 'python', code: 'print(42)' })
            if (run.status !== 'completed') throw new Error('Benchmark kernel did not start.')
          })
          reply = 'Notebook benchmark kernel ready.'
        } else if (prompt.includes('Start Compute monitor kernels.')) {
          reply = await verifyComputeMonitor(context.params.sessionId)
        } else if (prompt.includes('Read Compute stop feedback.')) {
          reply = await verifyComputeMonitor(context.params.sessionId, true)
        } else if (prompt.includes('Try the Notebook again with a smaller dataset.')) {
          const sessionId = context.params.sessionId
          const gate = notebookMemoryContinuationGates.get(sessionId)
          if (!gate) {
            await delay(8000)
            reply = 'The Notebook continuation reached the original session.'
          } else {
            await waitForReleaseFile(gate.proceed, 120_000)
            reply = await withMcpClient(sessionId, 'open-science-notebook', async (client) => {
              if (gate.outcome === 'reply') {
                toolResult(
                  'notebook_state',
                  await client.callTool({ name: 'notebook_state', arguments: {} })
                )
                return 'Notebook status checked. Which dataset should I use?'
              }
              const result = await client.callTool(
                {
                  name: 'repl_execute',
                  arguments: { code: 'return { marker: "memory-continuation-new-cell" }' }
                },
                undefined,
                { timeout: 120_000 }
              )
              if (gate.outcome === 'pressured') {
                if (
                  !result.isError ||
                  !JSON.stringify(result.content).includes('NOTEBOOK_MEMORY_PRESSURE')
                )
                  throw new Error(
                    `Expected a fresh Notebook memory refusal: ${JSON.stringify(result)}`
                  )
                return 'Memory pressure prevented the continuation cell from running.'
              }
              const value = controlResultValue(toolResult('repl_execute', result))
              if (value.marker !== 'memory-continuation-new-cell')
                throw new Error('The new Notebook continuation cell did not run.')
              return 'The new Notebook continuation cell ran.'
            })
            if (gate.outcome === 'execute') await waitForReleaseFile(gate.finish, 120_000)
          }
        } else if (prompt.includes('Verify Notebook history before a memory continuation.')) {
          const run = await executeControlCode(
            context.params.sessionId,
            'return { marker: "memory-continuation-history" }'
          )
          if (controlResultValue(run).marker !== 'memory-continuation-history')
            throw new Error('The historical Notebook cell did not run.')
          reply = 'The historical Notebook cell ran.'
        } else if (prompt.includes('Verify a Notebook memory refusal.')) {
          if (prompt.includes('Continuation fixture: '))
            notebookMemoryContinuationGates.set(
              context.params.sessionId,
              releaseGateFromPrompt(prompt, 'Continuation fixture: ')
            )
          await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) => {
            const refused = await client.callTool({
              name: 'repl_execute',
              arguments: { code: 'return { marker: "memory-refusal-must-not-run" }' }
            })
            if (
              !refused.isError ||
              !JSON.stringify(refused.content).includes('NOTEBOOK_MEMORY_PRESSURE')
            )
              throw new Error(`Expected a real Notebook memory refusal: ${JSON.stringify(refused)}`)
          })
          reply = 'The original Notebook request was refused.'
        } else if (prompt.includes(NOTEBOOK_LIFECYCLE_PROMPT)) {
          reply = await verifyNotebookLifecycle(context.params.sessionId)
        } else if (prompt.includes(PERFORMANCE_NOTEBOOK_LIFECYCLE_PROMPT)) {
          reply = await verifyNotebookLifecycle(context.params.sessionId, 1_500)
        } else if (prompt.includes(NOTEBOOK_MUTATION_CANCELLATION_PROMPT)) {
          reply = await verifyNotebookMutationCancellation(context.params.sessionId)
        } else if (prompt.includes(NOTEBOOK_LONG_MUTATION_PROMPT)) {
          reply = await verifyLongNotebookMutation(context.params.sessionId)
        } else if (prompt.includes(NOTEBOOK_REAL_ENVIRONMENT_PROMPT)) {
          reply = await verifyRealNotebookEnvironment(context.params.sessionId)
        } else if (prompt.includes(NOTEBOOK_PACKAGE_CANCELLATION_PROMPT)) {
          reply = await verifyNotebookPackageCancellation(context.params.sessionId)
        } else if (
          prompt.includes('Create a PNG without interruption.') ||
          prompt.includes('Create a PNG after interrupted recovery.') ||
          prompt.includes('Create a PNG after provider execution failure.')
        ) {
          if (
            !prompt.includes('Create a PNG without interruption.') &&
            !prompt.includes('Continue the interrupted turn from where it stopped.')
          ) {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
                content: { type: 'text', text: 'PNG recovery checkpoint reached.' }
              }
            })
            await delay(5_000)
            reply = 'PNG initial attempt finished.'
          } else {
            await withMcpClient(
              context.params.sessionId,
              'open-science-artifacts',
              async (client) =>
                toolResult(
                  'write_artifact_file',
                  await client.callTool({
                    name: 'write_artifact_file',
                    arguments: {
                      // Fixed 160 × 112 chart makes manual full-preview acceptance visible.
                      filename: 'resumed-figure.png',
                      mimeType: 'image/png',
                      source: {
                        kind: 'inline',
                        content:
                          'iVBORw0KGgoAAAANSUhEUgAAAKAAAABwCAIAAAAWk+xVAAABGUlEQVR42u3RsQmAMBRAwfTiRA7gBA7hGlYOYO2WikgKXcBCviAJB2+Cd+k4syouWQBYgAVYgAVYgAUYsAALsAALsAALMOBX9cN4Zx9gARZgARZgwIABA35sW5t4gAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAGXCtxNezzAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMOCPgdtljgcYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMOBKgPVXgAHHgFVKgAELsAALsAALsAADFmABFmABFmABBizAKrALzKf11GbKuOoAAAAASUVORK5CYII=',
                        encoding: 'base64'
                      }
                    }
                  })
                )
            )
            reply = prompt.includes('Create a PNG without interruption.')
              ? 'PNG artifact created.'
              : 'Resumed PNG artifact created.'
          }
        } else if (prompt.includes('Verify Markdown task reads.')) {
          const expected = prompt.includes('Expected: restored')
            ? '# Publication report\n\nManually corrected result.\n'
            : '# Publication report\n\nOriginal result.\n'
          const historicalId = prompt.match(/Historical version: ([a-zA-Z0-9_-]+)/)?.[1]
          if (!historicalId) throw new Error('Missing historical version')
          const result = await executeControlCode(
            context.params.sessionId,
            `{
            const files = await host.artifacts({ filename: 'publication-policy.md', exact: true });
            if (files.artifacts.length !== 1) throw new Error('Expected one logical file');
            const fs = require('node:fs/promises');
            const latest = await fs.readFile(await host.artifactPath(files.artifacts[0].latestVersionId), 'utf8');
            const historical = await fs.readFile(await host.artifactPath(${JSON.stringify(historicalId)}), 'utf8');
            if (latest !== ${JSON.stringify(expected)} || historical !== '# Publication report\\n\\nManually corrected result.\\n') throw new Error('Task read selected incorrect bytes');
            return { marker: 'markdown-task-read-verified' };
          }`
          )
          if (controlResultValue(result).marker !== 'markdown-task-read-verified')
            throw new Error(JSON.stringify(result))
          reply = 'Markdown task read verified.'
        } else if (prompt.includes(PDF_CHART_ARTIFACTS_PROMPT)) {
          reply = await createPdfChartArtifacts(context.params.sessionId)
        } else if (prompt.includes('Inspect the saved lab attachment list.')) {
          reply = await withMcpClient(
            context.params.sessionId,
            'open-science-artifacts',
            async (client) => {
              const name = 'list_session_attachments'
              const result = toolResult(name, await client.callTool({ name, arguments: {} }))
              if (
                result.total !== 1 ||
                result.files[0].name !== 'lab-report.txt' ||
                JSON.stringify(result).includes('Confirmed results only')
              )
                throw new Error('Unexpected fork inventory')
              return 'Fork has one saved attachment.'
            }
          )
        } else if (prompt.includes('Read the lab file I attached.')) {
          const versionId = prompt.match(
            /"kind":"upload","versionId":"([a-zA-Z0-9_-]+)","name":"lab-report.txt"/u
          )?.[1]
          if (!versionId) throw new Error('Missing selected upload version')
          const read = await executeControlCode(
            context.params.sessionId,
            `{
            const fs = require('node:fs/promises');
            const bytes = await fs.readFile(await host.artifactPath(${JSON.stringify(versionId)}), 'utf8');
            return { matches: bytes === 'Confirmed results only' };
          }`
          )
          if (!controlResultValue(read)?.matches) throw new Error('Wrong chat upload contents')
          reply = 'Received the report text from chat.'
        } else if (prompt.includes('Add the lab report to this Session package.')) {
          reply = await withMcpClient(
            context.params.sessionId,
            'open-science-artifacts',
            async (client) => {
              const call = async (name, args) =>
                toolResult(name, await client.callTool({ name, arguments: args }))
              const { artifact } = await call('write_artifact_file', {
                filename: 'lab-report.txt',
                source: { kind: 'inline', content: 'Confirmed results only' }
              })
              const updated = await call('add_session_attachment', {
                files: [{ source: { kind: 'artifact', versionId: artifact.version_id } }]
              })
              const inventory = await call('list_session_attachments', {})
              if (
                JSON.stringify(inventory).includes('Confirmed results only') ||
                inventory.files.some((file) => 'path' in file || 'sha256' in file)
              )
                throw new Error('Private attachment information leaked')
              return `Attachment result ${updated.status}. File count ${inventory.total}.`
            }
          )
        } else if (prompt.includes('Create long filename artifacts.')) {
          reply = await createLongFilenameArtifacts(context.params.sessionId)
        } else if (prompt.includes(ARTIFACT_PROVENANCE_PROMPT)) {
          if (prompt.includes('Observe the Task before publication.')) {
            await new Promise((resolve) => setTimeout(resolve, 8_000))
          }
          reply = await createProvenanceArtifact(
            context.params.sessionId,
            prompt.includes('Markdown publication policy'),
            prompt.includes('Without execution evidence')
          )
        } else if (prompt.includes(PREVIEW_CONTEXT_MENU_ARTIFACTS_PROMPT)) {
          reply = await createPreviewContextMenuArtifacts(context.params.sessionId)
        } else if (prompt.includes(SPREADSHEET_SEARCH_ARTIFACT_PROMPT)) {
          reply = await createSpreadsheetSearchArtifacts(context.params.sessionId)
        } else if (prompt.includes(DELEGATION_SETTLEMENT_PROMPT)) {
          reply = 'Delegated settlement received.'
        } else if (prompt.includes(DELEGATION_TERMINAL_PROMPT)) {
          const delegated = await runProductionDelegation(
            context.params.sessionId,
            DELEGATED_TERMINAL_TASK,
            DELEGATED_TERMINAL_NAME,
            true
          )
          if (delegated.status !== 'completed') {
            throw new Error(`Production delegation failed: ${JSON.stringify(delegated)}`)
          }
          reply = 'Production delegation reached a terminal result.'
        } else if (prompt.includes(DELEGATION_ARTIFACT_VERSION_INPUT_PROMPT)) {
          reply = await runArtifactVersionInputDelegation(context.params.sessionId)
        } else if (prompt.includes(DELEGATION_BOUNDED_COLLECT_PROMPT)) {
          const releaseFile = releaseGateFromPrompt(prompt, 'Release file: ')
          const slowTask = `${DELEGATED_BOUNDED_SLOW_TASK}\nRelease file: ${JSON.stringify(releaseFile)}`
          const dispatched = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `globalThis.s2Pending = await host.delegate([{ task: ${JSON.stringify(DELEGATED_TERMINAL_TASK)}, name: "Bounded terminal child" }, { task: ${JSON.stringify(slowTask)}, name: "Complete the bounded fixture after a delay." }], { timeoutSeconds: 1 }); return globalThis.s2Pending`
            )
          )
          if (
            dispatched.kind !== 'observations' ||
            dispatched.children.length !== 2 ||
            !['running', 'completed'].includes(dispatched.children[0].status) ||
            dispatched.children[1].status !== 'running' ||
            Object.hasOwn(dispatched.children[1], 'artifactsCreated')
          ) {
            throw new Error(`Timed delegate observation failed: ${JSON.stringify(dispatched)}`)
          }
          // Startup time is not part of the bounded-observation contract. Wait for the fast
          // child explicitly while the slow child's release file keeps its state deterministic.
          const mixed = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `const handles = globalThis.s2Pending.children.map(({ frameId, attemptId }) => ({ frameId, attemptId })); await host.collect([handles[0]], { timeoutSeconds: 30 }); return await host.collect(handles, { timeoutSeconds: 0 })`
            )
          )
          if (
            mixed.length !== 2 ||
            mixed[0].status !== 'completed' ||
            mixed[1].status !== 'running' ||
            Object.hasOwn(mixed[1], 'artifactsCreated')
          ) {
            throw new Error(`Mixed bounded observation failed: ${JSON.stringify(mixed)}`)
          }
          reply = 'Production bounded delegate returned while a Subagent kept running.'
        } else if (prompt.includes(DELEGATION_BOUNDED_RECOLLECT_PROMPT)) {
          const terminal = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `const slow = (await host.children()).find((child) => child.name === "Complete the bounded fixture after a delay."); return await host.collect([{ frameId: slow.frameId, attemptId: slow.attemptId }], { timeoutSeconds: 30 })`
            )
          )
          if (terminal.length !== 1 || terminal[0].status !== 'completed') {
            throw new Error(`Bounded terminal recollect failed: ${JSON.stringify(terminal)}`)
          }
          reply = 'Production bounded collect journey completed.'
        } else if (prompt.includes(DELEGATION_SCROLL_INTENT_PROMPT)) {
          const releaseFiles = releaseGateFromPrompt(prompt, 'Release files: ')
          await runProductionDelegationRequest(
            context.params.sessionId,
            {
              task: `${DELEGATED_SCROLL_INTENT_TASK}\nRelease files: ${JSON.stringify(releaseFiles)}`,
              name: 'Scroll intent child'
            },
            false
          )
          reply = 'Production Subagent scroll intent journey started.'
        } else if (prompt.includes(DELEGATION_PERMISSION_PROMPT)) {
          await runProductionDelegation(
            context.params.sessionId,
            DELEGATED_PERMISSION_TASK,
            DELEGATED_PERMISSION_TASK,
            true
          )
          reply = 'Production delegated permission journey completed.'
        } else if (prompt.includes(DELEGATION_USER_QUESTION_PROMPT)) {
          await runProductionDelegation(
            context.params.sessionId,
            DELEGATED_USER_QUESTION_TASK,
            DELEGATED_USER_QUESTION_NAME,
            false
          )
          await runProductionDelegation(
            context.params.sessionId,
            DELEGATED_USER_QUESTION_TASK_TWO,
            DELEGATED_USER_QUESTION_NAME_TWO,
            false
          )
          reply = 'Production delegated user question is pending.'
        } else if (prompt.includes(DELEGATION_BRANCH_A_PROMPT)) {
          await runProductionTimedDelegationRequest(context.params.sessionId, {
            task: DELEGATED_BRANCH_A_TASK,
            name: DELEGATED_BRANCH_A_NAME
          })
          reply = 'Inactive branch child A is running.'
        } else if (prompt.includes(DELEGATION_BRANCH_B_PROMPT)) {
          await runProductionTimedDelegationRequest(context.params.sessionId, [
            { task: DELEGATED_BRANCH_B_TASK, name: DELEGATED_BRANCH_B_NAME },
            { task: DELEGATED_BRANCH_B_TASK_TWO, name: DELEGATED_BRANCH_B_NAME_TWO }
          ])
          reply = 'Active branch children B1 and B2 are running.'
        } else if (prompt.includes(DELEGATION_UNAVAILABLE_PROMPT)) {
          const delegated = await executeControlCode(
            context.params.sessionId,
            `return await host.delegate({ task: ${JSON.stringify(DELEGATED_TERMINAL_TASK)}, name: ${JSON.stringify(DELEGATED_TERMINAL_NAME)}, profile: "missing-e2e-specialist" }, { wait: true })`,
            { allowToolError: true }
          )
          if (
            delegated.status !== 'failed' ||
            !delegated.traceback?.includes('Requested Specialist is unknown')
          ) {
            throw new Error(`Unexpected Specialist rejection result: ${JSON.stringify(delegated)}`)
          }
          reply = 'Subagents are unavailable for this session configuration.'
        } else if (prompt.includes(DELEGATION_INHERITED_SPECIALIST_PROMPT)) {
          const delegated = controlResultValue(
            await runProductionDelegation(
              context.params.sessionId,
              DELEGATED_TERMINAL_TASK,
              DELEGATED_INHERITED_SPECIALIST_NAME,
              true
            )
          )
          if (
            delegated.kind !== 'results' ||
            delegated.children?.[0]?.status !== 'completed' ||
            delegated.children?.[0]?.agentName !== 'Release Specialist'
          ) {
            throw new Error(`Inherited Specialist delegation failed: ${JSON.stringify(delegated)}`)
          }
          reply = 'Production inherited Specialist delegation completed.'
        } else if (prompt.includes(RELIABLE_MESSAGING_PROMPT)) {
          const dispatched = controlResultValue(
            await runProductionDelegationRequest(
              context.params.sessionId,
              { task: DELEGATED_RELIABLE_MESSAGING_TASK, name: DELEGATED_RELIABLE_MESSAGING_TASK },
              false
            )
          )
          const child = dispatched.children?.[0]
          if (!child?.frameId || !child?.attemptId) {
            throw new Error(`Reliable child admission failed: ${JSON.stringify(dispatched)}`)
          }
          const downward = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `const sent = await host.sendFrameMessage(${JSON.stringify(child.frameId)}, ${JSON.stringify(RELIABLE_CHILD_DIRECTIVE)}, { kind: "info", requestId: "e2e-main-to-child" }); return await host.messageReceipt(sent.messageId, { timeoutSeconds: 30 })`
            )
          )
          if (downward.status !== 'accepted' || downward.direction !== 'to_child') {
            throw new Error(`Reliable downward delivery failed: ${JSON.stringify(downward)}`)
          }
          reply = 'Production reliable downward message was accepted.'
        } else if (prompt.includes(RELIABLE_FAILURE_PROMPT)) {
          await runProductionDelegationRequest(
            context.params.sessionId,
            { task: DELEGATED_RELIABLE_FAILURE_TASK, name: DELEGATED_RELIABLE_FAILURE_NAME },
            false
          )
          await delay(500)
          reply = 'Reliable post-fence source turn completed.'
        } else if (prompt.includes(RELIABLE_FAILURE_OBSERVE_PROMPT)) {
          const messageId = prompt.match(/Message ID (message-[a-f0-9]+)/u)?.[1]
          if (!messageId) throw new Error('Reliable post-fence Message identity is unavailable.')
          const receipt = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `return await host.messageReceipt(${JSON.stringify(messageId)}, { timeoutSeconds: 0 })`
            )
          )
          if (receipt.status !== 'uncertain') {
            throw new Error(`Post-fence recovery was not uncertain: ${JSON.stringify(receipt)}`)
          }
          reply = 'Reliable post-fence uncertainty recovered.'
        } else if (prompt.includes(RELIABLE_FAIRNESS_PROMPT)) {
          await runProductionDelegationRequest(
            context.params.sessionId,
            [
              {
                task: DELEGATED_RELIABLE_FAIRNESS_TASK_A,
                name: DELEGATED_RELIABLE_FAIRNESS_TASK_A
              },
              { task: DELEGATED_RELIABLE_FAIRNESS_TASK_B, name: DELEGATED_RELIABLE_FAIRNESS_TASK_B }
            ],
            false
          )
          await delay(700)
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
              content: { type: 'text', text: 'Two upward lanes are starting.' }
            }
          })
          await waitForReleaseFile(releaseGateFromPrompt(prompt, 'Release file: '))
          reply = 'Reliable fairness source turn completed.'
        } else if (prompt.includes(SUBAGENT_MODEL_BATCH_PROMPT)) {
          const delegated = controlResultValue(
            await runProductionDelegationRequest(
              context.params.sessionId,
              [
                {
                  task: `${DELEGATED_TERMINAL_TASK} batch A`,
                  name: 'Certified terminal batch A'
                },
                {
                  task: `${DELEGATED_TERMINAL_TASK} batch B`,
                  name: 'Certified terminal batch B'
                }
              ],
              true
            )
          )
          if (
            delegated.kind !== 'results' ||
            delegated.children?.length !== 2 ||
            delegated.children.some((child) => child.status !== 'completed')
          ) {
            throw new Error(`Subagent model batch failed: ${JSON.stringify(delegated)}`)
          }
          reply = 'Subagent model batch completed.'
        } else if (prompt.includes(SUBAGENT_MODEL_CONTINUATION_START_PROMPT)) {
          const delegated = controlResultValue(
            await runProductionDelegation(
              context.params.sessionId,
              DELEGATED_TERMINAL_TASK,
              DELEGATED_MODEL_CONTINUATION_NAME,
              true
            )
          )
          const child = delegated.children?.[0]
          if (delegated.kind !== 'results' || child?.status !== 'completed') {
            throw new Error(`Subagent model initial Attempt failed: ${JSON.stringify(delegated)}`)
          }
          reply = 'Subagent model initial Attempt completed.'
        } else if (prompt.includes(SUBAGENT_MODEL_CONTINUATION_FINISH_PROMPT)) {
          const continued = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `const children = await host.children(); const child = children.find(child => child.name === ${JSON.stringify(DELEGATED_MODEL_CONTINUATION_NAME)}); if (!child) throw new Error("missing original model continuation child"); const receipt = await host.sendFrameMessage(child.frameId, "Continue after Settings changed"); return await host.collect([{ frameId: receipt.targetFrameId, attemptId: receipt.continuationAttemptId }], { timeoutSeconds: 30 })`
            )
          )
          if (continued.length !== 1 || continued[0].status !== 'completed') {
            throw new Error(`Subagent model continuation failed: ${JSON.stringify(continued)}`)
          }
          reply = 'Subagent model continuation completed.'
        } else if (prompt.includes(SUBAGENT_MODEL_UNAVAILABLE_PROMPT)) {
          const delegated = await executeControlCode(
            context.params.sessionId,
            'return await host.delegate([{ task: "Unavailable batch A", name: "Unavailable batch A" }, { task: "Unavailable batch B", name: "Unavailable batch B" }], { wait: false })',
            { allowToolError: true }
          )
          if (
            delegated.status !== 'failed' ||
            !delegated.traceback?.includes('configured Subagent model is unavailable')
          ) {
            throw new Error(
              `Unexpected Subagent model rejection result: ${JSON.stringify(delegated)}`
            )
          }
          reply = 'Unavailable Subagent model rejected the whole batch.'
        } else if (prompt.includes(SUBAGENT_MODEL_INHERITED_PROMPT)) {
          const delegated = await runProductionDelegation(
            context.params.sessionId,
            'Complete the inherited Subagent model fixture.',
            'Inherited Subagent model fixture',
            true
          )
          if (delegated.status !== 'completed') {
            throw new Error(`Inherited Subagent model failed: ${JSON.stringify(delegated)}`)
          }
          reply = 'Inherited Subagent model completed.'
        } else if (prompt.includes(SUBAGENT_MODEL_HOLDER_PROMPT)) {
          reply = 'Global Active model holder completed.'
        } else if (prompt.includes(DELEGATION_STRUCTURED_OUTPUT_PROMPT)) {
          const delegated = controlResultValue(
            await runProductionDelegationRequest(
              context.params.sessionId,
              {
                task: DELEGATED_STRUCTURED_OUTPUT_TASK,
                name: DELEGATED_STRUCTURED_OUTPUT_TASK,
                outputSchema: {
                  type: 'object',
                  required: ['count'],
                  properties: { count: { type: 'number' } },
                  additionalProperties: false
                }
              },
              true
            )
          )
          const child = delegated.children?.[0]
          if (
            delegated.kind !== 'results' ||
            child?.status !== 'completed' ||
            child.response !== 'Structured child completed.' ||
            child.structuredOutput?.count !== 3 ||
            child.structuredOutputUnsatisfied !== false ||
            child.artifactsCreated?.length !== 1
          ) {
            throw new Error(`Structured delegation failed: ${JSON.stringify(delegated)}`)
          }
          reply = 'Production structured output journey completed.'
        } else if (prompt.includes(DELEGATED_STRUCTURED_OUTPUT_TASK)) {
          const submission = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `let invalid = false; try { await host.submitOutput({ count: "three" }) } catch { invalid = true }; const receipt = await host.submitOutput({ count: 3 }); return { invalid, receipt }`
            )
          )
          if (!submission.invalid || submission.receipt?.accepted !== true) {
            throw new Error(`Structured submit contract failed: ${JSON.stringify(submission)}`)
          }
          await createProvenanceArtifact(context.params.sessionId)
          reply = 'Structured child completed.'
        } else if (prompt.includes(DELEGATED_RELIABLE_MESSAGING_TASK)) {
          await delay(250)
          const upward = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `const sent = await host.sendFrameMessage("parent", "Child reliable question reached Main", { kind: "question", requestId: "e2e-child-to-main" }); return await host.messageReceipt(sent.messageId, { timeoutSeconds: 0 })`
            )
          )
          if (upward.status !== 'queued' || upward.direction !== 'to_parent') {
            throw new Error(`Reliable upward admission failed: ${JSON.stringify(upward)}`)
          }
          reply = 'Child sent a reliable question.'
        } else if (prompt.includes(DELEGATED_RELIABLE_FAILURE_TASK)) {
          await executeControlCode(
            context.params.sessionId,
            `return await host.sendFrameMessage("parent", "Trigger reliable post-fence persistence failure", { kind: "info", requestId: "e2e-child-post-fence" })`
          )
          reply = 'Child queued a post-fence reliable message.'
        } else if (
          prompt.includes(DELEGATED_RELIABLE_FAIRNESS_TASK_A) ||
          prompt.includes(DELEGATED_RELIABLE_FAIRNESS_TASK_B)
        ) {
          const suffix = prompt.includes(DELEGATED_RELIABLE_FAIRNESS_TASK_B) ? 'B' : 'A'
          await executeControlCode(
            context.params.sessionId,
            `return await host.sendFrameMessage("parent", "Reliable fairness child ${suffix}", { requestId: "e2e-fairness-${suffix.toLowerCase()}" })`
          )
          reply = `Child ${suffix} queued its reliable fairness message.`
        } else if (prompt.includes(RELIABLE_CHILD_DIRECTIVE)) {
          reply = 'Child received the reliable Main directive.'
        } else if (prompt.includes('Child reliable question reached Main')) {
          const { frameId: childFrameId } = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              'const child = (await host.children()).find((child) => child.name === "Send a reliable question to Main."); return { frameId: child?.frameId }'
            )
          )
          if (!childFrameId) throw new Error('Reliable messaging child Frame was not found.')
          const answered = controlResultValue(
            await executeControlCode(
              context.params.sessionId,
              `const sent = await host.sendFrameMessage(${JSON.stringify(childFrameId)}, "Main answered the reliable child question", { kind: "info", requestId: "e2e-main-reply-to-child" }); return await host.messageReceipt(sent.messageId, { timeoutSeconds: 30 })`
            )
          )
          if (answered.status !== 'accepted' || answered.direction !== 'to_child') {
            throw new Error(`Reliable root continuation reply failed: ${JSON.stringify(answered)}`)
          }
          reply = 'Main replied to the reliable child question from the root continuation.'
        } else if (prompt.includes('Main answered the reliable child question')) {
          reply = 'Child received the reliable root continuation reply.'
        } else if (prompt.includes('Parked reliable child question')) {
          reply = 'Main rendered the parked child question after branch restoration.'
        } else if (prompt.includes('Trigger reliable post-fence persistence failure')) {
          // Playwright owns restoration because persistence failure can terminate this provider.
          await suspendSessionWrites()
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
              content: { type: 'text', text: 'Provider acceptance crossed the durable fence.' }
            }
          })
          // Keep the provider call in flight until the test crashes Main. Completing it would
          // provide fresh acceptance evidence and legitimately settle the receipt after recovery.
          await waitForSessionCancellation(context.params.sessionId)
          return { stopReason: 'cancelled' }
        } else if (prompt.includes('Reliable fairness child A')) {
          reply = 'Main rendered reliable fairness child A.'
        } else if (prompt.includes('Reliable fairness child B')) {
          reply = 'Main rendered reliable fairness child B.'
        } else if (prompt.includes(RELIABLE_FAIRNESS_USER_PROMPT)) {
          reply = 'Concurrent real user prompt completed.'
        } else if (prompt.includes(DELEGATED_BOUNDED_SLOW_TASK)) {
          await waitForReleaseFile(releaseGateFromPrompt(prompt, 'Release file: '), 120_000)
          reply = 'Delayed bounded child completed.'
        } else if (prompt.includes(DELEGATED_SCROLL_INTENT_TASK)) {
          const releaseFiles = releaseGateFromPrompt(prompt, 'Release files: ')
          const messageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
          const emit = async (text) =>
            context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId,
                content: { type: 'text', text }
              }
            })
          await waitForReleaseFile(releaseFiles[0], 120_000)
          if (releaseFiles[4]) {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: `${messageId}-plan`,
                content: { type: 'text', text: 'Historical plan before preview.' }
              }
            })
            for (const status of ['in_progress', 'completed']) {
              await context.client.notify(acp.methods.client.session.update, {
                sessionId: context.params.sessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: `${messageId}-read`,
                  title: 'Read historical evidence',
                  kind: 'read',
                  status
                }
              })
            }
          }
          await emit('Initial delegated evidence.\n\n'.repeat(60))
          await waitForReleaseFile(releaseFiles[1], 120_000)
          await emit('Reading-position update arrived.\n\n'.repeat(20))
          await waitForReleaseFile(releaseFiles[2], 120_000)
          await emit('Follow-end update arrived.\n\n'.repeat(20))
          if (releaseFiles[3]) await waitForReleaseFile(releaseFiles[3], 120_000)
          reply = ''
        } else if (prompt.includes(DELEGATED_PERMISSION_TASK)) {
          const permission = await context.client.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId: context.params.sessionId,
              toolCall: {
                toolCallId: makeToolCallId('delegated-permission-tool'),
                title: 'Read delegated evidence'
              },
              options: [
                { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
                { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
              ]
            }
          )
          reply =
            permission.outcome.outcome === 'selected' &&
            permission.outcome.optionId === 'allow-once'
              ? 'Delegated permission allowed.'
              : 'Delegated permission denied.'
        } else if (prompt.includes(DELEGATED_USER_QUESTION_TASK_TWO)) {
          const asked = await withMcpClient(
            context.params.sessionId,
            'open-science-notebook',
            async (client) =>
              toolResult(
                'ask_user_question',
                await client.callTool({
                  name: 'ask_user_question',
                  arguments: {
                    questions: [
                      {
                        header: 'Citations',
                        question: 'Which citation style should the reviewer use?',
                        options: [
                          { label: 'Inline', description: 'Place citations in the prose.' },
                          { label: 'Footnotes', description: 'Place citations in footnotes.' }
                        ]
                      }
                    ]
                  }
                })
              )
          )
          if (asked.action !== 'pending') {
            throw new Error(`Delegated question was not parked: ${JSON.stringify(asked)}`)
          }
          reply = 'Delegated citation question requested.'
        } else if (prompt.includes(DELEGATED_USER_QUESTION_TASK)) {
          const asked = await withMcpClient(
            context.params.sessionId,
            'open-science-notebook',
            async (client) =>
              toolResult(
                'ask_user_question',
                await client.callTool({
                  name: 'ask_user_question',
                  arguments: {
                    questions: [
                      {
                        header: 'Scope',
                        question: 'Which evidence scope should the researcher use?',
                        options: [
                          { label: 'Focused', description: 'Use the primary cohort only.' },
                          { label: 'Broad', description: 'Include exploratory cohorts.' }
                        ]
                      },
                      {
                        header: 'Format',
                        question: 'Which result format should the researcher return?',
                        options: [
                          { label: 'Table', description: 'Return a compact table.' },
                          { label: 'Narrative', description: 'Return concise prose.' }
                        ]
                      }
                    ]
                  }
                })
              )
          )
          if (asked.action !== 'pending') {
            throw new Error(`Delegated question was not parked: ${JSON.stringify(asked)}`)
          }
          reply = 'Delegated question requested.'
        } else if (prompt.includes('The user answered your delegated questions:')) {
          if (prompt.includes('Answer: Footnotes')) {
            reply = 'Delegated citation continuation completed.'
          } else if (!prompt.includes('Answer: Focused') || !prompt.includes('Answer: Narrative')) {
            throw new Error(`Delegated answers did not reach the continuation: ${prompt}`)
          } else {
            reply = 'Delegated answer continuation completed.'
          }
        } else if (
          prompt.includes(MEMORY_DENIAL_PROMPT) &&
          prompt.includes('Do not retry the denied operations or use another tool or route')
        ) {
          reply = '保存记忆的授权被拒绝，这次没有保存。'
        } else if (
          prompt.includes(MEMORY_DENIAL_PROMPT) ||
          prompt.includes(PARTIAL_MEMORY_PROMPT)
        ) {
          const partialReply = prompt.includes('测试情形：只回复已读部分。')
          if (partialReply) {
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: `e2e-message-${fixtureInstanceId}${nextMessageId++}`,
                content: { type: 'text', text: '我会先读取记忆分类。' }
              }
            })
          }
          if (prompt.includes(PARTIAL_MEMORY_PROMPT)) {
            const categories = await withMcpClient(
              context.params.sessionId,
              'open-science-notebook',
              async (client) =>
                toolResult(
                  'list_memory_categories',
                  await client.callTool({ name: 'list_memory_categories', arguments: {} })
                )
            )
            await context.client.notify(acp.methods.client.session.update, {
              sessionId: context.params.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: makeToolCallId('memory-categories'),
                title: 'mcp__open_science_notebook__list_memory_categories',
                kind: 'other',
                status: 'completed',
                rawOutput: categories
              }
            })
          }
          const input = {
            content: '周报按本周进展、当前阻塞、下周计划三个小节组织。',
            analysis: {
              scope: 'project',
              durability: 'cross-session',
              evidence: 'user-stated',
              subject: '周报格式',
              reason: '用户要求后续会话沿用该格式。'
            }
          }
          const permission = await context.client.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId: context.params.sessionId,
              toolCall: {
                toolCallId: makeToolCallId('save-memory'),
                title: 'mcp__open_science_notebook__remember_memory',
                kind: 'other',
                status: 'pending',
                rawInput: input
              },
              options: [
                { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
                { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
              ]
            }
          )
          if (
            permission.outcome.outcome === 'selected' &&
            permission.outcome.optionId === 'allow-once'
          ) {
            await withMcpClient(context.params.sessionId, 'open-science-notebook', async (client) =>
              toolResult(
                'remember_memory',
                await client.callTool({ name: 'remember_memory', arguments: input })
              )
            )
            reply = '已保存周报格式。'
          } else if (partialReply) {
            reply = '已读取记忆分类。'
          } else {
            return { stopReason: 'cancelled' }
          }
        } else if (prompt.includes(PERMISSION_PROMPT)) {
          const permission = await context.client.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId: context.params.sessionId,
              toolCall: {
                toolCallId: makeToolCallId('permission-tool'),
                title: 'Write fixture output'
              },
              options: [
                { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
                { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
              ]
            }
          )
          reply =
            permission.outcome.outcome === 'selected' &&
            permission.outcome.optionId === 'allow-once'
              ? 'Fixture permission allowed.'
              : 'Fixture permission denied.'
        } else if (prompt.includes(SKILL_PERMISSION_PROMPT)) {
          // The broker classifies mcp__skills__load_skill via the legacy Claude prefix into
          // mcpIdentity 'skills/load_skill' without any server configuration.
          const permission = await context.client.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId: context.params.sessionId,
              toolCall: {
                toolCallId: makeToolCallId('skill-permission-tool'),
                title: 'mcp__skills__load_skill',
                rawInput: { skill: 'fixture-skill' }
              },
              options: [
                { kind: 'allow_once', name: 'Allow once', optionId: 'allow-once' },
                { kind: 'reject_once', name: 'Deny', optionId: 'deny-once' }
              ]
            }
          )
          reply =
            permission.outcome.outcome === 'selected' &&
            permission.outcome.optionId === 'allow-once'
              ? 'Fixture skill permission allowed.'
              : 'Fixture skill permission denied.'
        }
      } catch (error) {
        reply = `E2E fixture failure: ${error instanceof Error ? error.message : String(error)}`
      }

      const replyMessageId = `e2e-message-${fixtureInstanceId}${nextMessageId++}`
      if (prompt.includes('Replay inline thinking.')) {
        for (const text of ['<thi', 'nk>Synthetic reasoning only.', '</thi', 'nk>']) {
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: replyMessageId,
              content: { type: 'text', text }
            }
          })
          await delay(40)
        }
      }
      await context.client.notify(acp.methods.client.session.update, {
        sessionId: context.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: replyMessageId,
          content: { type: 'text', text: reply }
        }
      })

      return { stopReason: 'end_turn' }
    })
    .onNotification(acp.methods.agent.session.cancel, (context) => {
      const resolve = sessionCancellationResolvers.get(context.params.sessionId)
      sessionCancellationResolvers.delete(context.params.sessionId)
      resolve?.()
    })
    .onRequest(acp.methods.agent.session.close, async (context) => {
      const closed = sessionRoutes.get(context.params.sessionId)?.createGateClosedFile
      if (closed) await writeFile(closed, context.params.sessionId, 'utf8')
      return {}
    })

  if (isCodeBuddyAcp) {
    app.onRequest(
      '_codebuddy.ai/getUserInfo',
      (params) => params,
      () => ({})
    )
  }

  // OpenCode 1.x exposes native message metadata alongside ACP. Register each emitted
  // reply before delivery so the application's compaction guard can classify it.
  const nativeMessages = new Map()
  const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
  const writer = stream.writable.getWriter()
  const classificationFaultAttempts = new Map()
  const portIndex = process.argv.indexOf('--port')
  const server =
    portIndex === -1
      ? undefined
      : createServer(async (request, response) => {
          const authorization = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64')}`
          if (request.headers.authorization !== authorization) {
            response.writeHead(401).end()
            return
          }
          const url = new URL(request.url, 'http://127.0.0.1')
          if (url.pathname === '/mcp') {
            // The ACP fixture registers servers in session/new and session/resume. Reflect
            // those routes in the native discovery API as OpenCode 1.x does.
            const directory = url.searchParams.get('directory')
            const statuses = Object.fromEntries(
              [...sessionRoutes.values()]
                .filter((route) => route.cwd === directory)
                .flatMap((route) =>
                  route.mcpServers.map(({ name }) => [name, { status: 'connected' }])
                )
            )
            if (request.method === 'POST') {
              try {
                const chunks = []
                for await (const chunk of request) chunks.push(chunk)
                const { name } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                if (typeof name !== 'string' || !Object.hasOwn(statuses, name)) {
                  response.writeHead(400).end()
                  return
                }
              } catch {
                response.writeHead(400).end()
                return
              }
            } else if (request.method !== 'GET') {
              response.writeHead(405).end()
              return
            }
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify(statuses))
            return
          }
          const match = /^\/session\/([^/]+)\/message\/([^/]+)$/.exec(url.pathname)
          const sessionId = match && decodeURIComponent(match[1])
          const messageId = match && decodeURIComponent(match[2])
          const info = nativeMessages.get(JSON.stringify([sessionId, messageId]))
          if (
            request.method !== 'GET' ||
            !info ||
            sessionRoutes.get(sessionId)?.cwd !== url.searchParams.get('directory')
          ) {
            response.writeHead(404).end()
            return
          }
          // Fault only the external Agent's auxiliary HTTP boundary. ACP output, application
          // adapters, persistence and renderer remain real; never close the ACP process here.
          const faultRoot = process.env.OPEN_SCIENCE_E2E_CLASSIFICATION_FAULT_ROOT
          if (faultRoot) {
            const { mode } = JSON.parse(await readFile(join(faultRoot, 'fault.json'), 'utf8'))
            const faultKey = `${faultRoot}:${mode}`
            const attempt = (classificationFaultAttempts.get(faultKey) ?? 0) + 1
            classificationFaultAttempts.set(faultKey, attempt)
            if (mode === 'timeout') {
              const receivedAt = performance.now()
              response.once('close', () => {
                const elapsedMs = performance.now() - receivedAt
                void writeFile(
                  join(faultRoot, `timeout-${attempt}.json`),
                  JSON.stringify(elapsedMs)
                ).catch((error) => console.error('Could not record classification timeout.', error))
              })
            }
            await appendFile(
              join(faultRoot, 'requests.jsonl'),
              `${JSON.stringify({
                timestamp: Date.now(),
                mode,
                attempt,
                sessionId,
                messageId,
                pid: process.pid,
                infoPresent: true
              })}\n`
            )
            if (
              mode === 'http-500' ||
              mode === 'not-yet-visible' ||
              (attempt === 1 && mode === 'transient-500')
            ) {
              response.writeHead(mode.endsWith('500') ? 500 : 404).end()
              return
            }
            // Leave each attempt unanswered so the real client deadline closes it.
            if (mode === 'timeout') return
            if (mode === 'body-reset' || (mode === 'transient-body-reset' && attempt === 1)) {
              response.writeHead(200, { 'content-type': 'application/json' })
              response.write('{"info":')
              await delay(30)
              response.destroy()
              return
            }
          }
          if (response.destroyed) return
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ info, parts: [] }))
        })
  if (server) {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(Number(process.argv[portIndex + 1]), '127.0.0.1', resolve)
    })
  }
  try {
    const connection = app.connect({
      readable: stream.readable,
      writable: new WritableStream({
        write(message) {
          const params = message.method === 'session/update' ? message.params : undefined
          const update = params?.update
          if (['agent_message_chunk', 'agent_thought_chunk'].includes(update?.sessionUpdate)) {
            nativeMessages.set(JSON.stringify([params.sessionId, update.messageId]), {
              id: update.messageId,
              sessionID: params.sessionId,
              role: 'assistant',
              summary: false
            })
          }
          return writer.write(message)
        },
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason)
      })
    })
    await connection.closed
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
  }
}
