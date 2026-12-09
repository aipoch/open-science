# Synthesis notes

Synthesis notes arrange excerpts from several Library references alongside your own
headings and text. They reuse the existing PDF annotations and their tags; creating
or editing a synthesis note does not edit the source annotations.

## Create and arrange a note

1. Select between 1 and 50 active references in the Literature library.
2. Choose **Create synthesis note**. Review the annotations grouped by reference,
   search the excerpt text or annotation comments, and narrow the results by tag.
   You can combine a keyword with multiple tags. Select up to 100 excerpts. Changing
   or clearing a filter keeps the excerpts you have already selected. If selecting all
   current results would exceed 100, narrow the results or select excerpts individually.
3. Enter a title and save the initial selection. Shared PDF annotations appear once.
4. Write a comparison of the papers in **Overall analysis**. To discuss one excerpt,
   open its **Block actions** menu and choose **Write analysis below**. On desktop,
   hovering over or focusing the excerpt also reveals this action. Repeating it adds
   another independently movable paragraph after the previous analysis of that excerpt.
   On desktop, drag a block by its handle and release at the insertion line.
   The block menu also offers **Move up** and **Move down**, including on narrow windows.
   After removing a block, choose **Undo** to restore it alongside your other edits.
   Undo applies to the most recent removal in the current draft until you save.
5. Choose **Save** before leaving, appending excerpts, or exporting.

Open **Synthesis notes** in the Library sidebar to find a saved note by title, paper
author, or tag. Select the note title to reopen it. **Append excerpts** reuses
the candidate picker for the current Library selection. With no selection, it starts
with up to 50 distinct references in note order. A note
can contain at most 200 blocks. Storage is bounded to 2 MiB per note and 16 MiB for
all notes; a failed save keeps the previous stored revision and the editor's changes.
Canceling candidate selection ends its reference search; reopening starts a fresh search.

## Sources and snapshots

An excerpt records the annotation, bibliographic details, annotation tags, and exact
PDF attachment version as observed when added. A changed or unavailable source does
not silently replace that excerpt. Reopening or exporting checks the current source
status. Selecting the paper title and page checks the source of that excerpt and
opens the annotated page in the PDF reader.
If the original source is unavailable, the saved excerpt remains readable.

Synthesis notes belong to the local Library. Deleting a source annotation does not
delete its saved quotations in synthesis notes. To remove those quotations, remove
the corresponding excerpt blocks or delete the note. Deleting a synthesis note keeps
the original references, annotations, and tags.

## Markdown export

Open the editor’s **More actions** menu and choose **Export Markdown** to export the saved block order, headings, text, quotations,
annotation comments, tags, and readable source information including available DOI,
authors, year, and page. It does not export local file paths or claim that application
navigation links will work outside Open-Science. Exporting does not run a model.
Export uses the revision currently open in the editor. If another editor changes the
note, reopen it before exporting; a newer unreviewed revision is never substituted.
Large collaboration author lists are preserved in full within the existing byte budgets.

Notes are stored under the managed data root in `literature/synthesis-v1.json` and
follow the existing literature-directory relocation flow. Saves use revision checks
and durable file replacement. This feature adds no database schema migration and
does not add comparison extraction or Library question-answering workflows.

Source status compares the saved annotation, bibliography, and tags with their current
metadata. PDF file availability is verified by the existing preview flow when opening
the source. Shared-annotation aliases keep old excerpts navigable without changing their
snapshots; new selections must still identify the current annotation and revision.
Appending compares canonical annotation identities to avoid adding the same evidence again
after sharing merges annotation IDs. Appending only existing excerpts keeps the note's
content revision and modification time.

Source status is derived when a note is returned, rather than stored with its content.
If a source check fails, the saved note remains readable and exportable, and its status
is shown as unverified. Creating a new excerpt still requires a valid source. Old
version-1 files containing source statuses remain readable; subsequent writes omit
those derived fields.

The focused mechanism ablations can be reproduced with
`node scripts/literature-synthesis-ablation.mjs` after installing the repository's
dependencies. The runner compares the same explicit test selection against a baseline,
a comment-only control, and one mechanism changed at a time. It transforms loaded
modules without changing production files. A separate reporter records completion,
unhandled exceptions, and test-group errors; missing or invalid observations reject the
experiment. The runner writes source/test hashes, assertions, and observations to
`.scratch/synthesis-ablation/`.

The Chinese Electron journeys run independently for candidate selection and export,
reordering and recovery, and writing below an excerpt. Set `SYNTHESIS_GALLERY=1`
when running `npm run test:e2e -- e2e/literature-synthesis.spec.ts` to also capture
the Chinese gallery in `.scratch/synthesis-zh-tight-review/`.
