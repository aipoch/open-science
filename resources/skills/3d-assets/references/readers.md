# Research readers

Use the Artifact Version identified on the current conversation branch. Choose a reader for the material the viewer needs to inspect.

| Material                    | What the viewer can inspect                                                                                                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Figure or photograph        | Open the original at readable resolution with its caption, axes, units and scale. Keep observations, fitted curves and reconstructions distinguishable. Link a plotted point to its source row when that relationship is known.    |
| Table or measured series    | Select a sample in the scene and show its source row, column names, units and original precision. Preserve missing values and identifiers such as `0012`. Keep the selection tied to its source record after sorting or filtering. |
| Notebook result             | Show the relevant cell with its saved output, including errors or truncation. Expand an excerpt from a data file only when its Version, columns and distinguishing rows match the run.                                             |
| Paper, report or derivation | Open the cited page or section with its attribution. Identify the material available when the Session supplies only an abstract, excerpt or citation.                                                                              |

Use a parser that handles quoted fields and embedded newlines for CSV or TSV data. Keep the original text for display and use typed values for numerical sorting. If only an image is available, show it and identify the missing underlying measurements.

Render imported text as text and sanitize rich markup before display. Bundle the material needed for offline inspection. If the viewer opens a reader from an exhibit, closing it should return to the same camera view and selected record. Keep reader scrolling, typing and selection independent of camera movement.
