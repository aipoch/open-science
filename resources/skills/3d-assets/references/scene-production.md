# Scene production

## Design around the operation

For an object, frame its defining silhouette and leave room for the full travel of its moving parts. For a research space, block out the route from the opening view to the operation, its evidence and back. Group comparisons that share a coordinate frame. Change scale explicitly when moving between an apparatus and a magnified specimen.

For example, to compare deflection along a loaded beam, open on the span and both supports. Align a movable probe with a measured position. Move the marker and readout together, then let the viewer inspect that sample in the source table. Keep the camera and scale fixed when switching loads. State any vertical exaggeration and leave unsampled intervals visible.

After positioning a perspective camera, aim it at the subject and update any orbit controls before the first render. Inspect the blockout from the opening, a second angle and the closest usable view. Check sightlines through openings, clearance during motion and room for controls at narrow widths before refining materials.

## Choose geometry from the evidence

Keep the source units, origin, axis directions and display scale together. Convert coordinates once at import. Check a known length and an asymmetric landmark in the loaded model to catch unit errors, reflections and swapped axes.

| Evidence                     | Construction                                                                                                                                       | Inspect                                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dimensioned part             | Revolve a radial profile for a turned rim, sweep a path for tubing or extrude a section with through holes. Keep mating and moving parts separate. | Bore alignment, wall thickness, mounting faces and clearance at full travel.                                                                      |
| Photograph or drawing        | Match the camera and crop. Mark extrema, gaps and joints before shaping the volume. Use additional views to constrain depth.                       | Compare the projected contour and landmark positions. A single image leaves hidden depth and internals uncertain.                                 |
| Irregular form               | Join sections at changes of curvature, preserving asymmetry and winding. Use branching paths for slender structures.                               | Inspect profiles from both sides, including exposed edges and undersides. Check for pinching or inverted surfaces.                                |
| Measurements or trajectories | Build from the selected coordinates and sample IDs. Drive geometry, highlights and readouts from one record.                                       | Check gaps, endpoints and units. Distinguish interpolated positions from observations. Keep quantitative colors legible under the scene lighting. |

## Finish what the camera can reach

- **Within reach** — model the seams, bevels, fasteners, supports and contact surfaces visible from the nearest view. Carry this detail through nearby fixtures and the backs of objects the viewer can turn over.
- **Across the scene** — preserve proportions, attachments and texture scale. Share geometry for repeats while retaining a way to select each record. Check selection again after batching.
- **At the boundary** — preserve parallax and believable depth through windows and along the travel path. Simplify distant detail first. Orbit or walk to the limits to catch exposed edges and abrupt changes in detail.

Choose light sources that fit the setting. Use fill to reveal dark joints and contact shadows to ground supported objects. Inspect highlights across curved edges, roughness differences between materials, grain direction and texture seams. Compare the final lit view with the reference at matching scale. If the contour is wrong, correct the geometry or camera before tuning the finish.

## Make motion reversible

Place each joint on its physical axis. Drive coupled parts from one clock and calculate each pose from the rest transform and absolute time or control value. This keeps pause, reverse scrubbing and Film seeks consistent.

For an exploded view, separate illustrative disassembly from measured operation. Use an independent parent for each removal or hinge motion. Use `cutaway` in [the modeling helper](../scripts/model.mjs) for independent Three.js groups. For a simple rig without a module loader, this JavaScript moves a latch clear before rotating a lid about a local X pivot. The latch slides in its parent's coordinates. Set the travel and angle from the actual assembly.

```js
const restX = latch.position.x
const restAngle = hinge.rotation.x
function inspectLid(fraction, travel, angle) {
  const t = Math.max(0, Math.min(1, fraction))
  latch.position.x = restX + travel * Math.min(1, 3 * t)
  hinge.rotation.x = restAngle + angle * Math.max(0, (3 * t - 1) / 2)
}
```

Frame the attachment and the separated part together. Keep the same selection when opening its evidence. On exit, restore the assembled pose and the previous camera. Check the path in both directions for collisions and unintended double motion from nested transforms.
