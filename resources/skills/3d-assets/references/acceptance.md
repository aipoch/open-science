# Acceptance checks

Open the published HTML from a fresh directory containing only that file, with networking disabled. Inspect the final lighting and geometry after all bundling and optimization. Visit content loaded on demand and check for missing textures, failed requests and shader errors.

## Visual review

Compare the opening view with the available reference at matching scale, projection and crop. Check the silhouette, openings, part counts, supports and light direction. Inspect an oblique view for depth, overlaps and floating objects. Zoom to the closest reachable joint, surface or label and check the surroundings along the route. Recheck the weakest view after fixes.

Try the intended narrow and expanded preview sizes. Keep the main action, readings and controls in view. Check that a camera drag ends on release or cancellation without selecting an object.

## Exercise the requested behavior

- **Data controls** — check endpoints, an intermediate value and reset. For discrete choices, check each selectable record. Compare the marker and readout with the original value and unit. Verify how a missing sample appears.
- **Moving assembly** — run a complete cycle, pause and resume. Inspect pivots and contact from both sides at several phases. A contact enforced by the model shows that the constraint works. Independent measurements are needed to establish physical accuracy.
- **Cutaway or exploded view** — interrupt the motion, scrub backwards, repeat a pose and reset. Check that the parts clear each other and return to the original transforms without drift.
- **Linked evidence** — open the intended figure, row, page or Notebook result. Check the last paged record, sort or filter where available, then return to the same camera, selection and playback state. Check that excluded items remain unavailable through secondary routes.
- **Revision** — reproduce the requested change and exercise a retained control or link that shares its data or geometry. Compare unchanged areas from the original camera. When an input Version changes, check a corrected or reordered record against that Version.

Report visual agreement separately from numerical checks. For a measurement, give the source value, observed value and unit. Identify the environment actually tested and any missing reference, view or behavior. An isolated browser run alone leaves in-app playback unverified.
