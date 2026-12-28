#!/usr/bin/env node

/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { text as readStreamText } from 'node:stream/consumers'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import {
  candidateConfigRoots,
  findServiceState,
  readWebToken,
  resolveConfigRoot
} from './config-root.mjs'
import {
  isMcpGroup,
  MCP_CONFIG_SOURCE_ENV,
  MCP_GROUP_IDS,
  MCP_TRUST_STATUS_ENV
} from './agent-mcp-groups.mjs'
import { mcpCapabilityDigest } from './agent-mcp-readiness.mjs'
import { codexLoginCommand } from './codex-login.mjs'
import { connectToOpenScience, OpenScienceApiError } from './index.mjs'
import {
  hasHostNodeShim,
  requireStandaloneStartupHandoff,
  startService as startLocalService
} from './service-control.mjs'
import { locateBackend } from './locate-backend.mjs'
import {
  checkMcpDependency,
  createMcpDependencyError,
  findMcpInstallation,
  isMissingMcpDependency,
  repairMcp
} from './mcp-repair.mjs'
import {
  authenticatedSessionUrl,
  computeHostKeyRecovery,
  openBrowser
} from './agent-setup-action.mjs'
import { startLaunchLogReader } from './launch-log.mjs'
import { REASONING_EFFORT_VALUES } from './reasoning-effort.mjs'
import { protectInstallationStartup } from './installation-startup.cjs'
import {
  requestExistingRuntimeWeb,
  requestServiceLifetime,
  verifyServiceConfigRoot,
  waitForServiceStopped
} from './runtime-control.mjs'
import {
  assertServiceVersion,
  authenticatedBackendVersion,
  describeUpgradeStatus,
  observeCliInstallation,
  readCliInstallation,
  validateConnectedService
} from './upgrade-diagnostics.mjs'

const DEFAULT_PORT = 44100
const passwordStores = ['gnome-libsecret', 'kwallet', 'kwallet5', 'kwallet6']
const START_TIMEOUT_MS = 120_000
// Cover the service's 40s authentication-aware stop budget plus exit-record observation.
const STOP_TIMEOUT_MS = 42_000
const ARTIFACT_REQUEST_TIMEOUT_MS = 5 * 60 * 1_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const usage = `Usage: open-science <command> [options]

Commands:
  version     Print the local application version (also --version or -v)
  help [command]  Show general or command help
  paths       Show local CLI, Node and configuration discovery paths
  init        Create the local CLI configuration directory
  start       Start or connect to the local service and keep it running after the App exits
  restart     Safely stop and start the selected Profile service
  stop        Revoke persistent running; stop if no App is connected (tasks may be interrupted)
  stop --force  Stop the local service even with an App connected; running tasks may be interrupted
  status      Show local service, CLI installation and MCP versions [--check-updates]
  url         Print the authenticated web URL
  mcp         Start or reuse the local service and serve research tools over MCP stdio (--group core|research|literature --profile <path>)
  repair mcp  Repair the MCP installation through its official distribution channel
  tools list [group] [--check-service] --json  Discover capabilities and optionally probe service support
  tools describe <name> --json                Read the capability input schema
  tools call <name> --json                    Invoke with a JSON object on stdin
  doctor --json  Inspect headless readiness
  runtime list          List detected Agent runtimes
  runtime install codex   Prepare the app-managed Codex runtime
  provider add --type official --vendor openai --model <id> --api-key-env <ENV>
  provider setup <id> --protocol <protocol> --draft <draft> --profile <path>
                        Use the command from save_api_provider to enter a key in this terminal
  connector configure literature --openalex-key-env <ENV>
  cli install            Install the PATH launcher
  codex login [--force]
  connector list | show <id> | enable <id> | disable <id>
  connector add | update <id>      Read configuration JSON from stdin
  connector remove <id> | test <id>
  credential list | add | update <id>  Read credential JSON from stdin for writes
  project list
  project file upload <absolute-path> --project <id-or-name> --session <id> --request-id <id>
  project file status --request-id <id>
  project create <name> [--description <text>] [--agent-context <text> | --agent-context-file <path>]
  project update <id-or-name> [--name <name>] [--description <text>] [--agent-context <text> | --agent-context-file <path> | --clear-agent-context]
  project session-defaults show <id-or-name>  Automation new-session defaults
  project session-defaults update <id-or-name> [session options]
  run --project <id-or-name> (--prompt <text> | --prompt-file <path>) [--upload-version <id>] [--compute-host <provider-id>] [--wait]
  run status <run-id> | --request-id <request-id>
  run wait <run-id> | --request-id <request-id> [--timeout-ms <ms>]
  run cancel <run-id>
  session status <session-id>
  session open --project <id-or-name> --session <id>
  url [--project <project-id> --session <session-id>]
  session film generate <session-id> [--project <id-or-name>] [--branch <id>] [--mode <mode>]
  session film status <session-id> [--project <id-or-name>] [--branch <id>] [--mode <mode>]
  session film cancel <session-id> [--project <id-or-name>] [--branch <id>] [--mode <mode>]
  session film export <session-id> --film-id <id> --output <file.html|file.mp4> [--branch <id>] [--mode <mode>] [--resolution <720p|1080p|4k>]
  session config show <session-id>
  session config update <session-id> --revision <number> [session options]
  session fork <session-id> --project <id-or-name>
  session export <session-id> --project <id-or-name> --output <path>
  session import <path> [--project <id-or-name> | --new-project <name>] --non-interactive
  notebook release --project <id-or-name> --session <session-id> [--confirm --activity-revision <observed>]
  compute host list|add|update|set-password|test|remove
  settings agent-routing show
  settings agent-routing update [routing options]
  plan show <session-id>
  plan approve <session-id> --artifact-version <id> --revision <number> --branch <id>
  plan reject <session-id> --artifact-version <id> --revision <number> --branch <id>
  plan revise <session-id> --artifact-version <id> --revision <number> --branch <id> --feedback <text>
  artifacts list <session-id> [--timeout-ms <ms>]
  artifacts download <download-id> --session <session-id> [--output <path>] [--timeout-ms <ms>]
  literature search [query] [--project <id-or-name>] [--limit <n>] [--offset <n>]
  literature show <item-id>
  literature styles
  literature format <item-id>... --style <style-id> [--locale en-US|zh-CN]
  literature lookup <doi | pmid:<n> | pmcid:PMC<n> | arxiv:<id>>
  literature import <path | -> [--commit [--duplicates <policy>] [--collection <id>] [--project <id-or-name>]]
  literature add <doi | pmid:<n> | pmcid:PMC<n> | arxiv:<id>>
  literature link | unlink <item-id>... --project <id-or-name>
  literature collection create <name> [--description <text>] [--parent <collection-id>]
  literature collection add | remove <collection-id> <item-id>...
  literature status <unread|reading|read> <item-id>...
  literature trash | restore <item-id>...

Options:
  --port <port>          Web service port (default: 44100)
  --host-port <port>     SSH Compute Host port (default: 22)
  --password-store <name>  Linux OS vault (gnome-libsecret, kwallet5, kwallet6)
  --config-root <path>   Config directory override
  --profile <path>       Alias for --config-root (portable CLI profile)
  --project <id-or-name> Project id or exact name
  --session <id>         Resume a session or identify the Session for Artifact download
  --cwd <path>           Working directory for a new or matching existing session
  --prompt <text>        Prompt text (or read stdin when omitted)
  --prompt-file <path>   Read the prompt from a UTF-8 file
  --agent-context <text> Persistent Project Agent Context
  --agent-context-file <path>  Read Project Agent Context from a UTF-8 file
  --clear-agent-context  Clear a Project's persistent Agent Context
  --approval-profile <profile>  ask, auto, or full (omit to use configured permissions)
  --provider <provider-id>  Configured Main provider
  --model <model-id>       Main model
  --provider-default-model Follow the provider-owned default model
  --reasoning-effort <effort>  default, low, medium, high, xhigh, max, or model:<level>
                            Exact levels: none, minimal, low, medium, high, xhigh, max, ultra
  --upload-version <id>  Attach an exact Project upload version to this Run (repeatable)
  --skill <id>           Force-load a skill for this run (repeatable)
  --compute-host <provider-id>  Select a Compute Host execution target (repeatable)
  --enable-compute-host <provider-id>  Enable a Compute Host without selecting it (repeatable)
  --clear-compute-hosts    Clear enabled and selected Compute Hosts
  --plan-first           Require an approved Plan before execution
  --auto-review          Enable automatic review for this Session
  --no-auto-review       Disable automatic review for this Session
  --memory               Enable Memory for this Session
  --no-memory            Disable Memory for this Session
  --specialist <id-or-name>  Bind a new Session to a Specialist
  --delegation <policy>  allow or deny new delegated children
  --framework <id>       open-science-agent, claude-code, opencode, codex, codebuddy, or pi
  --reviewer-inherit | --reviewer-provider <id> --reviewer-model <id> [--reviewer-effort <effort>]
  --subagent-inherit | --subagent-provider <id> --subagent-model <id> [--subagent-effort <effort>]
  --clear-provider | --clear-approval-profile | --clear-auto-review | --clear-memory
  --clear-delegation | --clear-specialist  Clear one automation new-session default
  --permission-prompts none  Deny unresolved human interactions instead of waiting (run only)
  --interaction-mode relay|delegate  Handle routine approvals in this task (default: relay)
  --otel-traces          Export Open-Science Agent traces for this Run
  --request-id <id>      Stable submission identity for lookup and safe retries
  --wait                 Observe the Run until completion or attention (default: 10s, max: 30s)
  --return-on-attention  Accepted for older scripts; --wait now returns on attention
  --timeout-ms <ms>      Bound startup, Run observation, package, or Artifact requests
  --output <path>        Destination path (session export, artifacts download)
  --style <style-id>     Citation style (literature format)
  --locale <locale>      Citation locale: en-US (default) or zh-CN (literature format)
  --limit <n>            Page size, 1-100 (literature search; default: 20)
  --offset <n>           Page offset (literature search)
  --commit               Save a literature import; without it import only previews
  --duplicates <policy>  reuse (default), separate, or fill-missing (literature import --commit)
  --collection <id>      Add imported records to a collection (literature import --commit)
  --parent <id>          Parent collection (literature collection create)
  --new-project <name>   Import into a new Project with this name (session import)
  --non-interactive      Import without an interactive preview confirmation (session import)
  --source-path <path>   Check a local .science package during doctor
  --expected-profile <path>  Profile expected by a doctor package check
  --cancel-on-timeout    Cancel the server run when --timeout-ms expires
  --jsonl                With run --wait, stream one machine-readable event per line
  --credential-store <os|file>  Settings credential storage (Linux headless; start only)
  --no-open              Do not open the browser after start
  --no-sandbox           Disable Chromium's process sandbox (security risk; start only)
  --force                Stop the local service even with an App connected; also supports codex login
  --require-idle         Stop only after the selected Profile passes the restart admission check
  --json                 Emit one machine-readable result
  -v, --version          Print the local application version and exit
  -h, --help             Show this help`

// Flags that take a value, mapped to their camelCase option key (explicit so new hyphenated flags
// can't collide the way a generic slice/replace would).
const VALUE_OPTIONS = {
  '--credential-store': 'credentialStore',
  '--port': 'port',
  '--app-path': 'appPath',
  '--password-store': 'passwordStore',
  '--config-root': 'configRoot',
  '--profile': 'configRoot',
  '--type': 'providerType',
  '--vendor': 'vendor',
  '--api-key-env': 'apiKeyEnv',
  '--draft': 'providerDraft',
  '--protocol': 'providerProtocol',
  '--openalex-key-env': 'openAlexKeyEnv',
  '--project': 'project',
  '--session': 'session',
  '--generation': 'generation',
  '--activity-revision': 'activityRevision',
  '--cwd': 'cwd',
  '--prompt': 'prompt',
  '--prompt-file': 'promptFile',
  '--approval-profile': 'approvalProfile',
  '--permission-prompts': 'permissionPrompts',
  '--interaction-mode': 'interactionMode',
  '--provider': 'provider',
  '--model': 'model',
  '--reasoning-effort': 'reasoningEffort',
  '--framework': 'framework',
  '--reviewer-provider': 'reviewerProvider',
  '--reviewer-model': 'reviewerModel',
  '--reviewer-effort': 'reviewerEffort',
  '--subagent-provider': 'subagentProvider',
  '--subagent-model': 'subagentModel',
  '--subagent-effort': 'subagentEffort',
  '--specialist': 'specialist',
  '--delegation': 'delegation',
  '--artifact-version': 'artifactVersion',
  '--branch': 'branchId',
  '--revision': 'revision',
  '--feedback': 'feedback',
  '--timeout-ms': 'timeoutMs',
  '--request-id': 'requestId',
  '--name': 'name',
  '--description': 'description',
  '--agent-context': 'agentContext',
  '--agent-context-file': 'agentContextFile',
  '--output': 'output',
  '--new-project': 'newProject',
  '--source-path': 'sourcePath',
  '--expected-profile': 'expectedProfile',
  '--style': 'style',
  '--locale': 'locale',
  '--limit': 'limit',
  '--offset': 'offset',
  '--duplicates': 'duplicates',
  '--collection': 'collection',
  '--parent': 'parent',
  '--group': 'mcpGroup',
  '--address': 'address',
  '--display-name': 'displayName',
  '--host-port': 'hostPort',
  '--ssh-alias': 'sshAlias',
  '--provider-id': 'providerId',
  '--user': 'user',
  '--identity-file': 'identityFile',
  '--execution-mode': 'executionMode',
  '--handoff-id': 'handoffId'
}

const TASK_COMMANDS = new Set([
  'doctor',
  'repair',
  'runtime',
  'project',
  'run',
  'session',
  'settings',
  'plan',
  'artifacts',
  'literature',
  'connector',
  'credential',
  'runtime',
  'provider',
  'cli',
  'notebook',
  'compute'
])
const GROUP_COMMANDS = new Set([
  'codex',
  'repair',
  'tools',
  'runtime',
  'project',
  'session',
  'settings',
  'plan',
  'artifacts',
  'literature',
  'connector',
  'credential',
  'runtime',
  'provider',
  'cli',
  'notebook',
  'compute'
])
// Project create, update, and session-defaults intentionally remain unbounded because their
// positional Project names may contain multiple unquoted words.
const POSITIONAL_LIMITS = new Map([
  ['version', 0],
  ['help', 2],
  ['paths', 0],
  ['mcp', 0],
  ['repair mcp', 0],
  ['doctor', 0],
  ['tools list', 1],
  ['tools describe', 1],
  ['tools call', 1],
  ['runtime list', 0],
  ['runtime install', 1],
  ['provider add', 0],
  ['provider setup', 1],
  ['connector configure', 1],
  ['cli install', 0],
  ['connector list', 0],
  ['connector show', 1],
  ['connector enable', 1],
  ['connector disable', 1],
  ['connector add', 0],
  ['connector update', 1],
  ['connector remove', 1],
  ['connector test', 1],
  ['credential list', 0],
  ['credential add', 0],
  ['credential update', 1],

  ['start', 0],
  ['restart', 0],
  ['init', 0],
  ['stop', 0],
  ['status', 0],
  ['url', 0],
  ['codex login', 0],
  ['project list', 0],
  ['project file', 2],
  ['run', 0],
  ['run status', 1],
  ['run wait', 1],
  ['run cancel', 1],
  ['session status', 1],
  ['session open', 0],
  ['session config', 2],
  ['session film', 2],
  ['session export', 1],
  ['session fork', 1],
  ['session import', 1],
  ['notebook release', 0],
  ['compute host', 1],
  ['settings agent-routing', 1],
  ['plan show', 1],
  ['plan approve', 1],
  ['plan reject', 1],
  ['plan revise', 1],
  ['artifacts list', 1],
  ['artifacts download', 1],
  ['literature show', 1],
  ['literature styles', 0],
  ['literature lookup', 1],
  ['literature import', 1],
  ['literature add', 1]
])

export class CliUsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CliUsageError'
    this.code = 'invalid_cli_usage'
    this.exitCode = 2
  }
}

const parsePortOption = (value) => {
  const normalized = value.trim()
  const port = Number(normalized)
  if (!/^\d+$/.test(normalized) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliUsageError(`Invalid port: ${value}`)
  }
  return port
}

const assertPositionalLimit = (command, subcommand, positionals) => {
  const commandPath = [command, subcommand].filter(Boolean).join(' ')
  const limit = POSITIONAL_LIMITS.get(commandPath)
  if (limit === undefined || positionals.length <= limit) return
  if (limit === 0) throw new CliUsageError(`${commandPath} accepts no arguments.`)
  throw new CliUsageError(
    `${commandPath} accepts ${limit === 1 ? 'one argument' : 'two arguments'}.`
  )
}

export const parseCliArgs = (argv) => {
  const args = [...argv]
  const requestedCommand = args.shift()
  const command =
    requestedCommand === '--version' || requestedCommand === '-v' ? 'version' : requestedCommand
  const localOptions =
    command === 'version'
      ? ['--json', '--help', '-h']
      : command === 'paths'
        ? ['--json', '--help', '-h', '--config-root', '--profile']
        : command === 'mcp'
          ? ['--help', '-h', '--config-root', '--profile', '--group']
          : command === 'help'
            ? ['--help', '-h']
            : command === 'doctor' || command === 'tools'
              ? [
                  '--json',
                  '--help',
                  '-h',
                  '--config-root',
                  '--profile',
                  '--source-path',
                  '--expected-profile',
                  ...(command === 'tools' ? ['--check-service'] : [])
                ]
              : undefined
  const subcommand =
    (GROUP_COMMANDS.has(command) && args[0] && !args[0].startsWith('-')) ||
    (command === 'run' && ['status', 'cancel', 'wait'].includes(args[0]))
      ? args.shift()
      : undefined
  const options = {
    open: true,
    json: false,
    ...(TASK_COMMANDS.has(command) ? { jsonl: false } : {}),
    ...(command === 'run' ? { wait: subcommand === 'wait' } : {})
  }
  const positionals = []
  while (args.length > 0) {
    const arg = args.shift()
    const inlineMcpGroup = command === 'mcp' && arg.startsWith('--group=')
    if (localOptions && arg.startsWith('-') && !localOptions.includes(arg) && !inlineMcpGroup) {
      throw new CliUsageError(`Unknown option for ${command}: ${arg}`)
    }
    if (
      command === 'session' &&
      subcommand === 'film' &&
      ['--mode', '--film-id', '--resolution'].includes(arg)
    ) {
      const value = args.shift()
      if (!value || value.startsWith('--')) throw new CliUsageError(`${arg} requires a value.`)
      options[{ '--mode': 'mode', '--film-id': 'filmId', '--resolution': 'resolution' }[arg]] =
        value
    } else if (arg.startsWith('--credential-store=')) {
      if (options.credentialStore !== undefined)
        throw new CliUsageError('Specify --credential-store only once.')
      options.credentialStore = arg.slice('--credential-store='.length)
    } else if (arg === '--no-open') options.open = false
    else if (arg.startsWith('--password-store='))
      options.passwordStore = arg.slice('--password-store='.length)
    else if (inlineMcpGroup) options.mcpGroup = arg.slice('--group='.length)
    else if (arg === '--no-sandbox') options.noSandbox = true
    else if (arg === '--json') options.json = true
    else if (arg === '--check-service' && command === 'tools') options.checkService = true
    else if (arg === '--check-updates' && command === 'status') options.checkUpdates = true
    else if (arg === '--force') options.force = true
    else if (arg === '--require-idle' && (command === 'stop' || command === 'restart'))
      options.requireIdle = true
    else if (arg === '--confirm') options.confirm = true
    else if (arg === '--jsonl') options.jsonl = true
    else if (arg === '--wait') options.wait = true
    else if (arg === '--return-on-attention') options.returnOnAttention = true
    else if (arg === '--plan-first') options.planFirst = true
    else if (arg === '--non-interactive') options.nonInteractive = true
    else if (arg === '--commit') options.commit = true
    else if (arg === '--provider-default-model') options.providerDefaultModel = true
    else if (arg === '--clear-compute-hosts') options.clearComputeHosts = true
    else if (arg === '--memory') {
      if (options.memoryEnabled === false) {
        throw new CliUsageError('Use only one of --memory or --no-memory.')
      }
      options.memoryEnabled = true
    } else if (arg === '--no-memory') {
      if (options.memoryEnabled === true) {
        throw new CliUsageError('Use only one of --memory or --no-memory.')
      }
      options.memoryEnabled = false
    } else if (arg === '--reviewer-inherit') options.reviewerInherit = true
    else if (arg === '--subagent-inherit') options.subagentInherit = true
    else if (arg === '--clear-provider') options.clearProvider = true
    else if (arg === '--clear-approval-profile') options.clearApprovalProfile = true
    else if (arg === '--clear-auto-review') options.clearAutoReview = true
    else if (arg === '--clear-memory') options.clearMemory = true
    else if (arg === '--clear-delegation') options.clearDelegation = true
    else if (arg === '--clear-specialist') options.clearSpecialist = true
    else if (arg === '--auto-review') {
      if (options.autoReviewEnabled === false) {
        throw new CliUsageError('Use only one of --auto-review or --no-auto-review.')
      }
      options.autoReviewEnabled = true
    } else if (arg === '--no-auto-review') {
      if (options.autoReviewEnabled === true) {
        throw new CliUsageError('Use only one of --auto-review or --no-auto-review.')
      }
      options.autoReviewEnabled = false
    } else if (arg === '--cancel-on-timeout') options.cancelOnTimeout = true
    else if (arg === '--otel-traces') options.otelTraces = true
    else if (arg === '--clear-agent-context') options.clearAgentContext = true
    else if (arg === '--skill') {
      const value = args.shift()
      if (!value) throw new CliUsageError('--skill requires a value.')
      options.skills = [...(options.skills ?? []), value]
    } else if (arg === '--upload-version') {
      const value = args.shift()
      if (!value || !/^[A-Za-z0-9_-]{1,256}$/u.test(value))
        throw new CliUsageError('--upload-version requires an exact upload version ID.')
      options.uploadVersionIds = [...(options.uploadVersionIds ?? []), value]
    } else if (arg === '--compute-host') {
      const value = args.shift()
      if (!value) throw new CliUsageError('--compute-host requires a value.')
      options.computeHosts = [...(options.computeHosts ?? []), value]
    } else if (arg === '--enable-compute-host') {
      const value = args.shift()
      if (!value) throw new CliUsageError('--enable-compute-host requires a value.')
      options.enabledComputeHosts = [...(options.enabledComputeHosts ?? []), value]
    } else if (arg === '-h' || arg === '--help') options.help = true
    else if (Object.hasOwn(VALUE_OPTIONS, arg)) {
      const value = args.shift()
      if (!value) throw new CliUsageError(`${arg} requires a value.`)
      if (arg === '--credential-store' && options.credentialStore !== undefined)
        throw new CliUsageError('Specify --credential-store only once.')
      options[VALUE_OPTIONS[arg]] = value
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new CliUsageError(`Unknown option: ${arg}`)
    } else {
      positionals.push(arg)
    }
  }
  const parsed = {
    command,
    ...(subcommand ? { subcommand } : {}),
    ...(positionals.length ? { positionals } : {}),
    options
  }
  if (localOptions) {
    if (command === 'mcp' && options.mcpGroup !== undefined && !isMcpGroup(options.mcpGroup)) {
      throw new CliUsageError(
        `Invalid MCP group: ${options.mcpGroup}. Choose one of ${MCP_GROUP_IDS.join(', ')}.`
      )
    }
    if (!options.help && (command === 'doctor' || command === 'tools') && !options.json) {
      throw new CliUsageError(`${command} requires --json.`)
    }
    assertPositionalLimit(command, subcommand, positionals)
    if (command === 'help' && positionals.length === 2 && !GROUP_COMMANDS.has(positionals[0])) {
      throw new CliUsageError(`Help for ${positionals[0]} does not accept a subcommand.`)
    }
    return parsed
  }
  if (options.mcpGroup !== undefined) {
    throw new CliUsageError('--group requires the mcp command.')
  }
  // Help is local: it must not require execution-only options or a running backend.
  if (options.help) return parsed
  if (options.port !== undefined) {
    options.port = parsePortOption(options.port)
  }
  if (options.hostPort !== undefined) {
    options.hostPort = parsePortOption(options.hostPort)
    if (options.hostPort === 0) throw new CliUsageError('Invalid host port: 0')
  }
  if (options.permissionPrompts !== undefined && options.permissionPrompts !== 'none') {
    throw new CliUsageError('--permission-prompts must be none.')
  }
  if (options.otelTraces && (command !== 'run' || subcommand)) {
    throw new CliUsageError('--otel-traces requires starting a run.')
  }
  if (options.permissionPrompts === 'none' && options.planFirst) {
    throw new CliUsageError('--plan-first cannot be combined with --permission-prompts none.')
  }
  if (
    options.interactionMode !== undefined &&
    !['relay', 'delegate'].includes(options.interactionMode)
  ) {
    throw new CliUsageError('--interaction-mode must be relay or delegate.')
  }
  if (options.permissionPrompts === 'none' && options.interactionMode === 'delegate') {
    throw new CliUsageError('--interaction-mode delegate requires permission prompts.')
  }
  if (options.approvalProfile && !['ask', 'auto', 'full'].includes(options.approvalProfile)) {
    throw new CliUsageError(`Invalid approval profile: ${options.approvalProfile}`)
  }
  if (options.timeoutMs !== undefined) {
    const timeoutMs = Number(options.timeoutMs)
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
      throw new CliUsageError(`Invalid timeout: ${options.timeoutMs}`)
    }
    options.timeoutMs = timeoutMs
  }
  if (options.revision !== undefined) {
    const revision = Number(options.revision)
    if (!Number.isInteger(revision) || revision < 0) {
      throw new CliUsageError(`Invalid revision: ${options.revision}`)
    }
    options.revision = revision
  }
  if (options.delegation && !['allow', 'deny'].includes(options.delegation)) {
    throw new CliUsageError(`Invalid delegation policy: ${options.delegation}`)
  }
  for (const [label, value] of [
    ['--reasoning-effort', options.reasoningEffort],
    ['--reviewer-effort', options.reviewerEffort],
    ['--subagent-effort', options.subagentEffort]
  ]) {
    if (value !== undefined && !REASONING_EFFORT_VALUES.includes(value)) {
      throw new CliUsageError(`Invalid ${label}: ${value}`)
    }
  }
  if (
    options.framework !== undefined &&
    !['open-science-agent', 'claude-code', 'opencode', 'codex', 'codebuddy', 'pi'].includes(
      options.framework
    )
  ) {
    throw new CliUsageError(`Invalid framework: ${options.framework}`)
  }
  if (options.model !== undefined && options.providerDefaultModel) {
    throw new CliUsageError('Use only one of --model or --provider-default-model.')
  }
  if (
    options.provider !== undefined &&
    options.model === undefined &&
    !options.providerDefaultModel
  ) {
    throw new CliUsageError('--provider requires --model or --provider-default-model.')
  }
  if (
    options.clearComputeHosts &&
    (options.computeHosts !== undefined || options.enabledComputeHosts !== undefined)
  ) {
    throw new CliUsageError(
      'Use only one of Compute Host selection options or --clear-compute-hosts.'
    )
  }
  if (options.requestId !== undefined) {
    if (
      !(command === 'project' && subcommand === 'file') &&
      (command !== 'run' || (subcommand && !['status', 'wait'].includes(subcommand)))
    )
      throw new CliUsageError(
        '--request-id requires run, run status, run wait, or project file upload.'
      )
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.requestId))
      throw new CliUsageError(
        'Request ID must contain 1–128 letters, digits, underscores or hyphens.'
      )
    if (command === 'run' && subcommand && positionals.length)
      throw new CliUsageError('Use a Run ID or --request-id, not both.')
  }
  if (options.json && options.jsonl) {
    throw new CliUsageError('Use only one of --json or --jsonl.')
  }
  if (command === 'runtime' && subcommand !== 'list' && subcommand !== 'install') {
    throw new CliUsageError(`Unknown command: runtime ${subcommand ?? ''}`.trimEnd())
  }
  if (options.json && command === 'url') {
    throw new CliUsageError(`--json is not supported for ${command}.`)
  }
  if (options.cwd !== undefined && !options.cwd.trim()) {
    throw new CliUsageError('--cwd requires a non-empty path.')
  }
  if (options.cwd && (command !== 'run' || subcommand)) {
    throw new CliUsageError('--cwd requires run.')
  }
  if (
    options.jsonl &&
    (command !== 'run' || (subcommand && subcommand !== 'wait') || !options.wait)
  ) {
    throw new CliUsageError('--jsonl requires run --wait.')
  }
  const isPackageTransfer =
    command === 'session' && ['export', 'import', 'fork'].includes(subcommand)
  const isArtifactRequest = command === 'artifacts' && ['list', 'download'].includes(subcommand)
  if (
    options.timeoutMs !== undefined &&
    !isPackageTransfer &&
    !isArtifactRequest &&
    command !== 'start' &&
    (command !== 'run' || (subcommand && subcommand !== 'wait') || !options.wait)
  ) {
    throw new CliUsageError(
      '--timeout-ms requires start, run --wait, run wait, session export/import/fork, or artifacts list/download.'
    )
  }
  if (command === 'session' && subcommand === 'import') {
    if (!options.nonInteractive) throw new CliUsageError('--non-interactive is required.')
    if (options.project && options.newProject)
      throw new CliUsageError('Use only one of --project and --new-project.')
  }
  if (
    options.returnOnAttention &&
    (command !== 'run' || (subcommand && subcommand !== 'wait') || !options.wait)
  ) {
    throw new CliUsageError('--return-on-attention requires run --wait.')
  }
  if (
    options.cancelOnTimeout &&
    (command !== 'run' || (subcommand && subcommand !== 'wait') || !options.wait)
  ) {
    throw new CliUsageError('--cancel-on-timeout requires run --wait.')
  }
  if (options.cancelOnTimeout && options.timeoutMs === undefined) {
    throw new CliUsageError('--cancel-on-timeout requires --timeout-ms.')
  }
  if (
    options.credentialStore !== undefined &&
    (command !== 'start' || !['os', 'file'].includes(options.credentialStore))
  ) {
    throw new CliUsageError('--credential-store requires start and a value of os or file.')
  }
  if (
    options.passwordStore !== undefined &&
    (command !== 'start' || !passwordStores.includes(options.passwordStore))
  )
    throw new CliUsageError('--password-store requires start and a supported Linux OS vault.')
  if (options.credentialStore === 'file' && process.platform !== 'linux') {
    throw new CliUsageError('--credential-store=file is supported only on Linux.')
  }
  if (options.noSandbox && command !== 'start') {
    throw new CliUsageError('--no-sandbox requires start.')
  }
  if (
    options.force &&
    !['stop', 'restart'].includes(command) &&
    (command !== 'codex' || subcommand !== 'login')
  ) {
    throw new CliUsageError('--force requires stop or codex login.')
  }
  const isProviderSetup = command === 'provider' && subcommand === 'setup'
  if (isProviderSetup && (!options.configRoot || options.apiKeyEnv !== undefined)) {
    throw new CliUsageError('Use the provider setup command returned for this profile.')
  }
  if (
    !isProviderSetup &&
    (options.providerDraft !== undefined || options.providerProtocol !== undefined)
  ) {
    throw new CliUsageError('--draft and --protocol require provider setup.')
  }
  const isProjectCreate = command === 'project' && subcommand === 'create'
  const isProjectUpdate = command === 'project' && subcommand === 'update'
  const agentContextSources = [
    options.agentContext !== undefined,
    options.agentContextFile !== undefined,
    options.clearAgentContext === true
  ].filter(Boolean)
  if (agentContextSources.length > 1) {
    throw new CliUsageError('Use only one Agent Context source.')
  }
  if (agentContextSources.length > 0 && !isProjectCreate && !isProjectUpdate) {
    throw new CliUsageError('Agent Context options require project create or project update.')
  }
  if (options.clearAgentContext && !isProjectUpdate) {
    throw new CliUsageError('--clear-agent-context requires project update.')
  }
  if (options.name !== undefined && !isProjectUpdate) {
    throw new CliUsageError('--name requires project update.')
  }
  if (options.name !== undefined && !options.name.trim()) {
    throw new CliUsageError('--name requires a non-empty value.')
  }
  const isCollectionCreate =
    command === 'literature' && subcommand === 'collection' && positionals[0] === 'create'
  if (
    options.description !== undefined &&
    !isProjectCreate &&
    !isProjectUpdate &&
    !isCollectionCreate
  ) {
    throw new CliUsageError(
      '--description requires project create, project update, or literature collection create.'
    )
  }
  if (options.agentContext !== undefined) {
    const context = options.agentContext.trim()
    if (!context) throw new CliUsageError('Agent Context must not be empty.')
    if (context.length > 16_000) {
      throw new CliUsageError('Agent Context must not exceed 16000 characters.')
    }
    options.agentContext = context
  }
  if (command === 'codex' && subcommand === 'login') {
    if (options.json || options.jsonl) {
      throw new CliUsageError('codex login does not support machine-readable output.')
    }
  }
  const sessionConfigAction = command === 'session' && subcommand === 'config' && positionals[0]
  const projectDefaultsAction =
    command === 'project' && subcommand === 'session-defaults' && positionals[0]
  const agentRoutingAction =
    command === 'settings' && subcommand === 'agent-routing' && positionals[0]
  const isSessionConfigUpdate = sessionConfigAction === 'update'
  const isProjectDefaultsUpdate = projectDefaultsAction === 'update'
  const isAgentRoutingUpdate = agentRoutingAction === 'update'
  const isRun = command === 'run' && !subcommand
  if (isRun && options.session && options.enabledComputeHosts !== undefined) {
    throw new CliUsageError(
      '--enable-compute-host cannot update an existing Session; use session config update.'
    )
  }
  if (isRun && options.session && options.clearComputeHosts) {
    throw new CliUsageError(
      '--clear-compute-hosts cannot update an existing Session; use session config update.'
    )
  }
  const runOnlyOptions = [
    ['--plan-first', options.planFirst],
    ['--permission-prompts', options.permissionPrompts !== undefined],
    ['--interaction-mode', options.interactionMode !== undefined],
    ['--skill', options.skills !== undefined],
    ['--upload-version', options.uploadVersionIds !== undefined]
  ]
  for (const [label, present] of runOnlyOptions) {
    if (present && !isRun) {
      throw new CliUsageError(`${label} requires run.`)
    }
  }
  const sessionOptionPresent =
    options.provider !== undefined ||
    (options.model !== undefined && !(command === 'provider' && subcommand === 'add')) ||
    options.providerDefaultModel ||
    options.reasoningEffort !== undefined ||
    options.approvalProfile !== undefined ||
    options.autoReviewEnabled !== undefined ||
    options.memoryEnabled !== undefined ||
    options.delegation !== undefined ||
    options.computeHosts !== undefined ||
    options.enabledComputeHosts !== undefined ||
    options.clearComputeHosts
  if (sessionOptionPresent && !isRun && !isSessionConfigUpdate && !isProjectDefaultsUpdate) {
    throw new CliUsageError(
      'Session configuration options require run or a defaults/config update.'
    )
  }
  if (options.specialist !== undefined && !isRun && !isProjectDefaultsUpdate) {
    throw new CliUsageError('--specialist requires run or project session-defaults update.')
  }
  const projectClearPresent =
    options.clearProvider ||
    options.clearApprovalProfile ||
    options.clearAutoReview ||
    options.clearMemory ||
    options.clearDelegation ||
    options.clearSpecialist
  if (projectClearPresent && !isProjectDefaultsUpdate) {
    throw new CliUsageError(
      'Project default clear options require project session-defaults update.'
    )
  }
  const routingPresent =
    options.framework !== undefined ||
    options.reviewerProvider !== undefined ||
    options.reviewerModel !== undefined ||
    options.reviewerEffort !== undefined ||
    options.reviewerInherit ||
    options.subagentProvider !== undefined ||
    options.subagentModel !== undefined ||
    options.subagentEffort !== undefined ||
    options.subagentInherit
  if (routingPresent && !isAgentRoutingUpdate) {
    throw new CliUsageError('Agent routing options require settings agent-routing update.')
  }
  if (
    command !== 'plan' &&
    !isSessionConfigUpdate &&
    (options.artifactVersion !== undefined ||
      (options.revision !== undefined && !isSessionConfigUpdate) ||
      (options.branchId !== undefined && !(command === 'session' && subcommand === 'film')) ||
      options.feedback !== undefined)
  ) {
    throw new CliUsageError('Plan response options require a plan command.')
  }
  const isLiteratureSearch = command === 'literature' && subcommand === 'search'
  const isLiteratureFormat = command === 'literature' && subcommand === 'format'
  if ((options.limit !== undefined || options.offset !== undefined) && !isLiteratureSearch) {
    throw new CliUsageError('--limit and --offset require literature search.')
  }
  if (options.limit !== undefined) {
    const limit = Number(options.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new CliUsageError(`Invalid limit: ${options.limit}`)
    }
    options.limit = limit
  }
  if (options.offset !== undefined) {
    const offset = Number(options.offset)
    if (!Number.isInteger(offset) || offset < 0) {
      throw new CliUsageError(`Invalid offset: ${options.offset}`)
    }
    options.offset = offset
  }
  if ((options.style !== undefined || options.locale !== undefined) && !isLiteratureFormat) {
    throw new CliUsageError('--style and --locale require literature format.')
  }
  if (options.locale !== undefined && !['en-US', 'zh-CN'].includes(options.locale)) {
    throw new CliUsageError(`Invalid citation locale: ${options.locale}`)
  }
  const isLiteratureImport = command === 'literature' && subcommand === 'import'
  if (options.commit && !isLiteratureImport) {
    throw new CliUsageError('--commit requires literature import.')
  }
  if (
    (options.duplicates !== undefined || options.collection !== undefined) &&
    !(isLiteratureImport && options.commit)
  ) {
    throw new CliUsageError('--duplicates and --collection require literature import --commit.')
  }
  if (isLiteratureImport && options.project !== undefined && !options.commit) {
    throw new CliUsageError('--project requires literature import --commit.')
  }
  if (
    options.duplicates !== undefined &&
    !['reuse', 'separate', 'fill-missing'].includes(options.duplicates)
  ) {
    throw new CliUsageError(`Invalid duplicate policy: ${options.duplicates}`)
  }
  if (options.parent !== undefined && !isCollectionCreate) {
    throw new CliUsageError('--parent requires literature collection create.')
  }
  assertPositionalLimit(command, subcommand, positionals)
  return parsed
}

export const isProcessAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

export const initCommand = async (options, deps = DEFAULT_DEPS) => {
  const backend = await (deps.locateBackend ?? locateBackend)({ required: false })
  const configRoot = resolveConfigRoot({
    override: options.configRoot,
    packaged: !backend.development
  })
  await mkdir(configRoot, { recursive: true, mode: 0o700 })
  const result = { configRoot, initialized: true }
  deps.log(options.json ? JSON.stringify(result) : `Open-Science is initialized at ${configRoot}.`)
  return result
}

const authenticatedUrl = async (state, deps = DEFAULT_DEPS) => {
  const token = await deps.readWebToken(state.configRoot)
  return `http://127.0.0.1:${state.port}/?token=${encodeURIComponent(token)}`
}

// A plain login URL can be returned to an SDK or Agent. Use the independent
// browser credential only for a direct launch on this computer.
const openLocalWeb = async (state, deps) => {
  const token = await deps.readWebToken(state.configRoot)
  const response = await deps.fetch(`http://127.0.0.1:${state.port}/api/open-local-browser`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error'
  })
  if (response.status === 404 || response.status === 405) {
    await openBrowser(await authenticatedUrl(state, deps))
  } else if (!response.ok) {
    throw new Error('Could not open the local browser.')
  }
}

const readServiceBootstrap = async (state, deps = DEFAULT_DEPS) => {
  if (!state || !deps.isAlive(state.pid)) return false
  try {
    const token = await deps.readWebToken(state.configRoot)
    const response = await deps.fetch(`http://127.0.0.1:${state.port}/api/bootstrap`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1_500),
      redirect: 'error'
    })
    if (!response.ok) return false
    const bootstrap = (await response.json?.()) ?? {}
    if (bootstrap.configRoot)
      await (deps.verifyServiceConfigRoot ?? verifyServiceConfigRoot)(
        state.configRoot,
        bootstrap.configRoot
      )
    return bootstrap
  } catch {
    return false
  }
}

const healthCheck = async (state, deps) => Boolean(await readServiceBootstrap(state, deps))

const checkStartVersion = async (bootstrap, state, options) =>
  assertServiceVersion({
    profile: state.configRoot,
    backendVersion: bootstrap?.configRoot ? authenticatedBackendVersion(bootstrap) : null,
    installation: await observeCliInstallation(),
    loadedVersion: options.mcpVersion
  })

const sleep = (milliseconds) =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds))

const waitForState = async (
  configRoot,
  deps = DEFAULT_DEPS,
  timeoutMs = START_TIMEOUT_MS,
  signal,
  port
) => {
  const deadline = deps.now() + timeoutMs
  while (deps.now() < deadline && !signal?.aborted) {
    const state = await deps.findServiceState({ override: configRoot })
    if (signal?.aborted) return undefined
    if (await healthCheck(state, deps)) return state
    if (deps.requestExistingRuntimeWeb)
      await deps.requestExistingRuntimeWeb({ configRoot, port }, deps.fetch)
    if (signal?.aborted) return undefined
    await deps.sleep(250)
  }
  return undefined
}

// Keep the health poll and child-process lifecycle coupled: a fatal Node startup error must not
// look like a slow service startup and consume the full CLI timeout.
export const waitForStartup = async (
  configRoot,
  child,
  deps = DEFAULT_DEPS,
  timeoutMs = START_TIMEOUT_MS,
  port
) => {
  const abortController = new AbortController()
  let cleanup = () => {}
  const childFailure = new Promise((resolveFailure) => {
    const onExit = (code, signal) => {
      // EX_TEMPFAIL means another entry won directory ownership. Wait for that owner to serve.
      if ((code === 0 || code === 75) && signal === null) return
      abortController.abort()
      resolveFailure({ kind: 'exit', code, signal })
    }
    const onError = (error) => {
      abortController.abort()
      resolveFailure({ kind: 'error', error })
    }
    child.once('exit', onExit)
    child.once('error', onError)
    cleanup = () => {
      child.off('exit', onExit)
      child.off('error', onError)
    }
  })
  const healthy = waitForState(configRoot, deps, timeoutMs, abortController.signal, port).then(
    (state) => (state ? { kind: 'ready', state } : { kind: 'timeout' })
  )
  try {
    return await Promise.race([healthy, childFailure])
  } finally {
    abortController.abort()
    cleanup()
  }
}

// The real I/O the commands use, bundled so tests can substitute fakes. Declared after the helpers it
// references so its initializer sees them; commands take `deps = DEFAULT_DEPS`, so production callers
// pass nothing and get these.
const DEFAULT_DEPS = {
  requestExistingRuntimeWeb,
  requestServiceLifetime,
  verifyServiceConfigRoot,
  waitForServiceStopped,
  findServiceState: (options) => findServiceState(options),
  readWebToken: (configRoot) => readWebToken(configRoot),
  isAlive: isProcessAlive,
  fetch: (input, init) => fetch(input, init),
  connect: (options) =>
    connectToOpenScience({ ...options, validateService: validateConnectedService }),
  sleep,
  now: () => Date.now(),
  log: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args)
}

// Waits for the daemon to exit after an authenticated graceful shutdown request. A PID proves only
// that some process is alive, not that it is still the daemon recorded in a potentially stale state
// file, so this function deliberately never signals it. Returns true iff the PID is no longer alive.
export const terminateDaemon = async (pid, opts) => {
  const { isAlive, sleep: sleepFn, now, gracefulTimeoutMs } = opts
  const deadline = now() + gracefulTimeoutMs
  while (now() < deadline && isAlive(pid)) await sleepFn(250)
  return !isAlive(pid)
}

// Snapshot the end as well as the start: the daemon may still be writing after a timeout.
export const readLogTail = async (logPath) => {
  try {
    const file = await open(logPath, 'r')
    try {
      const { size } = await file.stat()
      if (size === 0) return ''
      const start = Math.max(0, size - 64 * 1024)
      const stream = file.createReadStream({ start, end: size - 1 })
      const text = await readStreamText(stream)
      return text.split(/\r?\n/).slice(-30).join('\n')
    } finally {
      await file.close()
    }
  } catch {
    return ''
  }
}

export const openLaunchLog = (logPath) => openSync(logPath, 'wx', 0o600)

export const buildBackendLaunchArgs = (backend, options, port) => [
  backend.entry,
  ...(backend.development ? ['--development'] : []),
  ...(options.credentialStore ? [`--credential-store=${options.credentialStore}`] : []),
  ...(options.passwordStore ? [`--password-store=${options.passwordStore}`] : []),
  `--serve=${port}`
]

export const buildBackendLaunchEnvironment = (env = process.env, overrides = {}) => {
  const childEnv = { ...env, ...overrides }
  for (const key of ['CODEBUDDY_SANDBOX_BROKER_TOOL_CALL_ID', 'ELECTRON_RUN_AS_NODE'])
    delete childEnv[key]
  if (hasHostNodeShim(childEnv.NODE_OPTIONS)) delete childEnv.NODE_OPTIONS
  return childEnv
}

const startupStatusAction = (configRoot) => ({
  action: 'get_service_status',
  executable: process.execPath,
  argv: [
    fileURLToPath(import.meta.url),
    'status',
    '--json',
    ...(configRoot ? ['--profile', configRoot] : [])
  ]
})

export const classifyStartupFailure = (
  outcome,
  { configRoot, port, logPath, launcherPid, logTail = '', phase } = {}
) => {
  const error = outcome.kind === 'error' ? outcome.error : undefined
  const detail = [error?.message, logTail].filter(Boolean).join('\n\n')
  const addressInUse =
    error?.code === 'EADDRINUSE' ||
    /EADDRINUSE|address already in use|only one usage of each socket address/i.test(detail)
  const profileFailure =
    phase === 'profile' ||
    /(?:profile|config root|configuration directory).*(?:not found|not readable|unreadable|invalid|access|permission|absolute)|(?:could not|cannot|failed).*(?:profile|config root|configuration directory)/i.test(
      detail
    )
  const base = {
    ...(configRoot ? { configRoot } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(logPath ? { logPath } : {}),
    ...(launcherPid !== undefined ? { launcherPid } : {}),
    next: [startupStatusAction(configRoot)]
  }
  if (addressInUse)
    return {
      ...base,
      code: 'service_port_conflict',
      phase: 'bind',
      message: `Open-Science could not bind Profile${configRoot ? ` ${configRoot}` : ''} to port ${port ?? 'the requested port'} because that port is already in use. Choose a free port or stop the owning process, then check the same Profile.`,
      causeSummary:
        'The requested loopback port is already in use. Inspect the local startup log for details.'
    }
  if (profileFailure)
    return {
      ...base,
      code: 'profile_read_failed',
      phase: 'profile',
      message: `Open-Science could not read or use Profile${configRoot ? ` ${configRoot}` : ''}. Check that the path is absolute, exists, and is accessible, then check the same Profile.`,
      causeSummary: 'The Profile could not be read. Inspect the local startup log for details.'
    }
  if (outcome.kind === 'error')
    return {
      ...base,
      code: phase === 'cleanup' ? 'service_cleanup_blocked' : 'service_start_blocked',
      phase: phase ?? 'launch',
      message: `Open-Science startup was blocked before the service became healthy${configRoot ? ` for Profile ${configRoot}` : ''}. Check the selected installation and Profile before retrying.`,
      causeSummary:
        'The service process could not be started. Inspect the local startup log for details.'
    }

  const exitStatus = outcome.signal
    ? ` after receiving ${outcome.signal}`
    : ` with exit code ${outcome.code ?? 'unknown'}`
  return {
    ...base,
    code: 'service_process_exit',
    phase: 'process-exit',
    message: `Open-Science exited before becoming healthy${exitStatus}. Inspect the local startup log for details.`,
    causeSummary:
      'The backend process exited before readiness was observed. Inspect the local startup log for details.'
  }
}

export const formatStartupFailure = (outcome, logTail, context = {}) =>
  classifyStartupFailure(outcome, { ...context, logTail }).message

const attachStartupFailure = (failure) => Object.assign(new Error(failure.message), failure)

const attachProfileFailure = (error, configRoot) =>
  attachStartupFailure(
    classifyStartupFailure({ kind: 'error', error }, { configRoot, phase: 'profile' })
  )

const attachLaunchFailure = (error, context) =>
  attachStartupFailure(classifyStartupFailure({ kind: 'error', error }, context))

const attachServiceStatusFailure = (error, configRoot) => {
  if (
    error instanceof SyntaxError ||
    error?.message === 'The local service owner record is invalid.'
  )
    return attachProfileFailure(error, configRoot)
  return Object.assign(
    new Error(
      `Open-Science could not confirm the local service status${configRoot ? ` for Profile ${configRoot}` : ''}. Check that the same service is reachable before retrying.`
    ),
    {
      code: 'service_status_unconfirmed',
      completionStatus: 'unconfirmed',
      reason: 'process_unreachable',
      configRoot,
      causeSummary:
        'The local service status could not be confirmed. Inspect the local service log for details.',
      next: [startupStatusAction(configRoot)]
    }
  )
}

const checkRestartProfile = async (configRoot, deps) => {
  if (!configRoot) return
  try {
    await (deps.requestServiceLifetime ?? requestServiceLifetime)(configRoot, 'status', deps.fetch)
  } catch (error) {
    throw attachServiceStatusFailure(error, configRoot)
  }
}

const checkMissingStateProfile = async (state, options, deps) => {
  if (state || !options.configRoot) return
  await checkRestartProfile(options.configRoot, deps)
}

export const startCommand = async (options, deps = DEFAULT_DEPS) => {
  requireStandaloneStartupHandoff({ configRoot: options.configRoot, operation: 'start' })
  let existing
  try {
    existing = await findCurrentState(options, deps)
  } catch (error) {
    throw attachProfileFailure(error, options.configRoot)
  }
  const bootstrap = await readServiceBootstrap(existing, deps)
  if (bootstrap) {
    await checkStartVersion(bootstrap, existing, options)
    if (options.credentialStore !== undefined)
      throw new Error(
        'Open-Science is already running. Stop it before selecting a credential store.'
      )
    const service = await (deps.requestServiceLifetime ?? requestServiceLifetime)(
      existing.configRoot,
      'start',
      deps.fetch
    )
    if (options.json)
      deps.log(
        JSON.stringify({
          result: 'already-running',
          ...existing,
          lifetime: service?.lifetime ?? 'unknown'
        })
      )
    else {
      deps.log(`Open-Science is already running (PID ${existing.pid}).`)
      if (!service)
        deps.warn(
          'Persistent running could not be confirmed for this older service. Stop it from its App and start a compatible service when persistent running is needed.'
        )
    }
    if (options.open) await openLocalWeb(existing, deps)
    else if (!options.json) deps.log('Run "open-science url" to print a browser login URL.')
    return { state: existing, started: false }
  }
  if (existing && deps.isAlive(existing.pid))
    throw Object.assign(
      new Error(
        `Open-Science status is unconfirmed for Profile ${existing.configRoot}. A recorded process is present but not ready; check the same Profile before starting another service.`
      ),
      {
        code: 'service_status_unconfirmed',
        completionStatus: 'unconfirmed',
        reason: 'process_unreachable',
        configRoot: existing.configRoot,
        next: [startupStatusAction(existing.configRoot)]
      }
    )
  if (options.noSandbox)
    throw new Error(
      '--no-sandbox does not apply to the Node backend. Notebook and process sandbox protections remain enabled.'
    )
  const reusedRoot = await requestExistingRuntimeWeb(
    { ...options, expectedVersion: (await observeCliInstallation()).version },
    deps.fetch
  )
  if (reusedRoot) {
    const state = await findCurrentState({ ...options, configRoot: reusedRoot }, deps)
    const bootstrap = await readServiceBootstrap(state, deps)
    if (bootstrap) {
      await checkStartVersion(bootstrap, state, options)
      const service = await (deps.requestServiceLifetime ?? requestServiceLifetime)(
        state.configRoot,
        'start',
        deps.fetch
      )
      if (options.json)
        deps.log(
          JSON.stringify({
            result: 'already-running',
            ...state,
            lifetime: service?.lifetime ?? 'unknown'
          })
        )
      else {
        deps.log(`Open-Science is already running (PID ${state.pid}).`)
        if (!service)
          deps.warn(
            'Persistent running could not be confirmed for this older service. Stop it from its App and start a compatible service when persistent running is needed.'
          )
      }
      if (options.open) await openLocalWeb(state, deps)
      else if (!options.json) deps.log('Run "open-science url" to print a browser login URL.')
      return { state, started: false }
    }
  }
  options.signal?.throwIfAborted()
  if (options.appPath)
    throw new CliUsageError(
      '--app-path is no longer used for Node startup. Install the standalone backend package.'
    )
  let backend
  try {
    backend = options.restartStartup?.backend ?? (await (deps.locateBackend ?? locateBackend)())
  } catch (error) {
    throw attachLaunchFailure(error, { configRoot: options.configRoot })
  }
  let configRoot
  try {
    configRoot = resolveConfigRoot({
      packaged: !backend.development,
      override: options.configRoot
    })
  } catch (error) {
    throw attachProfileFailure(error, options.configRoot)
  }
  const restartFile = restartStartupFile(configRoot)
  let savedRestart
  try {
    savedRestart = await readFile(restartFile, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
  } catch (error) {
    throw attachProfileFailure(error, configRoot)
  }
  let restartStartup
  try {
    restartStartup =
      options.restartStartup ??
      (savedRestart === undefined
        ? undefined
        : await prepareRestartStartup(configRoot, parseRestartStartup(savedRestart), deps, backend))
  } catch (error) {
    throw attachProfileFailure(error, configRoot)
  }
  try {
    await mkdir(configRoot, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw attachProfileFailure(error, configRoot)
  }
  const logPath = join(configRoot, `cli-daemon-${randomUUID()}.log`)
  const environmentPort = process.env.OPEN_SCIENCE_WEB_PORT?.trim()
  const port =
    options.port ??
    restartStartup?.port ??
    options.defaultPort ??
    (environmentPort ? parsePortOption(environmentPort) : DEFAULT_PORT)
  const credentialStore = options.credentialStore ?? restartStartup?.credentialStore
  const passwordStore = options.passwordStore ?? restartStartup?.passwordStore
  const childEnv = buildBackendLaunchEnvironment(process.env, {
    OPEN_SCIENCE_CAPTURED_LAUNCH_OUTPUT: '1',
    OPEN_SCIENCE_LAUNCH_LOG_PIPE: '4',
    OPEN_SCIENCE_WEB_PORT: String(port)
  })
  // A computed default is not an override: injecting it would make the backend select
  // <configRoot>/electron-profile instead of the existing desktop Electron profile.
  if (
    options.configRoot ||
    process.env.OPEN_SCIENCE_CONFIG_ROOT ||
    process.env.OPEN_SCIENCE_STORAGE_ROOT
  )
    childEnv.OPEN_SCIENCE_CONFIG_ROOT = configRoot
  if (restartStartup) {
    const { profilePath, dataRoot, useConfigOverride } = restartStartup
    if (useConfigOverride) {
      childEnv.OPEN_SCIENCE_CONFIG_ROOT = configRoot
    } else {
      delete childEnv.OPEN_SCIENCE_CONFIG_ROOT
      delete childEnv.OPEN_SCIENCE_STORAGE_ROOT
    }
    childEnv.OPEN_SCIENCE_USER_DATA = profilePath
    childEnv.OPEN_SCIENCE_RESTART_DATA_ROOT = dataRoot
  }
  delete childEnv.ELECTRON_RUN_AS_NODE
  if (credentialStore === 'file')
    deps.warn(
      'Settings credentials will be stored unencrypted in local files. Use this option at every start; existing encrypted credentials are not migrated. Compute credentials still require OS secure storage.'
    )
  let installationLease
  let logFd
  try {
    logFd = openLaunchLog(logPath)
  } catch (error) {
    throw attachProfileFailure(error, configRoot)
  }
  let capture
  let startup
  let launcherPid
  const startupTimeoutMs = options.timeoutMs ?? START_TIMEOUT_MS
  let cleanupError
  try {
    try {
      installationLease = protectInstallationStartup(backend.entry, configRoot)
      capture = await startLaunchLogReader(backend.command, logFd, {
        entryPath: backend.entry,
        packaged: !backend.development
      })
      options.signal?.throwIfAborted()
      const child = spawn(
        backend.command,
        buildBackendLaunchArgs(backend, { credentialStore, passwordStore }, port),
        {
          detached: true,
          stdio: ['ignore', capture.input, capture.input, 'ignore', capture.control],
          windowsHide: true,
          env: childEnv
        }
      )
      launcherPid = child.pid
      const startupPromise = waitForStartup(
        configRoot,
        child,
        deps,
        startupTimeoutMs,
        options.port ?? restartStartup?.port ?? options.defaultPort
      )
      child.unref()
      capture.input.destroy()
      capture.control.destroy()

      startup = await startupPromise
    } catch (error) {
      if (options.signal?.aborted) throw error
      throw attachLaunchFailure(error, {
        configRoot,
        port,
        logPath,
        launcherPid
      })
    }
  } finally {
    try {
      capture?.input.destroy()
      capture?.control.destroy()
      closeSync(logFd)
      installationLease?.release()
    } catch (error) {
      cleanupError = error
    }
  }
  if (cleanupError)
    throw attachLaunchFailure(cleanupError, {
      configRoot,
      port,
      logPath,
      launcherPid,
      phase: 'cleanup'
    })
  if (startup.kind !== 'ready') {
    if (startup.kind === 'exit' || startup.kind === 'error') {
      // A surviving descendant may still hold the pipe. Give ordinary exits time to drain.
      let timer
      try {
        await Promise.race([
          capture.closed,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 500)
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    const logTail = await readLogTail(logPath)
    if (startup.kind !== 'timeout')
      throw attachStartupFailure(
        classifyStartupFailure(startup, {
          configRoot,
          port,
          logPath,
          launcherPid,
          logTail
        })
      )
    throw Object.assign(
      new Error(
        `Open-Science startup is unconfirmed after ${startupTimeoutMs / 1000}s. The service may still become ready. Check: open-science status --config-root ${JSON.stringify(configRoot)}. Log: ${logPath}${logTail ? `\n\n${logTail}` : ''}`
      ),
      {
        code: 'startup_unconfirmed',
        configRoot,
        launcherPid,
        logPath,
        next: ['status', '--config-root', configRoot, '--json']
      }
    )
  }
  const state = startup.state
  if (
    savedRestart !== undefined &&
    (await readFile(restartFile, 'utf8').catch(() => undefined)) === savedRestart
  )
    await rm(restartFile, { force: true }).catch(() =>
      deps.warn('Open-Science started, but its saved restart configuration could not be removed.')
    )
  if (options.json) {
    const service = await (deps.requestServiceLifetime ?? requestServiceLifetime)(
      state.configRoot,
      'status',
      deps.fetch
    )
    deps.log(
      JSON.stringify({ result: 'started', ...state, lifetime: service?.lifetime ?? 'unknown' })
    )
  } else deps.log(`Open-Science started (PID ${state.pid}).`)
  if (options.open) await openLocalWeb(state, deps)
  else if (!options.json) deps.log('Run "open-science url" to print a browser login URL.')
  return { state, started: true }
}

const findCurrentState = async (options, deps = DEFAULT_DEPS) => {
  let firstLiveState
  const state = await deps.findServiceState({
    override: options.configRoot,
    accept: async (candidate) => {
      if (!deps.isAlive(candidate.pid)) {
        return false
      }
      firstLiveState ??= candidate
      return healthCheck(candidate, deps)
    }
  })
  // Keep a live but unhealthy candidate when none passed: stop must still authenticate its shutdown
  // or fail, rather than claim that an unreachable process has already stopped.
  return state ?? firstLiveState
}

const sameServiceInstance = (observed, current) =>
  observed?.pid === current.pid &&
  observed?.port === current.port &&
  (observed?.generation === undefined ||
    current?.generation === undefined ||
    observed.generation === current.generation)

export const toAgentStopServiceResult = (result, { mode, instance } = {}) => {
  const status = result?.result ?? 'already-stopped'
  return {
    status,
    mode,
    instance: status === 'already-stopped' ? null : (instance ?? null),
    ...(result?.completionStatus ? { completionStatus: result.completionStatus } : {}),
    ...(result?.notice ? { notice: result.notice } : {})
  }
}

const restartAdmissionUnavailable = () =>
  Object.assign(
    new Error(
      'This service cannot confirm a safe restart. If Open-Science Desktop owns it, stop it from Desktop. For a standalone service, explicitly authorize a normal stop for the same Profile, which may interrupt tasks. Confirm exit before starting it again.'
    ),
    { code: 'restart_admission_unavailable' }
  )

export const stopCommand = async (options, deps = DEFAULT_DEPS) => {
  requireStandaloneStartupHandoff({ configRoot: options.configRoot, operation: 'stop' })
  const state = await findCurrentState(options, deps)
  if (!state) {
    const result = { result: 'already-stopped' }
    deps.log(options.json ? JSON.stringify(result) : 'Open-Science is not running.')
    return result
  }
  if (options.instance && !sameServiceInstance(options.instance, state)) {
    throw Object.assign(new Error('The observed service instance is no longer current.'), {
      code: 'state_conflict',
      status: 409
    })
  }
  const requestLifetime = deps.requestServiceLifetime ?? requestServiceLifetime
  const status =
    options.requireIdle || options.force
      ? await requestLifetime(state.configRoot, 'status', deps.fetch, options.signal)
      : undefined
  if (
    status &&
    (status.pid !== state.pid ||
      ((options.instance?.generation ?? options.generation) &&
        (options.instance?.generation ?? options.generation) !== status.lifetime?.generation) ||
      (options.ownerGeneration && options.ownerGeneration !== status.identity?.generation))
  )
    throw Object.assign(new Error('The observed service instance is no longer current.'), {
      code: 'state_conflict',
      status: 409
    })
  if (
    options.requireIdle &&
    status?.launch === 'cli' &&
    (status.restartAdmission === 'idle' || (options.force && status.restartAdmission === 'active'))
  ) {
    if (!options.restartStartup)
      await prepareRestartStartup(state.configRoot, status.startupOptions, deps)
    await saveRestartStartup(state.configRoot, status.startupOptions)
  }
  const service = await requestLifetime(
    state.configRoot,
    options.requireIdle
      ? options.force
        ? 'stop-for-restart'
        : 'stop-if-idle'
      : options.force
        ? 'force-stop'
        : 'stop',
    deps.fetch,
    undefined,
    status
      ? {
          pid: status.pid,
          generation: status.lifetime?.generation,
          ownerGeneration: status.identity?.generation
        }
      : undefined
  )
  if (service) {
    if (!service.lifetime.stopping) {
      const result = { result: 'keep-alive-revoked', ...service }
      deps.log(
        options.json
          ? JSON.stringify(result)
          : 'Persistent running revoked. The local service remains running while an App is connected.'
      )
      return result
    }
    if (!options.json) deps.log('Stopping the local service. Running tasks may be interrupted.')
    const confirmation = await (deps.waitForServiceStopped ?? waitForServiceStopped)(service, {
      isAlive: deps.isAlive,
      sleep: deps.sleep,
      now: deps.now,
      timeoutMs: STOP_TIMEOUT_MS,
      ...(deps.readServiceProcessBirth ? { readBirth: deps.readServiceProcessBirth } : {}),
      ...(deps.readRuntimeOwner ? { readOwner: deps.readRuntimeOwner } : {})
    })
    if (!confirmation.stopped)
      throw Object.assign(
        new Error(
          `Local service exit is not confirmed (PID ${service.pid}, generation ${service.lifetime.generation}; ${confirmation.reason}). Check the status of the same Profile.`
        ),
        { code: 'service_stop_unconfirmed', completionStatus: 'unconfirmed' }
      )
    const result = { result: 'stopped', ...service }
    deps.log(
      options.json
        ? JSON.stringify(result)
        : 'Local service stopped. Cleanup details are available in the service logs.'
    )
    return result
  }
  if (options.requireIdle) throw restartAdmissionUnavailable()
  if (options.force)
    throw Object.assign(
      new Error(
        'This older service cannot record a force-stop intent. Stop it from its App or update it first.'
      ),
      { code: 'legacy_force_stop_unsupported' }
    )
  const token = await deps.readWebToken(state.configRoot)
  // Legacy shutdown has no lifetime intent. Authenticate its actual root before any mutation.
  try {
    const bootstrap = await deps.fetch(`http://127.0.0.1:${state.port}/api/bootstrap`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
      redirect: 'error'
    })
    if (!bootstrap.ok) throw new Error(`HTTP ${bootstrap.status}`)
    const boot = await bootstrap.json()
    await (deps.verifyServiceConfigRoot ?? verifyServiceConfigRoot)(
      state.configRoot,
      boot.configRoot
    )
  } catch (cause) {
    throw Object.assign(
      new Error(
        'The older service could not prove its Config Root. Stop it from its original App or use the correct --config-root.',
        { cause }
      ),
      { code: 'service_identity_unverified' }
    )
  }
  let shutdownAccepted = false
  try {
    const response = await deps.fetch(`http://127.0.0.1:${state.port}/api/shutdown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3_000),
      redirect: 'error'
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    shutdownAccepted = true
    await response.arrayBuffer()
  } catch (error) {
    if (!options.json) deps.warn(`Graceful shutdown failed: ${error.message}`)
  }

  if (!shutdownAccepted) {
    throw new Error(
      `Could not safely stop Open-Science (PID ${state.pid}); the authenticated shutdown request was not accepted, so no process signal was sent.`
    )
  }

  const notice =
    'Shutdown requested; completion is unconfirmed because this older service protocol cannot identify the exact stopped generation. Check its original App.'
  deps.log(
    options.json
      ? JSON.stringify({ result: 'shutdown-requested', completionStatus: 'unconfirmed', notice })
      : notice
  )
  if (deps.setExitCode) deps.setExitCode(1)
  else process.exitCode = 1
  return { result: 'shutdown-requested', completionStatus: 'unconfirmed', notice }
}

export const restartCommand = async (options, deps = DEFAULT_DEPS) => {
  requireStandaloneStartupHandoff({ configRoot: options.configRoot, operation: 'restart' })
  if (options.force && !options.generation)
    throw new CliUsageError('restart --force requires --generation from status --json.')
  const state = await findCurrentState(options, deps)
  if (!state) {
    await checkRestartProfile(options.configRoot, deps)
    throw new Error('Open-Science is not running.')
  }
  const requestLifetime = deps.requestServiceLifetime ?? requestServiceLifetime
  let observed
  try {
    observed = await requestLifetime(state.configRoot, 'status', deps.fetch)
  } catch (error) {
    throw attachServiceStatusFailure(error, state.configRoot)
  }
  if (!observed?.lifetime || !observed.identity) throw restartAdmissionUnavailable()
  const instance = {
    pid: observed.pid,
    port: state.port,
    generation: observed.lifetime.generation
  }
  if (
    state.pid !== observed.pid ||
    (options.instance && !sameServiceInstance(options.instance, instance)) ||
    (options.force && instance.generation !== options.generation)
  )
    throw Object.assign(new Error('The observed service generation is no longer current.'), {
      code: 'state_conflict',
      status: 409
    })
  const refusal = {
    desktop_owned: 'service_desktop_owned',
    installation_busy: 'service_installation_busy',
    ...(!options.force ? { active: 'service_busy', unknown: 'service_activity_unknown' } : {})
  }[observed.restartAdmission]
  if (refusal)
    throw Object.assign(new Error('The local service refused the bound shutdown request.'), {
      code: refusal,
      status: 409
    })
  if (!options.force && observed.restartAdmission !== 'idle') throw restartAdmissionUnavailable()
  const restartStartup = await prepareRestartStartup(
    state.configRoot,
    observed.startupOptions,
    deps
  )
  const stopped = await stopCommand(
    {
      ...options,
      configRoot: state.configRoot,
      force: options.force === true,
      requireIdle: true,
      instance,
      ownerGeneration: observed.identity.generation,
      restartStartup,
      open: false
    },
    { ...deps, log: () => {}, warn: () => {} }
  )
  if (stopped.result !== 'stopped')
    throw Object.assign(
      new Error('The observed service exit was not confirmed. Check its status.'),
      {
        code: 'service_stop_unconfirmed'
      }
    )
  const started = await startCommand(
    {
      ...options,
      configRoot: state.configRoot,
      port: options.port ?? restartStartup.port,
      credentialStore: restartStartup.credentialStore,
      passwordStore: restartStartup.passwordStore,
      restartStartup,
      force: undefined,
      open: false,
      json: false
    },
    { ...deps, log: () => {}, warn: () => {} }
  )
  if (options.json) deps.log(JSON.stringify({ result: 'restarted', ...started.state }))
  else if (options.open !== false) await openLocalWeb(started.state, deps)
  return {
    result: 'restarted',
    ...started,
    stopped: toAgentStopServiceResult(stopped, {
      mode: options.force ? 'force' : 'normal',
      instance
    })
  }
}

const restartStartupFile = (configRoot) => join(configRoot, 'cli-restart-startup.json')

const saveRestartStartup = async (configRoot, startup) => {
  const file = restartStartupFile(configRoot)
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(startup), { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

const restartStartupUnavailable = () =>
  Object.assign(
    new Error(
      'Cannot restore the service startup configuration. Check the selected Profile and its startup settings.'
    ),
    { code: 'restart_startup_options_unavailable' }
  )

const parseRestartStartup = (raw) => {
  try {
    return JSON.parse(raw)
  } catch {
    throw restartStartupUnavailable()
  }
}

const prepareRestartStartup = async (configRoot, startup, deps, backend) => {
  if (
    !startup ||
    startup.host !== '127.0.0.1' ||
    !Number.isInteger(startup.port) ||
    startup.port < 0 ||
    startup.port > 65535 ||
    !['os', 'file'].includes(startup.credentialStore) ||
    (startup.credentialStore === 'file' && process.platform !== 'linux') ||
    (startup.passwordStore !== undefined &&
      (process.platform !== 'linux' || !passwordStores.includes(startup.passwordStore)))
  )
    throw restartStartupUnavailable()
  try {
    for (const path of [startup.configRoot, startup.profilePath, startup.dataRoot])
      if (typeof path !== 'string' || !isAbsolute(path) || !(await stat(path)).isDirectory())
        throw restartStartupUnavailable()
    await verifyServiceConfigRoot(configRoot, startup.configRoot)
  } catch {
    throw restartStartupUnavailable()
  }
  backend ??= await (deps.locateBackend ?? locateBackend)()
  const packaged = !backend.development
  const defaultRoot = resolveConfigRoot({ packaged, env: {} })
  const useConfigOverride =
    configRoot !== defaultRoot ||
    startup.dataRoot === join(configRoot, packaged ? 'Open-Science' : 'Open-Science-DEV')
  return { ...startup, backend, useConfigOverride }
}

const restartAgentService = async (configRoot, { mode, instance, signal }) => {
  const { stopped, state, started } = await restartCommand(
    {
      configRoot,
      force: mode === 'force',
      instance,
      generation: instance.generation,
      signal,
      open: false
    },
    {
      ...DEFAULT_DEPS,
      log: () => {},
      sleep: (ms) => delay(ms, undefined, { signal })
    }
  )
  return {
    stopped,
    started: await startLocalService({
      start: async () => ({ configRoot: state.configRoot, state, started })
    }),
    restarted: true,
    next: [{ action: 'get_service_status' }]
  }
}

export const statusCommand = async (options, deps = DEFAULT_DEPS) => {
  const state = await findCurrentState(options, deps)
  await checkMissingStateProfile(state, options, deps)
  const bootstrap = await readServiceBootstrap(state, deps)
  const running = Boolean(bootstrap)
  const unreachable = !running && state && deps.isAlive(state.pid)
  let service
  if (running) {
    try {
      service = await (deps.requestServiceLifetime ?? requestServiceLifetime)(
        state.configRoot,
        'status',
        deps.fetch
      )
    } catch (error) {
      throw attachServiceStatusFailure(error, state.configRoot)
    }
  }
  const installation = await observeCliInstallation()
  const getDigests = async () => {
    try {
      const { listMcpCapabilities } = await import('./agent-adapter.mjs')
      return Object.fromEntries(
        MCP_GROUP_IDS.map((group) => [
          group,
          mcpCapabilityDigest(listMcpCapabilities(group).map(({ name }) => name))
        ])
      )
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
  }
  const getRequirements = async () => {
    try {
      const { listMcpCapabilities } = await import('./agent-adapter.mjs')
      return Object.fromEntries(
        MCP_GROUP_IDS.map((group) => [
          group,
          [
            ...new Set(
              listMcpCapabilities(group)
                .map(({ serviceCapability }) => serviceCapability)
                .filter((value) => typeof value === 'string')
            )
          ]
        ])
      )
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
  }
  const upgrade = await describeUpgradeStatus({
    installation,
    service: {
      status: running ? 'running' : unreachable ? 'unconfirmed' : 'stopped',
      profile:
        state?.configRoot ??
        resolveConfigRoot({ packaged: !installation.development, override: options.configRoot }),
      authenticatedVersion: bootstrap?.configRoot ? authenticatedBackendVersion(bootstrap) : null,
      authenticatedCapabilities:
        bootstrap?.configRoot && Array.isArray(bootstrap.taskCapabilities)
          ? bootstrap.taskCapabilities.filter((name) => typeof name === 'string')
          : undefined,
      platform: bootstrap?.platform,
      verifiedInstance:
        service?.pid === state?.pid &&
        service?.identity &&
        service.lifetime?.generation &&
        (state?.generation === undefined || state.generation === service.lifetime.generation)
          ? { pid: service.pid, port: state.port, generation: service.lifetime.generation }
          : null
    },
    capabilityDigests: await getDigests(),
    capabilityRequirements: await getRequirements(),
    checkUpdates: options.checkUpdates,
    registryFetch: deps.registryFetch
  })
  if (options.json) {
    deps.log(
      JSON.stringify(
        running
          ? {
              upgrade,
              running: true,
              ...state,
              pid: service?.pid ?? state.pid,
              ...(service
                ? {
                    lifetime: service.lifetime,
                    appVersion: service.identity?.version ?? state.appVersion
                  }
                : { lifetime: 'unknown' })
            }
          : unreachable
            ? { ...state, running: null, status: 'unreachable', lifetime: 'unknown', upgrade }
            : { running: false, upgrade },
        null,
        2
      )
    )
  } else if (running) {
    deps.log(`Open-Science is running (PID ${service?.pid ?? state.pid}, port ${state.port}).`)
    if (service?.identity?.version) deps.log(`Service version: ${service.identity.version}.`)
    deps.log(
      service
        ? `App sessions: ${service.lifetime.apps}; persistent running: ${service.lifetime.explicit ? 'enabled' : 'disabled'}; state: ${service.lifetime.stopping ? 'stopping' : 'running'}. Known task activity: query run status; this is not an idle guarantee.`
        : 'Service holds: unknown (older service).'
    )
  } else if (unreachable) {
    deps.log(
      `Local service status is unknown (PID ${state.pid}, port ${state.port}). The process is alive but did not respond. App sessions and persistent running are unknown.`
    )
  } else {
    deps.log('Open-Science is not running.')
  }
  if (!options.json) {
    deps.log(
      `Selected CLI: ${upgrade.installation.version ?? 'unknown'} (${upgrade.installation.cliPath}). Backend: ${upgrade.backend.version ?? 'unknown'}.`
    )
    if (upgrade.compatibility === 'backend_older') deps.log('Restart this Profile when safe.')
    if (upgrade.compatibility === 'backend_newer')
      deps.log('Update the host’s CLI/MCP installation.')
    if (options.checkUpdates)
      deps.log(`Registry latest: ${upgrade.registry.latest ?? 'unavailable'}.`)
  }
  if (!running) {
    if (deps.setExitCode) deps.setExitCode(1)
    else process.exitCode = 1
  }
}

export const urlCommand = async (options, deps = DEFAULT_DEPS) => {
  const state = await findCurrentState(options, deps)
  if (!(await healthCheck(state, deps))) throw new Error('Open-Science is not running.')
  if (options.project || options.session) {
    if (!options.project || !options.session)
      throw new CliUsageError('--project and --session must be supplied together.')
    const client = await deps.connect({ configRoot: state.configRoot })
    const target = {
      projectId: options.project,
      sessionId: options.session
    }
    const url = await authenticatedSessionUrl(client, target, {
      installation: await observeCliInstallation()
    })
    deps.log(url.href)
    return { ...target, url: url.href, requiresLogin: false, access: 'local' }
  }
  deps.log(await authenticatedUrl(state, deps))
}

const persistRunRequest = async ({ profile, requestId, projectId, sessionId }) => {
  const directory = join(profile, 'agent-run-requests')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid recovery directory.')
  const path = join(directory, `${requestId}.json`)
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(`${JSON.stringify({ requestId, profile, projectId, sessionId })}\n`)
    await file.sync()
  } finally {
    await file.close()
  }
  // Persist the directory entries before the service can admit the request.
  if (process.platform !== 'win32') {
    for (const current of [directory, profile]) {
      const entry = await open(current, 'r')
      try {
        await entry.sync()
      } finally {
        await entry.close()
      }
    }
  }
  return path
}

const TASK_DEPS = {
  connect: (options) => connectToOpenScience(options),
  readFile: (path) => readFile(path, 'utf8'),
  readBinaryFile: (path) => readFile(path),
  readStdin: () => readStreamText(process.stdin),
  persistRunRequest,
  log: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  stdinIsTTY: process.stdin.isTTY,
  stderrIsTTY: process.stderr.isTTY,
  readComputePassword: (target) => readComputePassword(target),
  setExitCode: (code) => {
    process.exitCode = code
  },
  checkMcpDependency
}

export const repairMcpCommand = async (options, deps = TASK_DEPS) => {
  if (!options.configRoot) throw new CliUsageError('--profile is required for repair mcp.')
  const result = await (deps.repairMcp ?? repairMcp)({ profile: options.configRoot })
  if (result.status === 'failed') deps.setExitCode?.(1)
  deps.log(
    options.json
      ? JSON.stringify(result)
      : `${result.status}: ${result.error?.message ?? 'MCP is ready.'}`
  )
  return result
}

const outputValue = (value, options, deps) => {
  if (options.json || options.jsonl) deps.log(JSON.stringify(value))
  else if (Array.isArray(value)) {
    for (const item of value) {
      deps.log(
        `${item.id ?? item.downloadId}\t${item.name ?? item.title ?? item.path ?? ''}`.trimEnd()
      )
    }
  } else {
    deps.log(
      typeof value === 'string'
        ? value
        : [value.id, value.name ?? value.title ?? value.status ?? value.path]
            .filter(Boolean)
            .join('\t') || JSON.stringify(value)
    )
  }
}

const printComputeHostKeyRecovery = (recovery, deps) => {
  deps.warn(recovery.message)
  if (recovery.terminal) {
    const { executable, argv } = recovery.terminal
    deps.warn(`Verify in your terminal: ${[executable, ...argv].join(' ')}`)
  }
}

const outputComputePasswordHandoff = (handoff, options, deps) => {
  if (handoff.status !== 'failed') {
    outputValue(handoff, options, deps)
    return
  }
  deps.setExitCode(1)
  if (options.json || options.jsonl) {
    outputValue(handoff, options, deps)
    return
  }
  const code = /^[a-z][a-z0-9_]{1,63}$/u.test(handoff.errorCode ?? '')
    ? handoff.errorCode
    : 'request_failed'
  deps.warn(`SSH password handoff failed (${code}).`)
  const recovery = computeHostKeyRecovery(code, handoff, {
    afterVerification: { action: 'set_compute_host_password', newHandoff: true }
  })
  if (recovery) {
    printComputeHostKeyRecovery(recovery, deps)
  } else if (code === 'authentication_failed') {
    deps.warn('Verify the SSH username and password, then request a new handoff.')
  } else {
    deps.warn('Check the cause before requesting a new handoff. This handoff has already failed.')
  }
}

const readPrompt = async (options, deps) => {
  const sources = [options.prompt !== undefined, options.promptFile !== undefined].filter(Boolean)
  if (sources.length > 1) throw new CliUsageError('Use only one of --prompt or --prompt-file.')
  if (options.prompt !== undefined) return options.prompt.trim()
  if (options.promptFile !== undefined) return (await deps.readFile(options.promptFile)).trim()
  if (deps.stdinIsTTY) {
    throw new CliUsageError('Provide --prompt, --prompt-file, or pipe a prompt on stdin.')
  }
  return (await deps.readStdin()).trim()
}

const validateAgentContext = (value) => {
  const context = value.trim()
  if (!context) throw new CliUsageError('Agent Context must not be empty.')
  if (context.length > 16_000) {
    throw new CliUsageError('Agent Context must not exceed 16000 characters.')
  }
  return context
}

const readAgentContext = async (options, deps) => {
  if (options.clearAgentContext) return ''
  if (options.agentContext !== undefined) return validateAgentContext(options.agentContext)
  if (options.agentContextFile === undefined) return undefined
  let decoded
  try {
    const bytes = await deps.readBinaryFile(options.agentContextFile)
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new CliUsageError(`Agent Context file not found: ${options.agentContextFile}`)
    }
    if (error instanceof TypeError) {
      throw new CliUsageError('Agent Context file must contain valid UTF-8 text.')
    }
    throw error
  }
  return validateAgentContext(decoded)
}

const resolveCliProject = async (client, selector) => {
  const projects = await client.listProjects()
  const byId = projects.find((project) => project.id === selector)
  if (byId) return byId
  const byName = projects.filter((project) => project.name === selector)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) {
    throw new CliUsageError(`Project name is ambiguous: ${selector}. Use a project ID.`)
  }
  throw new OpenScienceApiError(`Project not found: ${selector}`, { code: 'project_not_found' })
}

const resolveCliProjectId = async (client, selector) =>
  (await resolveCliProject(client, selector)).id

const emitRunEvent = (event, options, deps) => {
  if (options.jsonl) {
    deps.log(JSON.stringify(event))
  } else if (event.type === 'stream.resync-required') {
    deps.warn(
      'Run event history could not be fully replayed. Final Run state will still be read from Open-Science.'
    )
  } else if (event.type === 'run.progress') {
    if (event.data?.heartbeat) {
      const seconds = Math.max(1, Math.round((event.data.elapsedMs ?? 0) / 1_000))
      const subject =
        event.data.phase === 'provider-accepted' ? 'the first provider output' : 'the provider'
      deps.log(`Still waiting for ${subject} (${seconds}s elapsed).`)
      return
    }
    const message = {
      accepted: 'Run accepted.',
      'session-ready': 'Session ready.',
      'prompt-dispatched': 'Prompt dispatched to the agent.',
      'provider-accepted': 'Provider accepted the prompt.',
      'first-visible-output': 'First provider output received.'
    }[event.data?.phase]
    if (message) deps.log(message)
  } else if (event.type === 'permission.requested') {
    const notice = {
      notebook_code_review_required: 'Notebook code review is pending.',
      notebook_runtime_review_required:
        'Notebook environment approval is pending. This does not mean the environment is missing.'
    }[event.data?.reasonCode]
    deps.warn(
      `${notice ?? 'Run is waiting for approval.'} Use list_interactions with this Run ID to review the request.`
    )
  } else if (
    event.type === 'run.event' &&
    event.data?.planProjection?.lifecycle === 'awaiting_approval'
  ) {
    deps.warn('Run is waiting for Plan approval.')
  } else if (
    event.type === 'run.event' &&
    event.data?.kind !== 'message' &&
    (event.data?.title || event.data?.text)
  ) {
    deps.log(event.data.title ?? event.data.text)
  }
}

const isEventForRun = (event, run) => {
  const runId = event?.runId ?? event?.data?.runId
  if (runId) return runId === run.runId
  const sessionId = event?.sessionId ?? event?.data?.sessionId
  return !sessionId || sessionId === run.sessionId
}

const streamRunEvents = async (eventStream, runRef, options, deps, signal) => {
  try {
    for await (const event of eventStream) {
      if (!runRef.current) {
        if (runRef.pending.length < 256) runRef.pending.push(event)
        continue
      }
      if (!isEventForRun(event, runRef.current)) continue
      emitRunEvent(event, options, deps)
    }
  } catch (error) {
    if (!signal.aborted) throw error
  }
}

const agentConfigurationPatch = (options) => {
  const present =
    options.provider !== undefined ||
    options.model !== undefined ||
    options.providerDefaultModel ||
    options.reasoningEffort !== undefined
  if (!present) return undefined
  return {
    ...(options.provider !== undefined ? { providerId: options.provider } : {}),
    ...(options.model !== undefined
      ? { model: options.model }
      : options.providerDefaultModel
        ? { model: null }
        : {}),
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {})
  }
}

const computeHostsPatch = (options, current = { enabled: [], selected: [] }) => {
  if (options.clearComputeHosts) return { enabled: [], selected: [] }
  if (options.computeHosts === undefined && options.enabledComputeHosts === undefined) {
    return undefined
  }
  const selected = options.computeHosts ?? current.selected
  const enabled = [...(options.enabledComputeHosts ?? current.enabled), ...selected].filter(
    (value, index, values) => values.indexOf(value) === index
  )
  return { enabled, selected }
}

const agentComputeHostFields = ({ enabled, selected }) => ({
  enabledComputeHostIds: enabled,
  selectedComputeHostIds: selected
})

const modelRouting = (options, prefix) => {
  const inherit = options[`${prefix}Inherit`]
  const providerId = options[`${prefix}Provider`]
  const model = options[`${prefix}Model`]
  const reasoningEffort = options[`${prefix}Effort`]
  if (inherit) {
    if (providerId !== undefined || model !== undefined || reasoningEffort !== undefined) {
      throw new CliUsageError(
        `--${prefix}-inherit cannot be combined with fixed ${prefix} routing options.`
      )
    }
    return { mode: 'inherit' }
  }
  if (providerId === undefined && model === undefined && reasoningEffort === undefined) {
    return undefined
  }
  if (!providerId || !model) {
    throw new CliUsageError(
      `--${prefix}-provider and --${prefix}-model are required for fixed routing.`
    )
  }
  return { mode: 'fixed', providerId, model, reasoningEffort: reasoningEffort ?? 'default' }
}

const assertNoClearConflict = (clear, present, label) => {
  if (clear && present) throw new CliUsageError(`Cannot set and clear ${label} together.`)
}

const runAgentCommand = async ({ command, subcommand, positionals = [], options }, deps) => {
  const { AgentError, invokeAgentCapability, listMcpCapabilities } =
    await import('./agent-adapter.mjs')
  const { version } = await readCliMetadata()
  const mcpCapabilityDigests = Object.fromEntries(
    MCP_GROUP_IDS.map((group) => [
      group,
      mcpCapabilityDigest(listMcpCapabilities(group).map(({ name }) => name))
    ])
  )
  const startService = async (signal) => {
    const launchDeps = {
      ...DEFAULT_DEPS,
      log: () => {},
      sleep: (ms) => delay(ms, undefined, { signal }),
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          signal:
            signal && init?.signal
              ? AbortSignal.any([signal, init.signal])
              : (signal ?? init?.signal)
        })
    }
    const { state } = await startCommand(
      { configRoot: options.configRoot, open: false, defaultPort: 0, signal },
      launchDeps
    )
    return { configRoot: state.configRoot, state, started: true }
  }
  const stopService = async ({ mode, instance, requireIdle, signal } = {}) => {
    const result = await stopCommand(
      {
        configRoot: options.configRoot,
        force: mode === 'force',
        json: true,
        signal,
        instance,
        requireIdle
      },
      {
        ...DEFAULT_DEPS,
        log: () => {},
        sleep: (ms) => delay(ms, undefined, { signal })
      }
    )
    return toAgentStopServiceResult(result, { mode, instance })
  }
  const [operand] = positionals
  if (command === 'doctor') {
    const dependency = await deps.checkMcpDependency()
    if (!dependency.available)
      throw createMcpDependencyError({
        configRoot: options.configRoot,
        installation: (await findMcpInstallation())?.kind ?? 'unknown'
      })
  }
  let name
  let input
  if (command === 'doctor') {
    name = 'doctor'
    input = {
      ...(options.sourcePath ? { sourcePath: resolve(options.sourcePath) } : {}),
      ...(options.expectedProfile ? { expectedProfile: resolve(options.expectedProfile) } : {})
    }
  } else if (subcommand === 'list') {
    name = 'list_capabilities'
    input = { group: operand, checkService: options.checkService }
  } else if (!options.checkService && subcommand === 'describe' && operand) {
    name = 'describe_capability'
    input = { name: operand }
  } else if (!options.checkService && subcommand === 'call' && operand) {
    name = operand
    const text = deps.stdinIsTTY ? '' : (await deps.readStdin()).trim()
    try {
      input = text ? JSON.parse(text) : {}
    } catch {
      throw new AgentError('invalid_request')
    }
  } else {
    throw new AgentError('invalid_request', {
      message: 'Use tools list, tools describe <name>, or tools call <name>.',
      next: [{ action: 'show_help', executable: 'open-science', argv: ['tools', '--help'] }]
    })
  }
  const result = await invokeAgentCapability(name, input, {
    exposure: 'cli',
    configRoot: options.configRoot,
    connect: deps.connect,
    mcpVersion: version,
    mcpCapabilityDigests,
    startService,
    stopService,
    restartService: (request) => restartAgentService(options.configRoot, request)
  })
  deps.log(JSON.stringify({ result: result ?? null }))
}

const readProviderKey = (target) =>
  new Promise((resolve) => {
    // Readline handles terminal editing and Ctrl+C. Its output, including the typed line, is discarded.
    const output = new Writable({ write: (_chunk, _encoding, done) => done() })
    const prompt = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 })
    let key
    prompt.once('close', () => {
      process.stderr.write('\n')
      resolve(key)
    })
    prompt.once('SIGINT', () => prompt.close())
    prompt.once('line', (line) => {
      key = line.trim()
      prompt.close()
    })
    process.stderr.write(
      `Profile: ${JSON.stringify(target.profile)}\n` +
        `Provider: ${JSON.stringify(target.name ?? target.vendorId ?? 'Custom API provider')}\n` +
        `Model: ${JSON.stringify(target.model)} (${target.protocol})\n` +
        `Endpoint: ${JSON.stringify(target.endpoint)}\n` +
        'Enter API key (input hidden): '
    )
  })

const readComputePassword = (target) =>
  new Promise((resolve) => {
    const output = new Writable({ write: (_chunk, _encoding, done) => done() })
    const prompt = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 })
    let password
    prompt.once('close', () => {
      process.stderr.write('\n')
      resolve(password)
    })
    prompt.once('SIGINT', () => prompt.close())
    prompt.once('line', (line) => {
      password = line
      prompt.close()
    })
    process.stderr.write(
      `Profile: ${JSON.stringify(target.profile)}\n` +
        `Compute Host: ${JSON.stringify(target.providerId ?? target.sshAlias ?? target.address)}\n` +
        'Enter SSH password (input hidden): '
    )
  })

export const runTaskCommand = async (parsed, dependencies = {}) => {
  const deps = { ...TASK_DEPS, ...dependencies }
  const { command, subcommand, positionals = [], options } = parsed
  if (command === 'repair' && subcommand === 'mcp') return repairMcpCommand(options, deps)
  if (command === 'doctor' || command === 'tools') return runAgentCommand(parsed, deps)
  if (command === 'provider' && subcommand === 'setup') {
    if (!deps.stdinIsTTY || !process.stderr.isTTY)
      throw new CliUsageError(
        'Run provider setup in your interactive terminal so the key can be entered without echo.'
      )
    const { saveProviderInTerminal } = await import('./agent-adapter.mjs')
    const result = await saveProviderInTerminal(
      {
        encodedDraft: options.providerDraft,
        providerId: positionals[0],
        protocol: options.providerProtocol
      },
      {
        configRoot: options.configRoot,
        getClient: () => deps.connect({ configRoot: options.configRoot })
      },
      readProviderKey
    )
    if (options.json) deps.log(JSON.stringify({ result }))
    else deps.log('Provider saved and verified. Return to your Agent to check the active model.')
    return
  }
  const client = await deps.connect({ configRoot: options.configRoot })
  const call = async (name, input = {}, signal) => {
    const { invokeAgentCapability } = await import('./agent-adapter.mjs')
    return invokeAgentCapability(name, input, {
      exposure: 'cli',
      configRoot: options.configRoot,
      signal,
      connect: async () => client
    })
  }

  if (command === 'session' && subcommand === 'open') {
    if (!options.project || !options.session)
      throw new CliUsageError('--project and --session are required.')
    const projectId = await resolveCliProjectId(client, options.project)
    outputValue(
      await call('open_session', { projectId, sessionId: options.session }),
      options,
      deps
    )
    return
  }
  if (command === 'project' && subcommand === 'file') {
    if (positionals[0] === 'status') {
      if (positionals.length !== 1 || !options.requestId)
        throw new CliUsageError('Use project file status --request-id <id>.')
      outputValue(
        await call('get_project_file_upload', { requestId: options.requestId }),
        options,
        deps
      )
      return
    }
    if (positionals[0] !== 'upload' || !positionals[1])
      throw new CliUsageError('Use project file upload <absolute-path>.')
    if (!options.project || !options.session || !options.requestId)
      throw new CliUsageError('--project, --session and --request-id are required.')
    const projectId = await resolveCliProjectId(client, options.project)
    outputValue(
      await call('upload_project_file', {
        projectId,
        sessionId: options.session,
        sourcePath: positionals[1],
        requestId: options.requestId
      }),
      options,
      deps
    )
    return
  }

  if (command === 'compute' && subcommand === 'host') {
    const action = positionals[0] ?? 'list'
    if (action === 'list') {
      outputValue(await call('list_compute_hosts', {}), options, deps)
      return
    }
    if (action === 'test' || action === 'remove') {
      if (!options.providerId) throw new CliUsageError('--provider-id is required.')
      const result = await call(action === 'test' ? 'test_compute_host' : 'remove_compute_host', {
        providerId: options.providerId
      })
      const recovery = result.next?.find(({ action }) => action === 'verify_ssh_host_key')
      if (recovery) deps.setExitCode(1)
      if (recovery && !options.json && !options.jsonl) {
        deps.warn(`SSH connection test failed (${recovery.code}).`)
        printComputeHostKeyRecovery(recovery, deps)
      } else {
        outputValue(result, options, deps)
      }
      return
    }
    if (action === 'set-password') {
      if (!options.handoffId) throw new CliUsageError('--handoff-id is required.')
      const handoff = await client.getComputeHostPasswordHandoff(options.handoffId)
      if (handoff.status !== 'pending') {
        outputComputePasswordHandoff(handoff, options, deps)
        return
      }
      if (!deps.stdinIsTTY || !deps.stderrIsTTY)
        throw new CliUsageError(
          'Run compute host set-password in an interactive terminal so the password can be entered without echo.'
        )
      const passwordRequired =
        handoff.action !== 'change' || handoff.authenticationMode === 'password'
      const password = passwordRequired
        ? await deps.readComputePassword({
            profile: client.configRoot ?? options.configRoot,
            providerId: handoff.providerId ?? handoff.sshAlias
          })
        : undefined
      if (passwordRequired && !password) throw new CliUsageError('SSH password cannot be empty.')
      outputComputePasswordHandoff(
        await client.submitComputeHostPassword(options.handoffId, password),
        options,
        deps
      )
      return
    }
    if (action === 'handoff') {
      throw new CliUsageError(
        'Use tools call set_compute_host_password --json to create a hidden password handoff.'
      )
    }
    if (action === 'add' || action === 'update') {
      const request = {
        ...(options.providerId === undefined ? {} : { providerId: options.providerId }),
        ...(options.sshAlias === undefined ? {} : { sshAlias: options.sshAlias }),
        ...(options.address === undefined ? {} : { address: options.address }),
        ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
        ...(options.user === undefined ? {} : { user: options.user }),
        ...(options.identityFile === undefined ? {} : { identityFile: options.identityFile }),
        ...(options.hostPort === undefined ? {} : { port: options.hostPort }),
        ...(options.executionMode === undefined ? {} : { executionMode: options.executionMode })
      }
      outputValue(await call('save_compute_host', request), options, deps)
      return
    }
    throw new CliUsageError('Use compute host list, add, update, set-password, test, or remove.')
  }

  if (command === 'runtime' && subcommand === 'list') {
    const runtimes = await client.listRuntimes()
    if (options.json) {
      deps.log(JSON.stringify(runtimes))
    } else {
      deps.log('FRAMEWORK\tSTATUS\tVERSION\tSOURCE')
      for (const runtime of runtimes) {
        deps.log(
          `${runtime.framework}\t${runtime.status}\t${runtime.version ?? '-'}\t${runtime.source ?? '-'}`
        )
      }
    }
    return
  }

  if (command === 'cli' && subcommand === 'install') {
    outputValue(await client.installCli(), options, deps)
    return
  }
  if (
    command === 'runtime' ||
    command === 'provider' ||
    (command === 'connector' && subcommand === 'configure')
  ) {
    const readSecret = (name) => {
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
        throw new CliUsageError('Name a credential environment variable.')
      const key = (dependencies.env ?? process.env)[name]?.trim()
      if (!key) throw new CliUsageError('The credential environment variable is empty.')
      return key
    }
    let request
    if (
      command === 'provider' &&
      subcommand === 'add' &&
      options.providerType === 'official' &&
      options.vendor === 'openai' &&
      options.model
    ) {
      request = { action: 'provider', key: readSecret(options.apiKeyEnv), model: options.model }
    } else if (command === 'runtime' && subcommand === 'install' && positionals[0] === 'codex') {
      request = { action: 'runtime' }
    } else if (command === 'connector' && positionals[0] === 'literature')
      request = { action: 'openalex', key: readSecret(options.openAlexKeyEnv) }
    else
      throw new CliUsageError(
        'Supported setup commands: runtime install codex; provider add --type official --vendor openai --model <id> --api-key-env <ENV>; connector configure literature --openalex-key-env <ENV>.'
      )
    const result = await client.bootstrap(request, { timeoutMs: options.timeoutMs ?? 600_000 })
    if (!result.ok)
      throw Object.assign(new Error(`Setup failed: ${result.code}.`), { code: result.code })
    outputValue(result, options, deps)
    return
  }

  if (command === 'connector' || command === 'credential') {
    const id = positionals[0]
    const actions =
      command === 'connector'
        ? ['list', 'show', 'enable', 'disable', 'add', 'update', 'remove', 'test']
        : ['list', 'add', 'update']
    if (!actions.includes(subcommand))
      throw new CliUsageError(`Unknown command: ${command} ${subcommand ?? ''}`)
    if (!['list', 'add'].includes(subcommand) && !id) throw new CliUsageError('An ID is required.')
    let input
    if (subcommand === 'add' || subcommand === 'update') {
      if (deps.stdinIsTTY)
        throw new CliUsageError('Pipe a JSON configuration object through stdin.')
      try {
        input = JSON.parse(await deps.readStdin())
      } catch {
        throw new CliUsageError('Stdin must contain a valid JSON configuration object.')
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new CliUsageError('Stdin must contain a JSON configuration object.')
      }
    }
    let result
    if (command === 'credential') {
      if (subcommand === 'list') result = await client.listCredentials()
      else if (subcommand === 'add') result = await client.createCredential(input)
      else result = await client.updateCredential(id, input)
    } else {
      if (subcommand === 'list') result = await client.listConnectors()
      else if (subcommand === 'show') result = await client.getConnector(id)
      else if (subcommand === 'enable' || subcommand === 'disable')
        result = await client.setConnectorEnabled(id, subcommand === 'enable')
      else if (subcommand === 'add') result = await client.addConnector(input)
      else if (subcommand === 'update') result = await client.updateConnector(id, input)
      else if (subcommand === 'remove') result = await client.removeConnector(id)
      else result = await client.testConnector(id)
    }
    // Preserve every safe status/configuration field in both output formats.
    deps.log(JSON.stringify(result, null, options.json ? undefined : 2))
    if (
      !options.json &&
      command === 'connector' &&
      ['add', 'update', 'remove', 'enable', 'disable'].includes(subcommand)
    ) {
      deps.log(
        'Connector settings saved. Existing session refresh follows the configured agent framework; start a new session if its tool list is unchanged.'
      )
    }
    if (subcommand === 'test' && result?.success === false) deps.setExitCode(1)
    return
  }

  if (command === 'project' && subcommand === 'list') {
    outputValue(await call('list_projects'), options, deps)
    return
  }
  if (command === 'project' && subcommand === 'create') {
    const name = positionals.join(' ').trim()
    if (!name) throw new CliUsageError('Project name is required.')
    const agentContext = await readAgentContext(options, deps)
    outputValue(
      await call('create_project', {
        name,
        description: options.description,
        ...(agentContext === undefined ? {} : { agentContext })
      }),
      options,
      deps
    )
    return
  }
  if (command === 'project' && subcommand === 'update') {
    const selector = positionals.join(' ').trim()
    if (!selector) throw new CliUsageError('Project id or name is required.')
    const agentContext = await readAgentContext(options, deps)
    if (
      options.name === undefined &&
      options.description === undefined &&
      agentContext === undefined
    ) {
      throw new CliUsageError('Project update requires at least one field.')
    }
    const project = await resolveCliProject(client, selector)
    outputValue(
      await call('update_project', {
        projectId: project.id,
        expectedUpdatedAt: project.updatedAt,
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.description === undefined ? {} : { description: options.description }),
        ...(agentContext === undefined
          ? {}
          : { agentContext: agentContext === '' ? null : agentContext })
      }),
      options,
      deps
    )
    return
  }
  if (command === 'project' && subcommand === 'session-defaults') {
    const action = positionals[0]
    const selector = positionals.slice(1).join(' ').trim()
    if (!selector) throw new CliUsageError('Project id or name is required.')
    const project = await resolveCliProject(client, selector)
    const current = await call('get_project_session_defaults', { projectId: project.id })
    if (action === 'show') {
      outputValue(current, options, deps)
      return
    }
    if (action !== 'update') {
      throw new CliUsageError('Use project session-defaults show or update.')
    }
    const agent = agentConfigurationPatch(options)
    assertNoClearConflict(options.clearProvider, agent !== undefined, 'the provider default')
    assertNoClearConflict(
      options.clearApprovalProfile,
      options.approvalProfile !== undefined,
      'the approval profile default'
    )
    assertNoClearConflict(
      options.clearAutoReview,
      options.autoReviewEnabled !== undefined,
      'the auto-review default'
    )
    assertNoClearConflict(
      options.clearMemory,
      options.memoryEnabled !== undefined,
      'the Memory default'
    )
    assertNoClearConflict(
      options.clearDelegation,
      options.delegation !== undefined,
      'the delegation default'
    )
    assertNoClearConflict(
      options.clearSpecialist,
      options.specialist !== undefined,
      'the Specialist default'
    )
    const computeHosts = computeHostsPatch(options, current.configured.computeHosts)
    const patch = {
      ...(options.clearProvider ? { clearAgentConfiguration: true } : agent),
      ...(options.clearApprovalProfile
        ? { permissionProfile: null }
        : options.approvalProfile !== undefined
          ? { permissionProfile: options.approvalProfile }
          : {}),
      ...(options.clearAutoReview
        ? { autoReviewEnabled: null }
        : options.autoReviewEnabled !== undefined
          ? { autoReviewEnabled: options.autoReviewEnabled }
          : {}),
      ...(options.clearMemory
        ? { memoryEnabled: null }
        : options.memoryEnabled !== undefined
          ? { memoryEnabled: options.memoryEnabled }
          : {}),
      ...(options.clearDelegation
        ? { delegationPolicy: null }
        : options.delegation !== undefined
          ? { delegationPolicy: options.delegation }
          : {}),
      ...(options.clearSpecialist
        ? { specialistId: null }
        : options.specialist !== undefined
          ? { specialistId: options.specialist }
          : {}),
      ...(options.clearComputeHosts
        ? { clearComputeHosts: true }
        : computeHosts && agentComputeHostFields(computeHosts))
    }
    if (Object.keys(patch).length === 0) {
      throw new CliUsageError('Project Session defaults update requires at least one field.')
    }
    outputValue(
      await call('update_project_session_defaults', {
        projectId: project.id,
        expectedUpdatedAt: current.updatedAt,
        ...patch
      }),
      options,
      deps
    )
    return
  }
  if (command === 'session' && subcommand === 'status') {
    const sessionId = positionals[0]
    if (!sessionId) throw new CliUsageError('Session id is required.')
    outputValue(await call('get_session', { sessionId }), options, deps)
    return
  }
  if (command === 'session' && subcommand === 'film') {
    const [action, sessionId] = positionals
    if (!sessionId || !['status', 'generate', 'cancel', 'export'].includes(action))
      throw new CliUsageError(
        'Use session film generate, status, cancel or export with a Session ID.'
      )
    const scope = {
      sessionId,
      ...(options.project && { projectId: await resolveCliProjectId(client, options.project) }),
      ...(options.branchId && { branchId: options.branchId }),
      ...(options.mode && { mode: options.mode })
    }
    if (action !== 'export' && (options.filmId || options.output || options.resolution))
      throw new CliUsageError('Film output options require session film export.')
    let result
    if (action === 'export') {
      if (!options.output || !options.filmId)
        throw new CliUsageError('Provide --film-id and --output.')
      const outputPath = resolve(options.output)
      result = await call('export_session_film', {
        ...scope,
        filmId: options.filmId,
        outputPath,
        format: extname(outputPath).toLowerCase().slice(1),
        ...(options.resolution && { resolution: options.resolution })
      })
    } else if (action === 'cancel') {
      const observed = await call('get_session_film', scope)
      if (
        !observed.progress ||
        ['completed', 'cancelled', 'failed'].includes(observed.progress.phase)
      )
        throw new CliUsageError('No Film generation is active in this scope.')
      result = await call('cancel_session_film', {
        ...scope,
        projectId: observed.projectId,
        branchId: observed.branchId,
        mode: observed.mode,
        expectedStartedAt: observed.progress.startedAt
      })
    } else
      result = await call(
        action === 'generate' ? 'generate_session_film' : 'get_session_film',
        scope
      )
    outputValue(result, options, deps)
    return
  }
  if (command === 'session' && subcommand === 'config') {
    const action = positionals[0]
    const sessionId = positionals[1]
    if (!sessionId) throw new CliUsageError('Session id is required.')
    if (action === 'show') {
      outputValue(await call('get_session_configuration', { sessionId }), options, deps)
      return
    }
    if (action !== 'update') throw new CliUsageError('Use session config show or update.')
    if (options.revision === undefined) throw new CliUsageError('--revision is required.')
    const current = await call('get_session_configuration', { sessionId })
    const computeHosts = computeHostsPatch(options, current.persisted.computeHosts)
    const patch = {
      ...agentConfigurationPatch(options),
      ...(options.approvalProfile !== undefined
        ? { permissionProfile: options.approvalProfile }
        : {}),
      ...(options.autoReviewEnabled !== undefined
        ? { autoReviewEnabled: options.autoReviewEnabled }
        : {}),
      ...(options.memoryEnabled !== undefined ? { memoryEnabled: options.memoryEnabled } : {}),
      ...(options.delegation !== undefined ? { delegationPolicy: options.delegation } : {}),
      ...(computeHosts && agentComputeHostFields(computeHosts))
    }
    if (Object.keys(patch).length === 0) {
      throw new CliUsageError('Session configuration update requires at least one field.')
    }
    outputValue(
      await call('update_session_configuration', {
        sessionId,
        expectedRevision: options.revision,
        ...patch
      }),
      options,
      deps
    )
    return
  }
  if (command === 'session' && subcommand === 'fork') {
    const sessionId = positionals[0]
    if (!sessionId) throw new CliUsageError('Session id is required.')
    if (!options.project) throw new CliUsageError('--project is required.')
    const projectId = await resolveCliProjectId(client, options.project)
    const result = await call('fork_session', {
      projectId,
      sessionId,
      ...(options.timeoutMs === undefined ? {} : { waitMs: options.timeoutMs })
    })
    if (options.json) deps.log(JSON.stringify({ result }))
    else outputValue(result, options, deps)
    return
  }

  if (command === 'session' && subcommand === 'export') {
    const sessionId = positionals[0]
    if (!sessionId) throw new CliUsageError('Session id is required.')
    if (!options.project) throw new CliUsageError('--project is required.')
    if (!options.output) throw new CliUsageError('--output is required.')
    const projectId = await resolveCliProjectId(client, options.project)
    const { invokeAgentCapability } = await import('./agent-adapter.mjs')
    const result = await invokeAgentCapability(
      'export_session',
      {
        projectId,
        sessionId,
        destinationPath: resolve(options.output),
        ...(options.timeoutMs === undefined ? {} : { waitMs: options.timeoutMs })
      },
      { exposure: 'cli', configRoot: options.configRoot, connect: async () => client }
    )
    if (options.json) deps.log(JSON.stringify({ result }))
    else outputValue(result, options, deps)
    return
  }
  if (command === 'session' && subcommand === 'import') {
    const packagePath = positionals[0]
    if (!packagePath) throw new CliUsageError('Session package path is required.')
    const result = await call('import_session', {
      sourcePath: resolve(packagePath),
      ...(options.project
        ? { targetProjectId: await resolveCliProjectId(client, options.project) }
        : options.newProject
          ? { newProjectName: options.newProject }
          : {}),
      ...(options.timeoutMs === undefined ? {} : { waitMs: options.timeoutMs })
    })
    if (options.json) deps.log(JSON.stringify({ result }))
    else outputValue(result, options, deps)
    return
  }
  if (command === 'notebook' && subcommand === 'release') {
    if (!options.project) throw new CliUsageError('--project is required.')
    if (!options.session) throw new CliUsageError('--session is required.')
    const projectId = await resolveCliProjectId(client, options.project)
    const current = await call('get_notebook_resources', {
      projectId,
      sessionId: options.session
    })
    const resources = current.resources ?? []
    const activeResourceIds = resources
      .filter((resource) => resource.phase === 'starting' || resource.phase === 'running')
      .map((resource) => resource.id)
    if (activeResourceIds.length || options.confirm || options.activityRevision) {
      if (
        !options.confirm ||
        !options.activityRevision ||
        options.activityRevision !== current.activityRevision
      )
        throw new CliUsageError(
          'Read get_notebook_resources, ask the user about the observed Notebook work, then pass --confirm and its --activity-revision.'
        )
    }
    if (!current.revision) {
      outputValue(current, options, deps)
      return
    }
    outputValue(
      await call('release_notebook_resources', {
        projectId,
        sessionId: options.session,
        revision: current.revision,
        ...(options.confirm
          ? {
              confirmation: {
                accepted: true,
                resourceIds: activeResourceIds,
                activityRevision: options.activityRevision
              }
            }
          : {})
      }),
      options,
      deps
    )
    return
  }
  if (command === 'settings' && subcommand === 'agent-routing') {
    const action = positionals[0]
    if (action === 'show') {
      outputValue(await client.getAgentRouting(), options, deps)
      return
    }
    if (action !== 'update') {
      throw new CliUsageError('Use settings agent-routing show or update.')
    }
    const reviewer = modelRouting(options, 'reviewer')
    const subagent = modelRouting(options, 'subagent')
    const request = {
      ...(options.framework !== undefined ? { framework: options.framework } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(subagent ? { subagent } : {})
    }
    if (Object.keys(request).length === 0) {
      throw new CliUsageError('Agent routing update requires at least one field.')
    }
    outputValue(await client.updateAgentRouting(request), options, deps)
    return
  }
  if (command === 'plan') {
    const sessionId = positionals[0]
    if (!sessionId) throw new CliUsageError('Session id is required.')
    if (subcommand === 'show') {
      outputValue(await call('get_plan', { sessionId }), options, deps)
      return
    }
    if (['approve', 'reject', 'revise'].includes(subcommand)) {
      if (!options.artifactVersion) {
        throw new CliUsageError('--artifact-version is required.')
      }
      if (options.revision === undefined) {
        throw new CliUsageError('--revision is required.')
      }
      if (!options.branchId) throw new CliUsageError('--branch is required.')
      if (subcommand === 'revise' && !options.feedback?.trim())
        throw new CliUsageError('--feedback is required.')
      outputValue(
        await call('respond_plan', {
          sessionId,
          artifactVersionId: options.artifactVersion,
          expectedRevision: options.revision,
          expectedBranchId: options.branchId,
          source: 'user_relay',
          ...(subcommand === 'revise'
            ? { feedback: options.feedback.trim() }
            : { decision: subcommand === 'approve' ? 'approved' : 'rejected' })
        }),
        options,
        deps
      )
      return
    }
  }
  if (command === 'artifacts' && subcommand === 'list') {
    const sessionId = positionals[0]
    if (!sessionId) throw new CliUsageError('Session id is required.')
    outputValue(
      await call('list_artifacts', {
        sessionId,
        timeoutMs: options.timeoutMs ?? ARTIFACT_REQUEST_TIMEOUT_MS
      }),
      options,
      deps
    )
    return
  }
  if (command === 'artifacts' && subcommand === 'download') {
    const downloadId = positionals[0]
    if (!downloadId) throw new CliUsageError('Download ID is required.')
    if (!options.session) throw new CliUsageError('--session is required.')
    outputValue(
      await call('download_artifact', {
        sessionId: options.session,
        downloadId,
        timeoutMs: options.timeoutMs ?? ARTIFACT_REQUEST_TIMEOUT_MS,
        ...(options.output ? { outputPath: resolve(options.output) } : {})
      }),
      options,
      deps
    )
    return
  }
  if (command === 'literature' && subcommand === 'search') {
    const query = positionals.join(' ').trim()
    const page = await call('search_literature', {
      ...(query ? { query } : {}),
      ...(options.project ? { projectId: await resolveCliProjectId(client, options.project) } : {}),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.offset === undefined ? {} : { offset: options.offset })
    })
    if (options.json) deps.log(JSON.stringify(page))
    else {
      for (const entry of page.entries)
        deps.log(`${entry.id}\t${entry.item?.title ?? ''}`.trimEnd())
      if (page.nextOffset !== undefined) deps.log(`More results: --offset ${page.nextOffset}`)
    }
    return
  }
  if (command === 'literature' && subcommand === 'show') {
    const itemId = positionals[0]
    if (!itemId) throw new CliUsageError('Literature item id is required.')
    const item = await call('get_literature_item', { itemId })
    if (options.json) deps.log(JSON.stringify(item))
    else deps.log(`${item.id}\t${item.item?.title ?? ''}`.trimEnd())
    return
  }
  if (command === 'literature' && subcommand === 'styles') {
    outputValue(await call('list_citation_styles'), options, deps)
    return
  }
  if (command === 'literature' && subcommand === 'format') {
    if (!positionals.length) throw new CliUsageError('At least one literature item id is required.')
    if (!options.style) throw new CliUsageError('--style is required.')
    const result = await call('format_references', {
      itemIds: positionals,
      styleId: options.style,
      locale: options.locale ?? 'en-US'
    })
    if (options.json) deps.log(JSON.stringify(result))
    else for (const { reference } of result.references) deps.log(reference)
    return
  }
  if (command === 'literature' && subcommand === 'lookup') {
    const identifier = positionals[0]
    if (!identifier)
      throw new CliUsageError('A DOI, pmid:, pmcid: or arxiv: identifier is required.')
    deps.log(JSON.stringify(await call('get_reference_metadata', { identifier })))
    return
  }
  if (command === 'literature' && subcommand === 'import') {
    const source = positionals[0]
    if (!source) throw new CliUsageError('A reference file path or - for stdin is required.')
    const content = source === '-' ? await deps.readStdin() : await deps.readFile(source)
    if (!content.trim()) throw new CliUsageError('Reference import content is empty.')
    const result = await call('import_literature', {
      mode: options.commit ? 'commit' : 'preview',
      content,
      ...(options.duplicates ? { duplicatePolicy: options.duplicates } : {}),
      ...(options.collection ? { collectionId: options.collection } : {}),
      ...(options.project ? { projectId: await resolveCliProjectId(client, options.project) } : {})
    })
    if (options.json) deps.log(JSON.stringify(result))
    else {
      for (const entry of result.entries)
        deps.log(`${entry.index}\t${entry.status}\t${entry.title}`)
      deps.log(
        result.imported
          ? `Imported ${result.imported.createdCount} new and reused ${result.imported.reusedCount} existing record(s).`
          : 'Preview only; nothing was saved. Re-run with --commit to import.'
      )
    }
    return
  }
  if (command === 'literature' && subcommand === 'add') {
    const identifier = positionals[0]
    if (!identifier)
      throw new CliUsageError('A DOI, pmid:, pmcid: or arxiv: identifier is required.')
    outputValue(await call('create_literature_item', { identifier }), options, deps)
    return
  }
  if (command === 'literature' && (subcommand === 'link' || subcommand === 'unlink')) {
    if (!positionals.length) throw new CliUsageError('At least one literature item id is required.')
    if (!options.project) throw new CliUsageError('--project is required.')
    const projectId = await resolveCliProjectId(client, options.project)
    outputValue(
      await call('update_project_literature', {
        projectId,
        itemIds: positionals,
        included: subcommand === 'link'
      }),
      options,
      deps
    )
    return
  }
  if (command === 'literature' && subcommand === 'collection') {
    const [action, ...rest] = positionals
    if (action === 'create') {
      const name = rest.join(' ').trim()
      if (!name) throw new CliUsageError('Collection name is required.')
      outputValue(
        await call('create_literature_collection', {
          name,
          ...(options.description === undefined ? {} : { description: options.description }),
          ...(options.parent === undefined ? {} : { parentId: options.parent })
        }),
        options,
        deps
      )
      return
    }
    if (action !== 'add' && action !== 'remove')
      throw new CliUsageError('Use literature collection create, add, or remove.')
    const [collectionId, ...itemIds] = rest
    if (!collectionId || !itemIds.length)
      throw new CliUsageError('Collection id and at least one literature item id are required.')
    outputValue(
      await call('update_collection_items', { collectionId, itemIds, included: action === 'add' }),
      options,
      deps
    )
    return
  }
  if (command === 'literature' && subcommand === 'status') {
    const [readingStatus, ...itemIds] = positionals
    if (!['unread', 'reading', 'read'].includes(readingStatus))
      throw new CliUsageError('Reading status must be unread, reading, or read.')
    if (!itemIds.length) throw new CliUsageError('At least one literature item id is required.')
    outputValue(await call('set_reading_status', { itemIds, readingStatus }), options, deps)
    return
  }
  if (command === 'literature' && (subcommand === 'trash' || subcommand === 'restore')) {
    if (!positionals.length) throw new CliUsageError('At least one literature item id is required.')
    outputValue(
      await call('set_literature_lifecycle', {
        itemIds: positionals,
        state: subcommand === 'trash' ? 'deleted' : 'active'
      }),
      options,
      deps
    )
    return
  }
  if (command === 'run' && subcommand === 'status') {
    const runId = positionals[0]
    if (!runId && !options.requestId) throw new CliUsageError('Run id is required.')
    outputValue(
      options.requestId
        ? await call('get_submission', { requestId: options.requestId })
        : await call('get_run', { runId }),
      options,
      deps
    )
    return
  }
  if (command === 'run' && subcommand === 'cancel') {
    const runId = positionals[0]
    if (!runId) throw new CliUsageError('Run id is required.')
    outputValue(await call('cancel_run', { runId }), options, deps)
    return
  }
  if (command === 'run') {
    const waiting = subcommand === 'wait'
    if (waiting && !positionals[0] && !options.requestId)
      throw new CliUsageError('Run id or --request-id is required.')
    if (!waiting && !options.project) throw new CliUsageError('--project is required.')
    const { AgentError } = await import('./agent-adapter.mjs')
    const { waitTimeoutMs } = await import('./agent-capabilities.mjs')
    const budget = waitTimeoutMs.safeParse(options.timeoutMs)
    if (!budget.success)
      throw new AgentError('invalid_request', {
        message: 'Use a Run wait between 1 and 30000 milliseconds.'
      })
    const timeoutMs = budget.data
    const projectId = waiting ? undefined : await resolveCliProjectId(client, options.project)
    const prompt = waiting ? undefined : await readPrompt(options, deps)
    if (!waiting && !prompt) throw new CliUsageError('Prompt is required.')
    const requestId = options.requestId ?? (waiting ? undefined : randomUUID())
    let recoveryFile
    if (!waiting && options.requestId === undefined) {
      try {
        recoveryFile = await deps.persistRunRequest({
          profile: client.configRoot ?? options.configRoot,
          requestId,
          projectId,
          sessionId: options.session
        })
      } catch {
        throw new AgentError('recovery_record_failed', {
          requestId,
          projectId,
          ...(options.session ? { sessionId: options.session } : {}),
          message: 'Could not save the request in the selected profile. No research was submitted.',
          owner: 'deployment',
          next: [{ action: 'check_profile', profile: client.configRoot ?? options.configRoot }]
        })
      }
    }
    const deadline = Date.now() + timeoutMs
    const remainingTimeout = () => Math.max(1, deadline - Date.now())
    const observation = options.wait ? AbortSignal.timeout(timeoutMs) : undefined
    let runId = waiting ? positionals[0] : undefined
    const runRef = { current: undefined, pending: [] }
    const abortController = new AbortController()
    const attachEvents = (run) => {
      if (abortController.signal.aborted) return
      runRef.current = { runId, sessionId: run.sessionId }
      for (const event of runRef.pending.splice(0)) {
        if (isEventForRun(event, runRef.current)) emitRunEvent(event, options, deps)
      }
    }
    let eventStream
    // The event stream only renders progress; waitForRun remains authoritative for the final Run
    // state, so a mid-run stream failure must not fail an otherwise-successful command.
    const warnEventFailure = (error) => {
      const message = error instanceof Error ? error.message : String(error)
      if (options.jsonl)
        deps.warn(JSON.stringify({ warning: { code: 'event_stream_stopped', message } }))
      else
        deps.warn(
          `Run event stream stopped: ${message} Final Run state will still be read from Open-Science.`
        )
    }
    let eventTask
    let result
    try {
      try {
        if (options.wait && !options.json && typeof client.events === 'function') {
          eventStream = client.events({ signal: abortController.signal })
          eventTask = Promise.resolve(eventStream.ready)
            .then(() => streamRunEvents(eventStream, runRef, options, deps, abortController.signal))
            .catch((error) => {
              if (!abortController.signal.aborted) warnEventFailure(error)
            })
        }
      } catch (error) {
        warnEventFailure(error)
      }
      let receipt = waiting
        ? undefined
        : await call(
            'start_run',
            {
              requestId,
              projectId,
              prompt,
              ...(options.cwd ? { cwd: resolve(options.cwd) } : {}),
              ...(options.session ? { sessionId: options.session } : {}),
              ...(options.approvalProfile ? { permissionProfile: options.approvalProfile } : {}),
              ...(options.skills?.length ? { skillIds: options.skills } : {}),
              ...(options.uploadVersionIds ? { uploadVersionIds: options.uploadVersionIds } : {}),
              ...(options.permissionPrompts
                ? { permissionPrompts: options.permissionPrompts }
                : {}),
              ...(options.planFirst ? { turnIntent: 'plan-first' } : {}),
              ...(options.interactionMode ? { interactionMode: options.interactionMode } : {}),
              ...(options.otelTraces ? { otelTraces: true } : {}),
              ...(options.autoReviewEnabled !== undefined
                ? { autoReviewEnabled: options.autoReviewEnabled }
                : {}),
              ...(options.specialist ? { specialist: options.specialist } : {}),
              ...(options.delegation ? { delegationPolicy: options.delegation } : {}),
              ...agentConfigurationPatch(options),
              ...(options.memoryEnabled !== undefined
                ? { memoryEnabled: options.memoryEnabled }
                : {}),
              ...(options.clearComputeHosts
                ? { enabledComputeHostIds: [], computeHostIds: [] }
                : {
                    ...(options.enabledComputeHosts !== undefined
                      ? { enabledComputeHostIds: options.enabledComputeHosts }
                      : {}),
                    ...(options.computeHosts !== undefined
                      ? { computeHostIds: options.computeHosts }
                      : {})
                  })
            },
            observation
          )
      if (options.wait && requestId && (!receipt || receipt.status === 'pending')) {
        receipt = (
          await call('wait_submission', { requestId, timeoutMs: remainingTimeout() }, observation)
        ).receipt
      }
      runId ??= receipt?.runId
      if (!options.wait || !runId) {
        if (options.json || options.jsonl)
          outputValue(
            {
              ...receipt,
              ...(recoveryFile ? { recoveryFile } : {}),
              ...(options.wait ? { timeoutMs } : {})
            },
            options,
            deps
          )
        else
          deps.log(
            `Submission ${receipt.status}: ${requestId}. Query: open-science run status --request-id ${requestId}.`
          )
        if (['failed', 'interrupted'].includes(receipt.status)) deps.setExitCode(1)
        return
      }
      if (eventStream) {
        // Read Session identity for progress independently of the authoritative wait.
        void call('get_run', { runId }, abortController.signal).then(attachEvents, () => {})
      }
      result = (await call('wait_run', { runId, timeoutMs: remainingTimeout() }, observation)).run
      if (eventStream) attachEvents(result)
    } catch (error) {
      if (!(error instanceof AgentError)) throw error
      const details = { ...error.details }
      if (requestId) details.requestId ??= requestId
      if (recoveryFile) details.recoveryFile = recoveryFile
      if (options.wait) details.timeoutMs = timeoutMs
      if (runId) {
        details.runId ??= runId
        details.completionStatus ??= 'unconfirmed'
        details.next = [{ action: 'get_run', runId }]
        if (options.cancelOnTimeout && details.code === 'timeout') {
          try {
            await call('cancel_run', { runId })
            details.message =
              'The observation timed out and cancellation was requested. Query the original Run for its final state.'
          } catch {
            details.message =
              'The observation timed out and cancellation was not confirmed. Query the original Run for its final state.'
          }
        }
      }
      throw new AgentError(details.code, details)
    } finally {
      abortController.abort()
      // Progress transports are advisory. An iterator ignoring abort must not trap CLI exit.
      let timer
      try {
        await Promise.race([
          Promise.resolve(eventTask)
            .then(() => eventStream?.return?.())
            .catch(warnEventFailure),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 1000)
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    if (options.json || options.jsonl)
      outputValue(
        {
          ...result,
          timeoutMs,
          ...(requestId ? { requestId } : {}),
          ...(recoveryFile ? { recoveryFile } : {})
        },
        options,
        deps
      )
    else if (result.attention?.kind === 'interactions') {
      deps.log(
        `Run needs a response: ${result.id}. To inspect it, pass ${JSON.stringify({ runId: result.id })} to open-science tools call list_interactions --json.`
      )
    } else if (result.status === 'completed')
      deps.log(result.output || `Run completed: ${result.id}`)
    else if (result.status === 'failed') deps.log(`Run failed: ${result.error ?? result.id}`)
    else if (result.status === 'cancelled') deps.log(`Run cancelled: ${result.id}`)
    else if (result.execution?.status === 'waiting_for_user')
      deps.log(result.execution.next?.message ?? `Notebook execution needs the user: ${result.id}`)
    else if (result.attention?.kind === 'plan-approval') {
      deps.log(
        `Run is waiting for Plan approval: open-science plan show ${result.sessionId} --json`
      )
    } else
      deps.log(
        `Submitted, not completed: ${result.id} (session ${result.sessionId}). Exiting the App may interrupt this work. Query: open-science run status ${result.id}`
      )
    if (['failed', 'cancelled'].includes(result.status)) deps.setExitCode(1)
    return
  }

  throw new CliUsageError(`Unknown command: ${[command, subcommand].filter(Boolean).join(' ')}`)
}

export const reportCliError = (error, argv = process.argv.slice(2), dependencies = {}) => {
  const deps = {
    error: (...args) => console.error(...args),
    setExitCode: (code) => {
      process.exitCode = code
    },
    ...dependencies
  }
  const agentError =
    error?.name === 'AgentError' || error?.name === 'McpDependencyError' ? error.details : undefined
  const code = agentError?.code ?? error?.code ?? 'command_failed'
  const message = error instanceof Error ? error.message : String(error)
  const exitCode =
    error?.exitCode ??
    (code === 'invalid_request' && agentError
      ? 2
      : code === 'daemon_unavailable'
        ? 3
        : [
              'project_not_found',
              'session_not_found',
              'run_not_found',
              'artifact_not_found',
              'literature_item_not_found'
            ].includes(code) || code === 'specialist_not_found'
          ? 4
          : 1)
  const hasStartupDiagnostics = [
    'startup_unconfirmed',
    'service_status_unconfirmed',
    'service_port_conflict',
    'profile_read_failed',
    'service_start_blocked',
    'service_process_exit',
    'service_cleanup_blocked',
    'host_service_start_requires_handoff'
  ].includes(code)
  if (argv.includes('--json') || argv.includes('--jsonl')) {
    deps.error(
      JSON.stringify({
        error: agentError ?? {
          code,
          message,
          ...(error?.correlationId ? { correlationId: error.correlationId } : {}),
          ...(error?.requestId ? { requestId: error.requestId } : {}),
          ...(error?.completionStatus ? { completionStatus: error.completionStatus } : {}),
          ...(error?.runId ? { runId: error.runId } : {}),
          ...(error?.recoveryFile ? { recoveryFile: error.recoveryFile } : {}),
          ...(['service_version_mismatch', 'session_browser_capability_missing'].includes(code)
            ? error.details
            : {}),
          ...(error?.code === 'startup_unconfirmed'
            ? {
                configRoot: error.configRoot,
                launcherPid: error.launcherPid,
                logPath: error.logPath,
                next: error.next
              }
            : {}),
          ...(hasStartupDiagnostics
            ? {
                ...(error?.configRoot ? { configRoot: error.configRoot } : {}),
                ...(error?.port !== undefined ? { port: error.port } : {}),
                ...(error?.phase ? { phase: error.phase } : {}),
                ...(error?.logPath ? { logPath: error.logPath } : {}),
                ...(error?.launcherPid !== undefined ? { launcherPid: error.launcherPid } : {}),
                ...(error?.causeSummary ? { causeSummary: error.causeSummary } : {}),
                ...(error?.next ? { next: error.next } : {}),
                ...(error?.handoff ? { handoff: error.handoff } : {})
              }
            : {})
        },
        exitCode
      })
    )
  } else {
    deps.error(error?.name === 'McpDependencyError' ? JSON.stringify(agentError) : message)
  }
  deps.setExitCode(exitCode)
  return exitCode
}

const commandHelp = (command, subcommand) => {
  if (!command || command === '-h' || command === '--help') return usage
  // Reuse the published command inventory rather than maintaining a second list.
  const commandPath = [command, subcommand].filter(Boolean).join(' ')
  const commands = usage
    .split('Commands:\n')[1]
    .split('\n\nOptions:')[0]
    .split('\n')
    .filter((line) => line.trimStart().startsWith(`${commandPath} `))
  if (!commands.length) throw new CliUsageError(`Unknown command: ${command}`)
  const details =
    commandPath === 'session import'
      ? `

Import behavior:
  Imports the package as a read-only Session. Use --non-interactive for automation.
  After a timeout or disconnect, query the original operation with get_package_operation.
  Import never runs the package Notebook or creates a writable Fork.`
      : ''
  return `Usage: open-science ${commandPath}${subcommand ? '' : GROUP_COMMANDS.has(command) ? ' <subcommand>' : ''} [options]

Commands:
${commands.join('\n')}

Run "open-science --help" for the complete option reference.${details}`
}

const readCliMetadata = readCliInstallation

const pathsCommand = async (options) => {
  const { development } = await readCliMetadata()
  const paths = {
    cliPath: fileURLToPath(import.meta.url),
    nodePath: process.execPath,
    startupConfigRoot: resolveConfigRoot({
      packaged: !development,
      override: options.configRoot
    }),
    discoveryConfigRoots: candidateConfigRoots({ override: options.configRoot })
  }
  console.log(
    options.json
      ? JSON.stringify(paths)
      : `CLI: ${paths.cliPath}\nNode: ${paths.nodePath}\nStartup configuration: ${paths.startupConfigRoot}\nService discovery (in order):\n${paths.discoveryConfigRoots.map((root) => `  ${root}`).join('\n')}`
  )
}

export const runCli = async (argv = process.argv.slice(2)) => {
  let parsed
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    if (
      error instanceof CliUsageError &&
      ['doctor', 'tools'].includes(argv[0]) &&
      argv.includes('--json')
    ) {
      const { AgentError } = await import('./agent-adapter.mjs')
      throw new AgentError('invalid_request')
    }
    throw error
  }
  const { command, options } = parsed
  if (options.help || !command || command === 'help' || command === '-h' || command === '--help') {
    console.log(
      commandHelp(
        command === 'help' ? parsed.positionals?.[0] : command,
        command === 'help' ? parsed.positionals?.[1] : parsed.subcommand
      )
    )
    return
  }
  if (command === 'version') {
    const { version } = await readCliMetadata()
    console.log(options.json ? JSON.stringify({ version }) : version)
  } else if (command === 'paths') await pathsCommand(options)
  else if (command === 'mcp') {
    const dependency = await checkMcpDependency()
    if (!dependency.available)
      throw createMcpDependencyError({
        configRoot: options.configRoot,
        installation: (await findMcpInstallation())?.kind ?? 'unknown'
      })
    let runResearchMcpServer
    try {
      ;({ runResearchMcpServer } = await import('./mcp.mjs'))
    } catch (error) {
      if (isMissingMcpDependency(error))
        throw createMcpDependencyError({
          configRoot: options.configRoot,
          installation: (await findMcpInstallation())?.kind ?? 'unknown'
        })
      throw error
    }
    const { version } = await readCliMetadata()
    await runResearchMcpServer({
      configRoot: options.configRoot,
      version,
      group: options.mcpGroup,
      configurationSource: process.env[MCP_CONFIG_SOURCE_ENV],
      trustStatus: process.env[MCP_TRUST_STATUS_ENV],
      restartService: (request) => restartAgentService(options.configRoot, request),
      startService: async (signal) => {
        // Let the kernel bind a free loopback port for a new MCP service. Reuse still uses the
        // authenticated profile's existing endpoint. stdout is reserved for MCP messages.
        const launchDeps = {
          ...DEFAULT_DEPS,
          log: () => {},
          sleep: (ms) => delay(ms, undefined, { signal }),
          fetch: (url, init) =>
            fetch(url, {
              ...init,
              signal:
                signal && init?.signal
                  ? AbortSignal.any([signal, init.signal])
                  : (signal ?? init?.signal)
            })
        }
        const { state } = await startCommand(
          {
            configRoot: options.configRoot,
            open: false,
            defaultPort: 0,
            signal,
            mcpVersion: version
          },
          launchDeps
        )
        return { configRoot: state.configRoot, state, started: true }
      },
      stopService: async ({ mode, instance, requireIdle, signal }) => {
        const result = await stopCommand(
          {
            configRoot: options.configRoot,
            force: mode === 'force',
            json: true,
            signal,
            instance,
            requireIdle
          },
          { ...DEFAULT_DEPS, log: () => {}, sleep: (ms) => delay(ms, undefined, { signal }) }
        )
        return toAgentStopServiceResult(result, { mode, instance })
      }
    })
  } else if (command === 'init') await initCommand(options)
  else if (command === 'start') await startCommand(options)
  else if (command === 'stop') await stopCommand(options)
  else if (command === 'restart') await restartCommand(options)
  else if (command === 'status') await statusCommand(options)
  else if (command === 'url') await urlCommand(options)
  else if (command === 'codex' && parsed.subcommand === 'login') await codexLoginCommand(options)
  else if (command === 'tools' || TASK_COMMANDS.has(command)) await runTaskCommand(parsed)
  else throw new CliUsageError(`Unknown command: ${command}\n\n${usage}`)
}

const isEntryPoint =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (isEntryPoint) {
  runCli().catch((error) => reportCliError(error))
}
