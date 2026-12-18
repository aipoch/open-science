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
