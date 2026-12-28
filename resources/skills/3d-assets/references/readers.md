# Research readers

Use the Artifact Version identified on the current conversation branch. Choose a reader for the material the viewer needs to inspect. Apply the user's display limits to every entry point, including search results, thumbnails and related items. Embed only the in-scope material needed for offline use.

Bind each selectable object to a stable source identifier and locator. For example, after a corrected table reorders the rows, resolve the probe by sample ID in the intended Version. Update the point, readout and source link together. If the ID disappeared or now matches multiple rows, flag the unresolved link instead of selecting the old row number.

| Material                    | What the viewer can inspect                                                                                                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Figure or photograph        | Open the original at readable resolution with its caption, axes, units and scale. Keep observations, fitted curves and reconstructions distinguishable. Link a plotted point to its source row when that relationship is known.    |
| Table or measured series    | Select a sample in the scene and show its source row, column names, units and original precision. Preserve missing values and identifiers such as `0012`. Keep the selection tied to its source record after sorting or filtering. |
| Notebook result             | Show the relevant cell with its saved output, including errors or truncation. Expand an excerpt from a data file only when its Version, columns and distinguishing rows match the run.                                             |
| Paper, report or derivation | Open the cited page or section with its attribution. Identify the material available when the Session supplies only an abstract, excerpt or citation.                                                                              |

Use a parser that handles quoted fields, embedded newlines and a leading byte order mark for CSV or TSV data. Keep the original text for display and use typed values for numerical sorting. If only an image is available, show it and identify the missing underlying measurements.

Render imported text as text and sanitize rich markup before display. Keep reader scrolling, typing and selection independent of camera movement. Pause any playback that would change the sample under inspection. When the reader closes, restore the camera, selected record and prior play or pause state.

## Prepare the selected material

Use [evidence.mjs](../scripts/evidence.mjs) in the separate authoring directory. These functions prepare display values. Review every returned page before adding it to a published record.

- Give records their own stable IDs. Add `links: ['figure-2', 'measurements']` to connect a passage or citation to related records. Provide a source locator for each. Search uses the published title, source and text.
- Use `pages: [{ title, text }]` for a paper's sections. Each page can also contain an image, table or code. Use one record per course item. Add `cues: [{title: 'Calibration', seconds: 42}]` alongside its embedded video.
- For tables use `table: delimited(csvText)` or `pages: worksheets(bytes, [{name: 'Data', range: 'A1:E48'}])`. Select a header and the minimum required rows. Review formatted values, hidden rows and cached formula results. CSV values remain strings. A workbook without cached results needs a reviewed static export.
- Give each Notebook or associated source file a record. Use `pages: notebookPages(notebook, [2, 5])` to extract two zero-based cells with plain source, saved text, errors and PNG outputs. Remove credentials and private paths. Review unsupported rich output separately. Never rerun imported code for display.

Check table file size before reading. The helpers accept up to 8 MiB of CSV, TSV or XLSX input and 8 MiB of display text, with up to 100,000 selected cells across ranges and 32,767 characters per cell. XLSX processing also limits the workbook to 512 parts, 32 MiB expanded, and 100,000 rows, cells and shared strings each. For larger sources, prepare a smaller reviewed excerpt with its header, stable identifiers and original Version locator. Report omissions.

For a station that targets one sample, supply the exact first-column key and optional zero-based page in the existing event.

```js
window.dispatchEvent(
  new CustomEvent('science-inspect', {
    detail: { id: 'measurements', page: 0, sample: '0012' }
  })
)
```

Check that the record remains highlighted after sorting and filtering. A missing or duplicate key must stay unresolved. Follow related material and return to the exhibit. Confirm video playback stops on close.
