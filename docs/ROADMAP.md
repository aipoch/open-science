# Open-Science Roadmap

## Architecture

```mermaid
flowchart TB
  subgraph Surfaces
    Desktop[Desktop app]
    Web[Localhost Web UI]
    Mobile[Paired mobile browser]
    CLI[Headless CLI / Task SDK]
  end

  Router[Application command router and event hub]

  subgraph Owners[State owners]
    Settings[Settings and credentials]
    ACP[ACP runtime coordinator]
    Builtin[Built-in Open-Science Agent]
    Notebook[Notebook runtime]
    Jobs[Compute jobs]
    Library[Literature library]
    Store[Sessions, files and artifacts]
  end

  subgraph External[External services]
    Frameworks[Claude Code · OpenCode · Codex · CodeBuddy · Pi]
    Connectors[MCP and scientific connectors]
    Compute[SSH · Slurm · Kubernetes · Hugging Face Jobs · Modal · Ray]
  end

  Desktop & Web & Mobile & CLI --> Router
  Router --> Settings & ACP & Notebook & Jobs & Library & Store
  ACP --> Builtin
  ACP --> Frameworks
  ACP --> Connectors
  Jobs --> Compute
  Notebook --> Store
  Library --> Store
```

Layer details: [current architecture](PRD.md#8-current-architecture-what-is-actually-implemented), [security boundaries](security.md).

## Capability Map

| Area                   | Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Boundary                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Projects and sessions  | Projects, conversation branches, writable forks, side chats, tabbed workspace panes that hold conversations and previews, queued messages with deferred-delivery feedback, mid-turn steering of a running turn, durable question recovery after live wait loss, live OpenCode questions with a resumable waiting turn, in-place retry of a failed turn, scheduled session and Notebook tasks with localized templates, review-gated plans, bookmarks, notifications, global search, session sorting and title search                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Side chats stay out of research packages and forks                                                                          |
| Agents and models      | Built-in Open-Science Agent by default everywhere including clean CLI and SDK installations, with web search and page fetch, five other selectable frameworks, built-in and custom providers including Kilo Gateway with an optional API key, Claude Sonnet 5.6 and Opus 5.6 in the bundled Anthropic catalog, Kimi K3.2 Flash in the bundled Moonshot and Kimi For Coding catalogs, GPT-6.3 Astra gateway presets, custom gateways with multiple models per connection, cloud gateway and local model presets, live model-catalog refresh, on-demand image-model catalog checks, Tencent TokenHub Hy-Image-3.5 image generation and editing, provider capability sync for context window, output size, reasoning effort and image input, subscription and Team sign-in with points billing, CodeBuddy subscription sign-in for the CodeBuddy agent, per-model pricing multipliers and per-call and per-turn points in the call history, scenario-specific model policies, project memory, compaction, prompt caching on supported routes, token usage, opt-in per-project Agent tracing exported to a host-configured OTLP receiver                                                                                                                     | Protocol support follows the selected framework; no backend-independent gateway                                             |
| Specialists and skills | Specialists, subagent delegation, file-based skills, a 3D Assets skill with JavaScript authoring and standalone offline HTML scenes, signed marketplace with additional user-subscribed sources and source-aware installs, packages and GitHub imports, a team skill marketplace and sharing back to the team                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | No user-facing version pinning                                                                                              |
| Scientific connectors  | Built-in life-science resources, custom MCP servers, shared credentials, per-agent access and tool permissions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Coverage depends on each upstream service                                                                                   |
| Literature             | Library, collections, duplicate merge, full-text lookup, PubMed search and import, smart screening, PDF extraction, persistent annotations, citations, interactive citation graph, literature overviews with an article-topic mind map, bibliographic CSV export, range selection and selection-aware actions, batch lookup recovery, reference-list PDF and grouped non-PDF attachment previews, search-match highlighting in result previews, and a team literature library with shared references, PDFs, AI overviews, journal datasets, and CSL citation styles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Team library requires a team server; full text depends on the source; screening is triage, not a systematic-review protocol |
| Files and previews     | Streaming uploads delivered by reference with native image input, versioned text editing, image generation and versioned editing, editable presentations, previews for tables, sequences, PDFs with in-text figure and table references, zoom presets, and keyboard zoom on the focused preview, in-place passage translation, selection-based text search, offline dictation in the composer and in the local browser, read-aloud of completed AI answers through local or external speech services, a per-session artifacts workbench grouping produced files, figures, tables and exports by turn, Office, images, code, HTML, molecules, and LaTeX in Markdown previews                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The 10 GiB upload limit is separate from parsing, preview and model-context limits                                          |
| Compute                | Persistent Python/R kernels with memory-pressure admission and a Compute shortcut on the low-memory toast, shell, managed environments, background jobs, SSH and Slurm, Kubernetes, Hugging Face Jobs, Modal and Ray job submission, Notebook resources grouped by project and session with open-session and stop controls, per-phase Notebook readiness diagnostics, `.ipynb` export                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Remote targets need user-provisioned accounts, software, and permissions; jobs run under the approved target's authority    |
| Provenance and replay  | Immutable artifact versions, lineage, optional reviewer, artifact replay checks, environment bundles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Missing evidence is reported, not reconstructed; no whole-session replay                                                    |
| Research exchange      | `.science` packages with supplemental attachments and Skill, Connector or Specialist folders, installation of an attached resource from its preview with an expandable status banner, read-only import with inline composer actions for packages without an attachment index, workspace-wide package drops, writable fork, agent-driven package import with a readiness check and recoverable receipts, team case and skill sharing, team announcements and resource event notices in the message center, Markdown/PDF export, RO-Crate export, research film generation with 3D scene video from the visible conversation and multilingual narration through MiniMax, Bailian, Volcengine, or custom external speech services, agent-driven film generation and export, web export and paired playback, Markdown or sandboxed HTML package introductions (including folder-level introduction import) with a shared source editor that checks local links and an agent prompt helper, drag-to-reorder attachment categories, an export draft that previews saved and newly uploaded attachments — including nested folders and ZIP members — before export, introductions with on-demand image loading, and a workspace guide tab for imported packages | Imports run no code and restore no credentials                                                                              |
| Permissions and data   | Scoped grants, shared folder grant revocation and read-only changes that apply to new work without interrupting running Notebooks (with retained-access warnings and idle restart), approved folders delivered to the agent once per session, permission changes enforced across shared agent runtimes, runtime capability probes before worker sharing or delegation, network controls with strict whitelist mode, saved HTTP model destinations shared with Notebooks, central credentials, storage relocation, diagnostic export                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Protection varies by execution path and platform                                                                            |
| Access and delivery    | macOS, Windows and Linux installers, auto-update with signed platform deltas, localhost Web with the research, skill, connector, specialist and dictation workflows, headless CLI/Task SDK, MCP for external agents with a guarded service lifecycle, an npm upgrade preflight, and a single-use built-in browser handoff, paired mobile, interface translations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Web and CLI do not imply desktop parity or a hosted multi-tenant service                                                    |

Per-release detail lives in the [release notes](#releases). Surface and platform differences are in [usage scope](usage-scope.md) and [known limitations](known-limitations.md).

## Roadmap by Phase

Phases are ordered by dependency, not by date. A later phase may start before an earlier one finishes. Items need a scoped issue and maintainer prioritization before delivery.

### Phase 1: Harden existing workflows

| Item                              | Outcome                                                                                                                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real research reproducibility     | Python and R rerun examples across analysis types from the [Reproducibility Pilot](https://github.com/aipoch/open-science/issues/2725), with failures turned into regression tests |
| Reliability and scale             | Restart, cancellation, large-data and cross-platform journeys covered; unresolved recovery and missing evidence made visible                                                       |
| Literature-to-analysis continuity | Better source navigation and extraction quality; screening decisions keep their sources downstream                                                                                 |
| Capability quality                | Wider tested scientific connectors and skills; clearer explanation of why a capability was selected                                                                                |

### Phase 2: Portability and control

| Item                               | Outcome                                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Stronger reproduction              | More complete environment and input capture across machines; defined conditions for session replay   |
| Model independence                 | Backend-independent gateway with consistent per-agent routing across protocols                       |
| Skill and specialist reuse         | Skill version pinning and explicit fork and update lineage                                           |
| Broader automation                 | CLI/Task SDK and browser coverage for concrete research workflows                                    |
| Context and scientific interaction | Evidence-aware capability discovery, region anchoring on image and HTML, editable scientific viewers |
| Trust and credential lifecycle     | Automated credential rotation; consistent policies across execution paths                            |

### Phase 3: Infrastructure and ecosystem

| Item                     | Outcome                                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud compute            | Managed GPU and cloud job submission with a cost and approval model — job submission on user-connected Kubernetes, Hugging Face Jobs, Modal and Ray targets ships with per-job approval |
| Open research commons    | Shared workflows, datasets, protocols and agents with provenance, fork lineage, governance                                                                                              |
| Institutional deployment | Policy administration and audit for labs, keeping local-first use                                                                                                                       |

## Vision

Make scientific data and tools reachable by research agents; let capability follow the scientist across models and infrastructure; select and compose capabilities from the task and its evidence; connect reading, computation, review and verification without losing provenance; and share reproducible research infrastructure across labs. These are directions, not completion gates.

## Capability Boundaries

### Traceability, replay, and scientific validity

1. **Traceability** shows an artifact version with its retained inputs, code, execution, environment inventory, and review evidence where captured.
2. **Artifact replay** re-runs an eligible version in isolation and reports what matched.
3. **Deterministic whole-session reproduction** is not provided. A matching output does not prove a sound method or conclusion.

### Packages, forks, and environments

- **Research package:** selected session history, branches, file versions, Notebook records, verification evidence, environment locks, optional literature PDFs, the supplemental attachments chosen at export (or an introduction imported from an attachment folder), the resource folders chosen at export, and an optional Markdown or sandboxed HTML introduction. Side chats, private bookmarks and credentials are excluded. Import is read-only and executes nothing; an attached Skill, Connector or Specialist is installed only after you trust it, and credential values in an exported Connector are carried as placeholders.
- **Writable fork:** continues a copied history under new identities without changing its source. Local forks can copy bookmarks; side chats are excluded. A fork carries the package's supplemental attachments onward, and omitted file evidence cannot be recreated.
- **Environment bundle:** restorable only when complete and compatible with the target platform. It is not a live-runtime export, an external lock-file import, or an overwrite of an existing environment.

### Reading context and notes

Conversation annotations send selected evidence to the agent. Private bookmarks only help return to a location. Persistent PDF annotations and document notebooks keep marks and notes on the document, and library attachments share their notebook across references, projects and sessions. Annotated PDF export creates a separate file and leaves the source bytes unchanged.

### Frameworks, platforms, and trust

Model compatibility follows the chosen framework and endpoint protocol; scenario-specific settings are routing choices, not a universal gateway. Notebook network policy covers approved destinations and, when the public read channel is available, restricted HTTPS reads to other public hosts. Windows protected execution requires administrator setup, and WSL2 Bash is an explicit opt-in preview. Sandbox coverage is not identical for every external tool or provider. See [security](security.md) and [known limitations](known-limitations.md).

### Non-goals

- Real-time multi-user editing of a session. Sharing is through exported records.
- A prescribed scientific ontology. Review, screening and replay checks cannot certify statistical validity.
- Offline-only operation. Configured providers, connectors and remote compute contact external services.

## Releases

Version-specific changes are in the [release notes](../release-notes/) and on [GitHub Releases](https://github.com/aipoch/open-science/releases). This document does not track per-version availability.

## Contributing

Open an [issue](https://github.com/aipoch/open-science/issues) with the use case, current behavior, and a checkable example. Use [Discussions](https://github.com/aipoch/open-science/discussions) for open questions and follow [CONTRIBUTING.md](../CONTRIBUTING.md).

- When work lands, update the matching Capability Map row and remove or adjust the Phase item. Link planned items to an issue when one exists.
- Call a capability available only when its end-to-end path exists. Do not mark an area complete because one slice shipped.
- For implementation proposals, call out historical-data compatibility, new states or enums, and persistence changes separately before choosing a design.
