# Replaying changing geometry

Use `outputs.replay` for cutting, fracture, excavation and additive builds. The viewer fetches 3D changes around the playhead. Keep the original solids for CAD edits and measurements. For a fixed assembly with selectable parts use `outputs.sequence`.

## Start from a simulation

In `src/deposit.py`, each layer is a new tile.

```python
from tule import outputs, box

with outputs.replay("deposit", fps=12, ground=0) as r:
    r.body("build", color="#cf763a", metal=0.45)
    for i in range(36):
        r.patch("build", i, box(35-i/2, 24, 1).at(0, 0, i))
        r.add(label=f"Layer {i+1}")
```

Run `tule build deposit`. A small recording is self-contained under outputs/.

## Snapshots, tiles and placements

```python
import numpy as np
from tule import genau as g, outputs

stock = g.box(48, 36, 12)
bit = g.cylinder(5, 38, n=64)
with outputs.replay("bore", fps=30, window=60, ground=-5) as r:
    r.body("stock", finish="Aluminium")
    r.body("bit", bit, finish="Titanium nitride")
    for i, z in enumerate(np.linspace(19, -1, 60)):
        pose = np.eye(4)
        pose[:3, 3] = 24, 18, z
        if z < 12:
            stock = stock - bit.at(24, 18, z)
        r.add(stock, transforms={"bit": pose}, chapter="Feed" if i == 0 else None)
```

- `r.add(mesh)` updates the body named `stock`. `r.add(meshes={"a": a, "b": b})` updates multiple bodies. Pass a Genau shape, a Tule shape or mesh, or `(points, triangles[, normals])`. Array shapes are (V,3), (F,3) and (V,3) or (F,3,3). Supply unit normals for smooth shading. Without normals, a triangle uses its face normal.
- `r.patch(body, key, mesh)` queues the new contents of one tile for the next `add()`. Use any stable hashable key and pass `None` as the mesh to erase that tile. A snapshot replaces just the tile keyed by `None`. Use disjoint tiles with matching borders. The writer does no stitching or internal-face removal.
- `r.body(name, mesh, color="#abcdee", metal=0.8, roughness=0.23)` stores geometry once. Move it with `transforms={name: pose}`, a row-major 3×4 or 4×4 rigid matrix, translation in the last column in model units. The default is identity. A transform of `None` hides it until given another matrix. Unmentioned geometry and transforms hold. Names are local to the recording.
- Use `finish` to select a calibrated Studio metal instead of a tint. Choices are `Aluminium`, `Fixture`, `Ground steel`, `Titanium nitride`, `Black oxide` and `Hardened steel`.
- Set `lighting="soft"` on `outputs.replay(...)` or `Pack.finish(...)` for broad softbox highlights and a lighter floor shadow, useful for a turntable. The default is `"neutral"`. The lighting choice travels in the index. It leaves the triangle packets unchanged.
- Optional `chapter=` and `label=` mark section boundaries and operations. Optional `camera=dict(azimuth=-70, elevation=32, target=[0,0,0], width=150)` on the recording sets the starting view in degrees and model units. Z points up. `ground` is the Z coordinate of the shadow plane.
- Commit stock and tool pose in the **same** `add()`. For continuous removal, subtract the entire swept volume since the previous pose. The vertical cylinder example works because the cylinder overlaps all prior cutting depths inside the blank. Keep the native result for the next operation. See `tule docs genau`.

Only changed oriented triangles and corner normals create new intervals. Positions are float32, normals signed 16-bit. Renumbering costs nothing. To reduce comparison work, update only affected tiles. If every vertex moves, measure size on a short sample first.

For precomputed intervals and project archives, see `tule docs packets`.

## Inspect one frame

In the browser, enter a frame number or choose a chapter. The arrow keys step by one frame. Hold Shift to step by a second. Space toggles playback. Press F to restore the original framing. The link button copies the output, frame, camera and lighting mode. The camera button saves a PNG. See `tule docs studio` for browser controls and scripted captures.

Run `tule screenshot --output bore --frame 15 -o /tmp/feed.png` to check a pose from the machine. The CLI draws a technical view of the visible meshes. In the browser, Studio traces the current geometry both during playback and when paused. Pause to accumulate more samples at full resolution. Use `tule.replay().settled` and `tule.replay().traced` to see whether the current frame finished with path tracing. The viewer and screenshots count from 1. Use `--frame -1` for the last frame.

```python
from tule import replay

sample = replay.read_frame("outputs/bore", 15)
print(sample.number, sample.count, sample.fps)
for part in sample.parts:
    print(part.name, part.material["name"], len(part.indices))
    print(part.positions.min(axis=0), part.positions.max(axis=0))
```

The reader opens only the requested window. Each visible body and material pair supplies world-space `positions`, per-vertex `normals`, triangle `indices` and the original 4×4 local-to-world `placement`. Vertices may be split at creases and packet boundaries. These display meshes are useful for inspection. Keep the solids and operation history for further Boolean work.

Small recordings can be read offline. On the project machine attached recordings use that machine's existing access. A custom reader can pass `fetch(archive, packet_number)` returning the compressed bytes. Tule machines include meshoptimizer for the optional compact codec.
