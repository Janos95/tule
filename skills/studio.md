# Studio lighting in the browser

Use **Studio** for a finished assembly. Orbit or play a motion study as usual. Once the camera and parts stop, supported GPUs refine the lighting and reflections. **Download → Studio image** saves the current view as a PNG. Switch Studio off for grid lines and edges. Section cuts, highlighted faces and analysis overlays use the CAD view automatically.

```python
from tule import box, outputs

panel = box(300, 120, 12).named("birch", "#c7a478", material={"grain": [1, 0, 0], "roughness": .48})
outputs.part("panel", panel, studio={"azimuth": -125, "elevation": 24, "fov": 27})
```

Pass `studio=True` to `outputs.part`, `outputs.assembly` or `outputs.sequence` to start in Studio with automatic framing. A dict sets the initial camera in degrees. In a handwritten `output.json`, put `"studio"` at the top level. Use `?studio=1` or `?studio=0` on a viewer link to override the initial mode.

A part's `material` dict can include a clear `coat` from 0 to 1, `emission` from 0 to 5 for self-lit surfaces, or a wood `grain` direction in the file's local coordinates. Use a single tinted sheet with a colour such as `"#32665e38"` for thin glass. Each surface contributes a reflection. Studio changes presentation only. The model, exported geometry, dimensions and face IDs stay the same.

In a browser script, call `await tule.ready()`, then `tule.studio(true)` and `await tule.captureStudio()` to get the view as a PNG data URL. The image includes the current camera, visible parts and shadows. A motion study uses its interactive rendering while playing. Pause it for a still with reflections.

Parts, assemblies and sequences default to CAD unless the output or link asks for Studio. Three.js draws the interactive preview in WebGL 2. After the view has been still for about a tenth of a second, a worker builds a search tree for the visible parts. Moving the camera reuses that tree. Changing parts or placements discards it. On a GPU without accelerated WebGPU, or for a scene beyond the tracing limits, the preview stays available.

## How Studio refines a still

CAD and replay share a WebGPU path tracer. It sends camera rays through the actual triangles. CAD uses a perspective camera and replay uses a parallel camera. Reflected and transmitted rays can reach geometry outside the screen. Studio estimates glossy and diffuse light over multiple bounces and traces a soft ground shadow. Thin glass uses straight-through transmission and angle-dependent reflections. Use the model dimensions or the section tool for engineering decisions.

While the view refines, an edge-aware filter uses surface normals, depth, material, visibility through glass and per-pixel variance to reduce noise. Each new sample contributes to the original radiance sum. The filter only changes the displayed image. Moving the camera or resuming playback cancels pending refinement. Use `tule.studio().settled` to check a CAD view and `tule.studio().traced` to distinguish a traced still from a preview. A small model can still take time on the first view while shaders compile and the mesh uploads.

## Replays

`outputs.replay` starts in Studio. It loads mesh changes and body placements around the playhead. WebGPU rasterizes the visible surfaces and estimates reflections and shadows during playback. When you pause, Studio builds the search tree from the active triangles and transforms for the displayed frame. A rigid turntable can reuse its tree across frames. The resolution and amount of refinement depend on device limits. Large scenes can use multisampling alone. Browsers without accelerated WebGPU use the WebGL 2 preview.

When orbiting a complex replay, Studio can temporarily draw fewer pixels to keep up with your input. Pausing restores the full view before tracing begins. Large replays can keep the unchanged portion of a rigid body on the GPU across nearby seeks. Studio checks each retained packet and its active faces before rebuilding the changing portions and moving bodies. A change to a retained packet forces a fresh build.

Choose the camera button to save a PNG without the controls. During playback it saves the displayed frame. Pause first to wait for the best available image. The browser API uses the same frame numbers as the viewer.

```js
await tule.ready()
await tule.replay({ frame: 15 })
tule.studio(true)
const png = await tule.captureStudio({ refine: true })
const { frame, kind, samples, traced, settled } = tule.replay()
const link = tule.viewLink()
```

`settled` means the paused view has finished refining. Check `traced` for ray tracing. A new seek, resumed playback or closing the replay cancels a pending still and can return `null`. Omit `refine` for the current preview. `tule screenshot` uses a separate technical renderer. For recording examples, materials and camera settings see `tule docs replay`.
