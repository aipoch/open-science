# Source editor migration verification

The [migration plan](source-editor-migration-plan.md) describes the original inventory and
acceptance criteria. The baseline for this checkout was `6ae0751aa`. This change is internal
to the Desktop and Web renderers. It adds no Agent capability, CLI command, MCP tool, IPC
operation, storage field, file route or write permission. The version service remains
authoritative for encoding, admission, size limits and version writes.

## Decisions by step

| Step | Result | Self-check |
| --- | --- | --- |
| 0 | Built Desktop and Web baseline assets in isolation. | Ran the original Markdown edit and conflict journeys and the 1,000-run Notebook benchmark. |
| 1 | Added lazy editable and read-only surfaces, model navigation, language loaders and localized inline errors. | Confirmed one resolved CodeMirror state/view tree. Checked edit rejection, temporary locks, external replacement, page-relative navigation, warning decorations, undo and redo. |
| 2 | JSON, Plan raw data and three expandable JSON records share the reader. | The host owns formatting and redaction. Invalid input stays literal. Collapsing a disclosure releases its view. Readers never request the diagnostic provider. |
| 3 | Managed drafts use the existing save and conflict flow. Markdown Preview renders on demand and leaves Source mounted. | Checked the 22-extension mapping, LF baseline, retained draft, undo after conflict, identical retry parameters and existing byte limits. No extension grants editing. |
| 4 | Scheduled scripts and Skill bodies use editable source. Skill conflicts share a Source/Preview switch. | Checked Python to R diagnostic removal, disabled forms, import of recognized whole-document frontmatter, undo and dirty dismissal. Skill validation stays with the existing parser. |
| 5 | Shared previews cover Code, Text, JSON, HTML Source, FASTA, PDB, molecule and Markdown source. | The preview service still pages by bytes. Each display slice contains at most 2,000 lines. Tested repeated quotes, UTF-16 offsets, UTF-8 boundaries and off-screen search. Partial pages use plain text. Package-note render callbacks, BibTeX and native window find retain static paths. |
| 6 | Visible Notebook cells, provenance, compute cells and explicit code review use readers. | Fixed nested vertical wheel capture in passive cells. Checked bounded mounts, multi-row selection, native find, copy, focus on risk line 1,509 and outer scroll. Compact commands and output remain static. |
| 7 | Mermaid Source, interactive replay and text evidence use readers. | Checked returning to the diagram, direct seek versus sequential advance, Notebook anchors, horizontal scrolling and highlighting against the light replay canvas inside a dark host. Canonical capture keeps its static renderer. |
| 8 | Version comparisons offer read-only Source alongside the original presentation. Markdown opens in semantic view. | Same server result and version pair. Checked change spans, omitted ranges, line coordinates, BOM and line endings. A row with embedded newlines retains the original presentation. Git and tool excerpts also use the shared reader. See the follow-up below. |
| 9 | Terminal experiment only. | Host-owned completion and submission were exercised without executing commands. The production input remains unchanged. |

## Step 8 follow-up

- **8.1 · Selection.** A suffix selection ending at EOF previously included the last
  terminator. The reader restores that terminator only for a whole-document selection.
  Adjacent unterminated records still have a visible separator. Covered forward and
  reverse selections, CRLF, CR, blank lines and partial selections.
- **8.2 · Syntax.** The initial prototype allowed a removed opening comment to color
  the added code. The reader now runs the existing Shiki highlighter separately per
  side and hunk. Context feeds both lexers and uses the new side for display. Unknown
  languages, mismatched results and comparisons over 131,072 UTF-16 code units
  retain plain text with change decorations. No merge engine or new dependency.
- **8.3 · Git.** The Skill update disclosure mounts one reader when expanded. The
  adapter keeps patch parsing, addition and deletion counts, old and new line coordinates, omission
  labels and missing final newline markers. Malformed, multi-file and oversized
  patches retain their raw fallback.
- **8.4 · Tools.** Edit and Write excerpts keep their order and signs without file
  coordinates. Copy uses original line endings. New annotations use normalized source
  positions. For legacy selections spanning signs and blank placeholders, verify
  the old quote at its stored position with its context before mapping both endpoints.
  Ambiguous quotes without anchors stay unresolved.
- **8.5 · Browser and Desktop.** The Chromium fixture exercises both themes, removed
  comments, a second hunk, exact clipboard text, annotation creation, the final line,
  horizontal scrolling, wheel handoff and a failed editor download. Real Shiki tokens
  can carry the light color in `htmlStyle.color`. The reader accepts that form and
  `token.color`. Reopening a disclosure now reuses its CodeMirror style module.
  For more than 500 rows the loading state reserves space until the editor is ready.
  An import failure still exposes the static fallback.

The [browser test](../e2e/browser/source-diff.spec.ts) mounted 36 lines for 10,002
records in a 320 px viewport, with the full selection available for copy. Time from
navigation to the first visible check was 176 ms in a focused run and 390 ms in the
combined browser run. These are observations from a local fixture under different
loads. They do not establish a performance improvement.

The focused suite passed 1,442 tests in 13 files including the locale and impact
guards. Ten Chromium tests passed across the diff and draft recovery fixtures.
Two Electron journeys exercised the managed Markdown version flow and character-level
script differences after a Desktop build, using a local 60-second expectation limit.
After moving the theme definition out of the mount path the Git viewer tests were
rerun with an additional assertion on the number of registered style rules.
All four diff browser cases passed again. The final 10,002-row run showed 36 lines
at the first check (204 ms). The compiled Node, sandbox and renderer type checks,
repository lint and whitespace check passed. This follow-up used targeted tests on
macOS. It did not include full Vitest, remote CI or other operating systems.

## Remaining experiment

- **Terminal.** An isolated Chromium harness used the existing terminal key handler and a
  draft store. Arrow selection, Tab, Enter, Escape, mouse selection and submission worked.
  Synthetic composition and disabled Enter did not submit. Shift+Enter after `if True:`
  inserted four spaces following the newline. Keep the native control to preserve literal
  input, command history and the existing variable list.

## Reproduction

Run `npm run typecheck:web:compiled`, `npm run lint` and `npm test` from a prepared checkout.
The dependency change selects the full suite. For targeted reruns use the test groups in the
[plan](source-editor-migration-plan.md#verification-during-implementation) plus
`PreviewFileContent.test.tsx`, `WorkspaceToolDetailsRow.render.test.tsx` and
`renderer-startup-dependencies.spec.ts`. Rebuild the renderer before running Electron tests.
The live benchmark requires a local Python with ipykernel, `OPEN_SCIENCE_TEST_PYTHON` and
`OPEN_SCIENCE_NOTEBOOK_PANEL_BENCH=1`. Evidence files belong to isolated local test output.

## Measurements on macOS arm64

Sizes in bytes, from the production builds. The entry graph starts at script and preload
references in `index.html` and follows static ECMAScript imports. Gzip is summed per asset.
Language chunks and shared dependencies are separate from the named lazy chunks.

| Target | Baseline entry raw / gzip | Current entry raw / gzip | SourceEditor raw / gzip | Diagnostics raw / gzip |
| --- | --- | --- | --- | --- |
| Desktop | 7,415,096 / 1,557,066 | 7,417,406 / 1,557,770 | 707,786 / 175,497 | 24,099 / 6,965 |
| Web | 877,028 / 249,501 | 877,028 / 249,504 | 339,530 / 110,402 | 12,852 / 5,210 |

The editor and diagnostics are outside both entry graphs. The previous package-note
chunk included the editor. Its gzip size changed from 153,740 to 4,214 bytes on Desktop
and from 95,150 to 3,076 bytes on Web. The full editor chunk is therefore not the net
increase for an existing package-note user.

A local Chromium probe mounted each controlled input twice with 2,097,009 ASCII bytes
over 25,889 lines. Mount to focus took 8–14 ms for the text editor and 184–202 ms for
the textarea. Sixteen single-character inserts per control, each measured through the
second animation frame, took 27–36 ms and 33–75 ms respectively. These timings exclude
network, syntax parsing and the host save flow. They are indicative local measurements.

The 1,000-run live Notebook fixture mounted seven rows initially and seven after loading
all pages, matching the baseline. A MutationObserver measured at most three live editors.

The final back-to-back runs used the baseline renderer and current renderer with the
same Electron harness and isolated Python. Neither long scroll probe reported invalid
samples or long tasks.

| Local sample | Baseline | Current |
| --- | --- | --- |
| Click to first Notebook row | 649 ms | 168 ms |
| Median terminal key to next presentation opportunity with full history | 9.9 ms | 7.9 ms |
| Mounted history rows after loading 1,000 records | 7 | 7 |
| Peak live CodeMirror views in history | 0 | 3 |

The initial baseline opened in 307 ms. Two runs during concurrent work took 1,184 and
4,358 ms. A subsequent baseline attempt timed out before kernel readiness. The final
pair completed under lower load. The earlier slowdown did not reproduce consistently.
This is a functional and mounting check, with too much variation to claim a speedup.

## Original migration validation scope

- Production Desktop and Web builds, renderer TypeScript, repository `npm run lint`
  and `git diff --check` passed.
- The final combined run passed 2,013 checks in 35 files with two Vitest workers.
  It included the localization guard, module impact, preview, editor, approval, replay,
  version, settings, Notebook and annotation tests. Two earlier annotation checks were
  waiting for lazy highlighting. Both now wait for the runtime and grammar imports and
  passed in the combined run.
- Chromium passed 14 distinct journeys, including both color schemes, JSON corrections
  with undo and redo, a failed editor download, independent Markdown reading positions,
  conflict recovery, desktop and mobile Skill guards, scheduled scripts and approvals.
- Electron passed the Markdown publication and restore flow, dual-pane dirty guard, JSON
  correction and save, both comparison presentations, paged package notes, long Notebook
  history, source search navigation, Mermaid, replay and cold startup checks. The Mermaid
  rerun and additional publication and JSON checks used a local 60-second expectation
  limit after an initial SVG load exceeded 20 seconds. No repository timeout changed.
- The initial unfiltered Vitest run was stopped after finding outdated assertions and
  picking up local Playwright probes. Those probes were moved out of test discovery.
  Targeted reruns covered the observed failures. The entire suite has not been certified.
- No remote CI, Windows or Linux run. The screenshots cover representative paths. They
  do not constitute an exhaustive two-theme matrix of every format and host. Replay
  equivalence was tested across seek paths, without a historical pixel baseline.
