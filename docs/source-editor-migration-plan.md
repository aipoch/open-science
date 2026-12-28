# SourceEditor migration — final implementation plan

**Status** · Implemented through step 8 in this worktree. The terminal evaluation
in step 9 retained the native input. See the [verification record](source-editor-migration-validation.md)
for per-surface decisions and remaining validation limits. The original inventory covered
Desktop and Web at `upstream/main` (`488585de3`). The isolated size probes and implementation
used `6ae0751aa`.

| Milestone | Outcome | Completion criterion |
| --- | --- | --- |
| First release · steps 0–5 | Shared editor, file readers, managed edits, Markdown preview, Skill documents, scripts, inline syntax diagnostics and structured JSON disclosures | All eight file renderers accounted for, draft recovery intact, and paging, search, annotation and diagnostic tests passing. |
| Second release · steps 6–7 | Read-only Notebook cells, provenance, code review, Mermaid source and interactive replay | Bounded live views, precise copy and line navigation, stable scroll and unchanged captured output. |
| Separate evaluations · steps 8–9 | Git and tool diffs, version and semantic Markdown comparisons, then terminal input | Decide per surface using its parity tests. Keep the current surface whenever a required behavior is missing. |

**Fixed decisions**

- Use [inline syntax diagnostics](#inline-syntax-diagnostics) for eligible editors. Omit the
  dedicated diagnostic gutter. Keep visual bracket matching and disable automatic insertion
  of closing brackets and quotes.
- Use an explicit [Markdown source/preview switch](#markdown-reading-and-editing). Render the
  current draft in Preview and retain the editor's selection, undo history and scroll position.
- Load the editor and language support on demand. Limit live readers in lists to visible
  code. Preserve lightweight streaming, static capture and recovery paths.

See the [delivery sequence](#4-delivery-sequence) for dependencies and
[verification](#verification-during-implementation) for evidence required at each step.

The migration changes presentation and input handling only. File admission, version writes,
execution, approvals, validation and persistence stay with their current owners. No new CLI
command, MCP capability, IPC operation or storage migration is proposed.

## 1. What changes where

[SourceEditor](../src/renderer/src/components/source-editor/SourceEditor.tsx) arrived in
`670223774` (#5105). Its one production consumer is
[PackageNoteEditor](../src/renderer/src/components/PackageNoteEditor.tsx), lazy-loaded by
[PackageAttachmentSelection](../src/renderer/src/components/PackageAttachmentSelection.tsx).
Keep this as the regression fixture for Markdown and HTML, link warnings, resource completion,
IME, rejected edits, paged notes, delayed saves and undo across the Source/Preview switch.

### File views

Eight renderers reach [SourcePreviewContent](../src/renderer/src/pages/workspace/previews/renderers/SourcePreview.tsx).
Replace only its default numbered body. Retain the page controls, top slot, custom
`renderPage` and [file reader](../src/renderer/src/pages/workspace/previews/usePreviewFileContent.ts).
Roll out per renderer with an explicit opt-in so the first change does not switch all eight.

| Entry | Read-only body | Behavior owned by the host |
| --- | --- | --- |
| [JSON](../src/renderer/src/pages/workspace/previews/renderers/JsonPreview.tsx) and [Plan](../src/renderer/src/pages/workspace/previews/renderers/PlanJsonPreview.tsx) | First pilot. JSON for complete input, text for fragments | Use the same read for Plan and Raw. Preserve invalid input, duplicate keys, spaces and ordering. Keep the validation banner and Plan snapshot/live status. |
| [HTML](../src/renderer/src/pages/workspace/previews/renderers/HtmlPreview.tsx) | Only the Source tab, with HTML syntax on complete documents | Keep lazy reads, render frame, selection/copy, toolbar, download/export lifecycle and failure recovery. Do not mount or execute HTML in the editor. |
| [Code](../src/renderer/src/pages/workspace/previews/renderers/CodePreview.tsx) | Resolve language from the existing file identity | Preserve all 12 code extensions and existing highlighting coverage. Keep static highlighting for formats awaiting parity. |
| [Text](../src/renderer/src/pages/workspace/previews/renderers/TextPreview.tsx) | Text by default, known configuration languages by extension | Preserve MIME fallbacks and the search result's starting offset and line. A search excerpt may arrive through this route even for another file type. |
| [Markdown](../src/renderer/src/pages/workspace/previews/renderers/MarkdownPreview.tsx) | Rendered view by default and a read-only Source tab for complete ordinary files. Use text for paged fragments. | Preserve rendered Markdown, Skill metadata disclosure, attachment resolution and the package note's mixed literal/Markdown `renderPage`. Keep search landing on the matched view. |
| [FASTA](../src/renderer/src/pages/workspace/previews/renderers/FastaPreview.tsx) | Text with long unbroken sequences wrapping | Preserve copy and selection across visual wraps. No sequence transformations. |
| [PDB](../src/renderer/src/pages/workspace/previews/renderers/PdbPreview.tsx) | Text for the paged fallback | Retain the structure viewer and fixed-column data. |
| [Molecules](../src/renderer/src/pages/workspace/previews/renderers/MoleculePreview.tsx) | Text on Source and paged fallback for MOL/SDF/SMI/SMILES/RXN | Retain the drawing, toggle, record count notice and reaction rendering. |

Check indirect entry points via the [registry](../src/renderer/src/pages/workspace/previews/preview-registry.tsx).
In particular, [archive HTML](../src/renderer/src/pages/workspace/previews/PackageAttachmentArchivePreview.tsx)
is forced through Code and must stay inert. Resolve its syntax from the filename.
Package introduction HTML keeps its dedicated frame. Notebook files take precedence over
generic JSON despite the `.ipynb` mapping. Search, attachments, history and compute output
must retain their existing permissions and resource identities.

The export dialog added in `488585de3` reuses [FilePreviewDialog](../src/renderer/src/pages/workspace/FilePreviewDialog.tsx).
Keep its attachment previews read-only with Add to chat and reading context disabled. Test
pending attachments, imported ZIP members and replacing an attachment with one of the same
name. Use the host's attachment and member identity. Release the preview resource on close
without losing the export selection, introduction draft or its undo history.

### Markdown reading and editing

The current editor loads `markdownLanguage` and styles tokens. It leaves `#`, `**` and link
destinations visible. Rendering belongs to [AgentMarkdown](../src/renderer/src/components/streamdown/AgentMarkdown.tsx)
or the existing package-specific renderer. No second Markdown parser or WYSIWYG plugin is
needed. Users switch explicitly between source and preview.

| Where | Initial view | What switching does |
| --- | --- | --- |
| Ordinary complete Markdown file | Rendered | Source shows the original loaded text without another read. Keep per-view scroll positions. Hide the inactive view from selection, search and keyboard focus. |
| Managed Markdown edit | Source | Preview renders the latest accepted unsaved draft on entry. Return to the mounted editor with selection, scroll and undo intact. Save always uses the source draft. |
| Skill Write | Source | Add Preview inside Write. Keep Upload as an import action. Use the same body extraction as save, show metadata separately, preserve literal content outside import mode and never silently discard malformed frontmatter. |
| Skill conflicts | Read-only source on both sides | Allow switching both panes together to rendered bodies. Keep each side's metadata, references and revision identity distinct. Keep the existing [detail page](../src/renderer/src/pages/settings/SkillDetailView.tsx) rendered by default. |
| Package introductions | Existing mode | Reuse the existing preview switch, resource picker, link and media policies. No extra reader or duplicate resource fetch. |

Render on entering Preview and refresh from accepted changes while visible. Avoid rendering a
hidden preview per keystroke. Never replace source with generated HTML or auto-save on toggle.
Keep existing resource and media restrictions. If rendering fails, return to recoverable source.
For incomplete inputs, keep the existing fragment policy. An isolated page can start inside a
fence. Test headings, lists, fenced code, links, malformed metadata, IME and unsaved edits.

### Editing and standalone source

| Priority and entry | Work | Acceptance condition |
| --- | --- | --- |
| First release · [Managed file editing](../src/renderer/src/pages/workspace/PreviewFileSurface.tsx) | Replace only the text textarea. Drive the editor with the full inspected text and the existing draft. | Preserve autofocus, saving lock, dirty guard, cancel, retry identity, copy draft, conflict handling and restoring unchanged historical text as a new version. PPTX and image paths remain independent. |
| First release · [Scheduled tasks](../src/renderer/src/pages/workspace/schedules/ScheduleDialog.tsx) | Use code editing for `run_script` in Python/R/Shell and a read-only view for a finished script. | Keep message instructions as a normal field. Preserve validation, field focus, pending/disabled state, conflict recovery and exact submitted code. Changing language reconfigures the same draft. |
| First release · [Skill editor](../src/renderer/src/pages/settings/SkillEditor.tsx) | Use Markdown for Write and read-only serialized documents for the two conflict panes. Include YAML frontmatter styling in import mode. | Keep description/name fields, reference lists, upload/drop, import budgets, metadata synchronization, save and leave protection. Typing a delimiter alone must never start import mode. |
| Later · [Notebook terminal](../src/renderer/src/pages/workspace/NotebookPreview.tsx) | Pilot a compact input only after a separate keyboard and sizing review. | Preserve Python/R draft scope, prompt, up to eight variable suggestions, mouse selection, arrows, Escape, Tab/Enter acceptance, Enter submission, Shift+Enter newline, IME and disabled state. Retain the textarea until all pass. |

The [edit allowlist](../src/shared/managed-file-versions.ts) contains 22 extensions. The
[preview map](../src/renderer/src/pages/workspace/preview-support.ts) has no explicit route
for `.cfg`, `.sql` or `.zsh`. MIME fallback may still apply. Add explicit routes in a separate
reviewed change with preview, thumbnail and search tests if those gaps should be closed.
Conversely, `.htm`, `.html`, `.tex`, `.bib` and `.bibtex` are outside that edit allowlist.
HTML editing for a package introduction has its own contract. A language mapping cannot grant
write access. Keep `inspect.canEdit` and the [version service](../src/main/managed-file-versions/service.ts)
authoritative, including the 2 MiB encoded limit, UTF-8, NUL, filename and project checks.

### Additional read-only integrations

| Surface | Decision and reason |
| --- | --- |
| [Provenance](../src/renderer/src/pages/workspace/ArtifactProvenancePanel.tsx) and [last compute cell](../src/renderer/src/pages/workspace/ComputeCellPreview.tsx) | Use bounded read-only views for generated code, linked runs and expanded last cells. Preserve original copy, error lines, truncation and stable content across metric polling. Keep the compute highlighting limits of 8,000 characters and 200 lines. |
| [NotebookCodeBlock](../src/renderer/src/pages/workspace/notebook-code.tsx), [run list](../src/renderer/src/pages/workspace/NotebookRunList.tsx), [saved notebooks](../src/renderer/src/pages/workspace/previews/renderers/NotebookFilePreview.tsx) | Use the read-only editor for visible history, pending code and saved code cells. Retain output/Markdown renderers. Bound live views by viewport, preserve row height, reading anchors, error lines and exact copy. Keep the 100-cell and 10 MiB saved-notebook limits. |
| [Tool code](../src/renderer/src/pages/workspace/WorkspaceToolCodeBlock.tsx), [permissions](../src/renderer/src/pages/workspace/PermissionApprovalControls.tsx), [tool details](../src/renderer/src/pages/workspace/WorkspaceToolDetailsRow.tsx), [compute approval](../src/renderer/src/pages/settings/ComputeApprovalDialog.tsx) | Pilot explicit code review first. Preserve verbatim copy, warning lines, focus, disclosure, raw fallback, approval scope and the outer conversation position. Numbered tool code virtualizes above 300 lines. Keep compact inline commands static. |
| [Mermaid source](../src/renderer/src/components/streamdown/mermaid-view-toggle.ts) | Mount a reader when Source is opened. Keep the original SVG mounted, update the reader only for its current fence, and dispose on close, replacement or unmount. Preserve copy, download, fullscreen, language badge and error-source access. Keep ordinary [streaming fences](../src/renderer/src/components/streamdown/AgentMarkdown.tsx) lightweight. |
| [Interactive replay](../src/renderer/src/pages/workspace/replay/ReplayStage.tsx) and [evidence](../src/renderer/src/pages/workspace/SessionReplayEvidence.tsx) | Reuse the Notebook reader for interactive runs. Use read-only source for code resources and opened text/code evidence. Preserve excerpt boundaries and notices. Key by replay, step and resource/run. Seek cancels stale loads. Keep canonical capture/export static, deterministic and light, without changing frame readiness or timing. |
| [Stored literature metadata](../src/renderer/src/pages/literature/LiteratureSources.tsx), [execution context](../src/renderer/src/pages/workspace/ExecutionContextDetails.tsx), [comparison policy](../src/renderer/src/pages/workspace/ScientificComparison.tsx) | Use read-only JSON when the disclosure opens. Reuse existing formatted strings, preserve schema checks, redaction and focus, and release on collapse. Never re-fetch raw records or enable edits. |
| [Skill marketplace README](../src/renderer/src/pages/settings/SkillMarketplace.tsx), compute host details, Specialist instructions, project prompts and memory notes | Keep prose fields and overviews. Reconsider only when a surface explicitly edits or displays a source document. Rendered Skill details remain Markdown. |
| Diff surfaces | Use the three read-only adapters below. Keep the existing comparison algorithms and data contracts. |
| Other controls | Keep the chip-based composer, ordinary forms, connector arguments and secrets, PDF notes, annotations, PPTX text, tables, thumbnails, stdout/stderr, terminal logs, runtime diagnostics and portable replay/film assets on their existing controls. |

For Notebook history, the outer list currently virtualizes above 16 runs and expands during
window find. Keep the outer list in charge of vertical scrolling. Render fixed-height
placeholders from measured rows outside the viewport, reuse the deferred static renderer for
native find and avoid creating an editor per run during expansion. For saved notebooks use
visibility tracking even when the outer list renders all cells. Verify that live view count
scales with visible rows and returns to baseline on close. Do not mark this step complete if
only the selected detail uses the reader.

### Diff feasibility and acceptance

Markdown offers a second presentation of managed version data. For each input contract,
use one read-only view with a map from editor lines to original positions. Keep display labels and omission
widgets out of selectable source. Use decorations for changes and a custom gutter for
non-contiguous coordinates. Copy from the original payload using the row map. Keep narration
of insertions and deletions accessible without relying on color.

| Input | Integration to evaluate | Required evidence |
| --- | --- | --- |
| [Unified Git patch](../src/renderer/src/components/diff-viewer.tsx) | Keep `parsePatch` and the outer disclosure. Project the received hunks into one reader, using old numbers on deletions and new numbers otherwise. Preserve independent highlighting of each side. | Multiple hunks, non-1 starts, missing final newline, omitted counts, malformed and oversized raw fallback. Never infer missing lines or add a trailing omission. |
| [Tool edit](../src/renderer/src/pages/workspace/WorkspaceToolDiffBlock.tsx) | Project old and new excerpts in their current order with removal/addition gutters. Preserve the compact height and outer scroll. | Missing old text, insert-only and delete-only edits, blank lines, horizontal scroll. No invented file coordinates or whole-file diff. |
| [Managed versions](../src/renderer/src/pages/workspace/ManagedVersionDiffContent.tsx) | Project existing structured rows and inline segments into a reader. Keep omission widgets, BOM, CR/LF/CRLF and final-newline indicators outside normalized text. | Verify format-only changes, partial results, exact version pairing, character-level spans and the existing output limits. |
| Markdown semantic comparison | Keep [semantic blocks](../src/renderer/src/pages/workspace/managed-version-diff-presentation.ts) as the default. Add a read-only Source diff switch backed by the same version result. Use the source view for unrenderable segments. | Links, tables, fenced code, mixed additions/removals, omitted context and render failures. No extra reads, synthetic change tags in source or hidden differences. |

Do not add `@codemirror/merge` for partial or precomputed diffs. Reconsider it only for a
future two-complete-document comparison. Ship each adapter after parity tests. Retain the
original comparison for a failing case and document the gap.

## 2. Shared editor changes

The current [component guide](components.md#sourceeditor) requires lazy loading, wrapping,
line numbers, a stable editing identity, caller-owned completion and validation, and zero-based
UTF-16 positions in LF text. Preserve those defaults. Document any approved compact or
fixed-column exception in that guide and [design.md](design.md) before using it.

### Component contract

- Keep one `SourceEditor` with a typed read-only wrapper for source views. Allow omitted
  `onChange` only for a statically read-only viewer. Editable consumers always provide it,
  including during temporary locks. Keep the transaction guard and `replaceRange` protection.
  A temporary save lock must preserve history. A permanent viewer can omit history and edit keys.
- Extend the language union through a small, explicit loader map. Name normalization accepts
  known aliases and extensions. A recorded runtime or explicit host language takes priority
  over filename and MIME hints. A partial page forces plain text. Keep file routing independent.
- Use `Compartment` to switch syntax, presentation and decorations in place. On external resets
  reapply all active settings. Ignore late imports for an old document or language. Lazy-load
  the **consumer** as well as grammar chunks because the preview registry imports common
  renderers eagerly. A grammar failure leaves plain editing available. A component chunk failure
  offers a static reader or native field bound to the same draft and an explicit retry.
- Add a small set of named decorations for ranges and whole lines (warning, error, search,
  active match, annotation and bookmark). Assign an owner per layer so clearing search leaves
  warnings intact. Keep the existing `warnings` API working. Add `revealLine` and
  `revealRange` with optional focus and no selection change for passive navigation.
  Current `selectRange` focuses and replaces the selection. Resolve absolute line numbers via
  `firstLine`, validate bounds and scroll only the editor.
- Add host hooks for focus, paste intent and viewport changes as needed. A paste hook receives
  plain text and the pre-paste selection. Skill import applies only to an empty document or
  full selection with recognized frontmatter. Handle it once, preserve normal partial paste,
  and test undo of text and derived fields together. Upload/drop is an explicit replacement.
- Attach names, descriptions, invalid/required and read-only state to the inner content element.
  A contenteditable element does not inherit native textarea validation, label activation, maxlength or
  disabled fieldset behavior. Wire the host's validation and focus explicitly. Distinguish
  disabled input from a selectable reader. Use a bounded height or flex parent with
  `min-height: 0` and one scrolling area. Avoid viewport-sized editors inside forms.

| Profile | Recommended defaults |
| --- | --- |
| Document reader | `EditorState.readOnly=true`, `EditorView.editable=false`, accessible name, focusable content via `tabindex="0"` for standalone readers, line numbers and wrapping, no autofocus, replacement, history or automatic completion. |
| Document editor | Preserve current history, selection, composition handling and warning marks. Enable placeholder and search. Keep Markdown/HTML resource picker keys under the package owner. No autoformat or trimming. |
| Code/script editor | Document editor plus bracket matching, language-aware indentation and inline diagnostics for eligible complete drafts. Start with four spaces for new Python scripts and two for JS/TS/JSON/YAML. Preserve existing whitespace and use detected indentation where reliable. Tab moves focus by default. |
| Review / fixed columns | Reader plus warning/error lines and internal reveal. Never fold approval evidence. Allow horizontal scrolling for column-sensitive data or code after documenting the wrapping exception. No repeated focus stops in passive lists. |
| Diff reader | Read-only source with custom gutter, added/removed ranges and omission widgets. No edit, revert, merge or diagnostic actions. |
| Terminal experiment | Compact growth with a height cap, no gutter, one host-owned completion list and submit handler. This requires a component-guide exception. Keep it isolated from file shortcuts. |

### Packages and configuration

The [manifest](../package.json) already declares CodeMirror state, view, commands, language,
HTML, Markdown and Lezer highlight. The [lockfile](../package-lock.json) also contains JS,
CSS, autocomplete and lint transitively. Declare any package imported directly in the root
manifest using the project's pinned-version convention. Check the resolved lockfile for a
single compatible state/view graph. Schedule dependency changes with the first consumer of each package.

| When | Package or API | Configuration |
| --- | --- | --- |
| Foundation | Existing `@codemirror/view`, `state`, `commands`, `language` | Use `placeholder`, `Decoration`, `gutterLineClass`, `EditorView.updateListener`, `EditorState.tabSize`, `indentUnit` and `bracketMatching()`. Keep history and keymaps explicit. Avoid adding the umbrella setup. |
| Source navigation | Add `@codemirror/search` | Provide an explicit localized find action, next/previous and absolute line navigation. Limit replacement to writable documents. Search the displayed slice or complete edit buffer, label the scope and translate absolute line numbers. Do not install the entire default keymap. |
| JSON pilot | Add `@codemirror/lang-json` | Use syntax coloring in readers and inline diagnostics in complete editable JSON. Keep the existing full-document validation. Never parse/re-serialize the file for display or validate a partial page as a whole document. |
| Code and scripts | Add `@codemirror/lang-python`, promote `@codemirror/lang-javascript` and `@codemirror/lang-css` to direct dependencies | Set `javascript({typescript, jsx})` flags for JS, JSX, TS and TSX. Python for PY, JS for the JavaScript REPL. Use the current HTML/Markdown loaders for existing documents. |
| R, shells and legacy formats | Add `@codemirror/legacy-modes` with `StreamLanguage.define` from the existing language package | Load individual modes for R, shell (sh/bash/zsh), PowerShell, TOML, properties (INI) and stex (TeX). Honor recorded PowerShell runtime even under a Bash kernel label. Keep the historical fallback. Use text for ambiguous CONF/CFG/CONFIG and unknown formats. |
| Configuration and Skill files | Add `@codemirror/lang-yaml`, `@codemirror/lang-xml`, `@codemirror/lang-sql` with their consumers | YAML/YML, XML and SQL. For imported Skills use `yamlFrontmatter({content: markdownLanguage})`. The existing Skill parser remains authoritative. Load configured fence languages lazily only where needed. |
| Highlighting gaps | Existing Shiki and plain text | Keep BIB/BIBTEX on the static path until parity. For Mermaid, expose existing Shiki token ranges as editor decorations after verifying text equality. Fall back to unstyled source in the same reader. Test TeX, R and Shell. Use text for FASTA, PDB, molecular data, logs and unknown files. |
| Excluded | Automatic pairing | Do not register `closeBrackets()` or its keymap. Keep `bracketMatching()` for visual feedback. Do not promote autocomplete for pairing. Test typing a single opening delimiter, quote, Backspace and IME. Preserve independent resource and variable pickers. |
| First release · inline diagnostics | Promote `@codemirror/lint` 6.9.8 to a direct dependency | Load `linter()` only for eligible editable documents. Use a 750 ms idle delay. Omit `lintGutter()`, the automatic panel and global lint key bindings. |
| Later refinements | Existing language folding APIs | Consider `foldGutter()` for complete structured files only. Defer generic suggestions, LSP, formatters and remote language services. |

Use the [CodeMirror reference](https://codemirror.net/docs/ref/) for the extension APIs,
[language loader mappings](https://github.com/codemirror/language-data/blob/main/src/language-data.ts)
for modes and aliases, [YAML support](https://github.com/codemirror/lang-yaml) for frontmatter
and the [maintainer's read-only focus guidance](https://discuss.codemirror.net/t/editable-of-false-with-ctrl-a/5642)
for keyboard testing. Verify against the versions pinned during implementation.

### Inline syntax diagnostics

**Selected configuration** · Use the inline features of variant B from the [build comparison](#diagnostic-build-cost).
Show a localized inline underline and an accessible message at a verified range. Provide
keyboard access to the message without moving the caret during typing. Existing warning
markers, including package resource warnings and Notebook error lines, retain their own
appearance and lifecycle.

| Context | First-release behavior |
| --- | --- |
| Complete editable JSON, Python, JavaScript, JSX, TypeScript and TSX | Enable inline errors after the correct grammar has loaded and the parse covers the accepted document. Check syntax only. JSON keeps its existing validation and error surfaces. |
| Editable Skill frontmatter | Use the existing import parser only when it supplies a dependable location in a recognized metadata block. Otherwise keep host validation. Preserve Markdown body content and import semantics. |
| Markdown prose, package introductions, HTML, CSS, other configuration formats, SQL, R and shell modes | Keep existing highlighting, warnings and validation. Add further providers only after language-specific fixtures establish reliable positions and messages. |
| Read-only views, archived or finished scripts, previews, partial pages, diffs, review, replay and terminal input | Do not start a diagnostic provider. Existing read-only notices and risk indicators remain visible. |

1. The host selects the profile and identifies a complete document. Load the provider only
   when eligible. A temporarily locked or hidden editor pauses work without losing history.
2. Schedule after 750 ms of inactivity following an accepted edit, initial load or language
   change. Wait for IME composition to finish. Skip rejected transactions. If the syntax
   tree is incomplete, resume when the current tree is ready without forcing a synchronous
   full parse on the input path.
3. Bind results to the document, language and accepted revision. Invalidate stale marks and
   ignore late results after edits, undo/redo, switches or disposal. Validate LF-normalized
   UTF-16 ranges, including zero-width errors at end of file. Never guess a location from
   an unstructured error message.
4. When a provider fails or a range is uncertain, omit that diagnostic and preserve editing,
   selection and the host's own errors. Lint cannot rewrite text, mark a draft dirty, trigger
   execution or block saving, submission or export. Existing business validation still applies.

### Diagnostic build cost

Measured on macOS with Node 24.22.0, Vite 7.3.7 and `@codemirror/lint` 6.9.8. An isolated
archive of `6ae0751aa` reused a copy of installed dependencies with a matching lockfile.
After `npm run build:packages`, each variant ran `npm run build:web:compiled` and
`electron-vite build` in the same directory. A was unchanged. B registered
`linter(source, {delay: 750})` in the existing lazy editor. The sample source collected
`syntaxTree(view.state)` error nodes as ranges with a generic message. C also registered
`lintGutter()`. Only the temporary editor file differed. This measures a working import path
and a minimal diagnostic adapter. The probe did not test diagnostic accuracy.

| Production JS compared with A | Raw increase | gzip increase | Editor chunk before → after (raw bytes) |
| --- | ---: | ---: | ---: |
| Desktop B · inline | 52,209 B | 12,662 B | 615,265 → 667,474 |
| Desktop C · inline and gutter | 58,016 B | 13,999 B | 615,265 → 673,281 |
| Web B · inline | 29,493 B | 9,574 B | 289,005 → 318,498 |
| Web C · inline and gutter | 32,447 B | 10,536 B | 289,005 → 321,452 |

The table sums emitted JS per target, compressing each file separately with Node gzip level 9.
The gutter alone adds 5,807 B raw on Desktop and 2,954 B on Web over B. Only
`PackageNoteEditor` contains lint markers in B and C. Its own gzip increases are 12,664 /
13,939 B on Desktop and 9,412 / 10,360 B on Web. Changed file references affect compressed
totals slightly. The static JS graph from `index.html` is unchanged in raw bytes across all
three variants (Desktop 7,415,096 B, Web 877,028 B). The editor is outside both static graphs.
No startup timing, network traffic or installer delta was measured. Remeasure after moving
the editor to a shared chunk.

The [lint extension](https://codemirror.net/docs/ref/#lint.linter) presents results from a
diagnostic source. Costs above exclude additional grammars, translations, language-specific
validators, type checking, ESLint and language servers. The production implementation will
load diagnostics separately from read-only consumers. Verify the resulting chunk graph again
because the probe linked diagnostics directly into the existing lazy editor.

## 3. Compatibility gates

### A. Paged source and identity

Keep the existing default 1 MiB byte read and 2,000-line display slice. Pass only the visible
slice to the reader with `firstLine = startingLineNumber + slice * 2000`. Preserve the pinned
resource, previous-page last slice, byte labels, both continuation flags, NUL display cleanup
and the partial-context notice for code. An incomplete byte page or interior display slice
cannot infer its initial syntax state. Keep plain text there. Preserve the current 256 KiB
[highlighting budget](../src/renderer/src/pages/workspace/HighlightedCodeLines.tsx) as a
conservative starting point for viewers and measure single-line files separately. This is
independent of the edit admission limit.

Use the resource key, generation, byte-page identity and slice index for read-only identity.
Restore scroll and selection only for the same resource and page. Do not retain a mounted
preview per page. A writable session uses the logical file, chosen base and an edit-session
identifier. Typing, save-in-progress, theme, picker state and a newer remote head cannot
change that ID. Preserve the mounted editor through temporary tab switches within the session.

### B. Selection, search and existing records

[PreviewTextAnnotationSurface](../src/renderer/src/pages/workspace/previews/PreviewTextAnnotationSurface.tsx)
uses live DOM ranges. [Text anchors](../src/renderer/src/pages/workspace/annotations/text-annotation-range.ts)
concatenate text nodes, which can include old gutters and controls. [SearchFilePreview](../src/renderer/src/components/global-search/SearchFilePreview.tsx)
passes byte offsets and starting lines, while [SearchContentHighlight](../src/renderer/src/components/global-search/SearchContentHighlight.tsx)
observes DOM changes. CodeMirror mounts a viewport. A DOM scan can silently miss off-screen
matches or confuse repeated quotes.

1. Capture legacy fixtures before migration, including a second occurrence, cross-line text,
   blank lines, a paged bookmark and two versions with identical quotes. Separate raw bytes,
   LF-normalized UTF-16 offsets and absolute lines. Never add a byte offset to a JS index.
2. Give source views an adapter for the displayed text, forward/backward selection, quote,
   context, decorations, reveal and visible geometry. Use document offsets for matching and
   transient DOM geometry for menus. Remeasure on scroll, resize and viewport changes.
   Preserve the existing PDF and rendered Markdown paths.
3. Match saved records against project/file/version first, then quote, surrounding context
   and occurrence. Test old and new records in both directions. Where legacy offsets are
   ambiguous, retain the old view or show the existing missing-target state. Never silently
   move a mark to the first match or rewrite persisted data. A page-two mark returns when its
   page is displayed. Do not fetch the entire file to find it.
4. For global search reuse `findSearchMatches` on the source string, decorate and reveal the
   first hit without stealing focus. Skip the editor subtree in the DOM observer. Until this
   path passes, keep `presentation="search"` static, including JSON and scientific routes
   that currently forward only some props through the registry.
5. [Electron](../src/main/windows.ts) intercepts Mod-F before the renderer. Preserve the
   window overlay and browser shortcuts. Test an off-screen hit and two panes end to end.
   For read-only views, use the existing bounded static body while native window find is
   active if needed. Restore position on close. For editable documents provide model-based
   local search without unmounting the editor. Resolve any loss of native find coverage
   before rollout. Never claim cross-page results from a slice search.

### C. Editing and performance

- Normalize both baseline and draft to LF at the managed editing boundary. Inspection returns
  decoded text that may contain CRLF. Comparing it with a normalized draft can leave the file
  dirty after undo. Keep original format metadata and let the service restore BOM/newlines.
  Preserve intentional final newline changes. Compare saved bytes after reopen.
- Preserve `basedOnVersionId`, `expectedHeadVersionId` and the existing operation ID on an
  identical retry. A new head during a save must leave draft, cursor and undo history usable.
  Never save the truncated preview. Only an accepted transaction updates the controlled value.
- Measure cold load, lazy chunks (raw and gzip), first usable input, typing latency near
  2 MiB, retained views, scrolling and memory. The current editor serializes the full
  document for each accepted change. Keep persistence and expensive checks out of the
  keystroke path. Compare against the same fixtures and build settings on the base commit.
  Defer switching a surface if a regression is reproducible or a pre-existing budget fails.
- Use local theme tokens, both color schemes, forced colors, keyboard-only navigation and
  translated accessible names. Localize any new controls and CodeMirror phrases through the
  existing eight catalogs. Verify no new editor or language code enters cold app startup.

## 4. Delivery sequence

Each step can ship independently after its prerequisites. Keep a per-host fallback during
migration. Roll back only the affected body without changing data or resetting an active
draft. Remove an old path only after its last consumer and compatibility tests are accounted for.

| Step | Depends on | Deliverable and exit test |
| --- | --- | --- |
| 0. Baseline | Implementation base | Record the commit and recheck the inventory, dependency versions and chunk graph. Capture real Electron and Web fixtures for the gates above. Record startup chunks, large file timings, Notebook history, source copying, old anchors and conflict recovery. |
| 1. Shared surface | 0 | Typed reader, lazy loader, named decorations, focus/validation hooks, scoped navigation and the inline diagnostic provider for eligible editors. Test eligibility and isolation. Prove behavior in the existing introduction editor, including temporary locks, IME, rejection, preview toggling and failed imports. |
| 2. Raw JSON and metadata | 1 | Start with complete JSON and Plan raw bodies. Add the three bounded JSON disclosures. Test invalid JSON, delayed reads, collapse/reopen, redaction, independent panes and absence of lint in readers. Extend to paged JSON, PDB and molecule fallbacks after page tests. |
| 3. Managed drafts | 1 | Migrate the text branch, Markdown draft preview and required language loaders. Enable verified JSON, Python and JS-family syntax checks. Verify 22 extensions by table-driven tests, read-only reasons, byte round trips, leave guards, conflicts and retries. This can proceed independently of the annotation adapter. |
| 4. Script and Skill forms | 1 | Land scripts and Skills as separate changes. Check Python diagnostics, clearing when switching to R/Shell, and Skill frontmatter fallback. Verify language changes, disabled fields, finished tasks, paste/import, Markdown Preview, metadata and synchronized conflict panes. Each change retains the ordinary prose fields. |
| 5. Remaining file views | 2 + gates A/B | Land selection/bookmark and search adapters before enabling Code, Text, HTML, FASTA, complete Markdown Source and paged Markdown. Include archive HTML, export attachments, reopened versions and search previews. Confirm all eight default bodies or record explicit format fallbacks. |
| 6. Notebook, provenance and review | 1 + gates B/C | Start with single-block provenance and risk review. Migrate live, pending and saved code cells with bounded mounts. Verify history scrolling, find, exact copy, error navigation and unchanged outer scroll. |
| 7. Mermaid and replay | 1 + 6 for shared run cells | Migrate Mermaid source, interactive replay code and opened evidence. Check repeated toggles, rapid seek and scene replacement. Compare capture frames with the baseline. |
| 8. Diff evaluation | 1 + gates B/C | Test patches, tool edits, managed versions and Markdown source/semantic switching separately. Record parity by fixture before enabling each adapter. |
| 9. Terminal experiment | 1 + 6 | Evaluate compact input independently of the read-only migration. Gate on keyboard, completion, IME, disabled state and reliable command submission. |

Steps 2–4 can progress independently after step 1. Test each against the same baseline.
Keep Shiki for retained consumers. Changes to file extension routing remain separate from
editor adoption.

**Release criteria**

- Record which surfaces migrated, which retained a fallback and why. Confirm that existing
  read/write permissions, saved bytes, undo and accessibility remain intact.
- Compare isolated Desktop and Web results with step 0. Report editor and diagnostic chunks
  separately, including the static import graph. Verify that a read-only session does not
  request the diagnostic module. Record typing latency near the edit limit and peak live
  views on long histories. Investigate regressions before enabling the affected surface.
- Capture real Electron and Web screenshots for each migrated path in both themes. Include
  a syntax error before and after correction, a read-only view, Markdown preview and a save
  conflict. Attach test results and disclose any untested platform or outstanding failure.

### Verification during implementation

Register new files and tests in the [module impact records](../scripts/ci/module-impact/)
alongside their owners. Start with `renderer_ui`, `renderer_package_import_surfaces`,
`workspace_previews`, `workspace_preview_composition`, `renderer_global_search`,
`workspace_schedules` and `settings_extension_presentation`. Later steps also touch
`workspace_notebook`, `workspace_tool_blocks`, `page_literature`,
`workspace_reproducibility_surfaces`, `renderer_streamdown`, `session_replay`,
`renderer_shared_components` and `workspace_version_workflow`. Derive the final Test Impact Set from the
actual changes using [testing.md](testing.md#final-local-test-impact-set).

| Test group | Existing starting points and required additions |
| --- | --- |
| Core and package | `SourceEditor.test.tsx`, `PackageAttachmentSelection.test.tsx`, `e2e/session-package.spec.ts`. Add read-only paste/drop/undo rejection, focus, external replacement and racing language loads. Reuse export-dialog tests for ZIP previews and preserving the draft on close. |
| Inline diagnostics | Add provider and `SourceEditor.test.tsx` cases for eligible and excluded profiles, debounce, IME, rejected edits, delayed grammar loading, stale results, EOF, emoji and CRLF. In Electron and Web, correct an error, undo and redo, switch language and verify the marker follows the accepted draft. Confirm errors leave save policy unchanged and no dedicated lint gutter or automatic pairing appears. |
| Views and navigation | `SourcePreview.test.tsx`, `preview-pagination-contract.test.tsx`, `JsonPreview.test.tsx`, `PlanJsonPreview.test.tsx`, `PreviewTextAnnotationSurface.test.tsx`. Exercise 1,999/2,000/2,001 lines, a one-line file over 1 MiB, split UTF-8, CRLF, emoji, trailing blanks, missing and repeated quotes, previous-page navigation and stale version isolation. |
| Managed editing | `PreviewFileSurface.test.tsx`, `e2e/browser/preview-edit-recovery.spec.ts`, `e2e/workspace-files.spec.ts`, `e2e/workspace-pane-regressions.spec.ts`, `e2e/markdown-publication-policy.spec.ts`. Test exact encoded limit and limit + 1 byte, BOM, dirty-after-undo, conflict undo/redo and idempotent retry. |
| Forms | `ScheduleDialog.test.tsx`, `e2e/browser/session-schedules.spec.ts`, `SkillsPanel.render.test.tsx`, `SkillEditLoader.render.test.tsx`, `e2e/browser/settings-close.spec.ts`. Test partial versus whole paste, malformed YAML, dirty dismissal, focus return and narrow dialogs. |
| Structured records | `LiteratureSources.test.tsx` and new disclosure cases for execution context and comparison policy. Check empty, large and redacted records. |
| Comparisons | `diff-viewer.test.tsx`, `ManagedVersionDiffContent.test.tsx`, `ManagedVersionDiffContent.fallback.test.tsx` and `managed-version-diff-presentation.test.ts`. Exercise tool excerpts, clipboard boundaries, annotation restoration and theme changes in `WorkspaceToolDetailsRow.render.test.tsx`, `e2e/browser/source-diff.spec.ts` and `e2e/workspace-files.spec.ts`. |
| Notebook, Mermaid and replay | `WorkspaceToolCodeBlock.test.tsx`, `e2e/notebook-run-list.spec.ts`, `e2e/notebook-panel-performance.spec.ts`, `e2e/mermaid-block.spec.ts`, `e2e/replay-stage.spec.ts` and `e2e/session-replay-notebook.spec.ts`. Assert exact copied source, focus on off-screen risk lines, unchanged outer scroll, no accidental submission and bounded live views. |

Replace textarea-only assertions (`toHaveValue`, `selectionStart`, `setSelectionRange`) and
static DOM row counts with model and user-visible assertions. Generalize the
[existing unit helpers](../src/renderer/src/components/source-editor/test-helpers.ts).
Use real keyboard, clipboard, navigation and saved-byte checks in E2E. Capture both themes,
paged source, selection reveal and conflict recovery in isolated test data. Do not infer
complete content from mounted `.cm-line` elements.

Run the relevant commands below during implementation.

```sh
npm run test:module -- renderer_ui
npm run test:module -- workspace_previews
npm run typecheck:web
npm run lint
npx vitest run src/renderer/src/i18n/resources.test.ts
npm run build:e2e
npm run test:e2e -- e2e/workspace-files.spec.ts e2e/workspace-pane-regressions.spec.ts e2e/search-file-navigation.spec.ts e2e/find-overlay.spec.ts e2e/renderer-startup-dependencies.spec.ts
npm run test:e2e:browser -- e2e/browser/preview-edit-recovery.spec.ts e2e/browser/session-schedules.spec.ts e2e/browser/settings-close.spec.ts
```

The diagnostic size measurements come from earlier isolated builds. This plan makes no
application changes. Functional tests, screenshots and runtime performance checks are
deliverables of the implementation steps above.
