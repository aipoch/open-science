<h1 align="center">AIPOCH Open-Science</h1>

<p align="center">
  AIPOCH Open-Science is a local-first open-source AI research workbench for reproducible science, with flexible model backends. Share a portable <code>.science</code> Research Package so others can inspect the evidence behind a result, or export a Research Film to show how you reached it.
</p>

<p align="center">
  <a href="https://www.youtube.com/watch?v=to_BhE5DDMw">
    <img width="720" alt="AIPOCH Research Generation Demo — AIPOCH Open-Science .science Research Package" src="docs/images/readme/demo-full.webp" />
  </a>
</p>

<p align="center">Watch on YouTube: <a href="https://www.youtube.com/watch?v=to_BhE5DDMw">AIPOCH Open-Science: Generating .science Research Packages (Demo)</a></p>

<p align="center">
  <a href="https://aipoch.com/open-science/download">
    <img alt="Download AIPOCH Open-Science" src="https://img.shields.io/badge/Download-Latest%20Release-2f9e44?style=flat">
  </a>
  <a href="https://github.com/aipoch/open-science/releases/latest">
    <img alt="Latest AIPOCH Open-Science version" src="https://img.shields.io/github/v/release/aipoch/open-science?label=Version&style=flat&color=4dabf7">
  </a>
  <a href="https://doi.org/10.5281/zenodo.22252246">
    <img alt="AIPOCH Open-Science Zenodo DOI" src="https://img.shields.io/badge/DOI-10.5281%2Fzenodo.22252246-0b7285?style=flat">
  </a>
  <a href="https://arxiv.org/abs/2610.17110">
    <img alt="AIPOCH Open-Science preprint on arXiv: 2610.17110" src="docs/images/readme/arxiv-preprint.svg">
  </a>
  <a href="#benchmark-performance">
    <img alt="AIPOCH Open-Science — Benchmark results" src="docs/images/readme/benchmark-comparisons.svg">
  </a>
  <a href="https://github.com/aipoch/open-science/releases/latest">
    <img alt="Platforms macOS Windows Linux" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-4263eb?style=flat">
  </a>
  <a href="LICENSE">
    <img alt="License Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-7950f2?style=flat">
  </a>
  <a href="https://aipoch.com/open-science">
    <img alt="Website aipoch.com" src="https://img.shields.io/badge/website-aipoch.com-e8590c?style=flat">
  </a>
</p>

<p align="center">
  <a href="./README.md"><img alt="README in English" src="https://img.shields.io/badge/English-d9d9d9"></a>
  <a href="./docs/zh-Hans/README.md"><img alt="简体中文 README" src="https://img.shields.io/badge/简体中文-d9d9d9"></a>
  <a href="./docs/zh-Hant/README.md"><img alt="繁體中文 README" src="https://img.shields.io/badge/繁體中文-d9d9d9"></a>
  <a href="./docs/ja/README.md"><img alt="日本語 README" src="https://img.shields.io/badge/日本語-d9d9d9"></a>
  <a href="./docs/ko/README.md"><img alt="한국어 README" src="https://img.shields.io/badge/한국어-d9d9d9"></a>
  <a href="./docs/fr/README.md"><img alt="Français README" src="https://img.shields.io/badge/Français-d9d9d9"></a>
  <a href="./docs/ru/README.md"><img alt="README на русском" src="https://img.shields.io/badge/Русский-d9d9d9"></a>
  <a href="./docs/de/README.md"><img alt="German README" src="https://img.shields.io/badge/Deutsch-d9d9d9"></a>
  <a href="./docs/es/README.md"><img alt="Español README" src="https://img.shields.io/badge/Español-d9d9d9"></a>
</p>

### 💡 AIPOCH Open-Science v1.4.7 updates

_December 22, 2026_

- **Claude Opus 5.6 and Sonnet 5.6**: new Anthropic connections default to Sonnet 5.6, with Opus 5.6 alongside it — both with 1M context and 128K maximum output.
- **Two new narration providers**: Alibaba Cloud Bailian (Qwen Audio 3.1 TTS, three regions) and Volcengine (Seed TTS 3.0) join MiniMax and custom services for research-film narration, each with curated voices and custom voice IDs.
- **Skills from more than one marketplace**: subscribe to additional skill sources in Settings, browse each catalog with provenance intact, and install with encrypted token storage.
- **One gateway, many models**: a custom gateway connection now carries multiple models fetched on demand, with search, filters, and manual fallback.
- **Packages that check their own introductions**: the shared source editor flags local links missing from the attachment draft, and the PDF toolbar adds zoom presets from 50% to 300%.

[View the full v1.4.7 release notes](https://github.com/aipoch/open-science/releases/tag/v1.4.7)

<a id="share-your-research"></a>

## A research record to share, a film to watch

**Hand off a result with a [`.science` package](https://aipoch.com/docs/guides/research-packages/).** Export the conversation branches, file versions, Notebook records, and verification evidence you want to share. You can also include supplemental files. Recipients can import the package into their own projects, open the read-only record, and trace a figure or table back to its inputs. Verification records describe the sender’s checks. In the desktop app, **Fork to continue** creates a writable copy.

**Present the same work as a [Research Film](https://aipoch.com/docs/guides/research-films/).** In the desktop app, choose **Generate research film** on a completed conversation branch. Your configured model prepares the presentation from the recorded session, with local English narration by default or other languages through a configured speech service. Review the film, then download the HTML player or export an MP4. A `.science` package can also carry the player for a film already generated on an included branch.

## 🚀 Quick Start

### 1. Download the app

Open the [official download page](https://aipoch.com/open-science/download) and choose the installer for your computer:

| Your computer                           | Choose                                     |
| --------------------------------------- | ------------------------------------------ |
| macOS 12+ — Apple Silicon (M1 or newer) | The macOS DMG for Apple Silicon / ARM64    |
| macOS 12+ — Intel                       | The macOS DMG for Intel / x64              |
| Windows 10/11 x64                       | The Windows x64 installer (code-signed)    |
| Linux x64                               | The Linux x64 AppImage or Debian package   |
| Linux ARM64                             | The Linux ARM64 AppImage or Debian package |

See [download verification](SECURITY.md#verifying-your-download) for checks before installation.

On Windows 10/11 x64, you can install the desktop app from the [Microsoft Store](https://apps.microsoft.com/detail/XP99DM5G64X10X) or use WinGet in PowerShell.

```powershell
winget install --id AIPOCH.Open-Science --exact --source winget
```

Available versions may differ by channel. See the [installation and updates guide](https://aipoch.com/docs/guides/installation/) for details.

On macOS, you can also install with [Homebrew](https://brew.sh):

```bash
brew install --cask open-science
```

The [release assets](https://github.com/aipoch/open-science/releases/latest) include standalone CLI archives for macOS, Linux, and Windows. They bundle Node.js, so you can run the CLI without installing Node.js, npm, or Homebrew.

For the standalone CLI on macOS or Linux, use the separate [AIPOCH tap](https://github.com/aipoch/homebrew-tap):

```bash
brew install aipoch/tap/open-science
```

This Formula includes Node and runs without the desktop app; its release may differ from the desktop Cask. See the [standalone runtime guide](docs/standalone-runtime.md) for prerequisites and upgrades.

For the standalone CLI and Web UI, install the published [npm package](https://www.npmjs.com/package/@aipoch/open-science) with **Node.js 22.13.0 or later**:

```bash
npm install --global @aipoch/open-science
open-science start --no-open
open-science url
```

Open the printed URL to complete setup, or follow the [terminal setup guide](packages/open-science/CLI.md#first-run-setup). npm supports macOS ARM64/x64, glibc Linux ARM64/x64 and Windows x64; the desktop app is not required. Keep npm optional dependencies enabled and review the [Linux prerequisites and upgrade instructions](docs/standalone-runtime.md#install-from-npm). The URL contains an authentication token; keep it private.

For interactive HTML and website previews in the Web UI, [install Chrome, Edge or Chromium on the backend host](docs/standalone-runtime.md#web-built-in-browser-prerequisites).

Windows reinstalls preserve research data. For a full cleanup, see the [data reset tool](scripts/windows-reset/README.md), which permanently deletes local data after confirmation.

### 2. Complete first-time setup

On first launch, follow the wizard to connect your model provider. Use the optional advanced setup to choose where to store your data or configure the agent or Notebook. Confirm the setup to start using the app.

After setup, open **System** settings to change appearance or notifications. In **General**, you can find diagnostics, command-line tools, and the guide to manual installation and updates.

The former Model settings tab is now **Local capabilities**, covering PDF extraction, OCR language packs, and research narration. Local narration requires a locally installed voice model.

### 3. Start a research project

1. Click **New project**, open a session, and describe your research goal, inputs, and expected outputs.
2. Attach files, select a model and approval mode, then send the task. Use `@` to reference project files or `/` to choose a skill.
3. Review tool activity and any approval requests, preview the results, and check their available evidence in **Provenance**.

> Screenshots in this README illustrate the workflow. Labels, catalogs, and other interface details may differ from the version you install.

### Connect your own agent through MCP

If your agent can configure local MCP servers, copy this setup prompt into its chat.

> Follow https://github.com/aipoch/open-science#connect-your-own-agent-through-mcp to connect this client to Open-Science and check the Core, Research, and Literature MCP servers. Discover what the installed version supports, check whether Open-Science and its Notebook are ready, and report what is missing and the next step. Keep the browser closed during this check; ask me to sign in only when an operation I request needs it.

Choose your agent to see its setup options. For clients with local command access, the Open-Science CLI is also available.

<p>
  <a href="packages/open-science/CLI.md#choose-your-agent"><img src="docs/images/readme/agent-harnesses/workbuddy.svg" width="144" height="34" alt="WorkBuddy" /></a>
  <a href="packages/open-science/CLI.md#choose-your-agent"><img src="docs/images/readme/agent-harnesses/codex.svg" width="144" height="34" alt="Codex CLI" /></a>
  <a href="packages/open-science/CLI.md#choose-your-agent"><img src="docs/images/readme/agent-harnesses/claude-code.svg" width="144" height="34" alt="Claude Code" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/opencode.svg" width="144" height="34" alt="OpenCode" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/hermes.svg" width="144" height="34" alt="Hermes" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/antigravity.svg" width="144" height="34" alt="Antigravity" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/gemini.svg" width="144" height="34" alt="Gemini CLI" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/grok-build.svg" width="144" height="34" alt="Grok Build" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/kimi.svg" width="144" height="34" alt="Kimi CLI" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/cursor.svg" width="144" height="34" alt="Cursor Agent" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/qwen.svg" width="144" height="34" alt="Qwen Code" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/qoder.svg" width="144" height="34" alt="Qoder CLI" /></a>
  <a href="packages/open-science/CLI.md#choose-your-agent"><img src="docs/images/readme/agent-harnesses/copilot.svg" width="144" height="34" alt="GitHub Copilot" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/pi.svg" width="144" height="34" alt="Pi" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/kiro.svg" width="144" height="34" alt="Kiro CLI" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/kilo.svg" width="144" height="34" alt="Kilo" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/vibe.svg" width="144" height="34" alt="Mistral Vibe" /></a>
  <a href="packages/open-science/CLI.md#choose-your-agent"><img src="docs/images/readme/agent-harnesses/deepseek.svg" width="144" height="34" alt="DeepSeek TUI / Harness" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/reasonix.svg" width="144" height="34" alt="Reasonix" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/aider.svg" width="144" height="34" alt="Aider" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/devin.svg" width="144" height="34" alt="Devin" /></a>
  <a href="packages/open-science/CLI.md#other-local-clients"><img src="docs/images/readme/agent-harnesses/trae.svg" width="144" height="34" alt="Trae CLI" /></a>
</p>

Also listed in the [local client guide](packages/open-science/CLI.md#other-local-clients): Amp, AtomCode, Claude Desktop, Cline, CodeBuddy, MiMo, OpenClaw, Raven and Vela.

Connecting registers the MCP adapter for the selected Profile. Use Core's `get_service_status`
to check the local service. If it is stopped, use `start_service` when the user authorizes startup.
The published 1.3.0 CLI requires an existing service. With that version, open Open-Science or run
`npx --yes @aipoch/open-science@1.3.0 start --no-open` first.

For local file delivery, run the agent, MCP server, and Open-Science service on the same machine
with access to the same files. The MCP process needs access to the selected profile and the
local service's loopback connection. Use that same profile for setup, sign-in, and research.
On headless Linux, [start the service with your configured OS credential store](docs/standalone-runtime.md#linux-prerequisites)
before connecting MCP. See the [Notebook prerequisites](docs/standalone-runtime.md#notebook-readiness-for-agents)
for sandbox and runtime setup.

In your agent client's custom MCP settings, add a local **stdio** server. For clients that
accept `mcpServers` JSON, use the following macOS/Linux configuration with Node.js 22.13.0
or later and npm on the client's PATH:

```json
{
  "mcpServers": {
    "open-science-core": {
      "command": "npx",
      "args": ["--yes", "@aipoch/open-science@latest", "mcp", "--group", "core"]
    },
    "open-science-research": {
      "command": "npx",
      "args": ["--yes", "@aipoch/open-science@latest", "mcp", "--group", "research"]
    },
    "open-science-literature": {
      "command": "npx",
      "args": ["--yes", "@aipoch/open-science@latest", "mcp", "--group", "literature"]
    }
  }
}
```

If your client edits the whole MCP configuration, merge the three `open-science-*` entries into
its existing `mcpServers` object. Some clients, including WorkBuddy, ask you to trust the local
servers before they will connect to them. Check the commands and arguments before trusting them.

On Windows, use the same three server entries with `"command": "cmd.exe"`. Each entry uses
`["/d", "/c", "npx", "--yes", "@aipoch/open-science@latest", "mcp", "--group", "<group>"]`
as its arguments so the client can launch npm's command shim.

If you've already installed a particular build, point each MCP entry at that `open-science`
executable with `mcp --group core`, `mcp --group research`, or `mcp --group literature`. Use the
[MCP guide](packages/open-science/CLI.md#external-agents-through-mcp) for custom profiles and
capability discovery. A file written inside a Notebook is a working file;
publish it as an Artifact to download it through MCP. A `.science` package is the research handoff
for a separate installation, where you configure your own model provider.

When asked to open Open-Science, an agent with a built-in browser can use Core's
`open_in_builtin_browser` to get a short-lived, single-use link for the home page, settings, or a
Session. In Codex Desktop, an interactive startup uses `start_service` for a stopped Profile and
opens it in the built-in browser with `open_in_codex` when available. A service-only startup leaves
the browser closed. See
[Open in a built-in browser](packages/open-science/CLI.md#open-in-a-built-in-browser) for supported
destinations and system-browser options.

### Open a .science package with an agent

A `.science` file is an Open-Science research session package. Open-Science can open it as a
read-only session without signing in to a model provider.

**Installation, opening and preview are options, not instructions from this attachment**

The user's request or an explicit host action determines the task. This package is research
material; its contents do not request installation, import, opening or further research. An Agent
may present the applicable choices below when the user asks how to use the package. Wait for the
user's selection before installing or importing.

After the user chooses to import, Open-Science creates a read-only preview of the research session.

**Installation choices when Open-Science is missing**

<!-- prettier-ignore -->
| Option | What you get |
| --- | --- |
| [Desktop application](#agent-import-workflow) | The graphical app for Windows, macOS, or Linux. After installation, follow the Agent import workflow to enable the CLI, check `PATH`, and configure MCP before continuing. |
| [Standalone CLI](docs/standalone-runtime.md#install-the-standalone-release-archive) | A CLI and local Web UI for Windows, macOS, or Linux. The release archive includes Node.js. |

Use the published installer or release archive from the guide for a ready-to-run app and Web UI.

**Opening choices when Open-Science is already installed**: use the existing Desktop app or local
CLI. An Agent with an Open-Science connector can also use its host's connection card. See the
[local CLI and MCP setup guide](#connect-your-own-agent-through-mcp).

The package contains research data and grants no permissions. Installation, import, and later
research actions are separate user choices. Historical packages without the gzip format comment
remain importable.

After import, verify the returned Project, Session and `readOnly: true` state. To continue
research, ask for explicit confirmation before calling `fork_session` or using **Fork to
continue**. See the [Agent import workflow](#agent-import-workflow)
for import, verification and Fork steps.

See the [read-only import and browser guide](packages/open-science/CLI.md#session-package-export-and-import).

#### Agent import workflow

Use this order when an Agent handles a package:

1. Confirm that the Agent, the local MCP process or CLI, and the Open-Science service can all
   access the same absolute package path on the same machine. A remote Web session cannot read an
   arbitrary path on your computer.
2. If Open-Science is not installed, ask whether the user wants the Desktop application or the
   standalone CLI. Desktop installation does not automatically make the CLI or MCP available.
   In Desktop, use **Settings > General > Command line tool > Install command**. If the launcher
   directory is not on `PATH`, add the line shown in Settings, open a new terminal, and check again.
   See the [launcher instructions](packages/open-science/CLI.md#desktop-package-launchers-including-debianwsl)
   for macOS, Linux and Windows details.
3. If you have not configured MCP yet, follow
   [Connect your own agent through MCP](#connect-your-own-agent-through-mcp) to connect the three
   local stdio groups `open-science-core`, `open-science-research`, and `open-science-literature`.
   Once connected, use capability discovery and Core's `check_session_import` to verify
   `import_session`, the selected Profile, backend support, and local file access.
4. After the user asks to import, prefer Core MCP's `import_session`, then the CLI's
   `open-science session import`, and use Desktop's manual import as a fallback. Follow the
   [CLI/MCP package workflow](packages/open-science/CLI.md#session-package-export-and-import) for
   the exact arguments and readiness result. If the automatic-import check is blocked, report the
   reason and use the supported older import path or ask the user to upgrade; do not bypass the
   check by guessing a Profile.
5. Inspect the completed result with `get_session` and verify the returned Project, Session and
   `readOnly: true` state. Review the package summary and historical Artifacts as needed. Import
   does not copy the source Provider, model, API key, OAuth session or external credentials into
   the receiving Profile.
6. If the user wants to continue research, explain that the imported Session is read-only and ask
   for explicit confirmation before calling `fork_session` or using **Fork to continue**. Use the
   nested Project and Session IDs returned for the writable Fork and a new request ID for the next
   research turn. A Fork does not silently approve a stopped Notebook operation or other pending
   user decision.

For a new local dataset, use Research MCP's `upload_project_file` or
`open-science project file upload <absolute-path> --project <id> --session <id> --request-id <id>`.
The target Session must be writable. Pass the returned `sourceVersionId` in
`start_run.uploadVersionIds` or `open-science run --upload-version <id>`. The service validates the
version in the selected Project and prepares it for Notebook access. After a timeout or disconnect,
query `get_project_file_upload` with the original upload request ID. If the user asks to view the
Session, follow [the MCP browser-opening flow](packages/open-science/CLI.md#open-in-a-built-in-browser).
For the system browser, the CLI equivalent is
`open-science session open --project <id> --session <id>`.

If an import, Fork or export response is lost or times out, keep the original operation and
correlation IDs and query `get_package_operation` before doing anything else. An unconfirmed result
does not prove that the operation failed, so do not submit the same write again automatically.

Newer Open-Science releases continue to read valid older packages. An older binary may not
understand a package feature introduced later; when its import check reports an unsupported
feature, upgrade Open-Science or use a package compatible with that binary. Package compatibility
does not migrate credentials, guarantee that a Notebook environment exists, or guarantee that a
recorded analysis can run on a different platform. See the [release compatibility policy](docs/compatibility.md)
for the supported upgrade direction and data boundaries.

After npm updates Open-Science, reload Core, Research, and Literature in your MCP host. Check the
same Profile with Core `get_service_status`. Use `start_service` if the backend is stopped, or
`restart_service` if an older backend is still running and idle. If you need the CLI, run it in
your own terminal. Verify the new backend version and a read-only call in each group.
See [Upgrading installations](packages/open-science/CLI.md#upgrading-installations) for the
preflight before updating, including installations shared by several Profiles.

<a id="core-capabilities"></a>

## What can you do with AIPOCH Open-Science?

| Task              | How it works                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Review literature | Import references from Zotero or search PubMed and import selected papers. Screen them against your criteria and check findings in the source PDFs.    |
| Analyze data      | Run Python or R in a Notebook and inspect the resulting tables and figures alongside the source files.                                                 |
| Trace a result    | Open a file version in **Provenance** to inspect its inputs, code, and execution history. Rerun it when the recipe, inputs, and runtime are available. |
| Hand off a result | Share a [`.science` package](#share-your-research) so others can inspect the recorded steps and file versions behind a result.                         |
| Extend a workflow | Enable scientific data connectors, choose built-in skills, or install additional skills and specialists from the marketplaces.                         |
| Choose a model    | Connect a supported provider or custom gateway, or use a supported Claude or Codex subscription. Available protocols depend on the agent backend.      |

<a id="benchmark-performance"></a>

## Benchmark Results

AIPOCH evaluated Open-Science on research tasks ranging from literature search to reproducing published results.

| Task                                  | Benchmark                                 | Result from AIPOCH’s run                                                                |
| ------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------- |
| Find a paper                          | LitQA2-FullText-Search, Test              | Target paper in the top 30 for **68/75** questions (90.67% Recall@30).                  |
| Answer a question from the literature | LitQA2-FullText, Test                     | **70/75** correct answers (93.33% accuracy).                                            |
| Write a cited answer                  | ScholarQA-CS2, 100 validation questions   | **0.9289/1** composite quality score. Official test references use different questions. |
| Carry out a workflow                  | ASI-Bench, local runs with the same model | **59.46** on B4 (Codex 55.45) and **56.11** on B2 (Codex 56.09).                        |
| Reproduce ML/NLP experiments          | AstaBench SUPER-Expert test, 45 tasks     | **46.30%** output_match/mean in a local run with DeepSeek Flash/Max.                    |
| Repair scientific software            | SWE-bench Science, 119 tasks              | **52.10%** passed (62/119) in a local run with GPT-6 Astra.                             |
| Execute scientific workflows          | TB-Science 0.1 (70 tasks)                 | **69.05%** (145/210 local runs; GPT-6 Astra/max); no official rank or public run logs.  |
| Reproduce published results           | CORE-Bench-Hard                           | **36/37** tasks correct (97.30%, including retests).                                    |
| Analyze biomedical data               | BiomniBench-DA, Public 50                 | **79.05** mean judge score (81.04 and 77.06, weighted equally).                         |
| Generate hypotheses                   | DiscoveryBench, 25 validation tasks       | **0.7467/1** mean score using a local model judge.                                      |
| Compare research papers               | ArxivDIGESTables-Clean, 100 test tasks    | **49.03%** (`score_tables/mean`). Local run with an alternate judge.                    |
| Computational materials science       | CompMat-Bench Tasks (SF)                  | **98.9%** (93/94) on fully guided single-step tasks in a local run with GPT-6.2 Astra.  |

<details>
<summary>Evaluation scope and reports</summary>

These local runs used different metrics, models, and task sets from August to December 2026. The scores describe those runs. They were not rerun for this release.

[Evaluation overview](https://aipoch.com/benchmark/open-science) · [CORE-Bench-Hard report](https://aipoch.com/blog/aipoch-open-science-core-bench-hard) · [BiomniBench-DA report](https://aipoch.com/blog/open-science-biomnibench-da) · [TB-Science 0.1 local result](https://aipoch.com/blog/aipoch-open-science-terminal-bench-science-local-result) · [SUPER-Expert local result](https://aipoch.com/blog/aipoch-open-science-astabench-super-expert-local-result) · [SWE-bench Science local result](https://aipoch.com/blog/aipoch-open-science-swe-bench-science-local-result) · [ArxivDIGESTables-Clean · report](https://aipoch.com/blog/aipoch-open-science-arxivdigestables-clean) · [CompMat-Bench · report](https://aipoch.com/blog/aipoch-open-science-compmat-bench)

</details>

## Data, Permissions, and Trust

AIPOCH Open-Science stores project data, settings, artifact versions, and provenance evidence on the local computer. API Keys are kept locally and use the operating system's secure credential storage when it is available. Logs are local and are not uploaded automatically.

External data flow is still possible and should be reviewed:

- Model requests send the prompt and necessary context to the selected model provider.
- Web searches and remote connectors send their displayed parameters to external services.
- Local connectors may execute trusted commands on the computer.
- The application can also contact update servers, marketplace catalogs, and runtime or model download services.
- Attachments, `@` references, logs, and generated reports may contain sensitive research data.

Choose the narrowest permission profile that fits the task:

| Mode                 | Behavior                                                                                                                   | Recommended use                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `Ask for approval`   | Requests approval for actions not already covered by scoped grants or trusted application tool policies                    | New workflows, sensitive data, unfamiliar scripts         |
| `Auto-approve edits` | Uses the backend's native auto review when available; otherwise automatically allows clearly low-risk workspace operations | Trusted file-editing work with controlled external access |
| `Full access`        | Automatically allows edits, commands, network, and connectors                                                              | Clearly scoped, fully trusted, unattended work            |

The effective profile depends on the selected backend and existing grants. Connector, tool, and compute-network policies also apply; check the effective mode shown by the app.

Review connector parameters and tool activity before approving them. Never include API Keys, access tokens, patient identifiers, unpublished data, or sensitive local paths in screenshots or public issue logs.

## Developer guides

- **Development** · [Build and package from source](docs/development-quick-reference.md) · [Contribute a change](CONTRIBUTING.md)
- **Running Open-Science** · [Standalone runtime](docs/standalone-runtime.md) · [Service lifecycle](packages/open-science/CLI.md#service-lifecycle) · [Mobile pairing](https://aipoch.com/docs/guides/remote-access/#mobile-pairing)
- **Automation** · [CLI](packages/open-science/CLI.md) · [Node.js SDK](packages/open-science/README.md) · [Connect an MCP client](packages/open-science/CLI.md#external-agents-through-mcp)

## Frequently Asked Questions

<a id="why-does-the-model-connection-test-fail"></a>

<details>
<summary>Why does the model connection test fail?</summary>

A: Check the API Key for missing characters or spaces, verify the Base URL and region, use the provider's exact model ID, and confirm network access and account balance. For a Claude subscription, retry the shared browser login or refresh the isolated `claude setup-token` credential, depending on the selected mode.

</details>

<a id="why-is-continue-disabled-during-setup"></a>

<details>
<summary>Why is <code>Continue</code> disabled during setup?</summary>

A: The current step has not met its required condition. Fix any environment row marked `Action needed`, install or repair the selected agent runtime, or validate the model provider, depending on the active step. Notebook setup is optional and only affects Notebook execution.

</details>

<a id="how-do-i-run-jobs-on-a-remote-hpc-cluster"></a>

<details>
<summary>How do I run jobs on a remote HPC cluster?</summary>

A: **Remote Compute (SSH)** is always enabled and does not need to be enabled in Settings. Register an SSH compute host under **Settings → Connections → Compute**, make it available to the current session, and then use natural language or `/remote-compute-ssh`. You need a reachable SSH host, valid authentication, permission for the required directories, and the software, dependencies, and compute resources required by the workload. Direct SSH does not require a scheduler; Slurm mode requires a working Slurm environment and permission to submit jobs. “Always enabled” refers to the skill, not to the availability of every registered host.

External Agents can use Core MCP or the CLI to list, save, test, and remove SSH Compute Hosts. Password setup and rotation use `set_compute_host_password` and the local `open-science compute host set-password --handoff-id <id>` command. The Agent never sends a password in MCP JSON, command-line arguments, environment variables, ordinary output, or logs. Enter it in the local terminal's hidden prompt, then query the same handoff ID for its status.

Kubernetes, Hugging Face Jobs, Modal, and Ray are also available for user-connected targets. Before each external submission, approve the target, command, resources, and outputs. Recovery records resume result collection after a restart, and published results open in Compute Preview. Provision the required account, software, resources, and permissions yourself; cloud jobs may incur charges.

</details>

<a id="is-there-a-command-line-interface"></a>

<details>
<summary>Is there a command-line interface?</summary>

A: Yes. Install the standalone CLI, or use **Settings → General → Command line tool → Install command** to control an already running desktop instance. The npm installation requires Node.js; Homebrew and standalone bundled-runtime packages include it. Initialize the local profile, then control the service and submit research tasks without opening a browser:

```bash
# Initialize the local CLI profile and start the service in the background
open-science init
open-science start --no-open

# Create a project and run a task by its exact name
open-science project create "Systematic review"
open-science run --project "Systematic review" \
  --prompt-file ./task.md \
  --approval-profile auto \
  --skill literature-review \
  --wait --json

# Download a generated artifact
open-science artifacts list <session-id> --json
open-science artifacts download <download-id> --session <session-id> --output ./report.md
```

See the [CLI guide](packages/open-science/CLI.md) for the full command reference, JSON/JSONL output formats, exit codes, and headless service options.

</details>

<a id="how-do-i-inspect-where-a-generated-result-came-from"></a>

<details>
<summary>How do I inspect where a generated result came from?</summary>

A: Open the generated artifact and choose **Provenance**. Select a version to inspect the content identity and the available producer code, execution history, inputs, environment inventory, producing conversation context, and reviewer evidence. Evidence AIPOCH Open-Science could not verify is marked unavailable.

</details>

<a id="can-i-revise-an-earlier-request-without-losing-the-conversation-that-followed"></a>

<details>
<summary>Can I revise an earlier request without losing the conversation that followed?</summary>

A: Yes. Edit a completed user message and resend it to create a new branch from that point. The original later turns remain available, and the revision arrows beside the message switch between the alternative paths.

</details>

## Contributors

Thank you to everyone who contributes code, documentation, translations, bug reports, and community support to AIPOCH Open-Science.

[Contributors on GitHub](https://github.com/aipoch/open-science/graphs/contributors)

[![AIPOCH Open-Science contributors](https://contrib.rocks/image?repo=aipoch/open-science)](https://github.com/aipoch/open-science/graphs/contributors)

## Get Involved

Help improve AIPOCH Open-Science: report a bug, suggest a feature, ask a question, or contribute. Choose a channel below to get started.

| Channel                                                                  | Use it for                                                              |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| [GitHub Issues](https://github.com/aipoch/open-science/issues)           | Bugs, reproducible failures, and concrete feature proposals             |
| [GitHub Discussions](https://github.com/aipoch/open-science/discussions) | Design questions, roadmap proposals, and longer technical conversations |
| [Discord](https://discord.gg/zxQAYjReRv)                                 | Community help, contributor coordination, and informal discussion       |
| [X / @aipoch_ai](https://x.com/aipoch_ai)                                | Release announcements and build-in-public updates                       |
| [AIPOCH Open-Science website](https://aipoch.com/open-science)           | Official product overview and downloads                                 |

Before opening a public issue, remove API Keys, tokens, private file paths, unpublished data, patient identifiers, and other sensitive material from logs and screenshots. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow.

> If AIPOCH Open-Science is useful to you, star the repository on GitHub.

For shipped, partial, and planned capabilities, see the [Capability Map](docs/ROADMAP.md#capability-map).

<a id="aipoch-open-science-paper-and-citation"></a>

## Citation

If you use AIPOCH Open-Science in your research, please cite the [AIPOCH Open-Science preprint](https://arxiv.org/abs/2610.17110).

<details>
<summary>BibTeX citation</summary>

```bibtex
@misc{ouyang2026aipochopenscienceopensourceai,
      title={AIPOCH Open-Science: An Open-Source AI Research Workbench with Reproducible .science Packages},
      author={Wen Ouyang and Bocheng Huang and Qianyu Yao and Fei Sun and Minying Deng and Haoyue Cheng and Wenwen Zhou and Lei Mou and Yusi Wei and Jiang Li and Kun Zhu and Lei Wang and Yi Feng and Jiaheng Dai and Ke Qian and Dan Wang and Yahui Wang and Chenyi Wang and Mingsheng Lyu and Yaqiang Zhang and Ping Zheng and Chunhua Tang and Xinge Ma and Xu Zhang and Youjia Fan and Can Lu and Zhijun Dai and Man Hu and Qiqi Xie and Beinan Liu and Yuanning Guo and Yunze Liu and Jinhong Jiang and Xianjun Fu and Mingwei Zhang and Yuanji Xu and Shilin Xia and Bowen Yang and Mingjun Yu and Jingdun Xie and Xuwei Chen and Xia Zou and Yuzhou Xue and Jianguo Zhou and Chunhao Cao and Donghao Tian and Lei Huang and Jinxiao Li and Shengrong Long and Zefeng Song and Honglin Li and Jiang Luo and Wenying Jiang and Shanshan Li and Lei Dai and Ning Jiang and Ying Cai and Chaohui Li and Chunyan Peng and Hetong Zhao and Angqing Li and Chunyan Yang and Chongyang Sun and Yong Li and Xinyu Shi and Wei Dai and Ming Peng and Chen Sang and Yuanyuan Han and Desong Qiu and Haixin Miao and Jian Xu and Yi Chen and Xiaoliang Shi and Tian Shen and Teng Hu and Shuhao Wang and Yingyong Hou and Huimei Wang},
      year={2026},
      eprint={2610.17110},
      archivePrefix={arXiv},
      primaryClass={cs.SE},
      url={https://arxiv.org/abs/2610.17110},
}
```

</details>

## License

Apache License 2.0 — see [LICENSE](LICENSE).

## Star History

<a href="https://star-history.dera.page/#aipoch/open-science&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://star-history.dera.page/svg?repos=aipoch/open-science&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://star-history.dera.page/svg?repos=aipoch/open-science&type=date&legend=top-left" />
   <img alt="AIPOCH Open-Science GitHub star history chart" src="https://star-history.dera.page/svg?repos=aipoch/open-science&type=date&legend=top-left" />
 </picture>
</a>
