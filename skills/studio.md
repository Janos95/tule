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

The viewer defaults to CAD unless the output or link asks for Studio. Tracing needs WebGL 2 with floating point render targets, a hardware GPU and a scene within the viewer's memory budget. The fast Studio view remains available when tracing is unavailable. The command-line `tule screenshot` uses its own renderer.
