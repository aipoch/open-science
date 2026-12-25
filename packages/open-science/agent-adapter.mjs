/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { sessionFilmCapabilities } from './agent-session-films.mjs'
import { artifactCapabilities } from './agent-artifacts.mjs'
import { existingMcpCapabilities } from './agent-capabilities.mjs'
import { inspectAgentDeliveryDirectory } from './agent-delivery-directory.mjs'
import {
  createModelHandoff,
  isModelHandoffTerminal,
  loadModelHandoff,
  MODEL_HANDOFF_METHODS,
  updateModelHandoff
} from './agent-model-handoff.mjs'
import { projectAgentNotebookReadiness, readinessActions } from './agent-notebook-readiness.mjs'
import { checkAutomaticImport, getAgentPackageCapabilities } from './agent-package-capabilities.mjs'
import {
  computeHostKeyRecovery,
  openBrowser,
  providerTerminalAction,
  setupAction
} from './agent-setup-action.mjs'
import {
  MCP_GROUP_IDS,
  capabilityBelongsToMcpGroup,
  mcpGroupForCapability
} from './agent-mcp-groups.mjs'
import { mcpCapabilityDigest, readMcpGroupStatus } from './agent-mcp-readiness.mjs'
import { checkServiceUpgrade } from './agent-upgrade-plan.mjs'
import { connectToOpenScience } from './index.mjs'
import {
  getServiceStatus,
  requireStandaloneStartupHandoff,
  startService as startLocalService,
  stopService as stopLocalService
} from './service-control.mjs'
import { describeUpgradeStatus } from './upgrade-diagnostics.mjs'

export const agentGuideUri = 'openscience://agent/guide'
export const agentGuide = `# Open-Science for external agents

Run the agent, the Open-Science service, and the MCP process on the same machine with access to the input and delivery files. A remote service path is not a file the agent can read.

Install Open-Science with the application's installer or npm package. Start the selected profile with \`open-science start --no-open\`, or connect a local stdio MCP client to \`open-science mcp\` and call \`start_service\` when the user requests startup.

If Open-Science is not installed, ask whether the user wants Desktop or CLI. Desktop installation does not imply that CLI or MCP is available: on macOS and Linux, install the launcher from Settings > General > Command line tool, add its directory to PATH, open a new terminal, and recheck \`open-science version --json\`. On Windows, recheck the launcher in a new terminal after installation. Prefer Core MCP, then CLI, then Desktop's manual import. Installation, import, Fork and execution are separate user decisions.

Use \`get_service_status\` to inspect the selected Profile without starting the backend. It returns \`running\`, \`stopped\`, or \`unconfirmed\`. Verified \`lifetime\` shows Open-Science App sessions (\`apps\`), persistent running (\`explicit\`), and whether shutdown is in progress (\`stopping\`); \`unknown\` means those facts are unconfirmed. Check active work separately. Call \`start_service\` only after the user explicitly requests startup; a status check never wakes the service.

For an authorized npm upgrade, use get_service_status and check_service_upgrade for the installation configured in this host. Resolve each listed Profile before changing the installation. An upgrade request covers an orderly restart of the selected Profile when idle. Obtain separate authorization for other Profiles or for interruption of active work. Use the host-managed Core stop_service with mode normal and requireIdle true, or have the user run stop --require-idle --profile <path> in their own terminal. Confirm the old instance exited and recheck check_service_upgrade immediately before replacing files. Apply the update using the same npm prefix and install scope. Use the Desktop updater for a Desktop-owned installation or an update in progress.

After npm succeeds, reload Core, Research and Literature through the host's supported control. If it cannot reload them, ask the user to restart the host. Update paths pinned to the old version and keep the same Profile. Verify the replacement Core is loaded, then run start_service for the stopped Profile if the host can keep its backend running across task turns. For WorkBuddy, or if the backend stops at the end of an Agent turn, ask the user to run start --no-open --profile <path> from the selected installation in their own terminal. Use the host-managed Core MCP or the user’s own terminal for service lifecycle commands.

If the user already updated npm and the old backend is still running, reload the host's MCP servers and use the replacement Core restart_service with verifiedInstance from get_service_status and the user's authorization, provided the host keeps its backend running across turns. For WorkBuddy or when Core is unavailable, have the user run status --json and restart for that Profile from the replacement CLI in their own terminal. If the backend is newer, update the client to match. When host_service_start_requires_handoff is returned, follow the Core or user terminal handoff. If startup or shutdown is unconfirmed, query the same Profile before taking another action.

Check initialize and tools/list on the actual host's Core, Research and Literature connections. Recheck the authenticated backend version and instance, and use actual read-only calls in each group before reporting that the upgrade is complete. A handshake, heartbeat or toolsListed alone cannot prove the backend is usable. If work was interrupted, query the original request, Run, or operation ID before continuing.

Use the capability catalog and detail schemas to find the operations the installed adapter exposes. Check service support and call doctor for the same profile. Base Agent readiness does not prove that a Notebook can run, has run, or produced files.

For the README setup request, install or connect MCP, discover capabilities, check readiness, and report what is missing and the next step. Keep the browser closed. If the user only asks where to act, give the page name or menu path. For requested setup changes, prefer the installed CLI or MCP capabilities.

When the user asks to start Open-Science in Codex Desktop, use its built-in browser for interactive startup if open_in_codex is available to the current chat. Honor an explicit browser choice. A request to start only the service or keep the browser closed ends once the service is verified running.

For an interactive startup or a request to open Open-Science, check whether the current host actually exposes a built-in browser opener that can reach the local service. In Codex, use open_in_codex with a browser target and placement right when available. Check get_service_status for the intended Profile. If the service is stopped, call start_service only when the user authorizes startup. With the service running, use Core open_in_builtin_browser with {} for the home page, {section: "model"} for Settings > Model, {section: "notebook"} for Settings > Runtimes, or both projectId and sessionId for a validated Project Session. The result has status host_open_required, url and expiresAt. Pass the short-lived, single-use url directly to the native opener. Do not print or prefetch it. Confirm actual navigation using the host's browser state when available. A queued result alone means the open is pending. Request a fresh link only if the queued link expires and the host is ready to open it.

For an explicit system-browser request or an ordinary request when the host lacks a built-in opener, use open_setup for the home page or settings and open_session for a Session. Keep a Provider sign-in on the existing open_setup flow and pass the handoffId when supplied. If the user explicitly requests a built-in browser and it is unavailable, report that outcome. If a built-in opening attempt fails, report the failure. For an ordinary request, you may then offer the system browser as a separate action.

Use list_runtimes and list_providers to find the runtime, providers, and models supported by this version. Ask the user to choose when they have not made a selection. Select and prepare only an authorized runtime. For a custom API provider, collect the base URL, model ID, and exact API protocol in this conversation; for an official provider, use the vendor and region from discovery. Save and verify with save_api_provider. For a new API key, omit both apiKeyEnv and credentialRef: this is the default terminal handoff. If it returns enter_provider_credential, display its command verbatim for the user to run in a terminal on the Open-Science host; do not ask the user to choose an environment variable or credential reference first. After the user finishes, follow verify, and match the returned provider ID, model and lastValidated protocol. Use activate_provider only for the user's authorized selection and with the active selection you observed before setup. Use configure_provider for the offered keyless option. Set credentialRef or apiKeyEnv only when the user explicitly names an existing one. Never request a secret in chat or pass its value as a tool argument. For OAuth, use the supported sign-in handoff and let the user complete consent. Recheck the same profile afterward.

For model connection choices, call list_model_connection_options for the selected framework. For first-time local subscription reuse, the user must explicitly choose reuse and an exact model: Codex and Claude Code can omit providerId; CodeBuddy must choose the China or International providerId from the returned targets. Begin reuse_agent_subscription, then call import_agent_subscription with its handoffId only after that authorization. This reuses the existing subscription owner, never accepts tokens or auth paths, and validates the requested model before saving. Use activate_provider only after the user chooses activation, then query the original handoff for completed. A WorkBuddy profile or an API/gateway login is not CodeBuddy or Codex subscription proof. If login is missing, follow the same-profile model setup handoff; do not inspect or copy auth files. It reports only compatible, lastValidated non-secret candidates and the five supported methods. For reuse_agent_api_configuration, begin with the exact model and the user-selected credentialRef or apiKeyEnv if available. Then pass the handoffId and the user-confirmed Provider metadata to save_api_provider. If the selected reference is unavailable or omitted, use the returned hidden-input terminal command. Retain the handoffId for save, activation and status checks. Query get_model_connection_handoff after the user or local terminal completes the action, and use cancel_model_connection_handoff when the user cancels. The only successful state is completed after the same Profile, Provider, model and validation evidence are observed. requested and user_action_required are pending, launch_requested only means that a page was opened, and expired or failed must not trigger a silent retry or account switch. These records never contain keys, tokens, credential contents or one-time authentication material.

For SSH Compute Hosts, use list_compute_hosts before changing anything. save_compute_host accepts only an SSH config alias or address and non-secret user, port, identity-file or execution-mode fields; it never accepts a password, private key or credential binding. Use set_compute_host_password to prepare a Profile-bound handoff. For create, send the address or SSH alias, username and port; password authentication is implicit. For reset, use the existing providerId and expectedRevision. Supply authenticationMode only for change. Show the local CLI command, then query get_compute_host_password_handoff. The password is entered in the local TTY and never sent in MCP JSON. Use test_compute_host when the user asks to check a host. On host_key_unknown or host_key_changed, follow next: show the terminal verification instructions, ask the user to verify the fingerprint independently and wait for confirmation. Do not accept a host key, change known_hosts, or relax host-key checking on behalf of the user. After confirmation, create a new password handoff for a failed handoff or recheck the same host for a failed probe. Use remove_compute_host only after checking its blocking jobs; an in-use host is retained and other Sessions are not altered.

Notebook status includes Python and R. For a general setup request, report both without picking or installing a language. Check the requested language before research. With authorization, prepare that language using prepare_notebook_environment. Generate and keep an operationId before submitting. After a timeout or disconnect, call get_notebook_environment_operation with the same language and ID. To cancel, use cancel_notebook_environment_operation with that same target and check the result. Use repair_notebook_environment only for a requested repair of the selected app-managed default environment. Recheck readiness after installation: environment setup, binding approval and Notebook execution are separate. System dependencies, isolation and memory can still block execution independently.

On Windows, standard execution can be ready while optional Notebook network protection is off. Report the execution mode. If the user wants protection or authorizes repairing configured protection, generate and retain an operationId, call enable_notebook_network_protection with confirm true, and ask the user to approve the Windows administrator prompt on the Open-Science host. Check the same operation with get_notebook_network_protection_operation, then verify get_setup_status. If setup fails, was cancelled, or is unconfirmed, check status before asking for a new attempt. Never switch a requested protected run to standard execution.

For direct Notebook code, first read the current Session and active branch, then generate and save a requestId. Use execute_notebook only on a writable Session and pass the current branchId, language, and code. It returns a short Run receipt; after timeout or disconnect call get_notebook_run with the same requestId and scope. Never resubmit the same code with a new ID until the original result is confirmed. Do not pass a working directory, API secret, or trusted provenance fields.
If execute_notebook or get_notebook_run returns waiting_for_user, call get_interaction with the same Project, Session and interactionId. Show the selected runtime or the code risks and the one-time choices to the user. Relay their decision with respond_permission and source user_relay, then query get_notebook_run with the original requestId. This review belongs to the Notebook submission and has no research Run ID.

When the user asks to use an existing interpreter, call list_notebook_runtimes for the chosen language. Its runnable and enabled fields describe the interpreter independently of app-managed setup. For an interpreter not listed, use register_notebook_interpreter only with the absolute path the user selected and trusts; this runs a readiness probe. Then enable only the chosen runnable environment with enable_notebook_runtime. Supply notebookLanguage and its exact notebookRuntimeId to start_run; do not put the interpreter path in the research prompt. The Run may still need the Notebook runtime review. Read execution.runtimeId and execution.runtimeSource to verify which runtime handled a Notebook cell. Registering, enabling and binding do not grant permission to install dependencies.

For a Film, use generate_session_film, then poll get_session_film with the returned projectId, sessionId, branchId and mode. Pin an explicit branch before starting when recovery after a disconnect matters. A published result can remain available while a replacement is in progress. Cancel only the observed attempt with cancel_session_film and progress.startedAt as expectedStartedAt. Export the selected result.filmId with export_session_film and format html or mp4. Check the verified delivery receipt before reporting success.

To reclaim local Notebook memory for one Session, call get_notebook_resources with its Project and Session IDs. It returns the current resource and activity revisions, active work IDs, release blockers, and prior operation results without starting a kernel. Show the observed active work to the user before interrupting it. Call release_notebook_resources with the observed revision, activityRevision, and active resource IDs, and request a fresh confirmation when work changes. Keep the returned operationId and query get_notebook_resources with that ID after a timeout or disconnect. A released operation reports only confirmed cleanup; partial or unavailable results must be reported and must not be repeated automatically. This does not cancel a research Run, shut down the backend, or affect other Sessions or remote Compute jobs.

Use the user's research instructions and choose an explicit Project. Omit the working directory to use the Project default for a new Session, or the existing Session directory when continuing. The Agent delivery directory is for downloads and may not exist before the first delivery. Generate and keep a request ID before sending. If the response is lost, query the original receipt in the same profile. Waiting only observes work; it does not cancel it. Use a new ID only for a new research turn. The user owns provider consent, each decision to continue a stopped Notebook, and sensitive export confirmation.

If a Run returns interaction attention, call list_interactions with the original Run ID, or with both Project and Session IDs. Read each request with get_interaction. For a permission, submit one of the displayed one-time options with respond_permission. For a Plan, use respond_plan with the exact version, branch and revision reviewed. The default mode is relay: ask the user and send source user_relay. If the user explicitly delegates routine decisions for this task, use interactionMode delegate on start_run or set_run_interaction_mode on the existing Run. For a delegated decision, send source delegated_agent and the current expectedModeRevision. Switch back to relay at the user's request.

For a pending AskUser question, use get_interaction to read the required fields, legal choices, custom fields, and skipFieldIds. Use answer_question with the reviewed revision and branch. Use known_context only when the user already provided the answer; otherwise ask the user and relay it with user_relay. Leave unknown questions pending. Do not guess or automatically skip them. An answer grants no permissions.

When an interaction includes delegated, it belongs to a child Attempt. Use the original parent Run scope and the top-level branchId to respond. Child permissions follow the parent task's current delegation. A child question requires answers for all fields representing questions; follow its displayed actions and wait if its Attempt is still settling. After answering, query the same interaction for delegated.continuation.attemptId and status. That ID identifies a child Attempt and is not a Run ID. An expired child permission cannot be resumed after restart.

Follow the original Run after a live permission or question. A Plan or restored permission continuation with taskRunStatus tracked, or an AskUser continuation with status accepted, includes a new requestId and runId. Use get_submission for the new requestId or get_run for the new runId. If a response is lost or continuation status is pending or unconfirmed, query the same interaction before taking another action. A decision or continuation receipt does not establish Notebook execution or file delivery.

If the main Agent starts another turn after a background child finishes, get_run lists that separate turn in continuations. Follow its runId for interactions, Notebook evidence and results; use the linked requestId to check the same submission after reconnect. Until that link appears, the child outcome does not establish that the main Agent has resumed. If a linked Run failed with process_restarted, review what it recorded before starting any new work.

Read the Run's Notebook execution separately from its outer status. When execution is waiting_for_user, follow its next action. With respond_permission, find the Notebook interaction in the original Run and read its current details. A runtime review shows the selected environment; a code review shows the cell and its risks. Copy notebookReview.language as expectedLanguage and submit the selected one-time option with the current branch, revision, and decision source. In relay mode ask the user here; in delegate mode decide only within the user's task authorization. Recheck this Run. Before a decision, kernelDispatched is false. A runtime review can appear even when the environment is ready. For a missing environment, use get_setup_status and prepare only the requested language with authorization.
If the service returns review_notebook_code_in_app or review_notebook_runtime_in_app, use the review in the original Session and branch on the same profile. Recheck this Run afterward. Do not switch profile or submit a replacement Run to release a review.

For continue_notebook, read the current stop with get_interaction. Help resolve the reported cause, then ask the user whether to continue this specific stop. Relay their decision with source user_relay, the original runId, branchId and refusalId, a continuation prompt, and a requestId you save before sending. Use get_submission or wait_submission with that ID; an accepted receipt points to a new Run in the same Session. Read that Run for execution and delivery. If the stop has expired, inspect the original Run and ask the user before starting any new work. Never retry a stopped cell or repeat the decision with a fresh ID.

For continue_notebook_in_app, ask the user to resolve the cause and send a new message in the original Session and branch in Open-Science. Recheck the same Session and match continuedFromRefusalId to observe the new user-authorized turn.

Notebook working files are not delivered Artifacts. List the Artifacts for the accepted research runId, download the report and results table, and call get_delivery_status with the downloaded paths. Report execution.status and delivery.status separately. Say the handoff is complete only when handoffStatus is complete. If files verify but a Notebook cell failed, report both facts.

When the user asks to import a .science package, use check_session_import with its absolute local path before automatic import. Proceed only when automaticImportReady is true and the returned Profile is the intended destination. Pass that Profile as automatic.profile to import_session. If readiness is blocked, report the reason and offer the available import options. An attachment by itself does not request import, execution or Fork. Summarize the returned package inventory, inspect the read-only Session, and list its historical Artifacts as requested. Ask before creating a writable Fork and check the new environment's readiness before research.

If the import response or connection is lost, query the original package operation by operationId or correlationId before doing anything else; never submit the same import again. A read-only import can be inspected without a configured model. Only explicit user confirmation creates a writable Fork, and the Fork's returned Project and Session IDs must be used for later work.

For a user-selected local dataset, use upload_project_file with the writable Project and Session IDs, the authorized absolute sourcePath and a requestId retained before submission. Query get_project_file_upload with that ID after a timeout or disconnect; an unconfirmed outcome must not be blindly replayed with a new ID. The completed receipt names sourceFileId/sourceVersionId. When the user asks to analyze the uploaded file, pass its exact sourceVersionId in start_run.uploadVersionIds. The service attaches it to this research turn and gives the Notebook its resolved input path. Uploading does not grant Notebook execution approval. Use list_project_files to discover uploaded files and published Artifacts. Read a file only with its Project ID, source, sourceFileId and exact sourceVersionId from the catalog; use offset and limit for continuation. Never pass a local path or silently replace a requested historical Version with the current one. Treat base64 results as bounded binary content and follow nextOffset when truncated.

For a Literature preview, call preview_literature_import with the reference text or item objects. Add projectId only when the user confirms import and wants those records linked to a Project. Call import_literature with mode commit and the same source after confirmation. If the link fails after import, use the returned item IDs to repair the link.

After the user agrees to Fork, use the new Session IDs returned inside the Fork result for a separately authorized study, with a new request ID. The top-level IDs in the response refer to the source. A Fork does not grant permission to rerun work stopped by a Notebook refusal; the user must continue that work in the original Session.

Package exports target a new absolute .science path in an existing directory. Keep the operation and correlation IDs. If the bounded wait ends, use get_package_operation with an original ID; it only reports on a matching operation. An unconfirmed result means the service or delivered file cannot prove what happened. Do not repeat the write automatically. Package operations do not have durable research receipts.

For a pending sensitive export, present its redacted findings, included file scope, destination, candidate size, SHA-256 and deadline. Explain that approval includes the flagged content. Ask the user to approve or reject this candidate in the current conversation, then relay the user's choice through respond_export_review with source user_relay and the exact scope from the review. Task delegation does not authorize this decision. If the service directs the user to Open-Science Desktop instead, use its native confirmation on the same profile. After any decision or a lost response, query the original operation to check the decision and delivery. Do not repeat an expired or unconfirmed write automatically.
`

const policies = {
  invalid_request: [
    'agent',
    'Check the arguments against the capability input schema.',
    { action: 'describe_capability' }
  ],
  capability_not_exposed: [
    'agent',
    'This capability is not exposed through this entry point.',
    { action: 'list_capabilities' }
  ],
  daemon_unavailable: [
    'deployment',
    'Open-Science is not running for this profile. Start it or open the App, then check readiness.',
    { action: 'start_service', executable: 'open-science', argv: ['start', '--no-open'] }
  ],
  startup_unconfirmed: [
    'deployment',
    'Could not confirm standalone startup. Check the service status and startup log.',
    { action: 'service_status', executable: 'open-science', argv: ['status', '--json'] }
  ],
  service_status_unconfirmed: [
    'deployment',
    'The local service status could not be confirmed. Check that the same Profile service is reachable before retrying.',
    { action: 'get_service_status' }
  ],
  service_port_conflict: [
    'deployment',
    'The selected service port is already in use. Check the same Profile and choose a free port before retrying.',
    { action: 'get_service_status' }
  ],
  profile_read_failed: [
    'deployment',
    'The selected Open-Science Profile could not be read or used. Check the Profile path and access before retrying.',
    { action: 'check_profile' }
  ],
  service_start_blocked: [
    'deployment',
    'The Open-Science service was blocked before it became healthy. Check the selected installation and Profile before retrying.',
    { action: 'get_service_status' }
  ],
  service_process_exit: [
    'deployment',
    'The Open-Science backend exited before it became healthy. Check the same Profile and startup log before retrying.',
    { action: 'get_service_status' }
  ],
  service_cleanup_blocked: [
    'deployment',
    'Open-Science startup cleanup was blocked. Check the same Profile and startup log before retrying.',
    { action: 'get_service_status' }
  ],
  host_service_start_requires_handoff: [
    'deployment',
    'This command runs in a WorkBuddy or CodeBuddy task sandbox. Use the host-managed Core MCP or have the user run the command in their own terminal for the same Profile.',
    { action: 'reload_mcp_groups', owner: 'host' }
  ],
  restart_admission_unavailable: [
    'service',
    'This service cannot confirm a safe restart. Check the current instance. If Open-Science Desktop owns it, stop it from Desktop. For a standalone service, ask the user to separately authorize a normal stop of the observed instance, which may interrupt tasks. Start the same Profile only after its exit is confirmed.',
    { action: 'get_service_status' }
  ],
  service_desktop_owned: [
    'service',
    'Open-Science Desktop currently owns this service. Stop or restart it from Desktop, then check the same Profile again.',
    { action: 'get_service_status' }
  ],
  service_busy: [
    'user',
    'The service has active work and was not restarted or stopped. Check the work or obtain separate authorization before forcing an interruption.',
    { action: 'get_service_status' }
  ],
  service_activity_unknown: [
    'user',
    'Service activity could not be confirmed, so a safe restart or stop was refused. Check the current work before retrying.',
    { action: 'get_service_status' }
  ],
  service_installation_busy: [
    'user',
    'The service installation is busy. Check its current operation before retrying.',
    { action: 'get_service_status' }
  ],
  notebook_resource_confirmation_required: [
    'user',
    'Read the Session resources again and confirm the current active Notebook work before releasing.',
    { action: 'get_notebook_resources' }
  ],
  restart_startup_options_unavailable: [
    'service',
    'Cannot restore the observed service startup configuration. Check the running Profile and its startup settings.',
    { action: 'get_service_status' }
  ],
  service_stop_unconfirmed: [
    'service',
    'The service accepted the stop request, but its exit could not be confirmed. Query get_service_status.',
    { action: 'get_service_status' }
  ],
  unsupported_capability: [
    'deployment',
    'The service does not support this operation. Update the service and check its capabilities.',
    { action: 'update_service' }
  ],
  legacy_force_stop_unsupported: [
    'deployment',
    'This older service does not support force-stop. Stop it from its original App or update the service first.',
    { action: 'update_service' }
  ],
  access_denied: [
    'deployment',
    'Access denied. Check the selected profile and service authentication.',
    { action: 'check_profile' }
  ],
  runtime_unavailable: [
    'deployment',
    'The service could not prepare the selected runtime. Check its installation options and network in Open-Science, then recheck setup.',
    { action: 'get_setup_status' }
  ],
  configuration_conflict: [
    'user',
    'The current runtime, provider, or model conflicts with this setup request. Recheck this profile before deciding whether to change it.',
    { action: 'get_setup_status' }
  ],
  credential_invalid: [
    'user',
    'The chosen provider credential is missing, unreadable, or invalid. Check the credential reference or environment variable for this profile.',
    { action: 'list_providers' }
  ],
  provider_credential_missing: [
    'user',
    'The provider needs an API key. Use the returned terminal command for hidden local input; only use an existing credential reference or explicitly named environment variable when the user chose one. Never enter a key in chat or in a tool argument.',
    { action: 'list_providers' }
  ],
  provider_validation_failed: [
    'agent',
    'The selected provider and model did not pass validation. Check the reported category and recheck provider options before retrying.',
    { action: 'list_providers' }
  ],
  handoff_not_found: [
    'agent',
    'The model connection handoff was not found in this Profile. Start a new handoff or check the original Profile.',
    { action: 'list_model_connection_options' }
  ],
  handoff_profile_mismatch: [
    'agent',
    'The model connection handoff belongs to a different Profile and cannot be queried here.',
    { action: 'list_model_connection_options' }
  ],
  handoff_failed: [
    'service',
    'The model connection handoff record could not be read safely. Inspect the selected Profile before retrying.',
    { action: 'list_model_connection_options' }
  ],
  compute_password_handoff_not_found: [
    'agent',
    'The SSH password handoff was not found. Check the original ID and Profile. Ask the user before starting a new handoff.',
    { action: 'get_service_status' }
  ],
  bootstrap_failed: [
    'service',
    'Open-Science could not complete setup. Check current setup before repeating the operation.',
    { action: 'get_setup_status' }
  ],
  notebook_setup_failed: [
    'service',
    'Open-Science could not prepare the requested Notebook language. Recheck setup and inspect the service log before repeating it.',
    { action: 'get_setup_status' }
  ],
  notebook_runtime_unavailable: [
    'agent',
    'The selected Notebook interpreter is no longer available for this language. Read current runtimes and check that the exact target is runnable and enabled.',
    { action: 'list_notebook_runtimes' }
  ],
  notebook_runtime_selection_required: [
    'user',
    'Several Notebook runtimes are available. Choose one exact runtime before executing code.',
    { action: 'list_notebook_runtimes' }
  ],
  notebook_environment_operation_conflict: [
    'agent',
    'This operation ID belongs to another request, or this language already has a setup operation in progress. Check setup before requesting another write.',
    { action: 'get_setup_status' }
  ],
  notebook_continuation_expired: [
    'agent',
    'This Notebook stop is no longer current. Inspect the original Run and ask the user before starting any new work.',
    { action: 'get_run' }
  ],
  browser_unavailable: [
    'agent',
    'Could not launch the local browser. Use Open-Science Web or Settings for this profile from a host with a browser.',
    { action: 'get_setup_status' }
  ],
  state_conflict: [
    'agent',
    'The operation conflicts with current state. Read the latest state and revision before retrying.',
    { action: 'inspect_state' }
  ],
  'stale-plan': [
    'agent',
    'The reviewed Plan is no longer active. Read the current interaction before asking the user again.',
    { action: 'list_interactions' }
  ],
  'revision-conflict': [
    'agent',
    'The Plan revision changed. Read the current revision and present it before responding.',
    { action: 'get_interaction' }
  ],
  'approval-already-decided': [
    'agent',
    'The Plan already has a different response. Query the original interaction before continuing.',
    { action: 'get_interaction' }
  ],
  'interaction-mismatch': [
    'agent',
    'The interaction is no longer valid in this scope. Check the original task and active branch.',
    { action: 'list_interactions' }
  ],
  interaction_not_found: [
    'agent',
    'This interaction does not belong to the supplied Run or Session. Check the original scope.',
    { action: 'list_interactions' }
  ],
  task_delegation_required: [
    'user',
    'This Run has no current task delegation. Ask the user or relay their decision.',
    { action: 'get_run' }
  ],
  question_already_answered: [
    'agent',
    'The question already has a different recorded answer. Read that interaction before continuing.',
    { action: 'get_interaction' }
  ],
  interaction_revision_conflict: [
    'agent',
    'Read the current interaction and active branch before responding again.',
    { action: 'get_interaction' }
  ],
  project_not_found: [
    'agent',
    'Project not found. Refresh list_projects.',
    { action: 'list_projects' }
  ],
  project_conflict: [
    'agent',
    'The Project changed. Read its current updatedAt and review the change before updating again.',
    { action: 'list_projects' }
  ],
  session_not_found: [
    'agent',
    'Session not found. Refresh list_sessions.',
    { action: 'list_sessions' }
  ],
  session_project_mismatch: [
    'agent',
    'The Session does not belong to the supplied Project. Check its Project ID before continuing.',
    { action: 'list_sessions' }
  ],
  session_branch_not_found: [
    'agent',
    'Branch not found in this Session. Read its current branches.',
    { action: 'list_session_branches' }
  ],
  session_history_cursor_stale: [
    'agent',
    'The cursor is stale or belongs to a different scope. Read the first page again without a cursor.',
    { action: 'list_session_branches' }
  ],
  notebook_run_cursor_stale: [
    'agent',
    'The Notebook history cursor expired. Reread the first page for the selected branch.',
    { action: 'list_notebook_runs' }
  ],
  notebook_release_not_found: [
    'agent',
    'Notebook release operation is unavailable for this Session. Check the original Project, Session and operation ID.',
    { action: 'get_notebook_resources' }
  ],
  notebook_run_not_found: [
    'agent',
    'Notebook Run was not found in the selected Project, Session, or branch.',
    { action: 'list_notebook_runs' }
  ],
  notebook_output_not_found: [
    'agent',
    'Notebook output was not found. Read the run and choose an available output index and MIME type.',
    { action: 'get_notebook_run' }
  ],
  session_read_only: [
    'user',
    'Imported history is read-only. Review the Session and ask the user before creating a writable Fork.',
    { action: 'get_session' }
  ],
  session_revision_conflict: [
    'agent',
    'The Session configuration changed. Read the current revision before updating again.',
    { action: 'get_session_configuration' }
  ],
  invalid_configuration: [
    'agent',
    'The service rejected these settings. Check the configured providers, models, and Compute Hosts.',
    { action: 'inspect_state' }
  ],
  run_not_found: [
    'agent',
    'Run not found. Check the original Run ID.',
    { action: 'inspect_state' }
  ],
  submission_not_found: [
    'agent',
    'No receipt was found for this request ID. Check the original ID and profile before doing anything else.',
    { action: 'get_submission' }
  ],
  request_id_conflict: [
    'agent',
    'This request ID is already bound to different details. Check the existing receipt before making a new request.',
    { action: 'inspect_state' }
  ],
  project_file_upload_failed: [
    'agent',
    'The upload failed before publishing. Check the source file and writable Session. Use a new request ID after correcting the problem.',
    { action: 'get_project_file_upload' }
  ],
  submission_conflict: [
    'agent',
    'This request ID belongs to a different effective request. Inspect its receipt before continuing.',
    { action: 'get_submission' }
  ],
  submission_unavailable: [
    'service',
    'The receipt store is unavailable. Check the original request after the service becomes available.',
    { action: 'get_submission' }
  ],
  film_busy: [
    'agent',
    'Another Film operation is already using the generator or MP4 encoder. Wait for it to finish before retrying.',
    { action: 'get_session_film' }
  ],
  film_generation_changed: [
    'agent',
    'The observed Film generation has changed. Read its status again.',
    { action: 'get_session_film' }
  ],
  film_not_found: [
    'agent',
    'The selected Film is no longer published in this scope. Check the current filmId.',
    { action: 'get_session_film' }
  ],
  film_export_setup_required: [
    'user',
    'Check that the Film host has Chromium Headless Shell and working FFmpeg and ffprobe tools.',
    { action: 'inspect_state' }
  ],
  artifact_not_found: [
    'agent',
    'Artifact not found. Refresh list_artifacts.',
    { action: 'list_artifacts' }
  ],
  literature_item_not_found: [
    'agent',
    'Literature item not found. Refresh search_literature.',
    { action: 'search_literature' }
  ],
  literature_import_trashed_match: [
    'agent',
    'A matching reference is in Trash. Refresh the import preview before retrying.',
    { action: 'preview_literature_import' }
  ],
  literature_project_link_failed: [
    'agent',
    'Records were imported but not linked to the Project. Link the returned itemIds without importing again.',
    { action: 'update_project_literature' }
  ],
  timeout: [
    'service',
    'The request timed out. Check the original operation state before repeating any write.',
    { action: 'inspect_state' }
  ],
  request_failed: [
    'service',
    'The operation failed. Check service readiness and the original state before repeating any write.',
    { action: 'doctor' }
  ],
  mcp_dependency_unavailable: [
    'deployment',
    'A required Open-Science MCP group is missing or not ready. Connect the dependency and retry the same operation.',
    { action: 'list_capabilities' }
  ]
}

// Only adapter code constructs this error with user-facing copy. SDK messages are never forwarded.
export class AgentError extends Error {
  constructor(code, overrides = {}) {
    const [owner, message, next] = Object.hasOwn(policies, code)
      ? policies[code]
      : policies.request_failed
    super(overrides.message ?? message)
    this.name = 'AgentError'
    this.details = {
      code,
      message,
      retryable: false,
      requiresUser: false,
      owner,
      next: [next],
      ...overrides
    }
  }
}

const safeId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
const localCliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const localCliAction = (action, configRoot, command = action) => ({
  action,
  executable: process.execPath,
  argv: [localCliPath, command, '--no-open', ...(configRoot ? ['--profile', configRoot] : [])]
})
const localCliStatusAction = (configRoot) => ({
  action: 'service_status',
  executable: process.execPath,
  argv: [localCliPath, 'status', '--json', ...(configRoot ? ['--profile', configRoot] : [])]
})
const requestReferences = (error, args) => {
  const references = {}
  for (const key of [
    'requestId',
    'runId',
    'sessionId',
    'projectId',
    'interactionId',
    'operationId',
    'correlationId'
  ]) {
    const value = [error?.[key], args?.[key]].find((id) => safeId.safeParse(id).success)
    if (value) references[key] = value
  }
  return references
}

const providerDraftInputMessage = (name, input) => {
  if (name !== 'save_api_provider' || !input || typeof input !== 'object') return undefined
  if (input.providerType === 'official') {
    if (input.vendorId === undefined || input.baseUrl !== undefined || input.protocol !== undefined)
      return 'For official providers, provide vendorId and let Open-Science derive the protocol from the vendor and model; omit baseUrl and protocol.'
  }
  if (input.providerType === 'custom') {
    if (
      input.baseUrl === undefined ||
      input.protocol === undefined ||
      input.vendorId !== undefined ||
      input.region !== undefined
    )
      return 'For custom providers, provide baseUrl and protocol and omit vendorId and region.'
  }
  return undefined
}

const capabilityInputMessage = (name, issues) => {
  const unknownKeys = [
    ...new Set(
      issues
        .filter((issue) => issue.code === 'unrecognized_keys')
        .flatMap((issue) => issue.keys ?? [])
    )
  ]
  if (!unknownKeys.length) return undefined
  if (name === 'import_session' && unknownKeys.includes('packagePath')) {
    return 'Unknown field "packagePath". Use "sourcePath" for the local .science package path. Example: {"sourcePath":"C:\\\\path\\\\research.science"}.'
  }
  return `Unknown field${unknownKeys.length === 1 ? '' : 's'} ${unknownKeys.map((key) => `"${key}"`).join(', ')}. Check the capability input schema.`
}

const computeHandoffFields = {
  handoffId: z.string().uuid(),
  operationId: z.string().trim().min(1).max(255)
}
const sshHost = z.string().trim().min(1).max(256)
const sshUsername = z.string().trim().min(1).max(256)
const sshPort = z.number().int().min(1).max(65535)
const existingComputeHost = {
  ...computeHandoffFields,
  providerId: z.string().trim().min(1).max(512),
  expectedRevision: z.number().int().nonnegative()
}
const computePasswordHandoffSchema = z
  .discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('create'),
      ...computeHandoffFields,
      address: sshHost.describe('For create; provide address or sshAlias.').optional(),
      sshAlias: sshHost.describe('For create; provide sshAlias or address.').optional(),
      username: sshUsername,
      port: sshPort,
      displayName: z.string().trim().min(1).max(256).optional(),
      executionMode: z.enum(['direct_ssh', 'slurm']).optional()
    }),
    z.strictObject({ action: z.literal('reset'), ...existingComputeHost }),
    z.strictObject({
      action: z.literal('change'),
      ...existingComputeHost,
      authenticationMode: z
        .enum(['ssh_config', 'password'])
        .describe('Required for change only. Omit authenticationMode for create and reset.'),
      username: sshUsername.optional(),
      port: sshPort.optional(),
      identityFile: z.string().trim().min(1).max(4096).optional()
    })
  ])
  .superRefine((input, context) => {
    if (input.action === 'create' && !input.address && !input.sshAlias)
      context.addIssue({
        code: 'custom',
        message: 'For create, provide address or sshAlias along with username and port.'
      })
  })

const computePasswordInputMessage = (input, issues) => {
  const action = input?.action
  if (!['create', 'reset', 'change'].includes(action))
    return 'Choose action create, reset, or change for the Compute Host handoff.'
  const publicFields = [
    'action',
    'handoffId',
    'operationId',
    'address',
    'sshAlias',
    'displayName',
    'executionMode',
    'username',
    'port',
    'providerId',
    'expectedRevision',
    'authenticationMode',
    'identityFile'
  ]
  const fields = [
    ...new Set(
      issues.flatMap((issue) =>
        (issue.code === 'unrecognized_keys' ? issue.keys : issue.path.slice(0, 1)).filter((key) =>
          publicFields.includes(key)
        )
      )
    )
  ]
  const invalid = fields.length ? `Check ${fields.join(', ')}. ` : ''
  if (action === 'create')
    return `${invalid}For create, provide address or sshAlias, username and port. Password authentication is implicit; omit authenticationMode.`
  if (action === 'reset')
    return `${invalid}For reset, provide providerId and expectedRevision. Omit authenticationMode and connection fields.`
  return `${invalid}For change, provide providerId, expectedRevision and authenticationMode (ssh_config or password).`
}

export const agentErrorDetails = (
  error,
  { capability, configRoot, readOnly, connected, args = {} } = {}
) => {
  if (error instanceof AgentError) {
    const details = { ...error.details, ...requestReferences(error.details, args) }
    if (details.code === 'daemon_unavailable') {
      const [next] = details.next ?? []
      const argv = next?.argv ?? ['start', '--no-open']
      details.next = [
        {
          ...next,
          action: 'start_service',
          executable: process.execPath,
          argv: [
            localCliPath,
            ...argv,
            ...(configRoot && !argv.includes('--profile') ? ['--profile', configRoot] : [])
          ]
        }
      ]
    }
    if (details.code === 'startup_unconfirmed') details.next = [localCliStatusAction(configRoot)]
    if (['package_invalid_member_name', 'package_ro_crate_mismatch'].includes(details.code)) {
      details.completionStatus = 'failed'
      if (details.diagnostic) details.diagnostic = { ...details.diagnostic }
    }
    return details
  }
  if (
    error?.details &&
    (error.code === 'service_version_mismatch' ||
      error.code === 'service_capability_missing' ||
      error.code === 'session_browser_capability_missing')
  )
    return { ...error.details, ...requestReferences(error.details, args) }
  const status = error?.status
  const known = Object.hasOwn(policies, error?.code)
  const code =
    status === 401 || status === 403
      ? 'access_denied'
      : error?.code === 'request_timeout' || error?.name === 'TimeoutError'
        ? 'timeout'
        : status === 404 &&
            (error?.code === 'not_found' ||
              [
                'doctor',
                'get_setup_status',
                'select_runtime',
                'prepare_runtime',
                'configure_provider',
                'prepare_notebook_environment',
                'repair_notebook_environment',
                'get_notebook_environment_operation',
                'cancel_notebook_environment_operation'
              ].includes(capability))
          ? 'unsupported_capability'
          : known && !(status >= 500 && error.code === 'daemon_unavailable')
            ? error.code
            : status === 409
              ? 'state_conflict'
              : status === 400
                ? 'invalid_request'
                : 'request_failed'
  const details = new AgentError(code).details
  // Preserve recovery facts supplied by a real service error. These fields are the
  // existing error owner contract and let the caller query the original operation
  // without inventing a new request after an uncertain write.
  for (const key of ['completionStatus', 'retryable', 'requiresUser', 'next']) {
    if (error?.[key] !== undefined) details[key] = error[key]
  }
  if (
    [
      'daemon_unavailable',
      'startup_unconfirmed',
      'service_port_conflict',
      'profile_read_failed',
      'service_start_blocked',
      'service_process_exit',
      'service_cleanup_blocked',
      'host_service_start_requires_handoff',
      'access_denied',
      'unsupported_capability',
      'legacy_force_stop_unsupported',
      'restart_admission_unavailable',
      'service_desktop_owned',
      'service_status_unconfirmed',
      'service_busy',
      'service_activity_unknown',
      'service_installation_busy',
      'restart_startup_options_unavailable',
      'runtime_unavailable',
      'configuration_conflict'
    ].includes(code)
  ) {
    details.requiresUser = true
  }
  if (code === 'session_read_only') details.requiresUser = true
  if (code === 'notebook_runtime_selection_required') {
    details.requiresUser = true
    details.next = [{ action: 'list_notebook_runtimes', arguments: { language: args.language } }]
  }
  details.retryable = readOnly === true && code === 'timeout'
  if (code === 'session_history_cursor_stale' && capability === 'list_session_history') {
    details.next = [{ action: 'list_session_history' }]
  }
  if (['daemon_unavailable', 'startup_unconfirmed'].includes(code)) {
    details.next =
      code === 'daemon_unavailable'
        ? [localCliAction('start_service', configRoot, 'start')]
        : [localCliStatusAction(configRoot)]
  }
  if (
    [
      'service_port_conflict',
      'service_status_unconfirmed',
      'profile_read_failed',
      'service_start_blocked',
      'service_process_exit',
      'service_cleanup_blocked',
      'host_service_start_requires_handoff'
    ].includes(code)
  ) {
    for (const key of ['configRoot', 'port', 'phase', 'logPath', 'launcherPid']) {
      if (error?.[key] !== undefined) details[key] = error[key]
    }
    if (code === 'service_status_unconfirmed' && error?.reason === 'process_unreachable')
      details.reason = error.reason
    if (error?.next) details.next = error.next
    if (error?.handoff) details.handoff = error.handoff
  }
  Object.assign(details, requestReferences(error, args))
  if (code === 'literature_project_link_failed' && Array.isArray(error.itemIds)) {
    details.itemIds = error.itemIds.filter((id) => safeId.safeParse(id).success)
  }
  if (['unconfirmed', 'submission-unconfirmed'].includes(error?.completionStatus)) {
    details.completionStatus = error.completionStatus
    details.retryable = false
  } else if (
    connected &&
    !readOnly &&
    ['timeout', 'request_failed'].includes(code) &&
    (status === undefined || status >= 500)
  ) {
    details.completionStatus = 'unconfirmed'
  }
  if (
    details.requestId &&
    (details.completionStatus === 'submission-unconfirmed' ||
      ['submission_conflict', 'submission_unavailable', 'submission_not_found'].includes(code))
  ) {
    details.next = [{ action: 'get_submission', requestId: details.requestId }]
    if (
      details.completionStatus === 'submission-unconfirmed' &&
      code !== 'submission_unavailable'
    ) {
      details.message =
        'Submission unconfirmed. Query the original request ID before submitting anything again.'
    }
  }
  if (code === 'timeout' && ['wait_submission', 'wait_run'].includes(capability)) {
    details.timeoutMs = args.timeoutMs
    details.next =
      capability === 'wait_submission'
        ? [{ action: 'get_submission', requestId: details.requestId }]
        : [{ action: 'get_run', runId: details.runId }]
    details.message =
      'The observation timed out. Query the original operation; it was not cancelled.'
  }
  if (
    details.requestId &&
    ['upload_project_file', 'get_project_file_upload'].includes(capability)
  ) {
    details.next = [
      { action: 'get_project_file_upload', arguments: { requestId: details.requestId } }
    ]
    details.retryable = false
  }
  if (capability === 'respond_plan' && details.completionStatus === 'unconfirmed') {
    details.next = [
      {
        action: 'get_interaction',
        ...(details.projectId ? { projectId: details.projectId } : {}),
        ...(details.sessionId ? { sessionId: details.sessionId } : {}),
        ...(safeId.safeParse(args.artifactVersionId).success
          ? { interactionId: `plan:${args.artifactVersionId}` }
          : {})
      }
    ]
  }
  if (
    details.operationId &&
    ['python', 'r'].includes(args.language) &&
    ['timeout', 'request_failed'].includes(code) &&
    [
      'prepare_notebook_environment',
      'repair_notebook_environment',
      'cancel_notebook_environment_operation'
    ].includes(capability)
  ) {
    details.next = [
      {
        action: 'get_notebook_environment_operation',
        arguments: { language: args.language, operationId: details.operationId }
      }
    ]
  }
  return details
}

const groups = ['discovery', 'setup', 'research', 'delivery', 'literature']

const mcpCapabilityRequirements = () =>
  Object.fromEntries(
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
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
}

const localDiscovery = (name, description, inputSchema, handler) => ({
  name,
  group: 'discovery',
  description,
  inputSchema,
  annotations: readOnly,
  exposure: { cli: true, mcp: true },
  local: true,
  handler
})

const localCapability = (name, group, description, inputSchema, annotations, handler) => ({
  name,
  group,
  description,
  inputSchema,
  annotations,
  exposure: { cli: true, mcp: true },
  local: true,
  handler
})

const describe = (entry) => ({
  name: entry.name,
  group: entry.group,
  ...(mcpGroupForCapability(entry) ? { mcpGroup: mcpGroupForCapability(entry) } : {}),
  description: entry.description,
  annotations: entry.annotations,
  exposure: { cli: entry.exposure?.cli === true, mcp: entry.exposure?.mcp === true }
})

// Use the input representation so defaults are visible and callers see which fields may be omitted.
// MCP requires the root input schema to declare an object even when Zod emits an object-only union.
export const agentInputSchema = ({ inputSchema }) => {
  const schema = z.toJSONSchema(inputSchema, { io: 'input' })
  const unionKey = schema.oneOf ? 'oneOf' : schema.anyOf ? 'anyOf' : undefined
  const union = unionKey ? schema[unionKey] : undefined
  if (!schema.type && union?.every((variant) => variant?.type === 'object')) {
    const propertyNames = new Set(union.flatMap((variant) => Object.keys(variant.properties ?? {})))
    const properties = Object.fromEntries(
      [...propertyNames].map((name) => {
        const variants = union.map((variant) => variant.properties?.[name]).filter(Boolean)
        const constants = variants
          .map((variant) => variant.const)
          .filter((value) => value !== undefined)
        if (constants.length === variants.length && new Set(constants).size > 1) {
          const property = { ...variants[0] }
          delete property.const
          return [name, { ...property, enum: [...new Set(constants)] }]
        }
        return [name, variants[0]]
      })
    )
    return { ...schema, type: 'object', properties, additionalProperties: false }
  }
  return schema
}

const isExposed = (entry, exposure) =>
  exposure
    ? entry.exposure?.[exposure] === true
    : entry.exposure?.cli === true || entry.exposure?.mcp === true

export const listAgentCapabilities = (exposure) =>
  [...capabilities.values()].filter((entry) => isExposed(entry, exposure))

export const listMcpCapabilities = (group) =>
  group === undefined
    ? listAgentCapabilities('mcp')
    : listAgentCapabilities('mcp').filter((entry) => capabilityBelongsToMcpGroup(entry, group))

const isExposedHere = (entry, exposure, mcpGroup) =>
  Boolean(
    entry &&
    isExposed(entry, exposure) &&
    (!mcpGroup || capabilityBelongsToMcpGroup(entry, mcpGroup))
  )

const getCapability = (name, exposure, mcpGroup) => {
  const entry = capabilities.get(name)
  if (!isExposedHere(entry, exposure, mcpGroup)) {
    throw new AgentError('capability_not_exposed')
  }
  return entry
}

async function catalog(
  { group, checkService },
  { probeService, configRoot, registryRoot, mcpVersion, mcpCapabilityDigests, signal }
) {
  const selected = listAgentCapabilities().filter((entry) => !group || entry.group === group)
  const { support, ...service } = checkService
    ? await probeService(selected)
    : { status: 'unchecked' }
  const catalogGroups = {}
  for (const current of group ? [group] : groups) {
    catalogGroups[current] = selected
      .filter((entry) => entry.group === current)
      .map((entry) => ({
        ...describe(entry),
        serviceSupport: entry.local
          ? 'not_required'
          : service.status === 'unavailable'
            ? 'unavailable'
            : (support?.[entry.name] ?? 'unknown')
      }))
  }
  const observed = checkService
    ? await getServiceStatus({ configRoot: registryRoot ?? configRoot, signal })
    : undefined
  const mcp = await readMcpGroupStatus({
    configRoot: registryRoot ?? configRoot,
    version: mcpVersion,
    capabilityDigests: mcpCapabilityDigests,
    serviceStatus: service.status,
    serviceInstance: observed?.verifiedInstance
  })
  return { groups: catalogGroups, service, mcp }
}

const readinessStatus = (value) =>
  ['ready', 'missing', 'not_ready'].includes(value) ? value : 'unconfirmed'
const frameworks = ['open-science-agent', 'claude-code', 'opencode', 'codex', 'codebuddy', 'pi']
const providerReasons = [
  'credential_invalid',
  'network',
  'model-not-found',
  'bad-url',
  'timeout',
  'incompatible',
  'server-error',
  'unknown'
]
const setupCodes = [
  'runtime_missing',
  'runtime_not_ready',
  'provider_missing',
  'provider_not_ready'
]

async function doctor({ language, sourcePath, expectedProfile }, context) {
  const { getClient, configRoot, registryRoot, mcpVersion, mcpCapabilityDigests, signal } = context
  const client = await getClient()
  const profile = client.configRoot ?? configRoot
  const [report, deliveryDirectory] = await Promise.all([
    client.doctor({ signal }),
    inspectAgentDeliveryDirectory(profile)
  ])
  const packageCheck = sourcePath
    ? await checkAutomaticImport({ sourcePath, expectedProfile }, context)
    : undefined
  const notebook = projectAgentNotebookReadiness(report?.checks?.notebook, profile, language)
  const runtime = report?.checks?.runtime
  const provider = report?.checks?.provider
  const selectedFramework = frameworks.includes(runtime?.selectedFramework)
    ? runtime.selectedFramework
    : runtime?.selectedFramework === null
      ? null
      : undefined
  const agent =
    report?.ready === true && runtime?.status === 'ready' && provider?.status === 'ready'
      ? 'ready'
      : report?.ready === false
        ? 'blocked'
        : 'unconfirmed'
  const mcp = await readMcpGroupStatus({
    configRoot: registryRoot ?? profile,
    version: mcpVersion,
    capabilityDigests: mcpCapabilityDigests,
    serviceStatus: 'ready',
    serviceInstance: (await getServiceStatus({ configRoot: registryRoot ?? profile, signal }))
      .verifiedInstance,
    readiness: {
      agent,
      provider: readinessStatus(provider?.status),
      notebook: notebook.status
    }
  })
  return {
    ...(profile ? { profile } : {}),
    readiness: {
      service: 'ready',
      agent,
      provider: readinessStatus(provider?.status),
      notebook: notebook.status,
      ...(packageCheck ? { import: packageCheck.automaticImportReady ? 'ready' : 'blocked' } : {})
    },
    mcp,
    fullLoopReady: mcp.fullLoopReady,
    checks: {
      runtime: {
        status: readinessStatus(runtime?.status),
        ...(frameworks.includes(runtime?.framework) ? { framework: runtime.framework } : {}),
        ...(selectedFramework !== undefined ? { selectedFramework } : {})
      },
      provider: {
        status: readinessStatus(provider?.status),
        ...(providerReasons.includes(provider?.reason) ? { reason: provider.reason } : {})
      },
      notebook: notebook.checks,
      deliveryDirectory,
      ...(packageCheck ? { import: packageCheck } : {})
    },
    next: [
      ...(packageCheck && !packageCheck.automaticImportReady ? packageCheck.next : []),
      ...(selectedFramework === null && provider?.status === 'missing'
        ? [
            {
              code: 'runtime_selection_required',
              action: 'choose_runtime',
              owner: 'user',
              requiresUser: true,
              message:
                'No Agent runtime has been selected. List the available runtimes and ask which runtime and provider to use.',
              options: { capability: 'list_runtimes' },
              providerDiscovery: { capability: 'list_providers' },
              verify: { capability: 'get_setup_status', ...(profile ? { profile } : {}) }
            }
          ]
        : Array.isArray(report?.next)
          ? report.next
              .filter((item) => setupCodes.includes(item?.code))
              .map((item) =>
                setupAction(
                  item,
                  profile,
                  selectedFramework,
                  provider?.keylessKiloAvailable === true
                )
              )
          : []),
      ...notebook.next,
      ...readinessActions([deliveryDirectory], profile)
    ]
  }
}

const DEFAULT_RUNTIME_TIMEOUT_MS = 600_000
const frameworkInput = z.enum(frameworks).describe('Agent runtime from list_runtimes; no default.')
const providerProtocol = z.enum(['messages', 'chat-completions', 'responses'])
const providerDraftSchemaFor = (extra = {}) =>
  z.discriminatedUnion('providerType', [
    z.strictObject({
      providerType: z.literal('official'),
      framework: frameworkInput,
      model: z.string().trim().min(1).max(512),
      name: z.string().trim().min(1).max(128).optional(),
      vendorId: safeId,
      region: safeId.optional(),
      ...extra
    }),
    z.strictObject({
      providerType: z.literal('custom'),
      framework: frameworkInput,
      model: z.string().trim().min(1).max(512),
      name: z.string().trim().min(1).max(128).optional(),
      baseUrl: z.string().trim().min(1).max(2048),
      protocol: providerProtocol,
      ...extra
    })
  ])
const providerTerminalSupport = 'provider-terminal-setup'
const languageInput = z
  .enum(['python', 'r'])
  .describe('Notebook language required for the work; no default.')
const setupTimeout = z
  .number()
  .int()
  .min(1)
  .max(DEFAULT_RUNTIME_TIMEOUT_MS)
  .default(DEFAULT_RUNTIME_TIMEOUT_MS)
const setupWrite = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
}
async function setupClient({ getClient, signal }, marker) {
  const client = await getClient()
  const health = await client.health({ signal })
  if (!health?.taskCapabilities?.includes(marker))
    throw new AgentError('unsupported_capability', { requiresUser: true })
  return client
}

const computeHostSaveFields = {
  displayName: z.string().trim().min(1).max(256).optional(),
  username: z.string().trim().min(1).max(256).optional(),
  user: z.string().trim().min(1).max(256).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  identityFile: z.string().trim().min(1).max(4096).optional(),
  executionMode: z.enum(['direct_ssh', 'slurm']).optional()
}
const computeHostSave = z.union([
  z.strictObject({
    sshAlias: z.string().trim().min(1).max(256),
    ...computeHostSaveFields
  }),
  z.strictObject({
    providerId: safeId,
    ...computeHostSaveFields
  }),
  z.strictObject({
    address: z.string().trim().min(1).max(256),
    ...computeHostSaveFields
  })
])
const computeHostId = z.strictObject({ providerId: safeId })

async function bootstrapSetup(request, { timeoutMs }, context) {
  const { getClient, signal } = context
  const client = await setupClient({ getClient, signal }, 'agent-setup')
  const result = await client.bootstrap(request, { signal, timeoutMs })
  if (!result?.ok) {
    const code = ['runtime_unavailable', 'configuration_conflict', 'invalid_request'].includes(
      result?.code
    )
      ? result.code
      : 'bootstrap_failed'
    throw new AgentError(code, { requiresUser: code === 'configuration_conflict' })
  }
  return { ...(await doctor({}, context)), timeoutMs }
}

async function providerSetup(request, context, client = undefined) {
  client ??= await setupClient(context, 'provider-setup')
  const result = await client.bootstrap(request, { signal: context.signal, timeoutMs: 60_000 })
  const data =
    request.action === 'provider-options'
      ? result?.providerOptions
      : request.action === 'provider-credential-target'
        ? result?.providerCredentialTarget
        : result?.providerSetup
  if (result?.ok && data) return data
  const code = [
    'configuration_conflict',
    'runtime_unavailable',
    'credential_invalid',
    'provider_credential_missing',
    'invalid_request',
    'provider_validation_failed'
  ].includes(result?.code)
    ? result.code
    : 'bootstrap_failed'
  const category = ['auth', ...providerReasons].includes(result?.category)
    ? result.category
    : undefined
  const needsCredential =
    ['credential_invalid', 'provider_credential_missing'].includes(code) || category === 'auth'
  throw new AgentError(code, {
    requiresUser: needsCredential || code === 'configuration_conflict',
    ...(needsCredential ? { owner: 'user' } : {}),
    ...(code === 'configuration_conflict' ? { next: [{ action: 'list_providers' }] } : {}),
    ...(category === 'auth' && request.action === 'provider-save'
      ? {
          message:
            'The provider rejected the API key. No provider was saved. Check the key and try again.'
        }
      : {}),
    ...(category ? { category } : {})
  })
}

const credentialTarget = async (draft, providerId, context, client) => {
  const result = await providerSetup(
    { action: 'provider-credential-target', ...draft, providerId },
    context,
    client
  )
  const parsed = z.object({ protocol: providerProtocol, endpoint: z.url() }).safeParse(result)
  if (!parsed.success) throw new AgentError('bootstrap_failed')
  return parsed.data
}

const modelConnectionMethodInput = z.enum(MODEL_HANDOFF_METHODS)
const subscriptionAuthentication = new Set(['user-sign-in', 'app-managed'])
const subscriptionImportTargets = {
  codex: [{ providerId: 'builtin-codex-subscription' }],
  'claude-code': [{ providerId: 'builtin-claude-shared' }],
  codebuddy: [
    { providerId: 'builtin-codebuddy-china', site: 'internal' },
    { providerId: 'builtin-codebuddy-international', site: 'external' }
  ]
}
const isSubscriptionImport = (record) =>
  record.method === 'reuse_agent_subscription' &&
  subscriptionImportTargets[record.framework]?.some(
    ({ providerId }) => providerId === record.providerId
  )
const modelHandoffAuthenticationAllowed = (method, authentication) => {
  if (method === 'reuse_agent_subscription' || method === 'open_science_subscription')
    return subscriptionAuthentication.has(authentication)
  if (method === 'reuse_agent_api_configuration' || method === 'new_api_key')
    return authentication === 'api'
  return true
}

const providerOptionsForModelConnection = async (framework, context) => {
  const client = await context.getClient()
  const options = await providerSetup({ action: 'provider-options', framework }, context, client)
  return { client, options, profile: client.configRoot ?? context.configRoot }
}

const projectProviderOptions = (options) =>
  options.providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    type: provider.type,
    authentication: provider.authentication,
    models: provider.models.map(({ id, compatible, apiEndpoints, credentialRequired }) => ({
      id,
      compatible,
      apiEndpoints,
      credentialRequired
    })),
    ...(provider.lastValidated ? { lastValidated: provider.lastValidated } : {})
  }))

const verifiedProviderCandidates = (options) =>
  options.providers.flatMap((provider) =>
    provider.models
      .filter(
        (model) =>
          model.compatible &&
          provider.lastValidated?.model === model.id &&
          provider.lastValidated?.protocol
      )
      .map((model) => ({
        providerId: provider.id,
        providerName: provider.name,
        model: model.id,
        authentication: provider.authentication,
        protocol: provider.lastValidated.protocol,
        active: options.active.providerId === provider.id && options.active.model === model.id
      }))
  )

const modelConnectionOptions = (framework, profile, options) => {
  const candidates = verifiedProviderCandidates(options)
  const apiCandidates = candidates.filter(({ authentication }) => authentication === 'api')
  const next = (action, arguments_) => ({
    action,
    ...(arguments_ ? { arguments: arguments_ } : {})
  })
  return {
    profile,
    framework,
    active: options.active,
    providers: projectProviderOptions(options),
    methods: [
      {
        method: 'reuse_agent_subscription',
        status: ['opencode', 'pi'].includes(framework) ? 'unavailable' : 'user_action_required',
        candidates: [],
        reason: subscriptionImportTargets[framework]
          ? 'subscription_import_confirmation_required'
          : ['opencode', 'pi'].includes(framework)
            ? 'subscription_reuse_not_supported_by_framework'
            : 'subscription_harness_verification_required',
        next: subscriptionImportTargets[framework]
          ? [
              next('begin_model_connection_handoff', {
                framework,
                method: 'reuse_agent_subscription'
              })
            ]
          : [next('list_providers')],
        ...(subscriptionImportTargets[framework]
          ? { targets: subscriptionImportTargets[framework] }
          : {})
      },
      {
        method: 'reuse_agent_api_configuration',
        status: 'user_action_required',
        candidates: apiCandidates,
        reason: 'credential_reference_required',
        next: [next('begin_model_connection_handoff'), next('save_api_provider')]
      },
      {
        method: 'new_api_key',
        status: 'available',
        candidates: [],
        next: [next('save_api_provider')]
      },
      {
        method: 'open_science_subscription',
        status: 'user_action_required',
        candidates: [],
        reason: 'user_sign_in_required',
        next: [next('open_setup', { section: 'model' })]
      },
      {
        method: 'existing_or_manual_configuration',
        status: 'available',
        candidates,
        next: [next('list_providers'), next('open_setup', { section: 'model' })]
      }
    ]
  }
}

const handoffNext = (record) => {
  if (isSubscriptionImport(record))
    return {
      action: 'import_agent_subscription',
      arguments: { handoffId: record.handoffId },
      handoffId: record.handoffId
    }
  if (record.method === 'new_api_key')
    return {
      action: 'save_api_provider',
      handoffId: record.handoffId
    }
  if (record.method === 'reuse_agent_api_configuration')
    return record.apiValidated
      ? {
          action: 'get_model_connection_handoff',
          arguments: { handoffId: record.handoffId }
        }
      : {
          action: 'save_api_provider',
          arguments: {
            handoffId: record.handoffId,
            framework: record.framework,
            model: record.model
          }
        }
  return {
    action: 'open_setup',
    arguments: { section: 'model', handoffId: record.handoffId },
    handoffId: record.handoffId
  }
}

const projectHandoff = (record, extra = {}) => ({
  handoffId: record.handoffId,
  profileFingerprint: record.profileFingerprint,
  framework: record.framework,
  method: record.method,
  status: record.status,
  ...(record.providerId ? { providerId: record.providerId } : {}),
  ...(record.model ? { model: record.model } : {}),
  ...(record.failureCode ? { failureCode: record.failureCode } : {}),
  ...(record.status === 'requested' || record.status === 'user_action_required'
    ? { next: [handoffNext(record)] }
    : {}),
  ...extra
})

const loadHandoffOrAgentError = async (profile, handoffId) => {
  try {
    return await loadModelHandoff({ profile, handoffId })
  } catch (error) {
    throw new AgentError(error?.code ?? 'handoff_failed', { requiresUser: false })
  }
}

const beginModelConnectionHandoff = async (args, context) => {
  if (args.method === 'reuse_agent_subscription' && ['opencode', 'pi'].includes(args.framework))
    throw new AgentError('invalid_request', {
      message:
        'This Open-Science framework has no native subscription reuse owner. Use the supported Provider setup options; OpenCode Go uses the existing API-key Provider workflow.',
      next: [{ action: 'list_model_connection_options', arguments: { framework: args.framework } }]
    })
  const { options, profile } = await providerOptionsForModelConnection(args.framework, context)
  const targets =
    args.method === 'reuse_agent_subscription' && subscriptionImportTargets[args.framework]
  const target =
    targets &&
    (args.providerId
      ? targets.find(({ providerId }) => providerId === args.providerId)
      : targets.length === 1
        ? targets[0]
        : undefined)
  if (targets && (!target || !args.model))
    throw new AgentError('invalid_request', {
      message:
        'Choose an exact model and a subscription target from list_model_connection_options; CodeBuddy requires an explicit China or International providerId.'
    })
  const providerId = target?.providerId ?? args.providerId
  if (args.apiKeyEnv && args.credentialRef)
    throw new AgentError('invalid_request', {
      message: 'Choose either an API key environment variable or a credential reference.'
    })
  if (args.method !== 'reuse_agent_api_configuration' && (args.apiKeyEnv || args.credentialRef))
    throw new AgentError('invalid_request', {
      message: 'Credential references are only valid for API configuration reuse.'
    })
  let provider
  let model = args.model
  if (providerId) {
    provider = options.providers.find(({ id }) => id === providerId)
    if (!provider && !target)
      throw new AgentError('invalid_request', { message: 'Provider was not found.' })
  }
  if (provider) {
    if (!modelHandoffAuthenticationAllowed(args.method, provider.authentication))
      throw new AgentError('invalid_request', {
        message: 'The selected Provider authentication does not match this connection method.'
      })
    if (!model)
      model = provider.lastValidated?.model ?? provider.models.find((item) => item.compatible)?.id
    if (model && !provider.models.some((item) => item.id === model))
      throw new AgentError('invalid_request', {
        message: 'Model was not found for the selected Provider.'
      })
  }
  if (
    (args.method === 'reuse_agent_subscription' && !providerId) ||
    (['reuse_agent_subscription', 'reuse_agent_api_configuration'].includes(args.method) && !model)
  )
    throw new AgentError('invalid_request', {
      message: 'Choose an exact model and, for subscription reuse, the supported Provider target.'
    })
  const record = await createModelHandoff({
    profile,
    framework: args.framework,
    method: args.method,
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    ...(args.apiKeyEnv ? { apiKeyEnv: args.apiKeyEnv } : {}),
    ...(args.credentialRef ? { credentialRef: args.credentialRef } : {})
  })
  return projectHandoff(record, { profile })
}

const getModelConnectionHandoff = async ({ handoffId }, context) => {
  const client = await context.getClient()
  const profile = client.configRoot ?? context.configRoot
  const record = await loadHandoffOrAgentError(profile, handoffId)
  if (['completed', 'cancelled', 'expired', 'failed'].includes(record.status))
    return projectHandoff(record, { profile })
  if (isSubscriptionImport(record) && !record.subscriptionValidated) {
    const pending = await updateModelHandoff({ profile, record, status: 'user_action_required' })
    return projectHandoff(pending, { profile })
  }
  if (record.method === 'reuse_agent_api_configuration' && !record.apiValidated)
    return projectHandoff({ ...record, status: 'user_action_required' }, { profile })
  let options
  try {
    options = await providerSetup(
      { action: 'provider-options', framework: record.framework },
      context,
      client
    )
  } catch (error) {
    const failureCode =
      error instanceof AgentError && /^[a-z][a-z0-9_]{1,63}$/.test(error.details.code)
        ? error.details.code
        : 'provider_options_unavailable'
    const failed = await updateModelHandoff({
      profile,
      record,
      status: 'failed',
      failureCode
    })
    return projectHandoff(failed, { profile })
  }
  if (!record.providerId || !record.model) {
    const activeCandidate = verifiedProviderCandidates(options).find(
      ({ active, authentication, providerId, model }) =>
        active &&
        (!record.providerId || record.providerId === providerId) &&
        (!record.model || record.model === model) &&
        record.method !== 'new_api_key' &&
        modelHandoffAuthenticationAllowed(record.method, authentication)
    )
    if (activeCandidate) {
      const completed = await updateModelHandoff({
        profile,
        record,
        status: 'completed',
        providerId: activeCandidate.providerId,
        model: activeCandidate.model
      })
      return projectHandoff(completed, {
        profile,
        observed: {
          providerId: activeCandidate.providerId,
          model: activeCandidate.model,
          active: true,
          validated: true
        }
      })
    }
    const pending = await updateModelHandoff({
      profile,
      record,
      status: 'user_action_required'
    })
    return projectHandoff(pending, {
      profile,
      observed: {
        activeProviderId: options.active.providerId,
        activeModel: options.active.model,
        active: false,
        validated: false
      }
    })
  }
  const provider = options.providers.find(({ id }) => id === record.providerId)
  if (!provider) {
    if (record.method === 'new_api_key')
      return projectHandoff({ ...record, status: 'user_action_required' }, { profile })
    if (isSubscriptionImport(record)) {
      const pending = await updateModelHandoff({ profile, record, status: 'user_action_required' })
      return projectHandoff(pending, { profile })
    }
    const failed = await updateModelHandoff({
      profile,
      record,
      status: 'failed',
      failureCode: 'target_provider_missing'
    })
    return projectHandoff(failed, { profile })
  }
  if (!modelHandoffAuthenticationAllowed(record.method, provider.authentication)) {
    const failed = await updateModelHandoff({
      profile,
      record,
      status: 'failed',
      failureCode: 'target_authentication_mismatch'
    })
    return projectHandoff(failed, { profile })
  }
  const model = provider.models.find(({ id }) => id === record.model)
  if (!model || !model.compatible) {
    const failed = await updateModelHandoff({
      profile,
      record,
      status: 'failed',
      failureCode: 'target_model_unavailable'
    })
    return projectHandoff(failed, { profile })
  }
  const validated = provider.lastValidated?.model === record.model
  const active =
    options.active.providerId === record.providerId && options.active.model === record.model
  if (validated && active) {
    const completed = await updateModelHandoff({ profile, record, status: 'completed' })
    return projectHandoff(completed, {
      profile,
      observed: { providerId: record.providerId, model: record.model, active, validated: true }
    })
  }
  const pending = await updateModelHandoff({
    profile,
    record,
    status: 'user_action_required'
  })
  const activationNext =
    validated && !active
      ? [
          {
            action: 'activate_provider',
            arguments: {
              framework: record.framework,
              providerId: record.providerId,
              model: record.model,
              expectedActiveProviderId: options.active.providerId,
              expectedActiveModel: options.active.model
            }
          }
        ]
      : undefined
  return projectHandoff(pending, {
    profile,
    ...(activationNext ? { next: activationNext } : {}),
    observed: {
      providerId: record.providerId,
      model: record.model,
      active,
      validated,
      ...(validated && !active
        ? {
            next: [
              {
                action: 'activate_provider',
                arguments: {
                  framework: record.framework,
                  providerId: record.providerId,
                  model: record.model,
                  expectedActiveProviderId: options.active.providerId,
                  expectedActiveModel: options.active.model
                }
              }
            ]
          }
        : {})
    }
  })
}

const cancelModelConnectionHandoff = async ({ handoffId }, context) => {
  const client = await context.getClient()
  const profile = client.configRoot ?? context.configRoot
  const record = await loadHandoffOrAgentError(profile, handoffId)
  if (['completed', 'cancelled', 'expired', 'failed'].includes(record.status))
    return projectHandoff(record, { profile })
  return projectHandoff(await updateModelHandoff({ profile, record, status: 'cancelled' }), {
    profile
  })
}

const importAgentSubscription = async ({ handoffId }, context) => {
  const client = await context.getClient()
  const profile = client.configRoot ?? context.configRoot
  const record = await loadHandoffOrAgentError(profile, handoffId)
  if (!isSubscriptionImport(record) || !record.model)
    throw new AgentError('invalid_request', {
      message: 'Choose a supported subscription reuse handoff and an exact model.'
    })
  if (['completed', 'cancelled', 'expired', 'failed'].includes(record.status))
    return projectHandoff(record, { profile })
  const target = subscriptionImportTargets[record.framework].find(
    ({ providerId }) => providerId === record.providerId
  )
  try {
    await providerSetup(
      {
        action: 'provider-import-subscription',
        framework: record.framework,
        model: record.model,
        ...(target.site ? { site: target.site } : {})
      },
      context,
      client
    )
  } catch (error) {
    if (
      error instanceof AgentError &&
      ['credential_invalid', 'provider_credential_missing', 'runtime_unavailable'].includes(
        error.details.code
      )
    )
      throw new AgentError(error.details.code, {
        requiresUser: true,
        next: [
          error.details.code === 'runtime_unavailable'
            ? { action: 'prepare_runtime', arguments: { framework: record.framework } }
            : { action: 'open_setup', arguments: { section: 'model', handoffId } },
          { action: 'get_model_connection_handoff', arguments: { handoffId } }
        ]
      })
    throw error
  }
  const current = await loadHandoffOrAgentError(profile, handoffId)
  if (['completed', 'cancelled', 'expired', 'failed'].includes(current.status))
    return projectHandoff(current, { profile })
  await updateModelHandoff({
    profile,
    record: current,
    status: 'user_action_required',
    subscriptionValidated: true
  })
  // Saving and validating credentials does not authorize activation. Recheck the same
  // target; the regular handoff exposes the observed CAS inputs for activate_provider.
  return getModelConnectionHandoff({ handoffId }, context)
}

const recordReusedApiSave = async (profile, handoffId, saved) => {
  if (!handoffId || saved.validation !== 'passed') return saved
  const record = await loadHandoffOrAgentError(profile, handoffId)
  if (record.method !== 'reuse_agent_api_configuration' || isModelHandoffTerminal(record.status))
    return saved
  await updateModelHandoff({
    profile,
    record,
    status: 'user_action_required',
    providerId: saved.providerId,
    apiValidated: true
  })
  return { ...saved, handoffId }
}

export const saveProviderInTerminal = async (
  { encodedDraft, providerId, protocol },
  context,
  readKey
) => {
  try {
    const id = z.uuid().safeParse(providerId)
    if (
      !id.success ||
      !providerProtocol.safeParse(protocol).success ||
      !/^[A-Za-z0-9_-]{1,16384}$/.test(encodedDraft ?? '')
    )
      throw new AgentError('invalid_request')
    let terminalDraft
    try {
      terminalDraft = providerDraftSchemaFor({
        expectedEndpoint: z.url().max(4096),
        handoffId: z.uuid().optional()
      }).parse(JSON.parse(Buffer.from(encodedDraft, 'base64url').toString('utf8')))
    } catch {
      throw new AgentError('invalid_request')
    }
    const { expectedEndpoint, handoffId, ...draft } = terminalDraft
    const client = await setupClient(context, providerTerminalSupport)
    const profile = client.configRoot ?? context.configRoot
    const requirePendingHandoff = async () => {
      if (!handoffId) return
      const record = await loadHandoffOrAgentError(profile, handoffId)
      if (
        isModelHandoffTerminal(record.status) ||
        !['new_api_key', 'reuse_agent_api_configuration'].includes(record.method) ||
        record.apiValidated ||
        record.providerId !== providerId ||
        record.framework !== draft.framework ||
        record.model !== draft.model
      )
        throw new AgentError('invalid_request', {
          message: 'This terminal command no longer matches a pending API key handoff.'
        })
    }
    await requirePendingHandoff()
    const target = await credentialTarget(draft, providerId, context, client)
    if (target.protocol !== protocol || target.endpoint !== expectedEndpoint)
      throw new AgentError('configuration_conflict')
    try {
      const key = await readKey({ ...draft, ...target, profile })
      if (key === undefined)
        throw new AgentError('provider_setup_cancelled', {
          owner: 'user',
          message: 'Provider setup was cancelled. Nothing was saved.',
          next: []
        })
      if (!key || Buffer.byteLength(key, 'utf8') > 8192)
        throw new AgentError('credential_invalid', { requiresUser: true })
      await requirePendingHandoff()
      const saved = await providerSetup(
        {
          action: 'provider-save',
          ...draft,
          key,
          providerId,
          expectedProtocol: protocol,
          expectedEndpoint
        },
        context,
        client
      )
      return await recordReusedApiSave(profile, handoffId, saved)
    } catch (error) {
      const { code, category } = error instanceof AgentError ? error.details : {}
      if (
        handoffId &&
        ['provider_setup_cancelled', 'credential_invalid', 'provider_validation_failed'].includes(
          code
        )
      ) {
        const record = await loadHandoffOrAgentError(profile, handoffId)
        if (!isModelHandoffTerminal(record.status) && record.providerId === providerId)
          await updateModelHandoff({
            profile,
            record,
            ...(code === 'provider_setup_cancelled'
              ? { status: 'cancelled' }
              : {
                  status: 'failed',
                  failureCode: category === 'auth' ? 'credential_invalid' : code
                })
          })
      }
      throw error
    }
  } catch (error) {
    throw new AgentError(
      'request_failed',
      agentErrorDetails(error, { configRoot: context.configRoot })
    )
  }
}

const notebookOperationId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .describe('A unique operation ID you generate and retain before submission, such as a UUID.')
const notebookOperationTarget = { language: languageInput, operationId: notebookOperationId }
const notebookOperationTimeout = z.number().int().min(0).max(30_000).default(1_000)
const notebookSetupSupport = 'notebook-setup-operations'
const notebookProtectionSetupSupport = 'notebook-network-protection-setup'

function notebookProtectionOperationResult(operation) {
  return {
    operation,
    next: [
      operation.status === 'preparing'
        ? {
            action: 'get_notebook_network_protection_operation',
            arguments: { operationId: operation.operationId },
            message:
              'Approve the administrator prompt on the Windows host if it appears, then check this operation.'
          }
        : { action: 'get_setup_status' }
    ]
  }
}

function notebookOperationResult(operation, target, timeoutMs) {
  return {
    operation,
    ...(timeoutMs === undefined
      ? {}
      : { timeoutMs, timedOut: timeoutMs > 0 && operation.status === 'preparing' }),
    next: [
      operation.status === 'preparing'
        ? { action: 'get_notebook_environment_operation', arguments: target }
        : { action: 'get_setup_status', arguments: { language: target.language } }
    ]
  }
}

async function startNotebookOperation(action, { language, operationId, timeoutMs }, context) {
  const client = await setupClient(context, notebookSetupSupport)
  const { signal } = context
  const target = { language, operationId }
  let operation = await client.startNotebookEnvironmentOperation({ ...target, action }, { signal })
  const deadline = performance.now() + timeoutMs
  while (operation.status === 'preparing' && performance.now() < deadline) {
    await delay(Math.min(250, Math.max(1, deadline - performance.now())), undefined, { signal })
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    try {
      operation = await client.getNotebookEnvironmentOperation(target, {
        signal,
        timeoutMs: remaining
      })
    } catch (error) {
      if (error?.code !== 'timeout') throw error
      break
    }
  }
  return notebookOperationResult(operation, target, timeoutMs)
}

const setupStatus = {
  name: 'doctor',
  group: 'setup',
  description:
    'Read Agent, Notebook, and optional .science import readiness for this profile and report the next step. Without a language, report Python and R without assuming which one is needed. A check does not install, change setup, or open Web.',
  inputSchema: z.strictObject({
    language: languageInput.optional(),
    sourcePath: z
      .string()
      .min(1)
      .max(32768)
      .regex(/\.science$/i)
      .refine(isAbsolute)
      .describe('Absolute path to a local .science package to check.')
      .optional(),
    expectedProfile: z
      .string()
      .min(1)
      .max(32768)
      .refine(isAbsolute)
      .describe('Absolute Profile path expected for the package check.')
      .optional()
  }),
  annotations: readOnly,
  exposure: { cli: true, mcp: true },
  serviceCapability: 'doctor',
  checkSupport: async (client, signal) =>
    typeof (await client.doctor({ signal }))?.ready === 'boolean',
  handler: doctor
}

const definitions = [
  localDiscovery(
    'check_service_upgrade',
    'Inspect the selected installation for live runtime leases across Profiles before an authorized npm update. A blocked result requires resolving the reported Profile or installation first. This check never starts, stops, or updates software.',
    z.strictObject({}),
    (_args, context) =>
      checkServiceUpgrade({ configRoot: context.configRoot, signal: context.signal })
  ),
  localCapability(
    'get_service_status',
    'discovery',
    'Read the local Profile without waking it. Compare the selected CLI installation, authenticated backend, and observed MCP groups. App holds do not prove the service is idle. Set checkUpdates only when the user requests an update check or upgrade.',
    z.strictObject({ checkUpdates: z.boolean().optional() }),
    readOnly,
    async ({ checkUpdates }, context) => {
      const service = await getServiceStatus({
        configRoot: context.configRoot ?? context.registryRoot,
        signal: context.signal
      })
      const upgrade = await describeUpgradeStatus({
        service,
        checkUpdates,
        signal: context.signal,
        capabilityRequirements: mcpCapabilityRequirements(),
        capabilityDigests: Object.fromEntries(
          MCP_GROUP_IDS.map((group) => [
            group,
            mcpCapabilityDigest(listMcpCapabilities(group).map(({ name }) => name))
          ])
        )
      })
      return { ...service, upgrade }
    }
  ),
  localCapability(
    'start_service',
    'setup',
    'Explicitly start or reuse the selected local Profile service without opening a browser. Call only after the user requests startup. For interactive startup in Codex Desktop, follow the Agent guide to open the running Profile in the built-in browser when available. Status checks never start the backend.',
    z.strictObject({}),
    { ...setupWrite, openWorldHint: false },
    (_args, context) =>
      startLocalService({
        configRoot: context.configRoot,
        signal: context.signal,
        start: context.startService
      })
  ),
  localCapability(
    'stop_service',
    'setup',
    'Stop the selected local Profile service after the external Agent has relayed the user choice. The mode and observed instance are required. For force, use verifiedInstance from get_service_status, including its generation, and obtain fresh consent if it changes.',
    z.strictObject({
      mode: z.enum(['normal', 'force']),
      instance: z.strictObject({
        pid: z.number().int().positive(),
        port: z.number().int().positive(),
        generation: z.string().min(1).optional()
      }),
      source: z.literal('user_relay'),
      requireIdle: z.boolean().optional()
    }),
    { ...setupWrite, destructiveHint: true },
    (args, context) =>
      stopLocalService({
        configRoot: context.configRoot,
        mode: args.mode,
        instance: args.instance,
        requireIdle: args.requireIdle === true,
        signal: context.signal,
        stop: context.stopService
      })
  ),
  localCapability(
    'restart_service',
    'setup',
    'Restart the selected Profile service with verifiedInstance from get_service_status after user authorization. Normal restart requires confirmed idle admission. Force restart is generation-bound and may interrupt work.',
    z.strictObject({
      mode: z.enum(['normal', 'force']),
      instance: z.strictObject({
        pid: z.number().int().positive(),
        port: z.number().int().positive(),
        generation: z.string().min(1).optional()
      }),
      source: z.literal('user_relay')
    }),
    { ...setupWrite, destructiveHint: true },
    async (args, context) => {
      requireStandaloneStartupHandoff({
        configRoot: context.configRoot,
        operation: 'restart'
      })
      if (args.mode === 'force' && !args.instance.generation)
        throw new AgentError('invalid_request', {
          message: 'Force restart requires the observed generation.'
        })
      if (!context.restartService) throw new AgentError('unsupported_capability')
      return context.restartService({ ...args, signal: context.signal })
    }
  ),
  localDiscovery(
    'list_capabilities',
    'List exposed capabilities by group. Optionally check the selected service for advertised support.',
    z.strictObject({
      group: z.enum(groups).describe('Omit to list every capability group.').optional(),
      checkService: z
        .boolean()
        .describe('Probe the selected service without starting it.')
        .default(false)
    }),
    catalog
  ),
  localDiscovery(
    'describe_capability',
    'Read the input schema, defaults, effects, and exposure for a registered capability.',
    z.strictObject({ name: z.string().min(1).describe('Capability name from list_capabilities.') }),
    ({ name }) => {
      const entry = getCapability(name)
      return { ...describe(entry), inputSchema: agentInputSchema(entry) }
    }
  ),
  localDiscovery(
    'get_agent_guide',
    'Read the local guide, including setup, human actions, research recovery and file delivery.',
    z.strictObject({}),
    () => agentGuide
  ),
  setupStatus,
  { ...setupStatus, name: 'get_setup_status' },
  {
    name: 'select_runtime',
    group: 'setup',
    description:
      'Select the named Agent runtime after the user chooses it. Changes this profile’s active runtime; does not install it or select a model provider.',
    inputSchema: z.strictObject({ framework: frameworkInput }),
    annotations: { ...setupWrite, openWorldHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'agent-setup',
    handler: async ({ framework }, context) => {
      const client = await setupClient(context, 'agent-setup')
      await client.updateAgentRouting({ framework }, { signal: context.signal })
      return doctor({}, context)
    }
  },
  {
    name: 'prepare_runtime',
    group: 'setup',
    description:
      'Check or install the named Agent runtime using the managed installer. Does not change the selected runtime or provider. Call only for the runtime the user chose.',
    inputSchema: z.strictObject({ framework: frameworkInput, timeoutMs: setupTimeout }),
    annotations: setupWrite,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'agent-setup',
    handler: (args, context) =>
      bootstrapSetup({ action: 'agent-runtime', framework: args.framework }, args, context)
  },
  {
    name: 'configure_provider',
    group: 'setup',
    description:
      'Set up and check the offered keyless Kilo Gateway free route after the user chooses it. Select the requested framework first. This cannot replace an active provider or accept a credential. For ordinary API providers, use list_providers and save_api_provider.',
    inputSchema: z.strictObject({
      provider: z.literal('kilo-free'),
      framework: frameworkInput,
      timeoutMs: setupTimeout
    }),
    annotations: setupWrite,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'agent-setup',
    handler: (args, context) =>
      bootstrapSetup({ action: 'kilo-free', framework: args.framework }, args, context)
  },
  {
    name: 'list_providers',
    group: 'setup',
    description:
      'Read configured providers, bundled API options, model compatibility, and the current model selection. Omit framework to check the current effective runtime. Does not sign in, select, or install anything.',
    inputSchema: z.strictObject({ framework: frameworkInput.optional() }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: (args, context) => providerSetup({ action: 'provider-options', ...args }, context)
  },
  {
    name: 'list_model_connection_options',
    group: 'setup',
    description:
      'List five ways to connect Open-Science to a model for one framework. Returns only non-secret Provider, model, authentication and validation facts. A candidate is never reported as usable without matching compatibility and lastValidated evidence.',
    inputSchema: z.strictObject({ framework: frameworkInput }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: async ({ framework }, context) => {
      const { options, profile } = await providerOptionsForModelConnection(framework, context)
      return modelConnectionOptions(framework, profile, options)
    }
  },
  {
    name: 'begin_model_connection_handoff',
    group: 'setup',
    description:
      'Create a Profile-bound model connection handoff record without accepting a secret. For Codex or Claude Code reuse_agent_subscription, supply an explicit model and omit providerId on first use. CodeBuddy requires the China or International providerId from list_model_connection_options targets. No saved Provider is required for first-time reuse. For reuse_agent_api_configuration, supply the exact model and optionally one user-selected credential reference, then use save_api_provider with this handoff. Do not use API vendor IDs as saved subscription Providers. It returns requested status and the next user or Agent action. Query get_model_connection_handoff after the action completes.',
    inputSchema: z.strictObject({
      framework: frameworkInput,
      method: modelConnectionMethodInput,
      providerId: safeId.optional(),
      model: z.string().trim().min(1).max(512).optional(),
      apiKeyEnv: z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
        .optional(),
      credentialRef: safeId.optional()
    }),
    annotations: setupWrite,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: beginModelConnectionHandoff
  },
  {
    name: 'import_agent_subscription',
    group: 'setup',
    description:
      'After the user explicitly chooses to reuse an existing local Codex, Claude Code, or CodeBuddy CLI subscription, connect it to the selected Open-Science Profile and validate the exact model through the existing authentication owner. Requires a reuse_agent_subscription handoff from begin_model_connection_handoff; no existing Provider is needed. CodeBuddy uses the explicitly chosen China or International target. WorkBuddy Desktop login does not establish CodeBuddy authentication. Accepts no credentials or paths and returns no secrets. Does not activate or replace the active model. Follow activation only with user authorization. If no supported local login is available, offer the returned same-profile sign-in handoff.',
    inputSchema: z.strictObject({ handoffId: z.uuid() }),
    annotations: { ...setupWrite, idempotentHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: importAgentSubscription
  },
  {
    name: 'get_model_connection_handoff',
    group: 'setup',
    description:
      'Read one Profile-bound model connection handoff. It rechecks the same framework, Provider, model validation and active selection, and returns requested, user_action_required, completed, cancelled, expired or failed without exposing credentials.',
    inputSchema: z.strictObject({ handoffId: z.uuid() }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: getModelConnectionHandoff
  },
  {
    name: 'cancel_model_connection_handoff',
    group: 'setup',
    description:
      'Cancel a requested or user-action-required model connection handoff in the selected Profile. It never revokes credentials or changes the active Provider.',
    inputSchema: z.strictObject({ handoffId: z.uuid() }),
    annotations: { ...setupWrite, destructiveHint: false, idempotentHint: true },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: cancelModelConnectionHandoff
  },
  {
    name: 'save_api_provider',
    group: 'setup',
    description:
      'Validate and save a new API provider for the selected framework and exact model without activating it. Official providers take a vendorId and optional region; custom providers take a baseUrl and the exact API protocol. For a new API key, omit apiKeyEnv and credentialRef: the default is a terminal handoff with hidden local input. Do not ask the user to choose a credential method first. Set credentialRef or apiKeyEnv only when the user explicitly names an existing one. On enter_provider_credential, show the returned command to the user and then verify the exact provider ID, model and protocol. Never ask for a key in chat.',
    inputSchema: providerDraftSchemaFor({
      apiKeyEnv: z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
        .describe(
          'Existing environment variable explicitly chosen by the user; omit for the default terminal handoff.'
        )
        .optional(),
      credentialRef: safeId
        .describe(
          'Existing credential reference explicitly chosen by the user; omit for the default terminal handoff.'
        )
        .optional(),
      handoffId: z.uuid().optional()
    }),
    annotations: { ...setupWrite, idempotentHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: async ({ apiKeyEnv, credentialRef, handoffId, ...draft }, context) => {
      if (
        (apiKeyEnv && credentialRef) ||
        (draft.providerType === 'official'
          ? !draft.vendorId || draft.baseUrl || draft.protocol
          : !draft.baseUrl || !draft.protocol || draft.vendorId || draft.region)
      )
        throw new AgentError('invalid_request')
      const client = await setupClient(context, 'provider-setup')
      const profile = client.configRoot ?? context.configRoot
      const handoff = handoffId ? await loadHandoffOrAgentError(profile, handoffId) : undefined
      const reuse = handoff?.method === 'reuse_agent_api_configuration'
      if (
        handoff &&
        ((!reuse && handoff.method !== 'new_api_key') ||
          handoff.framework !== draft.framework ||
          isModelHandoffTerminal(handoff.status) ||
          (reuse && (handoff.model !== draft.model || handoff.apiValidated)))
      )
        throw new AgentError('invalid_request', {
          message:
            'The supplied handoff does not target a pending setup for this API Provider and model.'
        })
      if (handoff && !reuse && (apiKeyEnv || credentialRef))
        throw new AgentError('invalid_request', {
          message: 'A new API key handoff requires hidden local terminal input.'
        })
      if (
        reuse &&
        ((apiKeyEnv && apiKeyEnv !== handoff.apiKeyEnv) ||
          (credentialRef && credentialRef !== handoff.credentialRef))
      )
        throw new AgentError('invalid_request', {
          message: 'Use the credential reference selected when this handoff was created.'
        })
      const envName = reuse ? handoff.apiKeyEnv : apiKeyEnv
      const ref = reuse ? handoff.credentialRef : credentialRef
      const key = envName ? process.env[envName]?.trim() : undefined
      if (key && Buffer.byteLength(key, 'utf8') > 8192)
        throw new AgentError('credential_invalid', { requiresUser: true })
      try {
        if ((envName && !key) || (reuse && !key && !ref))
          throw new AgentError('provider_credential_missing', { requiresUser: true })
        const target = reuse ? await credentialTarget(draft, handoffId, context, client) : undefined
        const saved = await providerSetup(
          {
            action: 'provider-save',
            ...draft,
            credentialRef: ref,
            key,
            ...(target
              ? {
                  providerId: handoffId,
                  expectedProtocol: target.protocol,
                  expectedEndpoint: target.endpoint
                }
              : {})
          },
          context,
          client
        )
        if (reuse) return await recordReusedApiSave(profile, handoffId, saved)
        if (!handoff || !saved.providerId) return saved
        const updated = await updateModelHandoff({
          profile,
          record: handoff,
          status: 'user_action_required',
          providerId: saved.providerId,
          model: draft.model
        })
        return { ...saved, handoffId: updated.handoffId }
      } catch (error) {
        if (
          !(error instanceof AgentError) ||
          key ||
          (ref && (!reuse || error.details.code !== 'credential_invalid')) ||
          (error.details.code !== 'provider_credential_missing' &&
            error.details.category !== 'auth')
        )
          throw error
        const health = await client.health({ signal: context.signal })
        if (!client.configRoot || !health?.taskCapabilities?.includes(providerTerminalSupport))
          throw error
        const providerId = reuse ? handoffId : randomUUID()
        const target = await credentialTarget(draft, providerId, context, client)
        const targetHandoff = handoff
          ? await updateModelHandoff({
              profile: client.configRoot,
              record: handoff,
              status: 'user_action_required',
              providerId,
              model: draft.model
            })
          : await createModelHandoff({
              profile: client.configRoot,
              framework: draft.framework,
              method: 'new_api_key',
              providerId,
              model: draft.model
            })
        throw new AgentError('provider_credential_missing', {
          requiresUser: true,
          handoffId: targetHandoff.handoffId,
          message:
            'Show the supplied terminal command to the user. They run it and enter the API key without echo. Afterward, check the exact target with the supplied verification action.',
          next: [
            providerTerminalAction(
              client.configRoot,
              draft,
              providerId,
              target,
              targetHandoff.handoffId
            )
          ]
        })
      }
    }
  },
  {
    name: 'activate_provider',
    group: 'setup',
    description:
      'Validate and activate an explicitly chosen saved API provider or validated Codex, Claude Code, or CodeBuddy subscription and model. Copy the active provider and model from list_providers, including nulls for an empty selection. A different or changed selection is a conflict. First-time subscription reuse requires begin_model_connection_handoff and import_agent_subscription before activation; other subscription types use their sign-in handoff.',
    inputSchema: z.strictObject({
      framework: frameworkInput,
      providerId: safeId,
      model: z.string().trim().min(1).max(512),
      expectedActiveProviderId: safeId.nullable(),
      expectedActiveModel: z.string().trim().min(1).max(512).nullable()
    }),
    annotations: { ...setupWrite, destructiveHint: true },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'provider-setup',
    handler: (args, context) => providerSetup({ action: 'provider-activate', ...args }, context)
  },
  {
    name: 'list_compute_hosts',
    group: 'setup',
    description:
      'List SSH Compute Hosts in the selected local Profile. Returns only non-secret connection settings, authentication status and the latest probe; listing never connects to a host.',
    inputSchema: z.strictObject({
      cursor: z.string().regex(/^\d+$/).optional(),
      limit: z.number().int().min(1).max(100).default(20)
    }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'compute-hosts',
    handler: async ({ cursor, limit }, context) =>
      (await setupClient(context, 'compute-hosts')).listComputeHosts(
        { cursor, limit },
        { signal: context.signal }
      )
  },
  {
    name: 'save_compute_host',
    group: 'setup',
    description:
      'Create or update one SSH Compute Host with a config alias and non-secret overrides. Passwords, private keys, credential bindings and authentication-mode changes remain local settings operations and are never accepted here.',
    inputSchema: computeHostSave,
    annotations: { ...setupWrite, idempotentHint: false, openWorldHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'compute-hosts',
    handler: async (args, context) =>
      (await setupClient(context, 'compute-hosts')).saveComputeHost(args, {
        signal: context.signal
      })
  },
  {
    name: 'test_compute_host',
    group: 'setup',
    description:
      'Connect to one configured SSH Compute Host and persist a bounded probe snapshot. On a host-key error, use next to guide the user through fingerprint verification before probing again; this tool never accepts or returns a password or private key.',
    inputSchema: computeHostId,
    annotations: { ...setupWrite, idempotentHint: false, openWorldHint: true },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'compute-hosts',
    handler: async ({ providerId }, context) => {
      const client = await setupClient(context, 'compute-hosts')
      const result = await client.testComputeHost(providerId, { signal: context.signal })
      const recovery = computeHostKeyRecovery(
        result.probe?.authenticationCode,
        { providerId },
        {
          afterVerification: { action: 'test_compute_host', arguments: { providerId } }
        }
      )
      return recovery ? { ...result, next: [recovery] } : result
    }
  },
  {
    name: 'remove_compute_host',
    group: 'setup',
    description:
      'Remove one configured SSH Compute Host after checking for blocking jobs. A host in use is retained and its blocking jobs are returned; local-only credential cleanup is never bypassed.',
    inputSchema: computeHostId,
    annotations: { ...setupWrite, destructiveHint: true, openWorldHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'compute-hosts',
    handler: async ({ providerId }, context) =>
      (await setupClient(context, 'compute-hosts')).removeComputeHost(providerId, {
        signal: context.signal
      })
  },
  {
    name: 'set_compute_host_password',
    group: 'setup',
    description:
      'Prepare a local SSH credential handoff. Use action create for a new password-authenticated host: send address or sshAlias, username and port, and omit authenticationMode. Use reset with providerId and expectedRevision to rotate a password. Use change with providerId, expectedRevision and authenticationMode to switch modes. Always send handoffId and operationId. Give the user the returned command for their local TTY, then query the same handoff ID. Never send a password to this tool.',
    inputSchema: computePasswordHandoffSchema,
    annotations: { ...setupWrite, idempotentHint: true, openWorldHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'compute-hosts',
    handler: async (args, context) => {
      const client = await setupClient(context, 'compute-hosts')
      const { address, ...handoff } = args
      const status = await client.setComputeHostPassword(
        address === undefined ? handoff : { ...handoff, sshAlias: handoff.sshAlias ?? address },
        { signal: context.signal }
      )
      if (status.status !== 'pending') return status
      const profile = client.configRoot ?? context.configRoot
      return {
        ...status,
        handoffCommand: {
          executable: 'open-science',
          argv: [
            'compute',
            'host',
            'set-password',
            '--handoff-id',
            args.handoffId,
            ...(profile ? ['--profile', profile] : [])
          ]
        }
      }
    }
  },
  {
    name: 'get_compute_host_password_handoff',
    group: 'setup',
    description:
      'Read the secret-free status of one SSH Compute Host password handoff. On a host-key error, follow next and wait for the user to verify trust before creating a new handoff.',
    inputSchema: z.strictObject({ handoffId: z.string().uuid() }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'compute-hosts',
    handler: async ({ handoffId }, context) => {
      const client = await setupClient(context, 'compute-hosts')
      const result = await client.getComputeHostPasswordHandoff(handoffId, {
        signal: context.signal
      })
      const recovery =
        result.status === 'failed' &&
        computeHostKeyRecovery(result.errorCode, result, {
          afterVerification: { action: 'set_compute_host_password', newHandoff: true }
        })
      return recovery ? { ...result, next: [recovery] } : result
    }
  },
  {
    name: 'list_notebook_runtimes',
    group: 'setup',
    description:
      'Discover existing Notebook interpreters for one language, including disabled ones. Returns their runtimeId, source, readiness and effective enabled status. Does not register, enable or install anything.',
    inputSchema: z.strictObject({ language: languageInput }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: 'notebook-runtime-selection',
    handler: async ({ language }, context) =>
      (await setupClient(context, 'notebook-runtime-selection')).listNotebookRuntimes(language, {
        signal: context.signal
      })
  },
  {
    name: 'register_notebook_interpreter',
    group: 'setup',
    description:
      'Probe and register a user-selected existing Python or R interpreter by its absolute local path. Only use a path the user trusts; the application runs a version/readiness probe. Does not enable it or install dependencies.',
    inputSchema: z.strictObject({ language: languageInput, path: z.string().min(1).max(4096) }),
    annotations: { ...setupWrite, openWorldHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'notebook-runtime-selection',
    handler: async (request, context) =>
      (await setupClient(context, 'notebook-runtime-selection')).registerNotebookInterpreter(
        request,
        { signal: context.signal }
      )
  },
  {
    name: 'enable_notebook_runtime',
    group: 'setup',
    description:
      'Enable one explicitly user-selected, runnable Notebook environment in this local profile. Pass the language and exact runtimeId from discovery. Does not bind it to a Session or grant package installation rights.',
    inputSchema: z.strictObject({
      language: languageInput,
      runtimeId: z.string().min(1).max(4096)
    }),
    annotations: { ...setupWrite, openWorldHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'notebook-runtime-selection',
    handler: async (request, context) =>
      (await setupClient(context, 'notebook-runtime-selection')).enableNotebookRuntime(request, {
        signal: context.signal
      })
  },
  {
    name: 'enable_notebook_network_protection',
    group: 'setup',
    description:
      'Start Windows Notebook network protection setup or repair on the local Open-Science host after the user explicitly approves this request. The operating system can ask for administrator approval. Poll the operation using its returned ID. Does not install a Python or R environment or run code.',
    inputSchema: z.strictObject({ operationId: notebookOperationId, confirm: z.literal(true) }),
    annotations: { ...setupWrite, idempotentHint: true },
    exposure: { cli: true, mcp: true },
    serviceCapability: notebookProtectionSetupSupport,
    handler: async ({ operationId }, context) =>
      notebookProtectionOperationResult(
        await (
          await setupClient(context, notebookProtectionSetupSupport)
        ).startNotebookProtectionOperation(operationId, { signal: context.signal })
      )
  },
  {
    name: 'get_notebook_network_protection_operation',
    group: 'setup',
    description:
      'Read Windows Notebook network protection setup with the original operation ID. If unconfirmed, check get_setup_status before requesting another setup.',
    inputSchema: z.strictObject({ operationId: notebookOperationId }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: notebookProtectionSetupSupport,
    handler: async ({ operationId }, context) =>
      notebookProtectionOperationResult(
        await (
          await setupClient(context, notebookProtectionSetupSupport)
        ).getNotebookProtectionOperation(operationId, { signal: context.signal })
      )
  },
  {
    name: 'prepare_notebook_environment',
    group: 'setup',
    description:
      'Prepare the explicitly requested managed Python or R environment. Retain a new operation ID before calling. The bounded wait leaves work running; query the original operation by ID after a timeout or disconnect. Setup does not authorize or run a Notebook.',
    inputSchema: z.strictObject({
      ...notebookOperationTarget,
      timeoutMs: notebookOperationTimeout
    }),
    annotations: setupWrite,
    exposure: { cli: true, mcp: true },
    serviceCapability: notebookSetupSupport,
    handler: (args, context) => startNotebookOperation('prepare', args, context)
  },
  {
    name: 'repair_notebook_environment',
    group: 'setup',
    description:
      'Rebuild the current app-managed default environment for the selected language when authorized by the user. It can replace that environment and interrupt its kernels. Use a new operation ID and query that ID afterward.',
    inputSchema: z.strictObject({
      ...notebookOperationTarget,
      timeoutMs: notebookOperationTimeout
    }),
    annotations: { ...setupWrite, destructiveHint: true },
    exposure: { cli: true, mcp: true },
    serviceCapability: notebookSetupSupport,
    handler: (args, context) => startNotebookOperation('repair', args, context)
  },
  {
    name: 'get_notebook_environment_operation',
    group: 'setup',
    description:
      'Read setup progress and the outcome for the original language and operation ID. Unconfirmed means the service cannot establish the outcome; recheck language readiness before any new write.',
    inputSchema: z.strictObject(notebookOperationTarget),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability: notebookSetupSupport,
    handler: async (target, context) => {
      const client = await setupClient(context, notebookSetupSupport)
      return notebookOperationResult(
        await client.getNotebookEnvironmentOperation(target, { signal: context.signal }),
        target
      )
    }
  },
  {
    name: 'cancel_notebook_environment_operation',
    group: 'setup',
    description:
      'Request cancellation of this exact managed setup operation. Observe its final result; repair may already have reached the point where it must finish.',
    inputSchema: z.strictObject(notebookOperationTarget),
    annotations: { ...setupWrite, openWorldHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: notebookSetupSupport,
    handler: async (target, context) => {
      const client = await setupClient(context, notebookSetupSupport)
      return notebookOperationResult(
        await client.cancelNotebookEnvironmentOperation(target, { signal: context.signal }),
        target
      )
    }
  },
  {
    name: 'open_setup',
    group: 'setup',
    description:
      'Open the authenticated local Open-Science Web app for this profile in the system default browser. Use only when the user explicitly asks to open Web or during requested setup of a chosen provider that requires a browser sign-in handoff. For ordinary home or Settings requests, prefer open_in_builtin_browser when a native opener is available. If asked only where to act, report the page or menu path. Set section to notebook for Settings > Runtimes or model for Settings > Model. A supplied handoffId is updated to user_action_required after the page launch, but launch_requested never proves authentication or model validation.',
    inputSchema: z.strictObject({
      section: z.enum(['notebook', 'model']).optional(),
      handoffId: z.uuid().optional()
    }),
    annotations: { ...setupWrite, idempotentHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: 'doctor',
    handler: async ({ section, handoffId }, context) => {
      const { getClient } = context
      const client = await getClient()
      const profile = client.configRoot ?? context.configRoot
      const record = handoffId ? await loadHandoffOrAgentError(profile, handoffId) : undefined
      if (record && ['completed', 'cancelled', 'expired', 'failed'].includes(record.status))
        throw new AgentError('invalid_request', {
          message: 'This model connection handoff is no longer awaiting user action.'
        })
      const url = new URL(client.baseUrl)
      if (!client.configRoot || url.protocol !== 'http:' || url.hostname !== '127.0.0.1')
        throw new AgentError('browser_unavailable')
      url.searchParams.set('token', client.token)
      if (section === 'notebook') url.searchParams.set('settings', 'runtimes')
      if (section === 'model') url.searchParams.set('settings', 'model')
      if (!(await openBrowser(url.href))) throw new AgentError('browser_unavailable')
      if (record) await updateModelHandoff({ profile, record, status: 'user_action_required' })
      return {
        profile: client.configRoot,
        status: 'launch_requested',
        ...(record ? { handoffId: record.handoffId, handoffStatus: 'user_action_required' } : {})
      }
    }
  },
  ...existingMcpCapabilities,
  ...artifactCapabilities,
  ...sessionFilmCapabilities,
  ...getAgentPackageCapabilities(AgentError)
]
const capabilities = new Map(definitions.map((entry) => [entry.name, entry]))

export const invokeAgentCapability = async (
  name,
  input,
  {
    exposure,
    configRoot,
    signal,
    connect = connectToOpenScience,
    probe = connect,
    mcpGroup,
    registryRoot,
    mcpVersion,
    mcpCapabilityDigests,
    startService,
    stopService,
    restartService,
    onClient
  }
) => {
  const entry = getCapability(name, exposure, mcpGroup)
  const args = entry.inputSchema.safeParse(input)
  if (!args.success) {
    // Object refinements use messages authored by the capability, without echoing input values.
    const issue = args.error.issues.find(({ code, path }) => code === 'custom' && path.length === 0)
    const message =
      issue?.message ??
      (name === 'set_compute_host_password'
        ? computePasswordInputMessage(input, args.error.issues)
        : (providerDraftInputMessage(name, input) ??
          capabilityInputMessage(name, args.error.issues)))
    throw new AgentError('invalid_request', {
      ...requestReferences(undefined, input),
      ...(message ? { message } : {})
    })
  }

  let client
  const context = {
    exposure,
    configRoot,
    registryRoot,
    mcpVersion,
    mcpCapabilityDigests,
    signal,
    startService,
    stopService,
    restartService,
    hasCapability: (name) => isExposedHere(capabilities.get(name), exposure, mcpGroup),
    getClient: async (requestSignal = signal) => {
      requestSignal?.throwIfAborted()
      client ??= await (entry.probeOnly ? probe : connect)({ configRoot, signal: requestSignal })
      onClient?.(client)
      requestSignal?.throwIfAborted()
      return client
    },
    probeService: async (entries) => {
      const timeout = AbortSignal.timeout(5_000)
      const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        const service = await probe({ configRoot, signal: probeSignal })
        const health = await service.health({ signal: probeSignal })
        const markers = Array.isArray(health?.taskCapabilities)
          ? health.taskCapabilities
          : undefined
        const support = {}
        for (const entry of entries) {
          if (entry.serviceCapability && markers?.includes(entry.serviceCapability)) {
            support[entry.name] = 'supported'
          } else if (entry.checkSupport) {
            // Legacy services may implement a read endpoint without advertising its capability.
            try {
              if (await entry.checkSupport(service, probeSignal)) support[entry.name] = 'supported'
            } catch (error) {
              if (error?.status === 404) support[entry.name] = 'unsupported'
            }
          } else if (entry.serviceCapability && markers) {
            support[entry.name] = 'unsupported'
          }
        }
        return { status: 'reachable', support }
      } catch (error) {
        return {
          status: 'unavailable',
          error: agentErrorDetails(error, { configRoot, readOnly: true })
        }
      }
    }
  }
  try {
    return await entry.handler(args.data, context)
  } catch (error) {
    throw new AgentError(
      'request_failed',
      agentErrorDetails(error, {
        capability: name,
        configRoot,
        readOnly: entry.annotations?.readOnlyHint,
        connected: Boolean(client),
        args: args.data
      })
    )
  }
}
