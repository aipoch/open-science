# Known limitations and risk notices

This register summarizes publicly documented boundaries and verification gaps. Read it with the
[security model](security.md) and [intended-use guide](usage-scope.md). A listed limitation does not
exclude a vulnerability report when an implemented control is bypassed or an action exceeds the
user's authorization. Use the [private reporting process](../SECURITY.md#reporting-a-vulnerability)
for suspected vulnerabilities; do not add undisclosed exploit details here.

## Review baseline

The register below was reviewed against source and documentation at [`v1.4.7`](https://github.com/aipoch/open-science/tree/v1.4.7)
(commit `e7efccfbd`, application version **1.4.7**) on **2026-12-28**. Each entry's scope applies to that
baseline unless it records its own; historical affected ranges and later fixes must be established
separately. Independent packages retain their own versions. This review does not constitute new
runtime testing, a security certification, or a claim that every release/platform combination has
been exercised.

All entries share that review date unless an entry records its own. An entry that has not been
re-reviewed since then keeps its earlier release and earlier date, which states its own scope; an
entry that covers a feature added after that baseline names the release it was reviewed against and
links that release's notes. **Documented boundary** means the limitation remains relevant at this
baseline, not that a fix is scheduled. **Verification gap** means the stated assurance has not been
established by this review. Release-specific changes belong in the
[release notes](../release-notes/1.4.8/en.md).

## Source risk detection is bounded

- **Scope / status:** Notebook code review and `@aipoch/notebook-code-risk`; documented boundary.
- **Trigger and impact:** Executing code with no reported findings can still have harmful effects.
  Libraries, native extensions, and dynamic behavior can hide effects from source inspection;
  findings are neither an execution permission nor a reusable safety certificate.
- **Precautions:** Review unfamiliar code, retain backups, and enforce runtime filesystem/network
  restrictions. Grant access only to the required data; writable data can still be modified.
- **Details:** [Code-risk module](../packages/notebook-code-risk/README.md#safety-and-integration).

## Isolation depends on platform and execution path

- **Scope / status:** Local Notebook processes, Agent-native tools, remote compute, and paired
  Remote Web browsers; documented boundary.
- **Trigger and impact:** Windows standard mode inherits host-user filesystem access and provides a
  proxy only for compatible software. Agent-native file tools execute outside the Notebook sandbox;
  remote commands execute with the configured remote account's authority, and a paired browser can
  operate the host workspace with that same authority.
- **Precautions:** Enable Windows protected mode when relying on its enforced boundary, check the
  selected framework's restrictions, and use dedicated remote accounts. Do not treat approval prompts
  or Notebook protection as a universal sandbox.
- **Details:** [Execution security model](security.md#code-and-notebook-execution) and
  [remote control](remote-control.md#security-notes).

## Public HTTPS reads are not an allowlist-only boundary

- **Scope / status:** The Notebook gateway's public read channel, excluding the separate WSL2 path;
  documented boundary.
- **Trigger and impact:** In the default Relaxed mode, when its local CA is available, the gateway can
  admit restricted GET/HEAD requests to otherwise unknown public DNS hosts on port 443. URL paths and
  query parameters can carry sensitive data even without a request body. The 8192-byte target limit is
  not an aggregate
  data limit; there is no per-command request-count quota. In Strict mode, unmatched requests are
  blocked without an authorization offer, so this channel admits only whitelisted destinations; the
  whitelist is managed manually and its built-in destinations are seeded once.
- **Precautions:** Do not assume an unlisted public host cannot receive data. Use explicit deny rules
  for known destinations and an externally enforced restricted environment when the task requires
  strict egress control, or switch Notebook networking to Strict mode and review its seeded whitelist
  rules. Review the TLS inspection behavior before using this channel.
- **Details:** [Gateway policy](../packages/notebook-network-sandbox/README.md#scope) and
  [execution security model](security.md#code-and-notebook-execution).

## Local-first storage does not prevent external disclosure

- **Scope / status:** Model/scenario requests, image generation and editing, built-in web search and page fetch,
  Connectors, MCP servers, source-link previews, remote jobs, research-film narration resources,
  team case sharing, and exports;
  documented boundary.
- **Trigger and impact:** Requests disclose the content prepared for their recipients. Read-only
  calls still disclose arguments. Cancelling a request or deleting local content cannot retract
  received bytes or establish provider-side deletion, retention, or training restrictions.
- **Precautions:** Review recipients, endpoint/account policies, and selected inputs before sending.
  Minimize sensitive content and arrange any required deletion with the receiving service or person.
- **Details:** [Data recipients](security.md#data-recipients) and
  [retention boundaries](security.md#cancellation-deletion-and-retention).

## Runtime-wide traffic assurances need separate measurements

- **Scope / status:** Third-party Agent runtimes and desktop/remote Web traffic; verification gap.
- **Trigger and impact:** Backend proxy settings do not configure every browser session or already
  running process. Environment flags alone do not establish absence of third-party telemetry.
- **Precautions:** Measure the exact runtime/version and process lifecycle with synthetic inputs
  before making offline or no-telemetry claims. Apply network controls outside the app if required.
- **Details:** [Runtime network verification checklist](security.md#runtime-network-verification).

## External-media protection has rendering-specific coverage

- **Scope / status:** Message and Markdown external media, including Mermaid content; documented boundary.
- **Trigger and impact:** Activated media uses browser networking outside Notebook domain policy.
  Mermaid HTML-label images are not covered by the shape-image detector and can load without media
  activation. Loading remote media can disclose the request and browser network metadata.
- **Precautions:** Review untrusted content in an externally network-restricted environment when
  automatic outbound requests are unacceptable. Do not infer complete media blocking from the
  Markdown activation control.
- **Details:** [Media behavior](security.md#data-recipients).

## Local storage and exports require content-level review

- **Scope / status:** Research files, credentials, resource-recording diagnostics, research films,
  and exported research records;
  documented boundary.
- **Trigger and impact:** Research content remains user-readable local files. Explicit Linux
  headless file credential mode stores reversible base64. OS-vault protection for some credentials
  does not encrypt all records. Secrets and identifying information embedded in code, logs, images,
  paths, or exported content may survive generic redaction.
- **Precautions:** Protect accounts and disks, use the secure credential backend when available,
  and review the exact material before sharing. Do not upload complete configuration roots or
  unreviewed diagnostic bundles.
- **Details:** [Local storage](security.md#local-data-and-credentials), [diagnostics](security.md#diagnostics),
  and [sharing precautions](usage-scope.md#sharing-and-reporting).

## Research assistance and replay do not validate conclusions

- **Scope / status:** Literature screening, resumable batch overviews, PDF extraction/translation,
  research-film narration, model/reviewer outputs, provenance, and artifact reproduction; documented boundary.
- **Trigger and impact:** Extraction, translation, or classification can omit or distort evidence.
  Matching replay outputs does not establish sound methods or scientific validity. Missing inputs,
  runtime differences, and nondeterminism can limit or prevent reproduction.
- **Precautions:** Compare results with original sources and review analysis methods independently.
  Retain original inputs and report the exact evidence and comparison performed.
- **Details:** [Research use](usage-scope.md#research-judgment-and-high-consequence-uses) and
  [traceability and replay](ROADMAP.md#traceability-replay-and-scientific-validity).

## Research films present a recorded session

- **Scope / status:** Research film generation, 3D scene videos, local and external speech services,
  web export, paired-browser playback, and film generation started by a script or an external agent,
  reviewed against the **v1.4.8** sources on **2026-12-28**; documented boundary.
- **Trigger and impact:** A film is prepared from a recorded conversation branch; it does not
  re-execute the work and it adds no new evidence. The scene is taken from the conversation that is
  visible at that moment, so the branch that ends up in the film is the one you were looking at
  rather than one you picked earlier. Producing one needs a scene that is ready to render, a
  rendering component that the browser build downloads on first use, and a configured narration
  voice. The default voice (**Local Kokoro · English**) synthesizes on the machine after a one-time
  model download. An external Audio Speech-compatible service receives the narration text over
  HTTPS — or HTTP on the local machine — and rejects redirects; previews send a sample text, and
  the service may charge. With the **MiniMax** presets (**China** or **Global**), narration text
  goes to the selected region's endpoint; switching regions preserves compatible voices, clears
  region-specific credentials and private voice IDs, and never retries a request against the other
  region automatically. The **Bailian** presets (Qwen Audio 3.1 TTS) send narration to the selected
  China (Beijing), Singapore, or Germany (Frankfurt) workspace endpoint, and **Volcengine** (Seed
  TTS 3.0) sends it to the Beijing Doubao Speech endpoint; each provider's voice list is region- or
  endpoint-specific, and a private voice ID applies only where it was created. The same external services receive the answer text when you play a completed AI answer aloud; synthesized answer audio is cached only in the desktop's memory for a few minutes and is never written to disk. Language detection and bilingual subtitles depend on the writing model.
  Changing the voice later does not re-narrate existing films. A script or an external agent can
  start a film for a branch and export the finished player or video, so the branch it names and the
  export it writes matter as much as they do in the desktop app. Playback in a paired browser runs
  in a sandboxed document, so the film cannot reach the network or navigate to another page, and
  cannot be enriched while it plays. The desktop preview grants a fullscreen request only to a frame
  the trusted workspace document owns, and the check is repeated on every request, so an embedded
  document cannot take over the screen.
- **Precautions:** Present a film as a summary of the record and keep the session and its
  verification records with it. Name the branch explicitly when a script or an agent starts a film,
  and check the exported file before sharing it. Prepare the first export on a connected machine, and
  review the exported player before sharing it. Before selecting an external speech service, review
  its endpoint, region, account policy, and pricing.
- **Details:** [Research use](usage-scope.md#research-judgment-and-high-consequence-uses),
  [data recipients](security.md#data-recipients), and the
  [v1.4.8 release notes](../release-notes/1.4.8/en.md).

## An imported session package is material, not authority

- **Scope / status:** Agent-driven `.science` package import, fork and export through the command
  line and MCP, the supplemental attachments a package can carry, the resource folders a package can
  carry, Markdown or sandboxed HTML introductions — including the export editor's local link
  checker — and a package pasted from the clipboard, reviewed
  against the **v1.4.8** sources on **2026-12-28**; documented boundary.
- **Trigger and impact:** An agent can now import a package into a profile on your request. The
  package text is research material: receiving it does not authorize installing software, signing
  in, forking, running code, exporting data, or uploading files. The imported session is read-only,
  and continuing the work needs a fork you approve. An import without a preset project now asks for
  a destination project first, so the place a package lands is chosen before anything is written.
  Treat supplemental files and the Markdown or HTML introduction as research material too. An HTML
  introduction is capped at 8 MiB and runs in an isolated preview; a package that selects an HTML
  introduction requires a reader that supports it, and older clients prompt for an update.
  Anyone who receives a re-export or fork also receives these files. The export draft previews saved and newly uploaded attachments — including nested folders and ZIP members — in a read-only dialog before export, and an exported introduction can carry its own asset folder whose images load on demand.
  A package can also carry a resource folder — a Skill, a Connector or a Specialist —
  and an attached resource can be installed straight from its preview. Installing a Connector
  installs a server definition, so the import asks for an explicit trust gesture before it writes
  anything; a resource that already exists on the machine is reported with its version before the
  import overwrites it, and a local edit that the import would replace is refused. Literal
  credential values in an exported Connector are replaced with placeholders and have to be
  re-entered after the import. A package pasted from the clipboard or dropped onto a workspace pane
  is imported rather than attached, so it arrives the same way a dropped package does. The import
  copies no provider, model, API key, or OAuth session into the receiving profile, and an
  installation that predates a package feature may not read it. The export introduction editor flags
  static local links whose file is missing from the current attachment draft; the warnings are
  advisory, no referenced file or URL is opened, and export stays available.
- **Precautions:** Check a package's origin before handing it to an agent, keep the sending
  installation's provider and credentials out of the receiving profile, approve a fork before the
  agent continues the work, check the destination project the import asks for, review the
  attachments a package carries before passing it on, review a resource folder the way you review
  any other extension you install, and check the compatibility policy when a package is meant for an
  older installation.
- **Details:** [Public interfaces](compatibility.md#public-interfaces) and the
  [v1.4.8 release notes](../release-notes/1.4.8/en.md).

## Extensions and remote work retain their granted authority

- **Scope / status:** Skills (including the built-in 3D Assets skill and its standalone offline HTML
  scenes), the skills offered by the official marketplace and any additional marketplace sources you
  subscribe to, Specialist packages, MCP servers, environment installers, SSH/Slurm jobs, and jobs on
  user-connected Kubernetes, Hugging Face Jobs, Modal, and Ray targets, reviewed against the
  **v1.4.7** sources on **2026-12-22**; documented boundary.
- **Trigger and impact:** Imported instructions can influence tool use; executable components and
  remote scripts can modify data or consume resources within their process/account permissions.
  Source integrity or schema validation does not establish harmless behavior. A marketplace source
  you add in Settings is another publisher: browsing it downloads that server's catalog snapshot,
  and installing one of its skills runs the published package with the same authority as any other
  skill, under the same per-skill permission rules. A standalone 3D scene
  exported by the 3D Assets skill is an HTML document that runs inline JavaScript and renders only
  the evidence bundled into it; CSV inputs are capped at 8 MiB (32 MiB expanded for XLSX), and the
  offline policy is enforced on both preview and delivered HTML, but opening an untrusted scene still
  executes its scripts in your browser. Disconnecting a client or stopping observation does not
  establish that a remote job has stopped.
- **Precautions:** Review sources and updates, limit credentials and writable data, set resource
  budgets, and confirm remote termination and cleanup separately. Review an added marketplace source
  and its packages the way you review any other downloaded extension, and remove sources you no
  longer trust. Open a standalone 3D scene only
  when you trust its author, and review its published exhibits before sharing. For cloud jobs, check
  the target, command, resources, and outputs in the per-job approval.
- **Details:** [Extension and automation precautions](usage-scope.md#extensions-remote-access-and-automation)
  and [Compute safety](../packages/compute/README.md#safety-and-integration). Skills published by
  your team are covered in
  [Team skills are extensions from your team](#team-skills-are-extensions-from-your-team), and the
  [v1.4.7 release notes](../release-notes/1.4.7/en.md).

## Scheduled tasks run unattended with project-granted authority

- **Scope / status:** Scheduled session and Notebook tasks (v1.3.0); documented boundary.
- **Trigger and impact:** While the app is running, a schedule launches its session or Notebook
  run without a further confirmation. The run acts with the project's identity and the folders,
  credentials, and network access already granted to that project, and it consumes the configured
  provider quota.
- **Precautions:** Review each schedule's target and cadence, and keep the owning project's grants
  scoped to what the recurring run needs. Pause or delete schedules that are no longer wanted
  instead of relying on grants to expire.
- **Details:** [Agent actions and permissions](security.md#agent-actions-and-permissions) and
  [automation](usage-scope.md#extensions-remote-access-and-automation). The permission a newly
  created task starts with is covered in
  [A new independent scheduled task starts with full access](#a-new-independent-scheduled-task-starts-with-full-access).

## Team skills are extensions from your team

- **Scope / status:** The team skill marketplace, installing and updating team skills, and sharing a
  local skill with the team, reviewed against the **v1.4.2** sources on **2026-12-09**; documented
  boundary.
- **Trigger and impact:** A team skill is a package your team published, and it is downloaded from
  that team's storage when you install it. Installing it places the files the publisher packaged
  under the local skill catalog, and a skill that contains scripts is installed without running
  them. The publisher is your own team, but the package still arrives over the network and is
  still an extension; sharing a local skill uploads it, and every member of the team can then
  install it.
- **Precautions:** Preview a team skill before installing it, review it under the same rules as any
  other downloaded extension, and check what a shared skill contains before you upload it.
- **Details:** [Extension and automation precautions](usage-scope.md#extensions-remote-access-and-automation),
  [data recipients](security.md#data-recipients), and the
  [v1.4.2 release notes](../release-notes/1.4.2/en.md).

## A new independent scheduled task starts with full access

- **Scope / status:** The permission default for newly created independent scheduled tasks,
  reviewed against the **v1.4.2** sources on **2026-12-09**; documented boundary.
- **Trigger and impact:** An independent scheduled task runs without an interactive approval prompt,
  so a task created now starts with **Full access** instead of **Existing permissions only** and can
  complete an operation that would otherwise be declined. The run acts with the project's identity
  and the folders, credentials, and network access already granted to that project. A saved
  permission profile, and a task bound to a conversation, keep the permissions they were given.
  Creating a task from one of the built-in templates applies the same default to the task it fills
  in.
- **Precautions:** Create a new scheduled task with the narrowest permission profile that lets it
  finish, and give the owning project only the grants that the recurring run needs. Check the
  permission a task carries after it is created, and narrow it if the default is broader than the
  task requires.
- **Details:** [Agent actions and permissions](security.md#agent-actions-and-permissions),
  [automation](usage-scope.md#extensions-remote-access-and-automation), and the
  [v1.4.2 release notes](../release-notes/1.4.2/en.md).

## A shared session can carry your web research

- **Scope / status:** Local session exports, team case uploads, and the web research a session
  collected, reviewed against the **v1.4.3** sources on **2026-12-09**; documented boundary.
- **Trigger and impact:** An exported or uploaded session can now include the searches it ran, the
  sources it linked, the excerpts its providers returned, and the text it fetched. That material
  leaves your machine with the package, and the recipient can read it. A session without web
  research gains nothing, and the export still excludes credentials, runtime cursors, and
  presentation handles.
- **Precautions:** Review what a shared session collected before you share it, and treat the fetched
  text as material you are redistributing rather than as a citation.
- **Details:** [Data recipients](security.md#data-recipients),
  [sharing precautions](usage-scope.md#sharing-and-reporting), and the
  [v1.4.3 release notes](../release-notes/1.4.3/en.md).

## The local browser interface reaches local-only workflows

- **Scope / status:** The localhost web interface, paired browsers, built-in browser handoff from an
  external agent, and the local-only research, skill, connector, specialist, Team and dictation
  workflows it offers, reviewed against the **v1.4.5** sources on **2026-12-17**; documented boundary.
- **Trigger and impact:** Starting Open-Science in a browser on the same machine exposes workflows
  that previously required the desktop app, including skill and specialist packages, connector
  credentials, Team sign-in, and offline dictation. Anything that can reach that local service can
  attempt them, and a sign-in stays bound to the page that started it. The dictation request is
  refused unless it arrives from the loopback interface with the authenticated local session, so the
  recorded audio never reaches another machine. An external agent connected over MCP can ask to open
  the home page, a Session, or model and Notebook settings in a host's built-in browser: the Core
  adapter issues a single-use link valid for 60 seconds on the loopback interface, and redeeming it
  grants Web access scoped to the issuing service instance. The existing authorization is unchanged:
  a remote browser still cannot reach local-only workflows.
- **Precautions:** Keep the local service on the loopback interface, and do not expose it to a
  shared network. Review a page that asks for a connector credential or a Team sign-in before you
  enter one, and sign out of Team when the machine is shared.
- **Details:** [Desktop, previews, and browser access](security.md#desktop-previews-and-browser-access),
  [data recipients](security.md#data-recipients), and the
  [v1.4.5 release notes](../release-notes/1.4.5/en.md).

## Dictation downloads a speech engine and a model

- **Scope / status:** Offline dictation in the composer on macOS and Windows and in the local web
  chat, the speech engine and language model it downloads on demand, and the recorded audio,
  reviewed against the **v1.4.4** sources on **2026-12-14**; documented boundary.
- **Trigger and impact:** The first dictation downloads a speech engine and a language model, and
  both are checked against the same size and digest. The engine is downloaded from the project CDN;
  the language model comes from the project CDN first and falls back to its upstream source. The
  download carries no session content, and the recording is transcribed on the machine rather than
  sent to a service. The downloaded engine and model are local files under the app's own storage, so
  they remain after dictation has been used. A denied microphone or a disconnected device stops the
  recording, and granting access afterwards does not resume it. A speech engine is published for
  macOS and Windows only, so the Linux desktop build shows no microphone control. In the browser the
  page captures the recording and sends it to the local service on the loopback interface for
  on-device transcription; that request is refused unless it comes from the loopback interface with
  the authenticated local session, and no audio leaves the machine. The browser cannot start the
  download itself and offers **Open Settings** instead.
- **Precautions:** Review the download sources before the first use, keep the microphone permission
  for the app and for the browser page under your own control, and check that a dictation stays on
  the machine before recording anything sensitive.
- **Details:** [Local data and credentials](security.md#local-data-and-credentials),
  [data recipients](security.md#data-recipients), and the
  [v1.4.4 release notes](../release-notes/1.4.4/en.md).

## A shared agent process serves one project

- **Scope / status:** The agent process shared between conversations of one project, the OpenCode
  workers shared across permission profiles, the reviewer workers that are shared, runtime capability
  probes for OpenCode, CodeBuddy, and Codex, the managed OpenCode tool-input binding, and the side
  chats that release their process while idle,
  reviewed against the **v1.4.8** sources on **2026-12-28**; documented boundary.
- **Trigger and impact:** Conversations in the same project can run on one agent process when their
  setup matches; compatible OpenCode main sessions can share one worker even when their permission
  profiles differ. Before sharing an OpenCode worker, launching an external CodeBuddy CLI, or
  admitting a Codex delegation, Open-Science runs an isolated probe against a synthetic local
  loopback model to verify tool inventory and permission behavior; unrecognized tool shapes fail
  closed, and file-identity checks reduce replacement races without making OS path-based execution
  atomic. While a permission change is pending, the stricter of the current and requested
  profiles applies, and a rejected change restores the committed one. Every desktop tool call from a
  shared process passes a local admission check on the loopback interface with a single-use ticket,
  and managed OpenCode file reads are bound to the active session, turn, and call ID and rechecked
  before approval is released; admitted managed Skill package paths can be read through the same
  gateway. Shell, REPL, and Notebook calls from the managed OpenCode plugin are checked for a
  well-formed top-level command or code before a request is sent, and a malformed or conflicting
  call is rejected with field guidance instead of reaching approval. The file open after the final
  check is not atomic, and not every
  provider-internal tool call passes through the desktop broker. Credentials stay in the desktop app
  and are re-selected for each turn, so one conversation does not receive another conversation's
  credentials. A side chat that has been idle for ten minutes releases its process and comes back
  with its conversation intact. Codex launches merge the platform's loopback bypass spellings so local MCP services stay reachable under a Windows proxy, and startup failure diagnostics record only bounded outcome codes — raw transport messages, URLs, headers, and request content are never logged.
- **Precautions:** Treat the conversations that share a process as one trust boundary: keep them
  in the same project, review that project's permissions, and expect a conversation to report its
  access differently once it moves to a project of its own.
- **Details:** [Agent actions and permissions](security.md#agent-actions-and-permissions),
  [local data and credentials](security.md#local-data-and-credentials), and the
  [v1.4.8 release notes](../release-notes/1.4.8/en.md).

## Sharing with a team uploads to the team server

- **Scope / status:** The desktop team literature library, sharing personal references to the team,
  saving team references locally, and team journal datasets and CSL citation styles, reviewed
  against the **v1.4.5** sources on **2026-12-17**; documented boundary.
- **Trigger and impact:** Sharing a reference with a team uploads its bibliographic metadata,
  sanitized source links, and — when selected — original PDF and supplemental attachment files
  unchanged, including any annotations embedded inside a PDF file, plus an optional shared AI
  overview. Personal reading status, rating, private notes, and Open-Science PDF annotations are
  excluded. Every member of the team can read and download what is shared, and permanent deletion
  removes it for everyone. Team administrators can publish, replace, or delete journal datasets and
  CSL styles for the whole team, and synced styles may be filtered out if Open-Science cannot use
  them. Team literature sync is available in the desktop app only.
- **Precautions:** Inspect PDFs for embedded annotations or identifying information before sharing
  them with a team, check whether the reference already exists in the team library to avoid
  duplicates, review shared resources before installing or applying them locally, and sign out of
  Team when the machine is shared.
- **Details:** [Data recipients](security.md#data-recipients),
  [sharing precautions](usage-scope.md#sharing-and-reporting), and the
  [v1.4.5 release notes](../release-notes/1.4.5/en.md).

## Revoking a folder grant does not stop running kernels

- **Scope / status:** Shared folder grants in the desktop app, switching a grant to read-only, and
  revoking a grant while Notebooks are running, reviewed against the **v1.4.8** sources on **2026-12-28**; documented boundary.
- **Trigger and impact:** Revoking a shared folder or narrowing it to read-only saves immediately
  and applies to new kernels, Shell commands, and package jobs, including queued work that starts a
  new environment. A cell that reuses an already-running kernel keeps that kernel's permissions, so
  an affected Notebook can continue to create, modify, or delete files until it is restarted. On
  Windows protected mode, a file handle already open for writing may remain writable until closed;
  in macOS and Linux restricted mode, existing kernels keep their previous access until restarted.
  Standard mode follows the host OS account's permissions. When a finished Windows PowerShell
  session's private command directory is still held by an external reader, cleanup ownership hands
  off and the old interpreter binding retires, so subsequent Shell commands start a new session
  instead of waiting on the old cleanup fence; that handoff does not revoke anything a running
  kernel already holds. The app warns you when a Notebook may
  retain write access and offers **Restart this Notebook** when it is idle. A stale Windows process record no longer blocks package installation after a verified exit — including across reboots that reuse a boot identifier; missing or conflicting evidence keeps writes blocked with a specific reason instead of retrying.
- **Precautions:** Restart each affected idle Notebook from the Notebook toolbar after revoking or
  narrowing a folder grant; restarting clears live variables and loaded packages while preserving
  saved files and outputs. Do not rely on revocation alone to stop an active write.
- **Details:** [Code and Notebook execution](security.md#code-and-notebook-execution) and the
  [v1.4.8 release notes](../release-notes/1.4.8/en.md).

## Team announcements and resource notices come from your team server

- **Scope / status:** The desktop/web message center's **Team** tab, team announcement bodies, new
  Team Skill and shared Team Case notices, and installed Team Skill update or removal indicators,
  reviewed against the **v1.4.6** sources on **2026-12-20**; documented boundary.
- **Trigger and impact:** Announcements are published by your team administrators and synced from
  your team server over conditional polling and a real-time event stream. Bodies render as sanitized
  Markdown with raw HTML disabled; external images load only over HTTPS without a referrer, and
  links open in a separate tab with `noopener noreferrer`. Notification state is held in memory for
  the active Team session rather than persisted locally. Team servers that do not support the sync
  or stream endpoints are marked unsupported without affecting other Team features. A removal notice
  for an installed Team Skill does not delete your local copy.
- **Precautions:** Review an announcement's external links before opening them, and review a Team
  Skill's changes before confirming an update. Sign out of Team on a shared machine.
- **Details:** [Data recipients](security.md#data-recipients) and the
  [v1.4.6 release notes](../release-notes/1.4.6/en.md).

## Your granted folders reach the model as context

- **Scope / status:** The authorized folders and the session working directory delivered as part
  of the session context, reviewed against the **v1.4.4** sources on **2026-12-14**; documented
  boundary.
- **Trigger and impact:** The folders you have authorized and the session working directory are
  handed to the agent as part of the session, so their paths become part of what the selected
  provider receives. A folder granted in one project is still visible in the other projects of the
  same app. The app's own record identifier is withheld from the model's view. Provider-native
  context compaction can still drop the block, after which the agent has to ask for the list again.
- **Precautions:** Grant only the folders a session needs, and treat a granted path as part of the
  context that the selected provider receives.
- **Details:** [Agent actions and permissions](security.md#agent-actions-and-permissions),
  [data recipients](security.md#data-recipients), and the
  [v1.4.4 release notes](../release-notes/1.4.4/en.md).

## A review session can only audit

- **Scope / status:** The Reviewer running on OpenCode, the four audit tools it is confined to,
  and the recovery of an incomplete submission, reviewed against the **v1.4.4** sources on
  **2026-12-14**; documented boundary.
- **Trigger and impact:** A review run on OpenCode is confined to four audit tools — reading the
  turn, querying the execution log, reading an artifact, and submitting findings — and every other
  tool is denied. On OpenCode 2.x the tool list is filtered before it reaches the model, so the
  model does not see the rest of the catalog at all. The review session must confirm its mode and
  the selected model before the first prompt, so a review fails when the selected model is not
  available to the account. The reviewer reads the audited turn and its artifacts; it does not
  change them.
- **Precautions:** Run a review against a session you are willing to expose to the reviewing model
  and its provider, and make changes in the conversation rather than through the Reviewer.
- **Details:** [Agent actions and permissions](security.md#agent-actions-and-permissions),
  [research judgment and high-consequence uses](usage-scope.md#research-judgment-and-high-consequence-uses),
  and the [v1.4.4 release notes](../release-notes/1.4.4/en.md).

## A CodeBuddy subscription is bound to the CodeBuddy agent

- **Scope / status:** The CodeBuddy subscription sign-in, the managed CodeBuddy runtime it
  installs, and the two site accounts, reviewed against the **v1.4.4** sources on **2026-12-14**;
  documented boundary.
- **Trigger and impact:** The first sign-in installs the managed CodeBuddy runtime from the
  configured npm registry and verifies the download before use. The authorization is performed by
  the CodeBuddy command line on your machine, not by a page in the app, and it applies to the
  selected site — **CodeBuddy (China)** or **CodeBuddy (International)**. Only the CodeBuddy agent
  can use that subscription; another agent cannot use the account. The two sites are stored as
  separate subscription entries, and an account you added earlier keeps the profile mode it already
  had.
- **Precautions:** Review the runtime download the way you review any other extension you install,
  and pair a CodeBuddy subscription with the CodeBuddy agent.
- **Details:** [Extensions, remote access, and automation](usage-scope.md#extensions-remote-access-and-automation),
  [data recipients](security.md#data-recipients), and the
  [v1.4.4 release notes](../release-notes/1.4.4/en.md).

## The first update from 1.3.0 may need a manual installation

- **Scope / status:** In-app updates that start from version 1.3.0, all platforms; documented
  boundary for that transition, addressed for updates that start from 1.3.1.
- **Trigger and impact:** The 1.3.0 updater can treat the app's own background log process as
  another program using the installation and refuse to install. A fixed target version cannot
  change the updater that is already running in 1.3.0.
- **Precautions:** If the update reports that another process is using the installation, fully
  quit Open-Science and its background service, then install the downloaded 1.3.1 package
  manually. Profiles and research data need no migration or deletion.
- **Details:** [Updating from an affected 1.3.0 client](compatibility.md#updating-from-an-affected-130-client).

## Maintaining this register

Keep each entry's descriptive title, affected version/platform/module, triggering condition, impact,
available control, remaining risk, mitigation, status, review date, and supporting reference current.
Record a confirmed fixed version and verification evidence when resolving an entry; do not erase its
historical scope or label an untested platform fixed. Separate verification gaps from confirmed bugs.
Publish changes with the affected release and synchronize the owning module's documentation. Changes
to this register do not narrow the [security report scope](../SECURITY.md#what-to-report).
