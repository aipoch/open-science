# Film frames

Publish one self-contained HTML scene. Place this declaration near the start of its head, within the first 8 KiB. List the actual numeric controls the director can animate in `data-layers`, separated by spaces. Omit the attribute for a camera-only scene.

```html
<meta name="open-science-film" content="scene-v1" data-layers="reveal" />
```

Declare up to 32 controls. Use names of 1–64 ASCII characters, starting with a letter and continuing with letters, digits, underscores or hyphens. Choose names meaningful to the subject. Define each control on a 0 to 1 scale. Make manual interaction in the standalone preview and filming operate on the same geometry. When embedded in the Film player:

1. Install a message listener after loading the scene and send `{ kind: 'tour-ready' }` to the parent.
2. Accept `tour-frame` only from the parent window. Apply the absolute `time` in seconds, the supplied numeric `values` and the camera `pose` (eye, aim, vertical field of view in degrees and horizontal shift). Take control of the animation loop so it cannot overwrite the requested frame. Reconstruct the state when seeking backwards.
3. Draw the frame, then reply to the parent with `{ kind: 'tour-painted', seq: frame.seq, points: {} }`. Report rendering errors using `{ kind: 'tour-error', text: message }`.

Before delivery, load the published HTML in an offline iframe harness. Wait for readiness, send two different poses and control values and then repeat the first frame. Inspect the rendered images as well as the sequence acknowledgements. Confirm that the subject and action are visible, overlays leave the scene unobscured, and the original camera and geometry return when seeking backwards. If the harness is unavailable, disclose the unverified playback behavior.

In the Session handoff, describe the requested views or actions, and provide the eye, aim and vertical field of view from the verified frames in the scene’s coordinate system. Include the controls and timing those views need, if any. For a reference sequence, include its intermediate views in order, including those reached with the camera alone.
