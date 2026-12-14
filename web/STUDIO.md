# Studio renderer

[Studio controls and public API](../skills/studio.md) · [Replay authoring](../skills/replay.md) · [Browser checks](../qa/README.md#check-studio)

## One lighting path

`Studio` adapts the perspective CAD viewer. `StudioGPU` adapts orthographic geometry replays. Both submit to `StudioPath`. Its single `integrate` entry point handles the first frame, camera motion, animation and stills. The WGSL module is specialized for the material table, projection and light rig of each input type. Keep the transport equations, visibility tests and filtering shared. The ordinary engineering viewer handles sections, overlays, initial CAD loading and devices outside Studio's limits.

A moving view traces one centered path per pixel. The same bounce limit, surfaces, lights and exposure apply after motion. Moving samples distribute the first two scattering decisions across nearby pixels. Stills use scrambled sequences with subpixel jitter. A single moving ray cannot resolve every thin silhouette or noisy reflection. The display applies an extra edge filter to the moving view.

The recent median of queue completions controls the moving pixel count. Orbit, seek and resize allow at most two outstanding submissions. Uninterrupted playback can queue a third frame behind a slow table rotation. After 105 ms at rest, start a fresh sum on the full grid. Four and eight samples are checkpoints for the automatic 4–32 sample target. An export can extend the same sum to 32. A slow GPU can exceed the estimated time. Denoising reads the sum and guides into separate textures. The horizontal floor filter also has separate scratch space. Never feed displayed color back into the sum.

## Index and visibility

* `studio-worker.js` builds local trees for meshes. Repeated placements share the same data. CAD parts can share an index if they have the same transform throughout a motion study. The actual poses and visibility are checked again before every update. Face tags preserve the material of each part.
* `studio-index.js` updates world bounds and inverse maps for instances. Up to 24 visible roots use a flat list. With more roots a miss can jump past a subtree. Transform both ray origin and ray direction, without normalizing the transformed direction. The distance parameter then stays valid for scaled instances.
* The worker uses binned surface area costs for smaller meshes and radix-sorted Morton keys for large meshes. A bounded number of extra references tighten the search boxes of long triangles. All copies use the original three vertices, normals, material and lifetime. They never appear in the reported triangle count.
* A four-child node takes 64 bytes. Only the child bounds are quantized, conservatively outward. Links store a 24-bit address and an 8-bit leaf count. A zero count selects a child node and `0xffffffff` skips an empty lane. The builder limits binary depth to 28, giving 14 four-way levels and at most 42 deferred siblings. Never lower the stack size independently of the builder. Invalid or excessive workloads fall back to the ordinary viewer.
* Replay triangles use a low byte for the finish and an optional upper index into the lifetime table. Test `first <= frame && frame < stop` in zero-based frame coordinates. CAD tags instead use a one-based surface index or zero for the instance material.

## Geometry replay

The playhead owns the visible buffers and placements. The worker indexes a persistent set of packets across up to 16 windows, with a separate set for the current window's edits. Packets, interval and placement all matter during a seek. A prepared replacement has its own allocation until activation. The worker builds each rolling edit at its final offsets. Uploads use separate staging buffers in small slices. At activation the GPU copies only those edits into the visible buffers. A cancelled request must leave the visible buffers intact.

The decoder records a live triangle count every 128 births and deaths. Studio can look up the preceding count and scan at most 127 changes. The ordinary viewer builds its dense WebGL draw indices on demand. Both counts describe the same mesh, including immediately after a seek or renderer change.

Playback begins after the first GPU frame and ignores callbacks that predate Play. The clock measures elapsed time from that start, or from the last resume after a geometry wait. Near a half-frame tie, keep rounding to the same side within 0.5 ms or 5% of a frame, whichever is smaller. This prevents a quantized timestamp from alternating skips and duplicate frames without accumulating drift.

Sample reuse is deliberately narrower than geometry reuse. Only opaque replays advancing on the same camera, grid, bounce limit and bound scene can reuse paths. A change to any of these, a backward seek, or a still pass restarts tracing. The worker records the bounds of births and removals. For moving, newly visible or hidden instances the viewer includes the old and new world bounds where present.

`changePlan` forms up to four conservative edit boxes for up to 16 future frames within the window. If a fifth body changes, the prediction stops just before that change. Cuts leading up to an assembly rotation can still reuse paths. At the transition, the pixel budget uses timings from recent full redraws to anticipate the extra cost. Every segment of a traced path, even a miss toward the environment, is tested through its hit distance against these boxes. An unaffected path records a safe expiry frame in the spare glass-guide word. Staggering expiry across 16 × 16 tiles prevents synchronized refreshes. Ambiguous or expensive cases retrace. The ground stores an independent expiry for the sum of its four shadow rays. If any ray can reach an edit before its first hit, retrace all four. Both the ground blur and display filtering run again on changed frames. On a hold longer than the lookahead, an unchanged view can redisplay the completed image until the first edit or the end of the window. These copies do not affect the moving pixel budget. CAD uses the same word for the guide behind glass and never reads it as a frame number.

When adding a light, animated material or transmission to replays, include all dependencies of the sample in this test or disable reuse for that case. A surface outside the camera frustum can still appear in a reflection.

## Performance checks

Use the same camera, scene, dimensions, sample count, bounce limit and filter for an A/B test. Warm both variants, alternate their order and wait on the WebGPU queue before recording a completion. Report geometry preparation separately from rendering. For interactive tests also report the actual moving resolution, frame intervals and time from final motion to a settled image. The first full-size update and the final export are different measurements.

Run the unit and built-viewer checks in the [QA guide](../qa/README.md#check-studio). Use `--gpu --reuse` on a recording that changes topology and `--gpu --rebuild` to verify export after replacing the index. Include a thin wall, a reflective interior, thin glass, a moving assembly, a recording that crosses a window boundary and a non-WebGPU run.
