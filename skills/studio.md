# Studio lighting in the browser

Use **Studio** for a finished assembly. Orbit or play a motion study as usual. Once the camera and parts stop, supported GPUs refine the lighting and reflections. **Download → Studio image** saves the current view as a PNG. Switch Studio off for grid lines and edges. Section cuts, highlighted faces and analysis overlays use the CAD view automatically.

```python
from tule import box, outputs

panel = box(300, 120, 12).named("birch", "#c7a478", material={"grain": [1, 0, 0], "roughness": .48})
outputs.part("panel", panel, studio={"azimuth": -125, "elevation": 24, "fov": 27})
```

Pass `studio=True` to `outputs.part`, `outputs.assembly` or `outputs.sequence` to start in Studio with automatic framing. A dict sets the initial camera in degrees. In a handwritten `output.json`, put `"studio"` at the top level. Use `?studio=1` or `?studio=0` on a viewer link to override the initial mode.

A part's `material` dict can include a clear `coat` from 0 to 1, `emission` from 0 to 5 for self-lit surfaces, or a wood `grain` direction in the file's local coordinates. Use a single tinted sheet with a colour such as `"#32665e38"` for thin glass. Each surface contributes a reflection. Studio changes presentation only. The model, exported geometry, dimensions and face IDs stay the same.

In a browser script, call `await tule.ready()`, then `tule.studio(true)` and `await tule.captureStudio()` to get the view as a PNG data URL. The image includes the current camera, visible parts and shadows. Pause the motion study before requesting a full-quality still.

Parts, assemblies and sequences default to the ordinary CAD view unless the output or link asks for Studio. This view remains available while new meshes load. It also handles devices without accelerated WebGPU and scenes that exceed the GPU memory or geometry limits.

## Moving and inspecting a model

CAD and replay share one WebGPU path tracer. It sends perspective rays through CAD assemblies and parallel rays through replays. Reflections and transmission can show parts outside the screen. Each path can sample glossy and diffuse surfaces, thin glass and a softly shadowed ground plane. The Studio image is for presentation. Use the model dimensions and section tool for engineering decisions.

During playback, orbiting and scrubbing, Studio traces one sample per pixel and adjusts the number of pixels based on recent GPU completion times. The first view can take longer while the shaders compile and the geometry uploads. A worker builds a search tree for each mesh in its own coordinates. Placed copies share a tree. Parts that use the same placement throughout a sequence can also share an index and keep their own materials. Moving a part updates its transform and world bounds. Moving just the camera reuses all the trees.

After about a tenth of a second without motion, Studio returns to the full supported resolution. It accumulates 4 to 32 samples per pixel, aiming to settle in about a second. An edge-aware filter uses normals, depth, materials, visibility through glass and per-pixel variance to reduce noise. Filtering leaves the original lighting sum intact. Exporting a still continues that sum to 32 samples. New input cancels outstanding refinement.

Use `tule.studio().traced` to check whether a CAD view uses ray tracing. The value can be true during motion. Check `tule.studio().settled` separately before reading the still sample count.

## Replays

`outputs.replay` starts in Studio. It streams mesh changes and body placements around the playhead. The worker indexes geometry shared by nearby windows separately from shorter edits, so advancing a frame can reuse the triangles on the GPU. When the camera stays still during forward playback, a sample can carry over if every ray in its path misses the changing geometry. A ray can hit a face from its first frame up to, but excluding, its removal frame. Seeking backwards uses the same rule. Geometry and placements switch together once the requested window is ready.

Choose the camera button to save a PNG without the controls. During playback it saves the displayed frame. Pause first to wait for the best available image. The browser API uses the same frame numbers as the viewer.

```js
await tule.ready()
await tule.replay({ frame: 15 })
tule.studio(true)
const png = await tule.captureStudio({ refine: true })
const { frame, kind, samples, traced, settled } = tule.replay()
const link = tule.viewLink()
```

`settled` means the paused view has finished refining. Check `traced` for ray tracing. A new seek, resumed playback or closing the replay cancels a pending still and can return `null`. Omit `refine` to save the displayed image immediately. `tule screenshot` uses a separate technical renderer. For recording examples, materials and camera settings see `tule docs replay`.
