# Open-Science security model

Open-Science is a local-first desktop application for AI-assisted research. Its security
model combines application controls with the operating system, selected service
providers, and the user's approval decisions. This document describes those boundaries;
the [security policy](../SECURITY.md) explains how to report a suspected vulnerability.

Start with [intended use and safe operation](usage-scope.md) for workflow precautions and the
[known limitations register](known-limitations.md) for versioned boundaries and verification gaps.
These documents describe capabilities and precautions without adding license conditions.

## Data flows, controls, and remaining risks

| Surface                          | Data or authority involved                                                                              | Implemented control                                                                                    | Remaining risk and user action                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Models and scenario models       | Prepared messages, history, attachments, or scenario inputs go to selected endpoints                    | Provider configuration, HTTPS for remote custom model endpoints, metadata-minimized vision derivatives | Recipients may differ by scenario. Review each endpoint/account policy; metadata removal does not anonymize visible content.                             |
| Connectors and MCP               | Tool arguments, queries, and selected credentials reach services or local server processes              | Scoped application tool permissions and credential handling                                            | Read-only calls still disclose arguments. Review server code, destinations, OAuth scopes, and least-privilege credentials.                               |
| Notebook and Shell               | Code acts on projected files and permitted network destinations                                         | Source-risk review plus platform-specific process controls                                             | Source inspection can miss side effects; approved writable data remains mutable. Windows standard mode and Agent-native tools have different boundaries. |
| SSH and Slurm                    | Scripts and selected inputs reach the configured remote account                                         | Permission admission and remote execution lifecycle tracking                                           | Remote account permissions and host controls determine isolation; confirm cancellation, cleanup, and resource use remotely.                              |
| Cloud compute                    | Commands and selected inputs reach a user-connected Kubernetes, Hugging Face Jobs, Modal, or Ray target | Per-job approval covers the target, command, resources, and outputs                                    | Jobs use the connected account’s permissions and may incur charges. Confirm termination and storage cleanup with the provider.                           |
| Previews and external media      | Rendered content may request remote resources                                                           | Constrained previews, media activation, and renderer controls                                          | Browser networking differs from Notebook policy; Mermaid HTML-label images have the documented coverage gap below.                                       |
| Remote Web UI                    | A trusted browser can operate the host workspace and upload files to it                                 | Opt-in route, pairing approval, trusted-browser sessions, and revocation                               | Browser-profile compromise can expose workspace authority. Review and revoke trust; disable remote access when unused.                                   |
| Local data and credentials       | Research records, settings, tokens, and logs reside on the host                                         | OS-backed storage for covered secrets; masked renderer projections                                     | Research files and some authentication files rely on OS access protection. Explicit file credential mode is not encryption.                              |
| Diagnostics and research exports | Selected logs, records, code, and files are shared with recipients                                      | Diagnostic report preview/consent and credential redaction mechanisms                                  | Embedded secrets and identifying content may remain. Review the actual payload or selected export before sharing.                                        |

Approval controls authority to act; it does not make the approved content safe. Untrusted documents,
tool responses, and extension instructions can attempt to redirect an Agent. Limit what its actual
processes and credentials can access even when prompts or source-risk checks report no concern.
Checksums, signatures, and provenance establish their respective integrity or origin properties,
not scientific correctness, regulatory approval, or absence of malicious behavior.

## Agent actions and permissions

Agent-driven side effects route through Open-Science's permission system. Grants can be
scoped to a session, project, or global setting, while safe defaults reduce prompts for
low-risk operations. Full access is an explicit choice that suppresses additional
approval prompts.

An approval grants authority to perform an action. Review generated commands, file
changes, external destinations, and downloaded content before approving work that handles
sensitive data.

An imported session package is research material rather than an instruction. Importing one
through the command line or MCP does not authorize installing software, signing in, running code,
exporting data, or reading credentials: the imported session is read-only, continuing the work
needs a fork you approve, and the import copies no provider, model, API key, or OAuth session into
the receiving profile. A password for an SSH compute host is entered at a hidden local prompt and
is never passed to the agent.

- A review run on OpenCode is confined to four audit tools — reading the turn, querying the
  execution log, reading an artifact, and submitting findings — and every other tool is denied. On
  OpenCode 2.x the tool list is filtered before it reaches the model, so the model does not see the
  rest of the catalog at all. The review session must confirm its mode and the selected model before
  the first prompt, so a review fails when the selected model is not available to the account. The
  reviewer reads the audited turn and its artifacts; it does not change them.

- While a conversation's permission profile is changing, the stricter of the current and requested
  profiles applies; a rejected change restores the committed profile, and delegated approvals are
  rechecked against the live parent. Compatible OpenCode main sessions can share one worker across
  different permission profiles. Managed OpenCode file reads are bound to the session, turn, and
  call ID and rechecked before an approval is released; the file open after that check is not
  atomic, and provider-internal tool calls outside the desktop bridge are not intercepted.
- Before sharing an OpenCode worker, launching a user-installed CodeBuddy CLI, or admitting a Codex
  delegation, Open-Science probes the actual executable with an isolated session against a synthetic
  local loopback model to verify its tool inventory and permission behavior; unknown tool shapes
  fail closed, and runtime file-identity checks reduce replacement races without making OS
  path-based execution atomic. Admitted managed OpenCode Skill package paths are readable through
  the desktop read gateway while unrelated protected paths remain blocked.

## Code and Notebook execution

Python, R, REPL, Notebook Bash, and package-management processes use the app-owned
Notebook execution path.

Shell executable lookup and directory searches use the same filesystem policy as other
commands. There is no separate search parser restricting them to the session directory;
expansions, pipelines, and working-directory changes are evaluated by the selected shell.
Code-risk approval still applies. On enforced platforms, managed-runtime write protection also
applies; removing the search preflight does not grant a directory or disable OS sandbox enforcement.

- On macOS, Seatbelt enforces declared filesystem and network rules.
- On Linux, bubblewrap enforces declared filesystem and network rules.
- On Windows, protected mode uses AppContainer and Windows Filtering Platform rules after
  administrator setup. Standard mode provides an authenticated proxy for compatible
  software and is a compatibility control rather than hard network isolation.

On macOS, Linux, and Windows protected mode, enforced policies protect declared user-data
roots while allowing system files required by tools. Approved destinations are allowed by policy.
In addition, the command gateway can admit HTTPS GET/HEAD requests to otherwise unknown
public DNS hosts on port 443, inspecting TLS through a per-command local CA. The request
target is limited to 8192 bytes, with no per-command request-count quota. Explicitly blocked
destinations do not use this path. The read channel is prepared by default when the local CA
is available, except on the separate WSL2 path; there is no user-facing switch. This is not
an allowlist-only network boundary. Paths and query parameters in a GET/HEAD request can still
disclose sensitive information; a request-size limit is not an aggregate exfiltration limit.
Windows standard mode inherits the host user's filesystem access and cannot guarantee
network enforcement. It does not OS-enforce declared read-only or denied filesystem roots,
including application configuration, input, helper, and managed-runtime directories. Source-risk
and language-level guards are defense in depth, not isolation of arbitrary native child processes.
Native Notebook, Shell, and package installation remain available without
protected-mode setup. Configured protection is checked before execution and never silently falls
back to standard mode when protection fails. A bypass of an enforced boundary is in scope under the
[security policy](../SECURITY.md#what-to-report).

Agent-native file tools such as Read/Write/Edit run in their selected Agent process, outside
the Notebook execution sandbox. Their restrictions depend on the framework and its own
sandbox/permission configuration; a framework-specific restriction is not a guarantee for all Agents.

Revoking a shared folder grant or switching it to read-only saves immediately and applies to new
kernels and commands, but does not interrupt running Notebooks: an already-running kernel keeps its
existing file access until restarted. On Windows protected mode, handles already open for writing
can remain writable until closed; in macOS and Linux restricted mode, running kernels retain prior
access until restarted. The Notebook toolbar warns about affected sessions and lets you restart an
idle Notebook to apply the updated grant.

Remote compute adopts the security boundary of the remote host: approved commands run as
the configured account. Use a dedicated least-privilege account and review the command,
working directory, resources, and destination before approval.

## Desktop, previews, and browser access

Electron renderers use context isolation, renderer sandboxing, a restricted preload
bridge, deny-by-default Chromium permissions, navigation guards, and Content Security
Policy. File and source previews add constrained frames and application protocols as
defense in depth.

The optional local Web UI binds to `127.0.0.1` by default. Remote browser access is
opt-in and uses an HTTPS Remote.It route, a six-digit pairing request, and approval from
an authorized client. Trusted browsers should be reviewed and revoked like account
sessions.

- The desktop preview grants a fullscreen request only to a frame the trusted workspace document
  owns, and the check is repeated on every request, so an embedded document cannot take over the
  screen.
- Source previews display committed main-frame documents even when the HTTP status is an error (for
  example, a publisher's human-verification page) and admit the built-in PDF viewer's document
  stream. Recovery surfaces still cover failed loads, certificate errors, blocked navigations, and
  renderer crashes.
- An external agent connected over MCP can request a built-in browser handoff for the home page, a
  Session, Model settings, or Notebook Runtimes. The Core adapter validates the target and issues a
  single-use link valid for 60 seconds on the loopback interface; redeeming it grants Web access
  scoped to the issuing service instance, separate from existing system-browser authorization.

## Models, Connectors, and external services

Model requests, Web search, Connector calls, OAuth flows, and remote jobs can send the
content needed for the request to the selected third party. The permission system
controls whether Open-Science initiates a call; the receiving service's terms and data
practices govern how it processes that content.

Treat project content, model output, downloaded files, Skills, Specialist packages,
custom Connectors, MCP servers, and remote compute hosts as untrusted until reviewed.

### Data recipients

Local storage and local processes do not imply offline operation. The selected provider endpoint
receives the message, relevant history, and attachments prepared for the task. Scenario models may
use another provider: a fixed title model receives the first message text; a vision model receives
an image and returns evidence that can then be sent to the main model. Review both the provider name
and endpoint in Settings when choosing these models.

- The authorized folders and the session working directory are delivered to the agent as part of the
  session context, so their paths are included in what the selected provider receives. A folder
  granted in one project stays visible in the other projects of the same app, and the paths are
  re-sent when either the grant or the working directory changes.

Read-only Connectors still send query terms, identifiers, filters, or other tool arguments to their
sources. Literature lookup may query several services with DOI/PMID identifiers; a metadata lookup
is not an automatic upload of the local PDF. A PubMed search sends the search terms to PubMed, and
the metadata of each selected result is retrieved from the same service. Remote jobs transfer the
scripts and selected inputs needed for the job. In the Web UI, uploaded files first go to the machine
running Open-Science, which can be different from the machine running the browser.

Built-in web search sends the search query and its filters to Exa, a third-party search service,
without an account. Reading a public page contacts that page's host, which receives the requested
URL. With a Team account, Team model requests go to the Team server the user signs in to, and
sharing a team case uploads the selected session package to that server. Browsing and
installing team skills contacts the same server: installing downloads the published skill package
from that server's storage, and sharing a local skill uploads the packaged skill to your team.
Models served by a Team server report each call and turn to that server, which records the points
they used.

- Sharing a reference to the desktop team literature library uploads its bibliographic metadata,
  sanitized source links, original PDF and supplemental attachments unchanged (including any
  annotations embedded inside a PDF file), and optionally a shared AI overview. Personal reading
  status, ratings, private notes, and Open-Science PDF annotations stay local. Team journal datasets
  and CSL citation styles are downloaded from the team server when synced and uploaded when a team
  administrator publishes or replaces them.
- The message center's **Team** tab syncs announcements and resource events from the configured
  Team server (using conditional polling and a server-sent event stream) and checks installed Team
  Skill receipts against the server. Announcement bodies render with raw HTML disabled; external
  images load only over HTTPS without a referrer, and links open with `noopener noreferrer`.
  Notification state is held in memory for the active Team session.

Adding Kilo Gateway without an API key sends an anonymous catalog refresh to Kilo so the eligible
free models can be listed; no account identity is included. Image and model requests made through a
Kilo connection afterwards go to Kilo like any other provider connection. Checking an official
image service's model catalog (OpenAI, MiniMax, Bailian, or Volcengine Ark) sends that connection's
credentials to the provider to list its image models; run it only for connections you configured.

Choosing an external agent framework downloads its runtime from an npm registry — the default
registry, with a documented mirror fallback — through the app's managed installer, which verifies
the download before use. The managed Claude and OpenCode installers resolve the runtime's latest
published version, while the managed Codex and CodeBuddy installers use pinned versions and the Pi
installer installs its checked-in lockfile dependencies; pinned and lockfile-managed runtimes
update only with an app release. The built-in Agent performs no such download.

- A CodeBuddy subscription sign-in installs the managed CodeBuddy runtime the same way and then
  hands the authorization to the CodeBuddy command line on your machine; the account is not
  authorized through a page in the app. The sign-in applies to the selected site — CodeBuddy (China)
  or CodeBuddy (International) — and only the CodeBuddy agent can use that subscription. The two
  sites are stored as separate subscription entries.

- The desktop skill marketplace contacts the official catalog to browse and install skills, and
  installing downloads the selected skill package from that catalog's storage. When you add another
  marketplace source in Settings, browsing contacts that source's server for its catalog snapshot,
  installing downloads the source's published package with bounded extraction, and the installed
  skill keeps the source's provenance. Source access tokens are stored encrypted like other
  credentials, and source discovery follows the desktop HTTP policy.

- Two conversations in the same project can share one agent process when their project, permissions,
  memory, literature context, provider and model all match. Every desktop tool call from a shared
  process passes a local admission check on the loopback interface: it needs a single-use ticket and
  has to match the arguments it was sent with, and a ticket cannot be replayed. Credentials stay in
  the desktop app and are re-selected for each turn, so one conversation does not receive another
  conversation's credentials.

Generating a research film from the local web app downloads a headless browser component on first
use and caches it on the machine, in the same way a managed framework runtime is fetched; that
download carries no session content. When an external Audio Speech-compatible service is selected
for research-film narration, that service receives the narration text — or a sample text for a
voice preview — over HTTPS (HTTP is permitted only on loopback), and redirects are rejected so text
and credentials are not forwarded to another host. With the **MiniMax** presets, narration goes to
the selected **China** or **Global** endpoint; requests are never retried against the other region,
and switching regions clears region-specific credentials and private voice IDs. The **Bailian**
presets (Qwen Audio 3.1 TTS) send narration to the selected workspace endpoint for **China
(Beijing)**, **Singapore**, or **Germany (Frankfurt)**, and **Volcengine** (Seed TTS 3.0) sends it
to the Beijing **Doubao Speech** endpoint; voice lists are region- or endpoint-specific, a private
voice ID applies only where it was created, and each provider's charges may apply. The same
services receive the answer text when you play a completed AI answer aloud; synthesized answer
audio is cached only in the desktop's memory for a few minutes and is never written to disk. The finished film is
rendered on the machine, and a paired
browser receives it through a bridge that transfers the film into a sandboxed document with its own
opaque origin. That document runs the film's scripts, but it has no network connections, cannot
submit forms, and cannot open windows or navigate the application. The viewer's own page comes from
the application and admits only local nested documents, such as the scene frames a 3D film player
uses.

- Image generation and editing with **Hy-Image-3.5** through Tencent TokenHub send the prompt and
  source images to the selected **China** or **International** endpoint; signed HTTP image download
  links returned by the service are upgraded to HTTPS before download.

Dictation downloads a speech engine and its language model on demand, and both are checked against
the same size and digest. The engine comes from the project CDN; the language model comes from the
project CDN first and falls back to its upstream source. Those downloads carry no session content,
and the recording is transcribed on the machine rather than sent to a service. The downloaded
files stay in the app's own storage. Dictation is available on macOS and Windows; the Linux
desktop build has no speech engine, so the microphone control is not shown there. In the local
browser interface the page captures the recording and sends it to the local service on the
loopback interface for on-device transcription; that request is refused unless it comes from the
loopback interface with the authenticated local session, so no audio leaves the machine and a page
on another machine cannot use it. The browser does not start the download itself and directs you
to Settings instead.

An exported session, and a session uploaded as a team case, can include the web research it
collected — the searches it ran, the sources it linked, the excerpts its providers returned, and
the text it fetched. That material leaves the machine with the package. Credentials, runtime
cursors, and presentation handles stay excluded.

A research package can also carry supplemental attachments: the files chosen at export, each with a
category, a folder to draw them from, and a Markdown description. Those files travel with the
package through an import, a re-export, and a fork, so they leave the machine with the package and
reach whoever receives it. A pasted `.science` package is imported rather than attached, and a
clipboard file that has no filesystem path is staged through the managed upload boundary before the
import reads it.

- A package can also carry a resource folder — a Skill, a Connector or a Specialist — and an
  attached resource can be installed straight from its preview. Importing a Connector installs a
  server definition, so the import asks for an explicit trust gesture before it writes anything.
  Literal credential values in an exported Connector are replaced with placeholders and have to be
  re-entered after the import.

Enabling Agent tracing for a project exports trace spans for the built-in Agent's turns, model
requests, and tool executions to an OTLP/HTTP receiver configured in the app's launch settings or
environment file — the app provides no receiver of its own. Generic collectors and Langfuse
authentication are supported. The receiver sees whatever the enabled capture switches include, up to
full request bodies and tool previews, so point tracing only at a receiver you control and review
the switches before enabling it on shared machines.

Custom remote model endpoints require HTTPS. HTTP is supported for `localhost`, IPv4 loopback, and
IPv6 loopback; private-network addresses alone do not establish an encrypted connection. Existing
remote HTTP configurations remain editable but cannot supply a running model until corrected.

Messages and Markdown previews defer external media until the user activates it. The control shows
the destination hosts and exposes the full URLs on hover. This permission is local to the displayed
media and its URL set, not a permanent domain grant. After activation, media uses the browser's
network stack and normal redirect behavior; it is not routed through the Notebook domain policy.
Mermaid shape-image nodes are blocked before diagram rendering. At the `v1.2.0` baseline, HTML-label
images are not covered by that detector and can load without media activation; do not interpret
the Markdown activation control as complete protection for Mermaid content. Ordinary diagrams remain available. Managed artifact previews retain their existing
authorization. Import previews that disable media continue to suppress it entirely.

Opening a source-link hover card can cause the backend to fetch the linked HTTPS page and its
preview image before the user opens the link. The destination receives the requested path and
query string. In version 1.2.0, the backend checks each page, image, and redirect destination
against the configured Notebook network domains. On the development branch, source-link previews
use a separate HTTPS fetch path without that domain check.

Image understanding uses metadata-minimized derivatives. Original attachments remain intact for
scientific provenance and explicit file/metadata analysis. Small still images are losslessly encoded
from their decoded, oriented pixels when they fit the payload budget; larger derivatives retain the
existing resizing/compression limits. Removing metadata does not remove identifying information
visible in the picture or prevent an explicitly authorized file tool from reading the original.

### Cancellation, deletion, and retention

Stopping a request can stop subsequent work or stop waiting for a response. It cannot retract bytes
already received by a service. Pausing a batch may wait for the current item to settle. Deleting a
local session, attachment, temporary profile, or vision cache removes that local resource; it does
not instruct the model provider to erase its copies. Remote job file cleanup and provider-side
deletion are separate operations and must be confirmed by the owning service.

Retention, training use, and deletion guarantees depend on the selected service and account policy.
Open-Science does not infer a zero-retention guarantee from HTTPS, local models, or cancellation.

### Runtime network verification

The app proxy settings configure the Node backend network adapter and the environment of
subsequently started processes. They do not configure Electron renderer sessions. They do not change the OS proxy, reconfigure already running agent processes, or control
a remote browser's network stack. Third-party runtime telemetry cannot be established from this
repository's environment flags alone.

Before making a runtime-specific privacy claim, test the exact runtime version in an isolated
profile with synthetic data: startup, login, idle, send, cancel, exit, and proxy changes with both
existing and newly started processes. Record destination origins, request categories, which process
initiated them, and whether synthetic content was transmitted. Repeat for desktop and remote Web.
This is an acceptance checklist, not a claim that those third-party traffic measurements have been
completed or that all runtimes are offline.

## Local data and credentials

Open-Science keeps configuration and research data in local storage by default:

- `~/.open-science` contains settings, the application database, session state,
  permissions, provider profiles, and Skills; and
- `~/Open-Science` contains artifacts, uploads, Notebook and workspace data, managed
  runtimes, and related large files. The data root can be relocated in Settings.

Development builds use `~/.open-science-project` and `~/Open-Science-DEV` unless an
explicit development override is supplied. Desktop logs use Electron's
operating-system-specific logs directory. Backend diagnostics use `logs/` under the
configuration root; desktop-spawned backend output uses `logs/desktop-backend-<pid>-<timestamp>.log`.
The CLI daemon captures output in `cli-daemon-<uuid>.log` under the configuration root.

Project, session, Notebook, artifact, and log content remain user-readable local files
and rely on operating-system account isolation and filesystem protection. Use full-disk
encryption when the device or research data requires protection at rest.

By default, Open-Science protects API keys, Connector secrets and OAuth state, GitHub
tokens, and skill marketplace source tokens with the Node credential-identity implementation and
native OS helpers, using Electron-compatible ciphertext backed by the operating system's secure
storage. Compute
passwords use a separate credential vault. OS mode rejects new secret writes when a secure backend is
unavailable, including Linux's unprotected `basic_text` backend.

The Linux headless backend also accepts an explicit `--credential-store=file` option.
For settings credentials, this stores reversible `file:v1:` base64 values in private
files; base64 is not encryption. This mode relies on operating-system account and
filesystem protection and is never selected automatically because a vault is unavailable.
Compute passwords still require their separate secure vault and do not use this fallback.
The renderer receives masked or non-secret projections in either mode.

Existing `enc:` values still require the OS vault. `file:v1:` values are readable only
in explicit file mode. Legacy `plain:` values remain readable when file mode is selected
or a secure OS vault is available; new writes never create legacy references. Selecting
a mode does not migrate or re-encrypt existing credentials.

Codex subscription authentication uses an app-owned `codex-subscription/auth.json` file
under the configuration root and relies on operating-system account and filesystem
protection. The Codex backend and the built-in Open-Science Agent can use the same imported or
app-managed ChatGPT sign-in. For the built-in Agent, the main process sends the account credential
to the Codex subscription endpoint or the loopback route accepted during import. The Agent process
receives only a revocable local connection token. Codex handles credential refresh in the app-owned
profile.

Shared Claude mode uses the default `~/.claude` profile. Isolated Claude mode
stores its OAuth token as a OS-encrypted provider key and uses an app-owned
`CLAUDE_CONFIG_DIR` under the Open-Science configuration root, separate from `~/.claude`.

## Diagnostics

Codex startup failure diagnostics record proxy presence, loopback-bypass flags, authenticated
initialize outcomes, and bounded network codes; raw transport messages, URLs, headers, and
request content are never logged.

In-app report dialogs show the exact payload and require review and consent before it is
shared. Treat every diagnostic payload as potentially sensitive and manually remove
credentials, cookies, private keys, patient identifiers, unpublished data, and other
sensitive content. Do not attach storage roots, provider profiles (including `~/.claude`),
credential files, shell environments, or unreviewed log bundles to public issues or pull
requests.

## Distribution and hardening

Stable releases publish SHA-256 checksums and signed SLSA provenance for installers. See
[Verifying your download](../SECURITY.md#verifying-your-download) for the supported
verification workflow.

Known security-hardening work is tracked in the
[Roadmap capability map](ROADMAP.md#capability-map). A documented boundary can still
contain a vulnerability when an implemented control is bypassed or the resulting impact
exceeds the authority the user granted.

### Notebook folder restrictions

Settings → Permissions includes a folder restriction preference for local Notebook and Shell
execution. It defaults to enabled, including when an older settings document has no value.
Workspace and explicitly approved folders remain accessible, along with system and runtime files
needed by tools. `cd` and shell syntax are evaluated normally; actual file access is governed by
the operating-system sandbox.

Disabling the preference broadens host-folder access on macOS, Linux, and WSL2. On those paths,
network isolation, explicit forbidden paths, and managed-runtime protection remain enforced. Isolated runtime/control
mounts may still hide host paths. Windows native runtimes retain folder restrictions in protected
mode. Standard mode runs with the host user's folder permissions and does not enforce this
preference; the preference affects only WSL2 Shell on Windows. Protected mode is optional.

Changing the preference stops live Notebook and Shell processes, clearing their in-memory
variables. The new value is committed only after successful process cleanup, while new execution
admission remains closed. Existing persisted Notebook history is retained. This preference does
not control Agent-native tools or remote compute.

Changing an individual shared folder from read-write to read-only saves the grant immediately
and lets existing calculations continue. With folder restrictions enabled, new Notebooks receive
read-only access through this grant. On macOS and Linux, existing Notebooks may still create,
modify or delete files until they exit, even after closing and reopening a file. The folder menu
lists affected conversations. Once idle, each affected Notebook can be restarted individually
to apply current grants. Restarting clears its variables and preserves saved results.

On Windows in protected mode, a verified runtime downgrade blocks new writes through this grant.
Handles already open for writing may still allow writes until closed. The UI warns about any
unverified instances. Access through the workspace or other writable grants remains independent.

On Linux, masking a protected path that does not exist can create an empty directory at the
host mount point. The masking filesystem is temporary and read-only; it does not persist
sandbox writes or change the settings schema.
