# Open-Science CLI

The `open-science` command controls the local Open-Science service and submits research tasks without
requiring browser interaction.

The [release compatibility policy](https://github.com/aipoch/open-science/blob/main/docs/compatibility.md)
defines the 1.x contract for commands, machine-readable output and exit codes.

## Installation

### From npm

Install the published [standalone CLI](https://www.npmjs.com/package/@aipoch/open-science)
with Node.js **22.13.0 or later**:

```bash
npm install --global @aipoch/open-science
open-science start --no-open
open-science url
```

The registry package installs the matching native backend, Web UI and resources through npm
optional dependencies. It runs without Electron or an installed desktop app. Supported targets
are macOS ARM64/x64, glibc Linux ARM64/x64 and Windows x64; musl Linux and Windows ARM64 are not
supported. Do not omit optional dependencies. If startup reports a missing native package, run
`npm install --global @aipoch/open-science --include=optional`.

The default Open Science Agent is built in. Open the printed authenticated URL to configure a
model provider and an optional Python/R Notebook runtime, or follow
[First-run setup](#first-run-setup) from the terminal. See the [standalone runtime guide](https://github.com/aipoch/open-science/blob/main/docs/standalone-runtime.md#linux-prerequisites)
for Linux credential storage and sandbox prerequisites.

### Locally built standalone tarball

Install the target-specific standalone tarball built with `npm run pack:backend`, using ordinary
Node >=22.13.0. It includes the backend, Web UI, resources and native dependencies; Electron and
a graphical display are not required.

```bash
npm install --global ./aipoch-open-science-VERSION.tgz # Replace VERSION with the downloaded version.
open-science start --no-open
open-science url
```

Linux secure storage requires an unlocked OS vault and user D-Bus session. See the
[standalone runtime guide](https://github.com/aipoch/open-science/blob/main/docs/standalone-runtime.md)
for build dependencies, compatibility and desktop-only capabilities.

### Desktop package launchers (including Debian/WSL)

Installing the `.deb` package registers `/usr/bin/open-science` automatically. No separate
desktop Settings interaction or `cli install` command is needed to use the launcher.
It starts or reuses the bundled ordinary Node backend without opening Electron:

```bash
sudo apt install ./open-science.deb  # Use the downloaded package's actual filename.
open-science init
open-science start --no-open
open-science url
```

The desktop shortcut continues to launch the application directly. Debian maintains the CLI entry
through upgrades and removal. Upgrades migrate only the old package-owned system alternative;
existing user launchers and unrelated manually selected alternatives are preserved. The installer
reports a conflict instead of overwriting an unmanaged `/usr/bin/open-science` file or symlink.
The desktop Settings controls manage the optional user launcher, not the
Debian-owned system entry; remove the Debian package to remove that entry.

### From other application packages

Open **Settings > General > Command line tool** in Open-Science and choose **Install command**. This
adds an `open-science` launcher to your PATH (`~/.local/bin` on macOS and Linux, or a per-user
directory added to PATH on Windows). The launcher uses the application's bundled runtime, so it does
not require a separate Node.js installation.

If the launcher directory is not yet on PATH, the Settings panel shows the line to add. Open a new
terminal after updating PATH. Choose **Uninstall command** in the same panel to remove the launcher.

### External-agent terminal flow

An external agent can complete a package hand-off from a terminal after the standalone npm install:

```bash
npm install --global @aipoch/open-science
open-science init
open-science start --no-open
open-science session import /absolute/path/to/research.science \
  --new-project "Imported research" --non-interactive --json
open-science url
```

Give the user the URL printed by `open-science url`. It contains the local authentication token and
must be treated as private. The import command validates the `.science` package and creates a
read-only imported Session before the URL is returned. A writable continuation requires
`open-science session fork` after import.

WinGet installs the desktop application and registers the bundled `open-science` command for the
current Windows user. The installer keeps the command available across upgrades and removes it on
uninstall. Run the complete hand-off from PowerShell with

```powershell
winget install --id AIPOCH.Open-Science --exact --source winget `
  --accept-source-agreements --accept-package-agreements --silent --disable-interactivity

# Refresh this shell because the installer updates the user PATH after winget exits.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
  [Environment]::GetEnvironmentVariable('Path', 'User')

open-science init
open-science start --no-open
open-science session import C:\path\to\research.science `
  --new-project 'Imported research' --non-interactive --json
$url = open-science url
Start-Process $url
$url
```

The final command prints the authenticated URL after opening it in the default browser so an agent
can return the same URL to the user. The URL contains a local authentication token and must be
treated as private. The import command validates the `.science` package and creates a read-only
imported Session before the URL is returned. A writable continuation requires
`open-science session fork` after import.

### From a source checkout

Replace `open-science` in the examples below with:

```bash
node packages/open-science/cli.mjs
```

## Local information and help

These commands work without starting or connecting to the service:

```bash
open-science --version
open-science -v
open-science version --json
open-science help
open-science help run
open-science paths --json
open-science paths --profile /absolute/path/to/profile
```

`--version`, `-v`, and `version` print the invoked CLI's application version, including any
nightly suffix. `version --json` prints `{ "version": "..." }`. Source checkouts use the root
application version; installed distributions use their own release metadata. This is not the
version of a running service. The version flags are standalone commands, not options for `run`,
`start`, or other commands.

`help` is equivalent to `--help`; `help <command>` is equivalent to `<command> --help`.
For example, `help project` lists Project commands. Unknown command names and unsupported
arguments fail with the existing usage-error exit code `2`.

`paths` prints human-readable locations; `paths --json` prints one object with:

| Field                  | Meaning                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `cliPath`              | The CLI implementation file used by this invocation.                                     |
| `nodePath`             | The Node executable running the CLI.                                                     |
| `startupConfigRoot`    | The configuration directory selected by the installation's default or explicit override. |
| `discoveryConfigRoots` | Ordered candidate configuration directories searched for an existing service.            |

Source checkouts default to `~/.open-science-project` for startup; installations default to
`~/.open-science`. Without an override, service discovery checks the development directory first,
then the production directory. `--config-root` (or `--profile`) takes precedence over
`OPEN_SCIENCE_CONFIG_ROOT`, then `OPEN_SCIENCE_STORAGE_ROOT`; an override selects a single
absolute directory for both startup and discovery. Paths are reported even when they do not exist.
The output does not identify an active service or a research-data directory, which may differ.

These commands do not create profiles, modify settings, read credentials, or print authenticated
URLs. Successful queries exit `0`; missing or invalid version metadata produces an error rather
than a fallback version. `paths` accepts only the profile, JSON, and help options; `version`
accepts only JSON and help options, and `help` accepts only one optional command name and help flags.

### MCP installation repair

MCP startup diagnostics never use stdout because MCP stdout is reserved for JSON-RPC. If the
installed package is missing the MCP SDK, `open-science mcp` writes a structured diagnostic to
stderr and `doctor --json` returns the same `mcp_dependency_missing` code. An external Agent can
show that action to the user and, after explicit authorization, repair a global npm installation:

```bash
open-science doctor --profile /absolute/path/to/profile --json
open-science repair mcp --profile /absolute/path/to/profile --json
```

For a project dependency, reinstall the package in the owning project. For an npx entry, recreate
its cached installation and reconnect the client.

The repair command uses the official complete distribution for the detected installation. Global npm
installations use the complete npm distribution with optional dependencies; desktop installations
use the existing official desktop updater; standalone archives download and verify a complete
compatible Release archive before extracting it beside the old directory. It never adds a package
to an existing installation. The command reports `repaired`, `already_healthy`, or a structured
failure. A successful repair keeps the selected Profile; verification starts one fresh MCP process
with that Profile and requires `initialize` followed by `tools/list` before activation. Failed
downloads, verification, extraction, or MCP handshakes leave the previous installation available.

## Service lifecycle

Startup waits up to 120 seconds by default. Set `start --timeout-ms <ms>` for a different
readiness deadline. `startup_unconfirmed` means readiness was not observed before the deadline;
the process may still finish starting. Its JSON error includes the configuration root, launcher
PID, launch log and a `status` recovery command. Inspect that status before starting again.
The CLI does not kill a slow service when its readiness wait expires.

Initialize the local configuration directory from a terminal. This is safe to repeat and does not
start the desktop application:

```bash
open-science init
open-science init --config-root /absolute/path/to/profile --json
```

`init` prepares the profile directory; the first `start` creates the authenticated service state and
token. It does not migrate or modify an existing profile beyond creating the directory when needed.
Use `--profile` as an alias for `--config-root`. Both accept an absolute configuration directory,
including in packaged distributions.

Start the service without opening a browser, check its status, or stop it:

```bash
open-science start --no-open
open-science status --json
open-science stop
```

Run `open-science start` to open the system browser with a manual Literature search session, including when the service is already running. The service sends a one-time login link directly to the browser. Reopen it after restarting the service to renew manual search access. Paired remote browsers use their existing session.

To print a local login URL with the standard Connector policy for Literature searches:

```bash
open-science url
```

`open-science url` is the only command that intentionally prints an authenticated browser URL. Add
`--project <project-id> --session <session-id>` to target a validated Session. Normal human-readable,
JSON, and JSONL output never includes the local token.

To open a Session directly without printing its private URL, use:

```bash
open-science session open --project <project-id-or-name> --session <session-id> --json
```

Core MCP exposes the same action as `open_session({projectId, sessionId})`. It validates the
Session's Project before launching the system browser. The result `launch_requested` confirms that
the operating system accepted the launch. For a built-in browser, follow
[Open in a built-in browser](#open-in-a-built-in-browser).
`get_session_url` remains a token-free lookup for browsers with an existing local login cookie.

Use `--port <port>` to override `OPEN_SCIENCE_WEB_PORT`, or the default port of `44100` when neither is set. `start` discovers the matching npm platform package, the standalone
Node entry bundled beside the CLI, or `out/backend/index.cjs` in a source checkout. Build the
source entry with `npm run build:backend` and Web UI with `npm run build:web` first.
`--app-path` and `OPEN_SCIENCE_APP_PATH` no longer select a hidden Electron backend.
`--no-sandbox` does not apply to Node startup; existing Notebook/process permissions still apply.

An already running compatible Node runtime is reused through authenticated discovery, including one
started by the desktop. App connections and explicit `start` keep the service running. `start` sets
one persistent hold; repeated calls do not accumulate holds. Quitting the last App stops the service
unless that explicit hold remains. Ordinary CLI/Web work does not itself keep the service alive, so
start it explicitly first when that work must continue after the App quits. Closing to the tray is
not application Quit. Closing a Web tab or SDK connection does not release an explicit hold.

`open-science stop` revokes explicit persistent running. While any App remains connected, it succeeds
without stopping the service or its tasks. Once no App remains, the service stops. Use
`open-science stop --force` to request a whole-service stop, including while Apps are connected;
running tasks may be interrupted. Desktop windows and drafts remain available for explicit retry.
When an Agent relays that choice, use the authenticated generation returned by
`get_service_status` in Core `stop_service`, or pass it to `stop --force --generation`.
Refresh status and request consent again when the instance changes.

A modern stop records the intended generation and waits for verified process exit. Bounded desktop
cleanup may escalate only after checking the process birth identity and stop authority. A state-file
PID alone never authorizes signalling. Failed authentication, unresolved identity, or an unconfirmed
exit produces an error; retained evidence must not be deleted to bypass a live owner.

Automatic discovery tries the development config directory before the production directory, skipping
dead or unhealthy candidates until it finds a healthy service. An explicit `--config-root`,
`OPEN_SCIENCE_CONFIG_ROOT`, or `OPEN_SCIENCE_STORAGE_ROOT` limits discovery to that directory. Live
unhealthy records are retained; failed authentication never authorizes signalling a recorded PID.

`open-science stop --json` returns one result object:

| `result`             | Meaning                                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `already-stopped`    | No live service record was found.                                                                                                         |
| `keep-alive-revoked` | Explicit persistent running was revoked; connected Apps still keep the service running.                                                   |
| `stopped`            | The requested generation exited and its directory ownership was released.                                                                 |
| `shutdown-requested` | Legacy protocol accepted shutdown, but completion remains unconfirmed; `completionStatus` is `unconfirmed` and the command exits nonzero. |

The former `daemon-stopped` and `web-service-stopped` success values are no longer emitted. Modern
results also include the authenticated service information and `lifetime` snapshot; scripts should
branch on `result`, not infer that every zero exit code means the service stopped. `--force` requires
the modern lifetime protocol. For an older service, `stop --force --json` and Core MCP
`stop_service` return `legacy_force_stop_unsupported`. Stop the service from its original App or
update it before requesting a force-stop again.

If the modern service accepted the stop request and exit could not be confirmed, the CLI and
Core MCP return `service_stop_unconfirmed` with `completionStatus: unconfirmed`. Check the same
Profile with `open-science status --json` or `get_service_status`.

`start`, `status`, and `stop` support `--json`; `url` rejects it. `start --no-open --json` reports
`started` or `already-running`, service information, and `lifetime` (or `unknown` for an older
protocol). It does not print a browser login URL. Errors with `--json` are reported on stderr as a
JSON error object with a nonzero exit code. Older protocols can report unconfirmed shutdown even
if the process subsequently exits; they cannot prove the stopped generation to a script.

## Readiness checks

Inspect the running service and default local delivery directory:

```bash
open-science doctor --json
```

The command prints `{ "result": { "readiness": ..., "checks": ..., "next": ... } }`.
`readiness.agent: "ready"` requires both the selected Agent runtime and active provider to be
ready. A check is `missing` when its resource is absent and `not_ready` when it is configured but
unusable; provider failures may include a stable `reason`, such as `credential_invalid`.
`checks.notebook` reports Python and R separately from system dependencies, isolation, and host
memory policy. In a general check, either usable language can satisfy the environment check. Use
`get_setup_status` with `{"language":"r"}` or `{"language":"python"}` to check a specific
language. `ready` means the reported prerequisites passed. `checking` means an Owner is checking or
preparing a prerequisite. `blocked` identifies a known problem. `unconfirmed` means evidence is missing.
`checks.notebook.phaseDiagnostics` reports the outcome and duration of the host-status,
network-fence, and runtime-preparation phases. A `timed_out` or `invocation_failed` phase keeps
the related readiness evidence unconfirmed and never supplies an execution mode.
See the [deployment prerequisites](../../docs/standalone-runtime.md#notebook-readiness-for-agents)
for what each platform can establish. Actual Notebook dispatch and output delivery are separate.

`checks.deliveryDirectory` inspects `<profile>/agent-delivery` on the CLI or MCP host, using the
profile directory if the default location does not yet exist. It checks directory type and access
without creating anything or writing a test file. File delivery still has to write and verify the
actual output.

Codex credential inspection checks supported material in the app-owned `auth.json` without launching
Codex or validating expiry/revocation remotely; historical provider validation remains a separate gate.

`doctor` and `get_setup_status` have the same checks. `profile` identifies the running service's
configuration root. `next` contains setup actions, with an owner, a user action flag and a
verification step for the same profile. For the initial setup check, report those next steps
and keep the browser closed. If the user asks where to act, give the page name or menu path.
A completed inspection exits with code `0`, including when a readiness check is blocked. If the service is
unreachable, the CLI emits `daemon_unavailable` and the startup command for the selected profile
on stderr, and exits with code `3`. An HTTP authentication rejection stays an `access_denied`
error.

Use `list_runtimes` to see the installed version's choices. After the user chooses, use
`select_runtime` with its `framework` ID and `prepare_runtime` if the runtime needs installation.
`list_providers` shows the selected runtime, active provider and model, saved providers, bundled
API options, and which models are compatible. Pass `framework` to check another runtime without
selecting it. Discovery does not select or prepare anything.

For `reuse_agent_api_configuration`, start `begin_model_connection_handoff` with the selected
framework, exact model, and one user-selected `credentialRef` or `apiKeyEnv` if available. Pass
the returned handoff ID and the confirmed provider metadata to `save_api_provider`. This works
with an empty Profile. When there is no accessible credential reference, use the hidden-input
terminal command returned by `save_api_provider`. After an authorized activation, check the
original handoff for `completed`.

For a new API provider, call `save_api_provider` with the chosen `framework` and exact `model`.
Choose `providerType: "official"` and a `vendorId` (and `region` if needed), or choose
`providerType: "custom"` and the `baseUrl` and exact `protocol`: `messages`, `chat-completions`, or
`responses`. For an official provider, Open-Science resolves the protocol from the vendor, model,
and selected framework. Use an existing `credentialRef` or `apiKeyEnv` only if the user chooses one.

When the service needs a new key, `save_api_provider` returns `provider_credential_missing` with
`next[].action: "enter_provider_credential"`. Give the user `next[].command` as returned. It runs
the installed CLI on the same profile and takes `--protocol` from the verified setup target; `--draft`
encodes the non-secret setup fields so they survive shell quoting. In PowerShell or a POSIX terminal,
the CLI displays the selected model, protocol, and endpoint, then reads the key without echo. It
validates and saves through the existing Provider owner. The command needs an interactive terminal;
the key does not belong in chat, command arguments, or input piped to the command. No GUI is needed.

After the user finishes, follow `verify` and check the exact `target.providerId`, model and
`lastValidated.protocol` in `list_providers`. A save does not activate the provider. If the user
requested activation, call `activate_provider` with the active provider and model observed before
setup, including `null` for either absent value. Recheck after a timeout or conflict before
repeating a write. A changed active selection requires a fresh decision.

Use `get_model_connection_handoff` with the original ID to check for terminal-input cancellation
or validation failure. While the terminal command is still awaiting user action, the handoff
remains pending. A failed or cancelled handoff needs a fresh user decision and a new command.

`configure_provider` also offers the Kilo Gateway free route where supported. Use the installed
CLI or MCP capabilities for requested setup. If the chosen Provider's sign-in flow requires a
browser handoff, use `open_setup` with the `handoffId` from the flow when supplied. The user
completes sign-in and consent in the system browser. For ordinary settings navigation, see
[Open in a built-in browser](#open-in-a-built-in-browser).

Before submitting research that needs Python or R, use `get_setup_status` with that `language`.
A setup check installs nothing. If the requested environment is missing, `next` offers
`prepare_notebook_environment` for that language. The manual location is Settings → Runtimes.
If the user requests the page, use `{"section":"notebook"}` with the appropriate
[browser-opening tool](#open-in-a-built-in-browser).
Generate and retain a unique `operationId` (for example a UUID) before using
`prepare_notebook_environment` with `language` and `operationId`. The tool observes for 1,000 ms by
default; set `timeoutMs` to `0` to return immediately, or up to `30000` to wait longer. After a timeout
or disconnect, call `get_notebook_environment_operation` with the original language and ID. The
service keeps recent results in memory; `unconfirmed` means it cannot prove that operation's outcome.
Recheck the selected language before requesting a new write.

Use `cancel_notebook_environment_operation` with the same language and ID, then check the outcome.
Use `repair_notebook_environment` with a new ID only when the user authorizes rebuilding the selected
managed default environment. The service applies its existing recovery checks. Once a repair has
started preparing to replace the environment, it must finish. After completion, use
`get_setup_status` to verify language readiness. Setup, binding approval, and actual Notebook execution
are separate checks.

On Windows, `checks.notebook.executionMode` distinguishes `standard` from `protected`.
When protection is off and the language and memory checks pass, the Notebook can be ready for
standard execution. The sandbox check separately reports the missing network protection. If a
configured protection probe fails, review its diagnostics before running protected code.

After the user agrees, call `enable_notebook_network_protection` with a new `operationId` and
`confirm: true` to enable or repair protection on the local Windows service. The user approves
the Windows administrator prompt when it appears. Poll `get_notebook_network_protection_operation`
with the returned `operationId` and use `get_setup_status` to verify the final mode. If a service
restart leaves the result `unconfirmed`, check the current mode before requesting another setup.

```powershell
'{"operationId":"notebook-protection-1","confirm":true}' | open-science tools call enable_notebook_network_protection --json
'{"operationId":"notebook-protection-1"}' | open-science tools call get_notebook_network_protection_operation --json
```

Both `execute_notebook` and `get_notebook_run` can return `waiting_for_user`. A first runtime
review can appear before a Run exists. A code-risk review can appear after the Run is admitted.
Read the review with `get_interaction` using the same Project and Session. Show the selected
runtime or the code risks to the user. Relay their choice with `respond_permission` using
`source: "user_relay"`, the review's option ID, revision, branch, and language. Then call
`get_notebook_run` with the original `requestId` and scope.

After a service restart, the original ID returns the saved Run, a terminal admission failure, or
`unconfirmed` if the request was recorded before a Run or final decision existed. Resubmitting the
same request ID and arguments returns the existing result. A changed payload or scope conflicts.
Keep the original ID while an outcome is unconfirmed.

Both Notebook lookup forms cap the code and text previews and return image references. Lookup by
`requestId` keeps the original `receipt` and puts preview text under `run.text`. Lookup by `runId`
returns the run detail directly. Reading either form leaves the saved Notebook output intact.

For an active Notebook release, first read `get_notebook_resources` and show the active
work IDs to the user. Then pass the observed `revision`, `activityRevision`, and active
resource IDs to `release_notebook_resources`. The CLI shortcut accepts
`--confirm --activity-revision <observed>`. If the work changes, obtain confirmation again.
An idle Session can be released without an active-work confirmation. An empty Session returns an
empty resource list and a revision. Releasing that revision returns a completed zero-resource
operation if the Session remains empty. After a disconnect, query the operation ID in its original
Project and Session. If the receipt is `unconfirmed`, read the current resources before deciding
what to do next.

These tools are also available from `open-science tools call <name> --json` with JSON on stdin.

## First-run setup

The built-in Open Science Agent needs a model provider. Configure your chosen provider with
`save_api_provider` and `activate_provider` or use the CLI example below for OpenAI.

```bash
open-science start --no-open
open-science provider add --type official --vendor openai --model gpt-5.4 \
  --api-key-env OPENAI_API_KEY --json
open-science doctor --json
open-science project create "First review" --json
open-science run --project "First review" --prompt "Review the evidence in this project" --wait --jsonl
```

To use Claude Code, Codex, OpenCode, CodeBuddy, or Pi, choose an Agent runtime from
`list_runtimes`. Both MCP and `open-science tools call` support `prepare_runtime` and
`select_runtime` for an explicitly chosen framework. In Settings, choose Install or Repair
to download its app-managed runtime from npm. Codex can also reuse a compatible local CLI
and download just its ACP adapter. The optional commands below are specific to Codex.

<a id="first-run-setup-codex"></a>

### Optional Codex setup

Install the npm package, a standalone artifact or a desktop package containing the ordinary Node backend first.
`init` creates a configuration directory only; `--profile` selects an absolute configuration directory.

```bash
open-science start --no-open
open-science runtime install codex --json
open-science codex login
open-science connector configure literature --openalex-key-env OPENALEX_API_KEY --json
open-science doctor --json
open-science project create "First review" --json
open-science run --project "First review" --skill literature-review \
  --prompt "Review the evidence for the research question in the project context" --wait --jsonl
```

Place credentials in the named environment variables through your existing secret-management flow.
Do not put secret values in command arguments. The CLI reads only the variable explicitly named by
`--api-key-env` or `--openalex-key-env`; it never imports external Codex credentials.

For an OpenAI API-key provider instead of subscription login, prepare the runtime and then use:

```bash
open-science provider add --type official --vendor openai --model gpt-5.4 \
  --api-key-env OPENAI_API_KEY --json
```

Use a model supported by the installed application's OpenAI catalog. Setup probes that exact model
before saving its protected credential reference and validation record. This initial command creates
`cli-openai`; repeating it with the same key and currently selected model revalidates that target.
If Settings changed the active model, revalidation preserves the provider default model and
active selection. Different existing credentials,
providers, or framework selections produce `configuration_conflict`, without overwriting them.
Later account edits remain in Settings. CLI API-key bootstrap supports the built-in Agent and Codex.
For other runtimes and the keyless provider, use the shared setup tools described above.

OpenAlex keys are validated before persistence and Literature Graph enablement. Rejected keys or a
configuration changed during the probe are not saved. A recognized key may still have exhausted
quota (the existing probe accepts HTTP 429); a successful probe is not a completed literature run.

All writes use existing Settings/runtime/credential owners and formats. No onboarding completion
flag or database migration is added. OS storage remains the default; Linux file storage still
requires the existing explicit `start --credential-store file` option on every start.

Use the same `--profile` for service startup, diagnostics, and manual provider setup when working
with an isolated profile. Doctor reports current service checks; provider validation and research
execution are separate operations.

`bootstrap` SDK requests return `{ ok: true, providerId? }` or `{ ok: false, code }`. Codes are
`invalid_request` (including unknown model/input), `configuration_conflict`, `runtime_unavailable`,
`credential_invalid`, or `bootstrap_failed`. The CLI exits nonzero for failures; results never
include the submitted secret or raw upstream error. Credential and launcher bootstrap actions
require an authenticated local connection and are not exposed as research-agent tools.

For desktop packages without an automatically registered command, use **Settings > General >
Command line tool > Install command**. To invoke the bundled ordinary Node CLI directly on macOS:

```bash
"/Applications/Open-Science.app/Contents/Resources/node-runtime/node" \
  "/Applications/Open-Science.app/Contents/Resources/backend/cli.mjs" start --no-open
```

The native Settings controls own launcher installation/removal. `cli install`/`cli uninstall` over
the Node service are unavailable; npm owns standalone launchers. Reinstall historical Electron-as-Node
launchers in desktop Settings. AppImage launchers retain a private immutable backend/Node cache so
an independently started server survives the invocation's temporary mount. Existing ownership
receipts and unrelated executables remain protected.

## Agent runtimes

List the supported Agent runtimes and inspect their readiness without exposing executable paths:

```bash
open-science runtime list
open-science runtime list --json
```

## Upgrading installations

Use the Open-Science CLI configured in your MCP host. Run `open-science status --json`
on the same Profile to compare the on-disk installation, running backend, and the observed
Core, Research, and Literature processes. Add `--check-updates` only when checking npm's
latest release. Local diagnostics still work when the registry is unavailable.

If you already installed the update and the old backend is still running, reload the host's
Core MCP and use `restart_service` with `verifiedInstance` from `get_service_status`.
Without Core MCP, run the replacement CLI's `open-science restart --no-open --profile <path>`
in your own terminal. Restart preserves the Profile's port policy and credential storage
settings. If the launcher cannot restore the configuration, it reports
`restart_startup_options_unavailable` before stopping the service.
If it reports active or unknown work or a pending shutdown, follow the return instructions.
Force requires the user's explicit choice for the observed generation. If the older service
returns `restart_admission_unavailable`, stop a Desktop-owned service from Desktop. For a
standalone service, a normal stop can interrupt tasks and needs separate authorization. Confirm
the old instance exited before starting the same Profile. If the backend is newer, update the
CLI and MCP to match.

For an authorized npm update, first run the read-only check for the actual installation:

```bash
open-science tools call check_service_upgrade --profile <path> --json
```

Core MCP exposes the same check. It lists Profiles with live runtime registrations for this
installation. Wait for active work, and get separate authorization before stopping any other
Profile or interrupting a task. Use `open-science stop --require-idle --profile <path>` or
`stop_service` with normal mode and `requireIdle: true` to stop an idle Profile and leave it
down during replacement. If the old service cannot verify activity, use its original App or
resolve the reported blockage. Stop only the Profile whose identity and authorization you have
verified. On a compatible standalone service, guarded stop saves the launch settings for
the next start. Resolve unconfirmed installation associations before updating.

Recheck for live registrations immediately before replacing files, and keep other clients from
starting the installation during the update. When the check returns `ready_for_npm`, use the
same npm install scope and prefix that own this CLI. For example, for a confirmed global install:

```bash
npm install --global @aipoch/open-science@latest
```

Reload Core, Research, and Literature through the host's MCP controls or restart the host.
Update MCP configuration pinned to an earlier version or obsolete executable path. Once the new
Core is loaded, call `start_service` for the original Profile if the host keeps the backend running
across task turns. For WorkBuddy, or if the backend exits at the end of a turn, run
`open-science start --no-open --profile <path>` with the replacement CLI in your own terminal.
WorkBuddy and CodeBuddy task shells return `host_service_start_requires_handoff`
for `start`, `stop`, and `restart`. Run these operations through the host-managed Core MCP or
from your own terminal for the same Profile.

Verify the authenticated backend version and instance, each server's initialize version and
`tools/list`, and an actual read-only call in each group. The tool list can be read before the
backend starts and remains valid for that MCP connection. Each read-only call must succeed on
the current backend instance. A successful MCP handshake alone cannot confirm an upgrade. If
work was interrupted, query its original request, Run, or operation ID before continuing.

To uninstall, stop the services using that installation and run
`npm uninstall --global @aipoch/open-science`. Research data and credentials are retained.
See [release compatibility](https://github.com/aipoch/open-science/blob/main/docs/compatibility.md)
before downgrading; reinstalling an older package does not undo data migrations.

Use the installation channel that owns the CLI: Homebrew for a Formula, the new downloaded
package for deb/rpm or a local npm tarball, or a verified new Release archive in a new directory
with PATH/the symlink updated.
The desktop update UI discovers and downloads packages. Automatic replacement remains closed for
macOS ZIP, Linux AppImage and Debian until each channel passes complete installed-package
acceptance. Windows automatic installation remains disabled; artifact checks and same-version copy tests do not certify a cross-version upgrade.
For an accepted channel, use the desktop application's native update UI. A Desktop
that adopts an orphaned Desktop-launched Runtime can stop it through the normal update gate.
For a CLI-launched service, explicitly confirm stopping the service and switching to Desktop;
all connected clients will disconnect, and future Desktop Quit stops the replacement Runtime.
Cancel keeps the service running. The switch preserves supported configuration and refuses
unsupported credential/profile settings before stopping. It does not upgrade standalone files.
Installation recovery may require the original installer when file integrity cannot be verified.

## Reuse a local Agent subscription through MCP

On a fresh Profile, `reuse_agent_subscription` does not require a previously saved Provider.
First call `list_model_connection_options` for `codex`, `claude-code`, or `codebuddy` and ask
which exact model the user wants. Codex and Claude Code use their fixed local subscription
target; CodeBuddy requires the user to choose the China or International `providerId` from
`targets`. Targets are setup choices, not evidence of a validated login. API vendor IDs such
as `openai` are not saved subscription Provider IDs.

After the user explicitly authorizes reuse of their local sign-in, call
`begin_model_connection_handoff` with `method: "reuse_agent_subscription"`, the framework,
and exact model (plus the selected CodeBuddy target). Pass the returned `handoffId` to
`import_agent_subscription`. Core MCP and `open-science tools call import_agent_subscription
--json` share this capability. Neither accepts a password, token, auth-file path, or account
contents. The service reuses the existing authentication owner and probes the exact model;
an API/gateway login or WorkBuddy Desktop profile is not subscription evidence.

A saved and validated Provider is not automatically activated. Follow the returned
`activate_provider` action only when the user requests that selection, using the observed
active Provider/model for conflict checking. Query `get_model_connection_handoff` afterward;
only `completed` confirms the same target is validated and active. Cancelling or expiry
prevents a later import through that handoff; cancellation does not log out the native CLI.

Missing runtime or local subscription login returns a setup action for the same Profile.
The user can install the selected runtime or complete its supported sign-in flow; do not
silently use an API provider, change CodeBuddy sites, or replace an isolated account.

OpenCode Go continues to use the existing official API-key Provider workflow. This version
does not import native OpenCode or Pi OAuth state; subscription reuse discovery reports
that boundary instead of creating an unfinishable handoff.

## Codex subscription sign-in

Sign the Open-Science Codex profile in from a terminal without opening Settings:

```bash
open-science codex login
```

For first-run setup, start the daemon with `open-science start --no-open`. The command prepares
the managed runtime and app-owned provider, then runs native Codex OAuth device-code authentication. It prints a verification URL and one-time code in the current terminal; open the URL
on any browser-capable device, enter the code, and keep the terminal open until Codex reports
success. Credentials are written only to the app-owned
<code>codex-subscription/auth.json</code> profile.

The native login follows the profile's saved Network proxy mode. Manual uses the configured proxy,
Direct clears inherited proxy variables, and System uses the environment that launched the CLI.

When that profile already contains credentials, the command validates and registers them without
replacing them. Successful validation activates the initial provider; a different active provider is
never replaced. To choose a specific model after sign-in, check the current selection with
`list_providers`, then call `activate_provider` with the desired model and the observed provider
and model. This validates the model using this Profile's signed-in account. Recheck the original
handoff with `get_model_connection_handoff` if one was started.

Start a new device-code flow explicitly with:

```bash
open-science codex login --force
```

The login command is interactive and intentionally does not support <code>--json</code> or
<code>--jsonl</code>. Setup and readiness registration use the local daemon; the one-time code stays
in the terminal process. Already configured profiles can still sign in while the daemon is stopped,
but must repeat the command with an updated daemon running to register readiness. A running older daemon
without the bootstrap endpoint also permits this configured native-login path; it cannot register
provider readiness. An empty profile instead receives `bootstrap_unavailable` with an instruction to
update and restart the application. HTTP authorization failures do not trigger this fallback.

### AppImage and Node startup

The desktop launcher starts ordinary Node. Chromium's `--no-sandbox` option is rejected by
`open-science start`; it is not a fallback for starting or updating this backend. Desktop
Chromium launch troubleshooting is separate from CLI service startup.

## Projects

Create a project and list the projects available to task runs:

```bash
open-science project create "Systematic review" \
  --description "Evidence review workspace" \
  --agent-context-file ./agent-context.md \
  --json
open-science project list --json
```

Commands that accept `--project` allow either a project ID or an exact project name. The CLI resolves
a unique display name to its ID before calling the Task API; use the ID when names are duplicated.

Project Agent Context contains persistent instructions that are added when Open-Science sets up an
agent Session. Supply it directly with `--agent-context <text>` or read multiline instructions from a
strict UTF-8 file with `--agent-context-file <path>`; the two options are mutually exclusive. The
existing 16,000-character limit applies to both forms.

Update Project metadata or replace its Agent Context later using an ID or exact name:

```bash
open-science project update "Systematic review" \
  --name "Evidence synthesis" \
  --description "Updated evidence review workspace" \
  --agent-context-file ./revised-agent-context.md \
  --json

open-science project update <project-id> --clear-agent-context --json
```

`--name` renames the Project and requires a non-empty value. `--clear-agent-context` is explicit so
an omitted option keeps the existing value. An update affects
newly created Sessions and provider Sessions that are set up again after the update. It does not
rebuild an already attached Session. Project list, create, and update output reports only the boolean
`hasAgentContext`; Agent Context contents are not returned through the public Task API or CLI output.

### Project Session defaults

Inspect or update the configuration copied into each newly created Session:

```bash
open-science project session-defaults show <project-id> --json
open-science project session-defaults update <project-id> \
  --provider anthropic --model claude-sonnet-4-5 --reasoning-effort high \
  --approval-profile auto --auto-review --memory --delegation allow \
  --enable-compute-host ssh:cluster-a --compute-host ssh:cluster-a --json
```

Updates use the Project's current `updatedAt` value as a compare-and-swap revision. They fail on a
concurrent Project edit instead of overwriting it. Use the corresponding `--clear-*` option to
remove an optional default, or `--clear-compute-hosts` to remove both enabled and selected Compute
Hosts. Omitted options are preserved.

The precedence for a new Session is explicit `run` options, then Project Session defaults, then
application settings, then the provider-owned default. Defaults are snapshotted into the new
Session; changing them never rewrites an existing Session.

## Run a task

Provide a prompt directly, read it from a UTF-8 file, or pipe it through stdin:

```bash
open-science run --project "Systematic review" --prompt "Summarize the evidence" --wait
open-science run --project <project-id> --prompt-file ./task.md --wait --json
open-science run --project <project-id> --cwd ./research --prompt-file ./task.md --wait --json
printf '%s\n' "Summarize the evidence" | open-science run --project <project-id> --wait --json
```

Use repeatable `--compute-host <provider-id>` options to select Compute Host execution targets for
the Session:

```bash
open-science run --project <project-id> --prompt-file ./task.md \
  --compute-host ssh:cluster-a --compute-host ssh:cluster-b --wait --json
```

On a new Session, `--enable-compute-host` adds Available hosts, `--compute-host` enables and selects
its explicit list, and `--clear-compute-hosts` overrides Project defaults with empty Enabled and
Selected lists. With `--session`, `--compute-host` replaces the selected target pool and enables any
newly named hosts without disabling other Available hosts. Existing-Session runs reject
`--enable-compute-host` and `--clear-compute-hosts`; use `session config update` for those access
changes. Omitting every Compute Host option preserves both access and selection. SDK and Task API
callers can explicitly send an empty `computeHostIds` array to clear Selected while preserving
Enabled hosts. JSON output uses the server's compatibility-named
`preferredComputeHostIds` authority result, not a copy inferred from the command line.

When the selection is non-empty, the agent is instructed to run tool-backed task work on one of
those hosts and not silently fall back to local execution or another Available Compute Host. Pure answers
and lightweight orchestration do not require remote execution. Each provider ID must refer to a
host already configured in Open-Science. This option does not create a host, configure SSH or
credentials, probe a connection, or pin scratch storage.

`--cwd <path>` selects an externally owned working directory for the Session. The CLI resolves a
relative path from the directory where the command is invoked. Open-Science then resolves the real
path, verifies that it exists, is a directory, and is readable and writable, and persists that
canonical path on a newly created Session. Open-Science does not take ownership of or remove an
external working directory. Without `--cwd`, Open-Science allocates its usual managed workspace.

The working directory is a Session boundary, not a per-Run override. When `--session` and `--cwd`
are used together, the requested path must resolve to the Session's recorded working directory. A
different, missing, or otherwise invalid recorded directory is rejected; it is not migrated,
replaced, or repaired by the Run request.

Without `--wait`, the command returns as soon as the run starts. Use the returned `id` and `sessionId`
to poll its state:

```bash
open-science run --project <project-id> --prompt-file ./task.md --json
open-science run status <run-id> --json
open-science run cancel <run-id> --json
open-science session status <session-id> --json
```

Every CLI submission has a request ID. Supply `--request-id <id>` to retain an identity in a script;
otherwise `open-science run` generates one and saves it before submission in the selected
profile's `agent-run-requests/<requestId>.json`. The record only locates the request and profile;
it contains no prompt, credentials, or receipt status. A save failure prevents submission. If a
process exits before printing its result, inspect that directory to recover the ID and the profile.
The local service saves the receipt before slow Agent preparation. If the connection fails before
a Run ID is returned, query the original receipt using the same profile:

```bash
open-science run --project <project-id> --prompt-file ./task.md --request-id analysis-001 --wait --json
open-science run status --request-id analysis-001 --json
open-science run wait --request-id analysis-001 --timeout-ms 30000 --json
open-science run wait <run-id> --json
```

A receipt is `pending` during preparation, `accepted` once it links to a Run, `failed` after a
preparation rejection, or `interrupted` when restart recovery finds no persisted Run link.
`accepted` does not mean the research is complete. Reusing the same request ID with the same
input returns the existing receipt; different input returns `submission_conflict`. Interrupted
requests are never automatically replayed. The receipts persist in `task-submissions.json` without
prompt text or credentials. Run records carry an optional `requestId` for crash recovery. Existing
Runs without this field remain queryable by Run ID; their original requests cannot be reconstructed.
Receipts survive the existing 200-Run history retention, so an accepted receipt can outlive its Run
query result. Receipt storage is capped at 10,000 entries: capacity or storage recovery errors reject
new admissions without evicting deduplication evidence. Do not delete receipt storage to retry an
uncertain request. Older servers lack this guarantee; the CLI asks for a server update before
submitting. Downgraded servers and SDK calls without a request ID do not provide durable deduplication.

`run wait` attaches to an existing Run or receipt and never submits another prompt. A terminal Run
result is published after persistence, finalization and release of the Session reservation. Scripts
can wait successfully and then send their next turn. `--jsonl` streams available progress and a final
result; disconnecting a progress stream does not replace the authoritative status check. Plan
attention, explicit cancellation and failure exit codes follow `run --wait` behavior. Cancellation
requires a known Run ID; a still-preparing receipt cannot be cancelled through `run cancel`.

Use `--timeout-ms <milliseconds>` with `--wait` to bound how long the client waits. A timeout stops the
CLI wait and returns exit code `1`; it does not cancel the run, which can still be inspected with
`open-science run status <run-id>`. Add `--cancel-on-timeout` to explicitly cancel the server run after
the timeout; the command still reports the original timeout and returns exit code `1`. Explicit
cancellation waits for provider work and application finalization to drain, and preserves partial
output and successfully finalized artifacts. If a Run needs a decision, use its attention state to
find the matching interaction. The user can decide in the external Agent conversation or in
Open-Science.

Pass an existing session ID to continue a conversation. Approval profiles are `ask`, `auto`, and
`full`; `--skill` is repeatable:

```bash
open-science run \
  --project <project-id> \
  --session <session-id> \
  --prompt-file ./follow-up.md \
  --approval-profile auto \
  --skill literature-review \
  --skill citation-check \
  --wait \
  --json
```

For a new Session, an explicit approval profile overrides Project Session defaults, then the saved global
default; only when all are absent does it fall back to `ask`. Resumed Sessions retain their saved profile unless explicitly changed. For unattended execution, explicitly add
`--permission-prompts none`. This keeps the selected approval profile and existing grants;
it denies any remaining request that would require a person. `auto` can still require approval,
and `full` does not answer questions or approve Plans on the user's behalf.

```bash
open-science run --project <project-id> --prompt-file ./task.md \
  --approval-profile auto --permission-prompts none --wait --jsonl
```

This option applies only to this Run and its delegated work. It is not a saved Session or Project
preference. Ordinary questions are declined, and generating a Plan that requires approval is
rejected; combining it with `--plan-first` fails before starting work. The agent can use an already
authorized alternative or report that it could not finish. A completed Run means the agent finished
its turn, not that every requested operation succeeded. JSONL events include declined tool results;
inspect those and the final output when deciding whether the task achieved its goal.

The CLI checks host support before starting an unattended Run. An older daemon without the
`permission-prompts-none` capability returns `unsupported_capability`; update the host rather than
silently running a task that might wait for a person. With prompts enabled, `wait_run` and
`--return-on-attention` return supported pending interactions. Use `list_interactions`,
`get_interaction` and `respond_permission` for ordinary Task permissions and Notebook reviews.

### OpenTelemetry traces for one Run

```bash
open-science run --project <project-id> --prompt-file ./task.md --otel-traces --wait
```

Add `--otel-traces` to trace the built-in Open-Science Agent's turn, including when resuming with
`--session <id>`. The flag authorizes just this Run, even when Project tracing is off. Omit it to
use the Project's current setting at dispatch. Project and Session settings are preserved.

Configure the full OTLP/HTTP JSON traces endpoint, authentication and capture switches on the
backend, then restart it. The Run uses the same destination and capture settings as Agent tracing
in the app. Depending on those switches, traces can include prompts, model requests and tool
arguments or results. See [Open-Science Agent traces](https://github.com/aipoch/open-science/blob/main/docs/development-quick-reference.md#open-science-agent-traces).

The CLI requires a local backend with the `run-otel-traces` capability. Selecting a third-party
Agent or supplying missing or invalid local exporter configuration fails Run preparation.
After dispatch, delivery failures follow the exporter's usual asynchronous diagnostics and the Run
continues. With the SDK, pass `otelTraces: true` to `submitRun(requestId, request)` or
`startRun(request, { requestId })`.

### Execution controls

The run command exposes five provider-neutral controls:

```bash
open-science run \
  --project "Systematic review" \
  --prompt-file ./task.md \
  --plan-first \
  --auto-review \
  --memory \
  --specialist literature-reviewer \
  --delegation deny \
  --wait \
  --return-on-attention \
  --json
```

- `--plan-first` marks this turn as Plan First. The Run remains running while its generated Plan
  waits for an explicit response.
- `--auto-review` and `--no-auto-review` update the Session automatic-review setting. When enabled, a
  successful turn starts the existing reviewer workflow before the Run becomes terminal; the Run
  `review` property reports whether it started and its final lifecycle/outcome.
- `--memory` and `--no-memory` set Memory for a new Session; the two flags are mutually exclusive.
  With `--session`, provider/model/reasoning, Memory and enabled Compute Host changes are rejected.
  Use `session config update` on the idle Session before resuming it.
- `--specialist` accepts a Specialist UUID or stable Profile name. It binds only a new Session. An
  existing Session cannot be rebound, and a presentation `displayName` is not an identifier.
- `--delegation allow|deny` updates whether the Session may create new delegated children. `deny`
  does not cancel, hide, or prevent collection/messaging of children admitted earlier.

`--wait` returns a still-running Run when it needs attention, such as a permission, AskUser
question, Plan approval, Notebook review, or Notebook continuation decision. Use
`list_interactions` to find the pending items, including those from delegated children.
`--return-on-attention` is accepted for older scripts and has the same behavior.

`get_run` and `wait_run` report Notebook `execution` independently from the outer Run. Execution
describes the latest Python or R Notebook Run attributed to the exact research prompt: `preparing`,
`running`, `completed`, `failed`, `unconfirmed`, or `waiting_for_user`. A completed outer Run,
an unverified kernel dispatch, or a successful cell from a previous prompt does not establish
Notebook success. A missing `kernelDispatched` is unknown. Check output delivery separately.
If the model reaches its turn or output budget, the Run fails with an explanation and retains
any partial output. Check the model settings for that Session before trying another research turn.

For `execution.next.action: "respond_permission"`, read the pending Notebook review with
`get_interaction`. `notebookReview.kind` distinguishes a runtime selection from code risk;
its detail shows the selected environment or the cell's bounded risk evidence. Code can be
omitted if it is too large or contains sensitive material. Copy `notebookReview.language` into
`expectedLanguage` and relay the chosen one-time option, branch, and revision. The same
`relay` and `delegate` policy applies to both reviews. Follow the original Run after a decision.
`kernelDispatched: false` means the pending cell has not started. An already installed environment
may still require a binding review. Use `get_setup_status` for installation readiness.

For `review_notebook_runtime_in_app` or `review_notebook_code_in_app`, the review is available
in the original Session and branch in Open-Science. Public `permission.requested` events
signal attention; use the scoped detail query for the current options and review evidence.

For `next.action: "continue_notebook"`, find the current stop with `list_interactions` and read it
with `get_interaction`. Once the cause has been resolved, ask the user whether to continue this
specific stop. Send the original `runId`, `branchId`, `refusalId`, `source: "user_relay"`, a
continuation `prompt` and a new `requestId` through `continue_notebook`. Use the same flat inputs
for MCP and `open-science tools call continue_notebook --json` with JSON on stdin. This action requires
the authenticated local Task connection. A different permission profile or a delegated task
cannot authorize this step.

Keep `requestId` before sending. If a response is lost, use `get_submission` or `wait_submission`
with the same ID. The receipt's `runId` identifies the new Run and `notebookContinuation.runId`
identifies the stopped Run. Inspect the new Run's execution and delivery. The original Run keeps
its outcome. The stop itself is in memory; if it expires or the service restarts, query any
existing receipt and inspect the original Run before asking the user about new work.

For `next.action: "continue_notebook_in_app"`, ask the user to resolve the cause and send a new
message in the original Session and branch in Open-Science. Recheck the same Session for
`execution.continuedFromRefusalId` after they act.

Inspect and respond to an active Plan with its exact version and revision:

```bash
open-science plan show <session-id> --json
open-science plan approve <session-id> --artifact-version <id> --revision <number> --branch <id> --json
open-science plan reject <session-id> --artifact-version <id> --revision <number> --branch <id> --json
open-science plan revise <session-id> --artifact-version <id> --revision <number> --branch <id> --feedback "Split the validation step" --json
```

Permission and Plan responses require the authenticated local Task connection. `list_interactions`
accepts `runId` or both `projectId` and `sessionId`. Use the same scope and `interactionId` with
`get_interaction` to read the review details. `respond_permission` takes those fields plus
`expectedRevision`, `expectedBranchId`, `source` and an offered one-time `optionId`. It cannot
remember a grant. `respond_plan` takes `sessionId`, `artifactVersionId`, `expectedRevision`,
`expectedBranchId`, `source` and either `decision` or `feedback`.

The default `interactionMode` is `relay`: ask the user and send the decision as `user_relay`. If
the user delegates routine decisions for this task, pass `interactionMode: "delegate"` to
`start_run`, or call `set_run_interaction_mode` with `runId`, `interactionMode` and
`expectedRevision` from the Run's `interactionPolicy`. A delegated response uses
`source: "delegated_agent"` with `expectedModeRevision`. Switch the mode to `relay` to withdraw
delegation. New research requests in the same Session default to `relay`.

After losing a response, query the same interaction. A live permission releases the original
wait. After a restart, a still-valid parked permission can start a continuation while the
original Run remains interrupted. When Plan or permission recovery produces another provider
turn, `response.continuation.id` identifies the original handoff and `taskRunStatus: tracked`
includes the new `requestId` and `runId`. Query that submission or Run and check Notebook
execution and delivered files separately. `pending` or `unconfirmed` does not prove execution.

Child permissions and AskUser questions appear on the parent Run, even after its provider turn
ends. An interaction with `delegated` identifies the child Frame, branch, and Attempt. Use the
parent `runId` and top-level `branchId` when responding. Only the offered one-time permission
options are available, subject to the parent's current interaction mode. A child AskUser question
uses `answer_question` with a complete answer for each question. If the child is settling, query
the same interaction again. After confirmation, query it for `delegated.continuation.attemptId`
and status. The child Attempt ID is separate from Task Run IDs. Live child permissions cannot
survive a service restart; an observed request without a recorded decision becomes `expired`.

When a background child settles and the main Agent starts a separate turn, `get_run` on the original
Run includes the new Run and submission in `continuations`. Follow the new `runId` with
`get_run`, `wait_run` or `list_interactions`; Notebook evidence belongs to the Run that executed it.
Use the linked `requestId` after reconnect. A Run interrupted by restart stays failed, and a live
review that disappeared is `expired`. Do not repeat the original research or decision to wake it.

## Use an existing Notebook interpreter

Select the language the research requires. `list_notebook_runtimes` reports existing and managed
interpreters for that language, including the exact `runtimeId`, `runnable` and `enabled`. If the
chosen interpreter is missing from the list, `register_notebook_interpreter` takes `language` and
an absolute `path` selected by the user. Registration probes the executable and does not enable it.
Use `enable_notebook_runtime` with `language` and the exact `runtimeId` to explicitly enable it.
These are local authenticated MCP tools and also work with `open-science tools call NAME --json`.
Neither registration nor enablement installs dependencies or grants package installation rights.

Pass `notebookLanguage` and `notebookRuntimeId` together with the research input to `start_run`. The
SDK uses `notebookRuntime: { language, runtimeId }`. The service checks the exact runtime on the
target branch before handing the Run to the provider and does not silently replace an existing, different
binding. If a runtime review is required, decide it with `respond_permission` in the original Run.
Check the finished Run's `execution.runtimeId`, `runtimeSource`, and `kernelDispatched` for evidence of
actual execution. A working external environment does not require the app-managed environment for
either language to be installed.

## Session configuration

Read the persisted and effective configuration, including referenced provider, model, Specialist,
and Compute Host availability:

```bash
open-science session config show <session-id> --json
```

Update an idle Session with the revision returned by `show`:

```bash
open-science session config update <session-id> --revision 7 \
  --provider openai --provider-default-model --reasoning-effort medium \
  --approval-profile ask --no-auto-review --memory --delegation deny \
  --clear-compute-hosts --json
```

The Main provider, model, and reasoning effort are one compound configuration. A provider change
must therefore include either `--model` or `--provider-default-model`. An update affects future
turns only and is rejected while root-agent, subagent, or Notebook work is active. Reviewer work
does not block the update. Stale revisions fail with `session_revision_conflict`; invalid or
unavailable references fail with `invalid_configuration`.

## Session package export and import

Export an idle Session with the shared Agent capability. Use explicit source IDs and a new
absolute `.science` path in an existing directory on the same machine:

```bash
printf '%s\n' '{"projectId":"PROJECT_ID","sessionId":"SESSION_ID","destinationPath":"/absolute/path/result.science"}' \
  | open-science tools call export_session --json
```

The MCP `export_session` tool takes the same arguments. The CLI shortcut
`open-science session export SESSION_ID --project PROJECT_ID_OR_NAME --output PATH --json`
resolves the Project and path then calls the same capability. `waitMs` (shortcut: `--timeout-ms`)
defaults to 30,000 and accepts 1–300,000 ms. The wait only limits observation; the service can
finish the export afterward. Existing files, directories and symbolic links are never replaced.

Save the returned `operationId` and `correlationId`. After a timeout, pass either original
reference to `get_package_operation`; also pass the original scope fields when available:

```bash
printf '%s\n' '{"correlationId":"ORIGINAL_CORRELATION_UUID","kind":"export"}' \
  | open-science tools call get_package_operation --json
```

The lookup is read-only. It can report pending or verify the package actually delivered at the
local path, including its size and SHA-256. A completed export has a durable receipt in its Profile.
It remains queryable by its original ID
after another package operation or a backend restart. The CLI/MCP rechecks the destination file
against the receipt before returning `delivery.status: "verified"`.
Keep the original references and check the destination if the result is unconfirmed.
Do not repeat the export automatically. Pending exports, imports, and Forks still rely on live
operation state for this lookup.
If the package contains flagged content, the CLI/MCP export reports `package_sensitive_content`,
`requiresUser: true` and `completionStatus: "pending"`. Nothing has been published. Read
`sensitiveExportReview` from the original operation and present the redacted findings, file
scope, destination, size, SHA-256, and deadline. Approval includes flagged content without
redaction. The user may approve or reject that candidate in the external Agent conversation.
Desktop's native confirmation remains available on the same profile, with Cancel as its default.

After the user decides, call `respond_export_review` in MCP or
`open-science tools call respond_export_review --json`. Pass the original `operationId`,
`destinationPath`, `expiresAt`, `sizeBytes`, and `sha256` from the review or its `next` action,
plus `source: "user_relay"` and `decision: "approved"` or `"rejected"`. This action requires
the authenticated local Agent connection. Task delegation does not approve an export.

Check the original operation for `sensitiveExportDecision` and verified delivery, including after
a lost response. The same decision can be queried or repeated without publishing twice; a different
decision conflicts. Rejection or expiration (after ten minutes) cancels the export and removes the
candidate. Restart invalidates an outstanding review. If the staged bytes change, Open-Science
refuses publication even when the size is unchanged.

Before automatic import, use Core MCP `check_session_import` or its CLI equivalent:

```bash
printf '%s\n' '{"sourcePath":"/absolute/path/attached.science"}' \
  | open-science tools call check_session_import --profile /absolute/path/profile --json
```

The check verifies the import capability, selected Profile, backend support, and file access from
both the adapter and backend. Pass
`expectedProfile` when the destination is already known. Check `automaticImportReady`; a
blocked check returns a reason and next steps. The check does not import or validate the archive.

When the user has authorized import and the check passes for their intended Profile, include
`automatic: { "profile": "…" }` in `import_session` with the returned `profile`. The import
rechecks readiness before submission. For an explicitly chosen import using the original
workflow, omit `automatic` or use the CLI shortcut below.

Import an attached `.science` package with the shared `import_session` capability. Pass the
absolute `sourcePath` on the local shared filesystem and optionally `targetProjectId` for an
existing Project or `newProjectName` for a new one. Omit both to create a new Project with
the name from the package. The MCP tool and `tools call import_session --json` take the same
arguments:

```bash
printf '%s\n' '{"sourcePath":"/absolute/path/attached.science","newProjectName":"Restored session"}' \
  | open-science tools call import_session --json
```

The CLI shortcut accepts relative paths and an unambiguous Project name. It requires
`--non-interactive` to acknowledge import without an interactive preview:

```bash
open-science session import ~/backups/session.science --new-project "Restored session" --non-interactive
open-science session import ~/backups/session.science --project <id-or-name> --non-interactive
```

Import accepts the same `waitMs` range and default as export. The shortcut's `--timeout-ms`
sets this wait. A completed result returns the actual `session.projectId`, `session.sessionId`
and `session.readOnly: true` along with a summary of the validated package. Inspect the Session
with `get_session`. List its published history with `list_artifacts` using the imported Session ID.
Inspect before asking the user whether to Fork. An imported Session cannot accept a new research
turn or configuration edits, and its provider credentials and external access must be configured
separately in the new environment.

If the result is `unconfirmed`, query `get_package_operation` with the original operation or
correlation ID and `kind: "import"`. Add the original `sourcePath`, `targetProjectId`, or
`newProjectName` when available to check the scope. Saved import receipts remain queryable
after another operation or a backend restart. The service may still complete an unconfirmed
import. Keep the original identifiers for follow-up. If a failed import reports
`cleanupPending: true`, follow its `retry_package_cleanup` action for that operation.

Both commands reuse the Package Owner over the authenticated loopback channel. They are
unavailable to remote Web sessions: arbitrary-path file reads and writes require local access.

### Fork an existing Session

Show the results of the read-only inspection first and ask the user whether to Fork. Once the
user agrees, call `fork_session` with the source `projectId` and `sessionId`. Its completed result
keeps the immediate source IDs at the top level and returns the new writable IDs in `session`.
The new Session's `forkOrigin` can point further back to the original package. Use the nested
`session` IDs and a new `requestId` for a separately authorized follow-up. Omitting the Session
starts an unrelated Session. Query the original `requestId` when recovering earlier work.

```bash
open-science session fork <imported-session-id> --project <id-or-name> --json
open-science run --project <project-id> --session <returned-fork-session-id> --prompt "Continue the analysis" --wait
```

The CLI shortcut accepts an exact Project name or ID and the same wait range as `fork_session`.
After an unconfirmed result, query `get_package_operation` by the original `operationId` or
`correlationId`, using `kind: "fork"` and the source IDs. Do not repeat the Fork automatically.
Imported Forks use the receiving profile's model defaults. Pending approvals and a current
Notebook stop on the source must be resolved in Open-Science; a Fork cannot continue the stopped
intent. Fork is available only through authenticated local access.

## Agent routing settings

Inspect or atomically update the global Agent framework plus Reviewer and Subagent model routing.
Supported framework IDs are `open-science-agent` (built in), `claude-code`, `opencode`, `codex`,
`codebuddy`, and `pi`:

```bash
open-science settings agent-routing show --json
open-science settings agent-routing update --framework codex \
  --reviewer-provider openai --reviewer-model gpt-5 \
  --subagent-inherit --json
```

Use `--reviewer-inherit` or `--subagent-inherit` to follow the applicable Main model. Fixed routes
require both provider and model; reasoning effort is optional. The command validates all three
settings against the target framework before saving them together. It returns identifiers and
availability only, never provider credentials.

A framework change applies to new Sessions and future Reviewer work. Existing idle Sessions migrate
lazily on their next turn, replaying their visible transcript when a fresh provider Session is
needed. In-flight Main, Reviewer, and Subagent work remains pinned to the runtime generation and
model snapshot admitted at its start. In Reviewer inherit mode, admission freezes the model name;
the provider is resolved when the Reviewer session is created. Fixed Reviewer routing freezes its
explicit provider/framework target. Reviewer and Subagent route changes affect future work.

### Session persistence and compatibility

Session configuration continues to use the Session JSON authority; it does not add a Session
schema migration:

- Session JSON stores `delegationPolicy` with values `allow` or `deny`. Historical Session files
  that omit it, and malformed values, restore as `allow`.
- autoReviewEnabled and specialistId already existed and are reused. Historical
  autoReviewEnabled omissions remain disabled; an omitted specialistId remains Main Agent.
- Plan artifacts, persisted approval, active context, and delivery receipts remain under
  runtimeContext.plan. The originating Conversation Turn remains the Plan owner; related later
  ordinary or application Attempts on the same durable Message Branch receive it as active context
  without taking ownership. Delegated attempts, messages, and questions remain under
  runtimeContext.delegatedWork.

Project Session defaults add one `sessionDefaults` JSON-text column to the Project table. Existing
rows migrate to `{}` and therefore retain prior behavior. Agent routing reuses the existing Settings
JSON fields.

No persistent Session status enum value is added. Existing waiting-plan-approval remains the
durable Session status, while a public Run remains running and carries an attention discriminant.
Plan delivery receipts may persist `accepted` after the provider boundary so restart recovery can
settle that one-shot wakeup without replaying it.

## Machine-readable output

Use `--json` to emit one result. `--jsonl` requires `run --wait` and emits progress events followed by
the final run object, one JSON value per line:

Every Run object includes its effective `cwd`; progress events and Session summaries do not.

The event stream includes `run.progress` phase changes and ten-second liveness heartbeats before the
first visible provider output. Each progress payload includes `runId`, `sessionId`, `projectId`,
`phase`, `timestamp`, `elapsedMs`, and `heartbeat`. Its timer starts after Task has prepared the
Session and registered its Run; Session creation or resume time before registration is outside this
stream. Every emitted Run event also carries top-level `sequence`, `runId`, `sessionId`, and
`projectId` fields. The client reconnects with its last sequence after an unexpected disconnect. If
the bounded, process-local replay suffix is unavailable, JSON Lines output includes a
`stream.resync-required` control event and final Run state still comes from the Task HTTP API.

```bash
open-science run \
  --project <project-id> \
  --prompt-file ./task.md \
  --approval-profile auto \
  --wait \
  --jsonl
```

`--json` and `--jsonl` cannot be used together. Structured errors use this shape:

```json
{ "error": { "code": "invalid_cli_usage", "message": "--project is required." }, "exitCode": 2 }
```

Exit codes form part of the automation contract:

| Exit code | Meaning                                                                                    |
| --------- | ------------------------------------------------------------------------------------------ |
| `0`       | The command succeeded, including a completed waited run.                                   |
| `1`       | A run failed, status found no service, or a general command failure occurred.              |
| `2`       | CLI usage was invalid.                                                                     |
| `3`       | The local daemon was unavailable.                                                          |
| `4`       | A requested project, run, session, artifact, Literature item, or Specialist was not found. |

Codex login can propagate the native login process exit code (a signal without a code becomes `1`).
A successfully cancelled Run is not itself a CLI failure; inspect its `cancelled` status.

Timeouts and `session_busy` conflicts use exit code `1` and retain their distinct `timeout` and
`session_busy` error codes in structured output.

## Artifacts

List the artifacts produced for a session and download one by ID:

```bash
open-science artifacts list <session-id> --json
open-science artifacts download <download-id> --session <session-id> --output ./report.md --json
```

Artifact output paths are resolved relative to the current working directory.

## Literature

Read the running service's Literature library and format citations:

```bash
open-science literature search "single-cell atlas" --project "First review" --json
open-science literature show <item-id> --json
open-science literature styles
open-science literature format <item-id> <item-id> --style apa --locale en-US
open-science literature lookup 10.1038/s41586-020-2649-2
```

`search` matches title, abstract, journal, author, personal note, and identifiers in the global
library; omit the query to browse. `--project` limits results to records linked to that Project.
Pages default to the service page size; `--limit` accepts 1-100 and `nextOffset` is the next
`--offset`. `format` prints one bibliography entry per line; `--json` also returns in-text
citations and BibTeX/RIS exports. `--locale` accepts `en-US` (default) or `zh-CN`. Use `styles`
for style IDs. `lookup` accepts a DOI, `pmid:<n>`, `pmcid:PMC<n>`, or `arxiv:<id>` and always
prints JSON. It queries external registries through the service and does not save the record.

Record objects mirror the running service's Literature schema; only `id`, `item`, `entries`,
`nextOffset`, `references`, `exports`, and `imported` are stable fields. A missing or stale item
ID returns `literature_item_not_found` (exit code `4`) for both `show` and `format`. Older
services without these commands return `unsupported_capability`.

### Adding and organising records

```bash
open-science literature import ./refs.bib
open-science literature import ./refs.ris --commit --project "First review" --json
open-science literature add 10.1038/s41586-020-2649-2
open-science literature link <item-id> <item-id> --project "First review"
open-science literature unlink <item-id> --project "First review"
open-science literature collection create "Methods" --parent <collection-id>
open-science literature collection add <collection-id> <item-id> <item-id>
open-science literature status read <item-id>
open-science literature trash <item-id>
open-science literature restore <item-id>
```

`import` reads BibTeX, RIS, or NBIB from a file, or from stdin with `-`. Without `--commit` it
only previews entries, statuses (`ready`, `warning`, `existing`, `conflict`, `invalid`), and
warnings, and saves nothing. `--commit` imports the records. `--duplicates` defaults to `reuse`,
which keeps the existing record for a matching identifier; `separate` keeps a second copy and
`fill-missing` completes empty fields on the existing record. `--collection` adds the imported
records to a collection, and `--project` links them to a Project after import. If the Project
link fails, the records stay imported, the error code is `literature_project_link_failed`, and
the message lists the item IDs; link them with `literature link` instead of importing again.

`add` resolves a DOI, `pmid:<n>`, `pmcid:PMC<n>`, or `arxiv:<id>` and saves it, reusing an
existing record with the same identifier. `unlink` and `collection remove` only remove the
membership. `trash` moves records to the Literature trash and `restore` returns them; neither
deletes permanently. These commands write through the same service owners as the desktop and
Web UI, which refresh automatically.

Permanent deletion, collection deletion, merges, metadata edits, smart collections, PDF and
attachment imports, citation style imports, and journal binding are not available from the CLI.

## Current scope

For Kubernetes, Hugging Face Jobs, Modal and Ray, `--compute-host` (or `computeHostIds` in the
Task SDK) selects a configured target for the Session. The agent can request a job on that target.
Each submission requires human approval in the desktop or Web UI. The CLI and Task SDK expose
no direct job submission or Compute approval command.

The CLI does not expose file/directory attachments or per-run Agent framework selection.
New Sessions accept provider/model selection; resumed Sessions use `session config update`.
The help listing still includes `cli install`, but the Node host cannot perform this desktop-only
operation. Use Settings in the desktop application to install a desktop launcher.

### SSH Compute Host administration

Core MCP and the CLI share the Desktop Compute Host data source. Use `--host-port` for the remote
SSH port; `--port` remains the local Open-Science service port.

```bash
open-science compute host list --json
open-science compute host add --address 122.51.204.160 --user ubuntu --host-port 22 --json
open-science compute host test --provider-id <provider-id> --json
open-science compute host remove --provider-id <provider-id> --json
```

Use Core MCP `set_compute_host_password` or `open-science tools call set_compute_host_password --json`
to prepare the hidden local handoff. Every action requires a `handoffId` and `operationId`.

| Action   | Fields                                                                                |
| -------- | ------------------------------------------------------------------------------------- |
| `create` | `address` or `sshAlias`, `username`, and `port`. Password authentication is implicit. |
| `reset`  | Existing `providerId` and its current `expectedRevision`.                             |
| `change` | Existing `providerId`, current `expectedRevision`, and target `authenticationMode`.   |

Run the returned `open-science compute host set-password --handoff-id <handoff-id>` command
with its Profile in a TTY, then query the same handoff. Passwords are entered at the hidden
TTY prompt. Reusing a handoff ID with the same inputs returns its existing receipt.
Reusing it with different inputs returns `request_id_conflict`.

A failed handoff exits with code 1 and reports its error code. Use `--json` to read the same
structured receipt. With `host_key_unknown`, get the SHA-256 fingerprint of the offered
key type from a trusted server console or administrator. Compare it against the fingerprint
shown by interactive SSH using the same address or alias and port. Confirm it only if it matches.
With `host_key_changed`, verify the rotation before updating the saved host key. When the handoff
has the target alias and port, CLI prints a terminal command that checks the key without attempting
password login. Request a new handoff after resolving the cause. A previous failed handoff returns
its recorded failure.

For either host-key error, MCP `get_compute_host_password_handoff` and `test_compute_host` return
`next` with a user-owned `verify_ssh_host_key` action, fingerprint instructions, and the follow-up
tool. If the target is not available in the result, find it with `list_compute_hosts`. Present the
instructions and wait for the user to confirm the fingerprint and trust before following
`afterVerification`. Preserve the server's host-key checking and the user's trusted keys.

## Connector management

Connector commands use the running backend and the same saved Settings as the desktop and web UI.
Use `--config-root` to select the intended instance. Custom MCP and credential mutations require a
local authenticated connection; run the CLI on the server itself, including through SSH.

```sh
open-science connector list --json
open-science connector show context7 --json
open-science connector enable context7
open-science connector disable context7
open-science connector add --json < connector.json
open-science connector update context7 --json < connector-update.json
open-science connector remove context7
open-science connector test context7 --json
```

`add` reads an object with `name`, `displayName`, `transport`, and `command` (stdio) or `url`
(`streamable_http` or `sse`). Optional fields include `args`, `description`, `envCredentialIds`,
`headerCredentialIds`, and `oauthCredentialId`. Names and IDs remain stable on update. `update`
requires `transport`; omitted credential bindings retain their saved values. Use an empty binding
object to clear environment/header bindings. Only custom MCP Connectors can be added, edited, or removed.

```json
{
  "name": "context7",
  "displayName": "Context7",
  "transport": "streamable_http",
  "url": "https://mcp.example.test/mcp"
}
```

`list` and `show` expose safe Settings views, not raw credential material. `enabled` is a selection
preference, not proof of connectivity or a global revocation of Specialist access. `availability`,
`checking`, credential-presence fields, and `skillProjectionStatus` retain their Settings meanings.
Changes reuse existing agent refresh behavior. Start a new session if its tool list remains unchanged;
these commands do not force-reset active conversations.

`test` opens a separate MCP connection, discovers tools, and closes it. It does not enable a disabled
Connector or execute business tools. Its result is `{ success, toolCount?, message, stage?, code? }`; failure exits
nonzero. Discovery is bounded to ten seconds. Bundled Connector live diagnostics are unsupported.
OAuth refresh may update existing encrypted token state; testing does not perform first-time browser login.

### Credentials

```sh
open-science credential list --json
open-science credential add --json < credential.json
open-science credential update <credential-id> --json < credential-update.json
```

Credential writes read JSON exclusively from stdin. Do not put secrets in command arguments or shell
history. Protect any input file and remove it when no longer needed. A token input has the shape
`{ "displayName": "Service token", "kind": "token", "secret": "..." }`; `api_key` is also supported.
The returned `createdCredential.id` can be bound in `envCredentialIds` or `headerCredentialIds`.
Updates accept `displayName` and/or `secret`. Existing OAuth registration can be created with `kind:
"oauth"`, `resourceUri`, remote `transport`, and an `oauth` registration object, then authenticated
through Settings. First-time browserless OAuth login is outside these commands.

Secrets use the OS-protected store by default. Linux headless deployments without a usable keyring
can explicitly opt into unencrypted local file storage:

```sh
open-science start --credential-store=file --no-open
```

Continue using the normal Settings forms and credential commands. The selected mode applies to new
and updated Settings-managed secrets: provider API keys and app-managed subscription tokens, GitHub
and literature keys, shared connector credentials, custom MCP secret environment/header values,
and Settings-managed OAuth client secrets and token state. Compute passwords and protected Compute
data keep their independent OS-storage requirement; external framework login stores keep their own
behavior. This flag does not disable any sandbox.

File mode reuses `settings.json` and `credentials.json` under the application's configuration root.
Secret refs use `file:v1:` followed by base64 **encoding, not encryption**. The existing atomic writer
creates files and temporary replacements with POSIX mode `0600`. Keep the configuration directory
private; anyone who can read these files can recover the secrets. Do not copy them into images,
repositories, logs, or support reports. A disposable container filesystem discards them when the
container is removed; a persistent volume retains them. A tmpfs mount can be used when disk
persistence is unwanted. Open-Science does not delete configuration automatically on shutdown.

Specify the option at every startup, including after updates. It is a startup choice, not a saved
preference. The default (or `--credential-store=os`) requires OS protection. An already-running
backend rejects explicit mode selection: stop it before restarting with the desired option. File
mode is supported only by the Linux headless backend, not desktop launches or macOS/Windows.

Legacy `plain:` refs remain readable in explicit file mode without rewriting them.
Existing encrypted refs are not automatically migrated or downgraded. They still require the original
OS vault to read, even in file mode; otherwise re-enter the credential. New/refreshed values saved in
file mode use the file format. File refs require explicit file mode to read and are unreadable by
older releases. To switch a file credential back to OS storage, restart in OS mode and explicitly
replace it with the key while the vault is available. Existing unreadable records remain intact.
These commands do not migrate historical configuration or store diagnostic history. Older backends that
lack the endpoints return an endpoint error; the CLI never falls back to editing Settings files directly.

## External agents through MCP

For npm setup, use the [external agent quick start](https://github.com/aipoch/open-science#connect-your-own-agent-through-mcp).
The client launches one stdio adapter per connection. Open-Science owns the backend and research
runs, so disconnecting a client leaves the service running. The default setup has three required
servers that share one profile and local service: `open-science-core`, `open-science-research`, and
`open-science-literature`.

### Choose your agent

Register the local stdio adapter using your client's configuration format.
On macOS and Linux the npm launch command is `npx --yes @aipoch/open-science@latest mcp --group <group>`.
On Windows, use `cmd.exe` as the executable and
`["/d", "/c", "npx", "--yes", "@aipoch/open-science@latest", "mcp", "--group", "<group>"]` as its arguments.
In the Codex and Claude registration commands below, use
`-- cmd.exe /d /c npx --yes @aipoch/open-science@latest mcp --group <group>` after the server name on Windows.

Use one entry for each group. `core` provides setup and delivery, `research` provides Project,
Session, Run and interaction operations, and `literature` provides Literature operations.

| Agent                    | Where to configure it                                                                                                                                                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WorkBuddy                | Add a custom local MCP server using the [README configuration](https://github.com/aipoch/open-science#connect-your-own-agent-through-mcp).                                                                                                                                                    |
| Codex CLI                | Add `open-science-core`, `open-science-research`, and `open-science-literature` with `codex mcp add <server> -- npx --yes @aipoch/open-science@latest mcp --group <group>`.                                                                                                                   |
| Claude Code              | Add the three groups with `claude mcp add --transport stdio <server> -- npx --yes @aipoch/open-science@latest mcp --group <group>`.                                                                                                                                                           |
| DeepSeek TUI / Harness   | Add one [DSH MCP client entry](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/mcp/mcp-client) per group with `serverName: open-science-<group>`, `transport: stdio`, `command: npx`, and `args: ['--yes', '@aipoch/open-science@latest', 'mcp', '--group', '<group>']`. |
| GitHub Copilot (VS Code) | In [VS Code's MCP configuration](https://code.visualstudio.com/docs/copilot/customization/mcp-servers), put the three README entries under `servers` and set each `type` to `stdio`.                                                                                                          |

#### Other local clients

Other local clients include Aider, Amp, Antigravity, AtomCode, Claude Desktop, Cline, CodeBuddy, Cursor Agent, Devin, Gemini CLI, Grok Build, Hermes, Kilo, Kimi CLI, Kiro CLI, MiMo, Mistral Vibe, OpenClaw, OpenCode, Pi, Qoder CLI, Qwen Code, Raven, Reasonix, Trae CLI, and Vela.
For these clients, check whether your installed edition can launch a local stdio MCP server.
If it can, use one npm entry per group and ask the agent to list your Open-Science projects.
Clients with local shell access can also use the [Open-Science CLI](#optional-codex-setup).
The directory identifies setup options; individual host sessions still need end-to-end verification.

### Profiles and installed launchers

If the CLI is already installed and available on the client's PATH, use `open-science` as the
command and `["mcp", "--group", "<group>"]` as its arguments. To target a custom profile, add
`"--config-root", "/absolute/path/to/profile"` after the group in the client's argument list.
Use the absolute CLI path if the client cannot find the installed command.

`--profile` is an alias for `--config-root`. Without an explicit path, discovery honors
`OPEN_SCIENCE_CONFIG_ROOT`, then `OPEN_SCIENCE_STORAGE_ROOT`. With neither set, it checks
`~/.open-science-project` (development) before `~/.open-science` (production).
For a source checkout, use `node` as the command and put the absolute path to
`packages/open-science/cli.mjs` before `mcp` in `args`, followed by `--group` and one of the three group IDs. Initializing the MCP connection registers the selected Profile without starting the backend. Call `get_service_status` to inspect it and call `start_service` only after the user explicitly requests startup. A new service started by `start_service` uses an OS-assigned local port; existing services keep their port. The local guide and capability catalog remain available while the service is stopped. Closing the MCP connection leaves an explicitly started service running; use `stop_service` or `open-science stop` after relaying the user's normal/force choice. `open-science mcp --help` only prints help.

Some Agent hosts terminate processes started during a task. WorkBuddy Desktop can reclaim its
worker when a turn ends, stopping a backend started inside that worker. To keep the service
available between turns, start it from the local terminal with
`open-science start --no-open --profile <path>`. Use `get_service_status` in WorkBuddy to confirm
that MCP connects to the same Profile and instance.

If startup fails, check the selected profile's status and startup log. Tool names use lowercase
`snake_case`; argument names use `camelCase`. Choose explicit resource IDs returned by Open-Science.

On a running instance, `get_service_status` reports the verified `lifetime` when available.
`apps` counts connected Open-Science App sessions, `explicit` indicates persistent running, and
`stopping` indicates shutdown in progress. A `lifetime` of `"unknown"` leaves those facts
unconfirmed. Check active work separately before relaying a stop request.

### Open in a built-in browser

In Codex Desktop, a request to start Open-Science opens its built-in browser when `open_in_codex`
is available to the current chat. Honor an explicit browser choice. For a service-only request,
start the service and leave the browser closed.

For an interactive startup or a request to open Open-Science, check whether the current host
provides a native browser opener that can reach the local service. Check Core's `get_service_status`
for the intended Profile. If stopped, call `start_service` only when the user authorizes startup.
It starts the backend without opening a browser. Verify that the service is running before
requesting a browser link.

Call Core MCP's `open_in_builtin_browser` with one of these destinations:

| Destination         | Arguments                                 |
| ------------------- | ----------------------------------------- |
| Home page           | `{}`                                      |
| Settings > Model    | `{"section":"model"}`                     |
| Settings > Runtimes | `{"section":"notebook"}`                  |
| Project Session     | `{"projectId":"<id>","sessionId":"<id>"}` |

The tool returns `{status: "host_open_required", url, expiresAt}`. Pass `url` directly to the host
opener without printing or prefetching it. In Codex, call
`open_in_codex({ placement: "right", target: { type: "browser", url } })`.
The MCP result means the short-lived, single-use link is ready. Confirm actual navigation using
the host's browser state when available. A `queued` receipt alone means the open is pending.
Request a fresh link only if the queued link expires and the host is ready to open it.

Use `open_setup` for the home page or settings and `open_session` for a Session when the user asks
for the system browser. Use the same fallback for an ordinary request when the host lacks a
built-in opener. Keep a Provider sign-in with a `handoffId` on the existing `open_setup` flow.
If the built-in browser was explicitly requested and is unavailable, report that outcome.
If a built-in opening attempt fails, report the failure before offering a separate system-browser
action for an ordinary request.

### Discover capabilities

Use MCP `list_capabilities` (optional `group` and `checkService`) and `describe_capability` (`name`),
or their CLI equivalents:

```bash
open-science tools list --json
open-science tools list setup --check-service --profile /absolute/path/to/profile --json
open-science tools describe doctor --json
open-science tools call get_agent_guide --json
```

The catalog groups discovery, setup, research, and delivery and reports exposure separately for
CLI and MCP. `tools call <name> --json` accepts a JSON object on stdin (empty input means `{}`),
and only calls capabilities with CLI exposure. The equivalent MCP invocation uses the published
`tools/list` schema. Service support is `unknown` until there is evidence, `unavailable` when
the selected service cannot be checked, and `not_required` for local discovery. `checkService`
defaults to `false`; using it probes the existing service without starting it. The doctor check
recognizes the bootstrap advertisement or confirms the read endpoint on older services.

Read the Markdown resource `openscience://agent/guide` or call `get_agent_guide` if the MCP client
does not expose resources. The full local workflow requires the external Agent, MCP process, and
service on the same machine with access to the input and delivery files.

To switch a branch, call `list_session_branches` first and pass its `activeFrameId`,
`activeBranchId`, and `revision` to `switch_session_branch` as `frameId`, `previousBranchId`,
and `expectedRevision`. The operation only changes a writable idle Session; imported read-only
Sessions, active work, stale revisions, and changed selections are rejected without a write.

Use Research MCP `read_notebook_run_output` or CLI
`open-science tools call read_notebook_run_output --json` to recover saved Notebook output.
Pass the Project, Session, branch and run IDs. Select `field: "script"`, `"stdout"`, `"stderr"`,
or `"traceback"`, or use `field: "output"` with an `outputIndex` from `get_notebook_run`.
For display output, also pass one of its MIME types. Start without an offset and pass the
returned `nextOffset` until it is absent. Pages contain at most 8,192 UTF-16 code units without
splitting a Unicode character. Join the content before decoding a base64 image or parsing JSON.
The returned data is limited to what Notebook retained and the call never starts a kernel.

| Tool                                    | Purpose                                                                    |
| --------------------------------------- | -------------------------------------------------------------------------- |
| `get_service_status`                    | Read the selected Profile service without waking it                        |
| `start_service`                         | Explicitly start or reuse the selected Profile service                     |
| `stop_service`                          | Stop the selected Profile after relaying normal/force choice               |
| `doctor`                                | Check Agent and Python/R Notebook readiness                                |
| `list_runtimes`                         | List available and detected Agent runtimes                                 |
| `select_runtime`, `prepare_runtime`     | Select or prepare an explicitly chosen runtime                             |
| `list_providers`                        | Inspect compatible Providers and their models                              |
| `list_model_connection_options`         | List verified non-secret model connection methods                          |
| `begin_model_connection_handoff`        | Start a Profile-bound user model connection handoff                        |
| `import_agent_subscription`             | Reuse an explicitly chosen local Agent subscription and validate the model |
| `get_model_connection_handoff`          | Recheck a model handoff by its ID                                          |
| `cancel_model_connection_handoff`       | Cancel a pending model connection handoff                                  |
| `save_api_provider`                     | Validate and save an API Provider connection                               |
| `activate_provider`                     | Select a saved API Provider and model                                      |
| `configure_provider`, `open_setup`      | Set up a keyless Provider or open Web in the system browser                |
| `open_in_builtin_browser`               | Prepare a single-use link for the host's built-in browser                  |
| `list_compute_hosts`                    | List paged non-secret SSH Compute Host profiles and probes                 |
| `save_compute_host`                     | Create or update a host from an SSH alias and overrides                    |
| `set_compute_host_password`             | Create a hidden local password handoff without a password field            |
| `get_compute_host_password_handoff`     | Read a password handoff status without exposing its secret                 |
| `test_compute_host`                     | Probe one host through the local authentication service                    |
| `remove_compute_host`                   | Remove an unused host or report blocking jobs                              |
| `prepare_notebook_environment`          | Start installation of the selected managed environment                     |
| `get_notebook_environment_operation`    | Read original setup or repair progress by ID                               |
| `cancel_notebook_environment_operation` | Request cancellation of the exact operation                                |
| `repair_notebook_environment`           | Request a repair of the selected managed default                           |
| `list_notebook_runtimes`                | List interpreter IDs, sources, and readiness by language                   |
| `register_notebook_interpreter`         | Probe an existing interpreter selected by the user                         |
| `enable_notebook_runtime`               | Enable a specific runnable interpreter                                     |
| `execute_notebook`                      | Execute Python/R code with a durable request ID                            |
| `get_notebook_run`                      | Read an exact Notebook execution by request ID                             |
| `read_notebook_run_output`              | Read one bounded page of saved Notebook code, text, or rich output         |
| `list_projects`                         | List projects and IDs                                                      |
| `update_project_archive`                | Archive or restore a Project with `archiveRevision`                        |
| `create_project`                        | Create a persistent project                                                |
| `update_project`                        | Update project metadata and Agent Context                                  |
| `get_project_session_defaults`          | Read defaults for new Sessions and the Project revision                    |
| `update_project_session_defaults`       | Update defaults for new Sessions                                           |
| `list_sessions`                         | List sessions, optionally by project                                       |
| `update_session_archive`                | Archive or restore a Session with `revision`                               |
| `get_session`                           | Read Session status and import or Fork provenance                          |
| `list_project_files`                    | List Project uploads and published Artifacts                               |
| `read_project_file`                     | Read a bounded range of one exact file Version                             |
| `upload_project_file`                   | Upload a selected local file into a writable Project Session               |
| `get_project_file_upload`               | Query the durable receipt of an upload by its original request ID          |
| `open_session`                          | Open a validated Session in the system browser                             |
| `list_session_branches`                 | List Frame and Message Branch selections for a Session                     |
| `list_session_history`                  | Read a bounded page of one Message Branch history                          |
| `list_notebook_runs`                    | List bounded Notebook Run metadata for one branch                          |
| `get_notebook_run`                      | Read capped code/text and deferred output references                       |
| `switch_session_branch`                 | Persistently select a branch in a writable Session                         |
| `get_session_configuration`             | Read session configuration and revision                                    |
| `update_session_configuration`          | Update settings with `expectedRevision`                                    |
| `start_run`                             | Submit research under a caller-supplied request ID                         |
| `get_submission`                        | Read the original durable receipt                                          |
| `wait_submission`                       | Wait until the original receipt leaves `pending`                           |
| `get_run`                               | Read progress, output and attention state                                  |
| `wait_run`                              | Wait until a Run finishes or needs attention                               |
| `cancel_run`                            | Explicitly cancel a run without undoing previous effects                   |
| `get_plan`                              | Read the plan and its version/revision                                     |
| `respond_plan`                          | Approve/reject a reviewed version or request changes                       |
| `list_interactions`                     | Find pending decisions in a Run or Project and Session                     |
| `get_interaction`                       | Read a scoped decision, Plan or continuation receipt                       |
| `respond_permission`                    | Relay or decide one scoped permission or Notebook review                   |
| `answer_question`                       | Answer AskUser using user input or known context                           |
| `set_run_interaction_mode`              | Add or withdraw routine delegation for one task                            |
| `continue_notebook`                     | Relay a user's decision to continue a specific stop                        |
| `list_artifacts`                        | List published Artifact versions and download IDs                          |
| `download_artifact`                     | Deliver one listed version to a new local file                             |
| `get_delivery_status`                   | Check report and result table delivery for one Run                         |
| `export_session`                        | Export one Session to a local `.science` file                              |
| `respond_export_review`                 | Relay a user's decision about a specific sensitive export                  |
| `check_session_import`                  | Check automatic import readiness                                           |
| `import_session`                        | Import a local `.science` file as a read-only Session                      |
| `fork_session`                          | Create a writable copy after the user agrees                               |
| `get_package_operation`                 | Check the outcome of a specific package operation                          |
| `search_literature`                     | Search or browse Literature library records                                |
| `get_literature_item`                   | Read one Literature record                                                 |
| `list_citation_styles`                  | List citation styles available for formatting                              |
| `format_references`                     | Format records as citations with BibTeX/RIS exports                        |
| `search_literature_source`              | Search PubMed and return a page of item metadata for preview and import    |
| `get_reference_metadata`                | Resolve DOI/PMID/PMCID/arXiv metadata without saving it                    |
| `preview_literature_import`             | Preview a BibTeX/RIS/NBIB or item import without saving                    |
| `import_literature`                     | Commit confirmed records and optionally link them to a Project             |
| `create_literature_item`                | Add one record from a DOI/PMID/PMCID/arXiv identifier                      |
| `update_project_literature`             | Link or unlink records and a project                                       |
| `create_literature_collection`          | Create a collection                                                        |
| `update_collection_items`               | Add or remove records in a collection                                      |
| `set_reading_status`                    | Set unread, reading, or read                                               |
| `set_literature_lifecycle`              | Move records to the trash or restore them                                  |

Core also exposes `retry_package_cleanup` by original operation ID or correlation ID, and the
Windows setup tools `start_notebook_network_protection` and
`get_notebook_network_protection_operation`.

`search_literature_source` accepts `source: "pubmed"`, a PubMed `query`, optional `offset`
(0–9,998) and `limit` (1–50). `total` retains the full match count; `searchableTotal` is capped at
9,999. Follow `nextOffset` until it is `null`. Optional `unmatchedTerms` lists phrases and field names PubMed did not apply as entered,
including ignored phrases and unmatched quoted phrases. The result still includes valid matches.

`list_projects` and `list_sessions` hide archived objects by default. Pass
`{"includeArchived": true}` when locating a Project or Session to restore. Archive and restore
operations require the revision returned by the corresponding read: use
`update_project_archive` with `projectId`, `archived`, and `expectedArchiveRevision`, or
`update_session_archive` with `projectId`, `sessionId`, `archived`, and `expectedRevision`.
Stale revisions, active work, pending authorization, and imported read-only Sessions are rejected;
read the latest object before retrying.

To use a local dataset in a writable Session, upload the user-selected file first:

```bash
open-science project file upload /absolute/path/observations.csv \
  --project <project-id-or-name> --session <session-id> --request-id input-001 --json
open-science project file status --request-id input-001 --json
```

Research MCP provides `upload_project_file` with `projectId`, `sessionId`, `sourcePath`, and
`requestId`, and `get_project_file_upload` with `requestId`. The local bearer-authenticated service
streams the selected regular file into its existing upload store. The completed receipt includes
`sourceFileId`, `sourceVersionId`, `name`, `sizeBytes`, and SHA-256 `checksum`. Use
`list_project_files` and `read_project_file` to check that exact version. Submit it in
`start_run.uploadVersionIds` to attach it to the research turn. The CLI equivalent is:

```bash
open-science run --project <project-id> --session <session-id> \
  --upload-version <source-version-id> --prompt "Analyze the uploaded CSV"
```

Repeat `--upload-version` for multiple inputs. Supply 1–16 unique upload version IDs.
The local service validates each version in the selected Project, stages it for the Notebook and
provides the prepared input path. An older service rejects this option before submitting.
Notebook permission and approval still apply.

Keep the request ID before submission. After a timeout or disconnect, query the original operation
before retrying. A completed request returns the original version even after a service restart.
If the service confirms the upload failed before publishing, the original receipt reports
`failed` with `project_file_upload_failed`. Correct the problem and supply a new request ID.
An interrupted operation reports `unconfirmed` and cannot publish again under the same ID. Inspect
Project files to determine whether it published before creating a new request. Source paths and
optional display names are bound to the request ID. A repeat with different arguments is rejected.
Uploads require a writable Session in the selected Project and explicit user authorization for the
local input. A successful upload does not start research or approve Notebook execution.

Generate and retain a `requestId` before calling `start_run` over MCP or `tools call`. Send
`{ "requestId": "analysis-001", "projectId": "…", "prompt": "…" }`. The result is a durable
receipt, which can be pending. Read it with `get_submission`, or use `wait_submission` to observe
it until it leaves `pending`. The pending receipt's `next` names `wait_submission` and the same
`requestId`. An accepted receipt provides the `runId` for `get_run` or `wait_run`; an interrupted
or failed receipt does not start another Run. When continuing an existing Session, include its
`sessionId` and use its current provider, model, reasoning effort, memory, and enabled Compute
Hosts. Change those via `update_session_configuration` before starting the Run. Both wait tools
default to `timeoutMs: 10000` and accept up to `30000`. They return the applied budget and the
receipt or Run. Timeout returns the same budget and reference for the next read. Disconnecting
or timing out never cancels the study; use `cancel_run` to cancel explicitly.

After a lost response or service restart, always query the same `requestId` in the original
profile. The same effective submission and ID resolve to the same receipt; a changed request
under that ID fails with `submission_conflict`. A Run interrupted by restart reports
`failureCode: "process_restarted"`. Use a new ID for a separately authorized research turn.
Older services without durable submission support reject the operation without writing a Run.

A failed receipt with `error.code: "provider_auth_required"` means the provider rejected
authentication during Run preparation. Use the private Settings entry point in `error.next` to
ask the user to restore access in the same profile. Recheck setup after the user's action. The
original receipt is final and will not replay, even if the user signs in later.

Use the session and Run IDs from `get_run` to list the Artifacts for that research.
Notebook working files must be published as Artifacts before they can be downloaded. For each
Artifact, pass its `downloadId` and `sessionId` to `download_artifact`; `artifactId` identifies
the lineage and `versionId` identifies the immutable version. Files default to
`<profile>/agent-delivery/<downloadId>/<Artifact name>`. An explicit `outputPath` is an absolute
local path in an existing directory. The destination filesystem must support hard links. An
existing file, directory or symbolic link is refused. A download returns the actual path, bytes,
SHA-256 and verification result. Verification requires the size and checksum of the source version.

For `get_delivery_status`, pass the Run ID and exact requested `reportName` and `tableName`, plus
`reportPath` or `tablePath` from the download receipts if custom paths were used. Omitted paths
are checked only in the default delivery directory. Only Artifacts associated with this Run count.
`missing` and `partial` describe how many requested outputs are available. `available` means both
outputs exist at the source and at least one local file did not verify at the checked path. No
background verification is pending. `verified` means both local files match their source versions;
it does not validate the scientific result.

Successful calls return `structuredContent: { "result": ... }` plus the same JSON in text content.
Tool failures set `isError: true` and return `{ "error": ... }` with `code`, `message`, `owner`,
`requiresUser`, `retryable`, `next`, and available recovery references. CLI Agent calls use the
same result on stdout or the same error with `exitCode` on stderr. An `unconfirmed` completion
status means the original write may already have taken effect; query the original state before
deciding whether to repeat it. Error output excludes raw service messages and credentials.

Use the exact `projectId` from `list_projects` or `create_project` before submitting research.
Use `list_sessions` with that Project ID to choose an existing Session, then pass both IDs to
`get_session` to verify the association. The resource tools never choose a Project or Session for
you. To start a new Session, submit research with the Project ID and omit `sessionId`.

For `update_project`, use the Project's latest `updatedAt` as `expectedUpdatedAt`. Use the
timestamp from `get_project_session_defaults` when updating defaults and the `revision` from
`get_session_configuration` as `expectedRevision` when updating a Session. Configuration input
uses flat fields such as `providerId`, `model`, and `reasoningEffort`; pass both
`enabledComputeHostIds` and `selectedComputeHostIds` when replacing Compute Hosts. Session reads
report persisted and effective settings; Project defaults only apply when creating a Session.
Configuration reads and writes accept `projectId` to verify the Session belongs to that Project.

`get_session` reports `readOnly: true` and `packageOrigin` for an imported Session. It can be
inspected but cannot be configured or resumed. A writable Fork reports `forkOrigin`. A missing
`readOnly` on an older service does not establish that a Session is writable.

Runs use the service's configured framework and authorization defaults. `start_run` accepts an
existing Session, flat model fields, skills, a Specialist, Compute Hosts, Memory, and plan-first
options. Its task interaction mode defaults to `relay`. Use `delegate` only when the user has
delegated routine decisions for that task. Use the Run's attention state and the scoped response
tools above to handle pending decisions. Plan approval or rejection requires the reviewed Plan
version and revision. Notebook continuation and sensitive export each need a specific user decision.

`search_literature` defaults to 20 records per page and accepts a `limit` from 1 to 100.
`format_references` defaults to `en-US`. `get_reference_metadata` and `create_literature_item` contact external registries
through the service, so they are marked open-world. Use `preview_literature_import` (or
`open-science tools call preview_literature_import --json`) with reference text or item objects.
After the user confirms, send the same source with `mode: "commit"` to `import_literature` and
include `projectId` if they requested a Project link. Commit requests may include
`onTrashedMatch: "reject"` to reject the entire batch before writing if a matching identity is in
Trash, including records moved there after preview. The service reports `[literature-import:trashed-match]` (SDK/MCP code
`literature_import_trashed_match`); refresh the preview before retrying. Omitting this policy retains restore-and-reuse behavior.
This policy is available through the SDK, MCP, and `open-science tools call import_literature --json`. Legacy `mode: "preview"` is also supported
without destination fields. If
its Project link fails after commit, the error includes `itemIds`; link them with
`update_project_literature` rather than repeating the import. Literature writes never delete
records permanently: `set_literature_lifecycle` with `deleted` moves them to the trash.

MCP access grants the listed operations for the selected profile under its existing permissions.
The adapter is not a separate sandbox or a read-only view. Project/configuration changes, plan
responses, Literature changes and research runs persist through existing business owners and may
write files or incur model costs. Local delivery and Session package tools use the shared filesystem
and require the authenticated local Task connection. MCP does not expose arbitrary shell or RPC
access, raw credential values, or a remote HTTP MCP endpoint.

Standard output carries only MCP protocol messages. Closing stdin or sending SIGINT/SIGTERM
closes the adapter and its pending network requests; it neither stops the service nor cancels
accepted runs. MCP request cancellation likewise stops waiting, not the persisted operation.
Use `cancel_run` explicitly to cancel research.
