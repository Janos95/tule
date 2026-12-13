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
- Optional `chapter=` and `label=` mark section boundaries and operations. Optional `camera=dict(azimuth=-70, elevation=32, target=[0,0,0], width=150)` on the recording sets the starting view in degrees and model units. Z points up. `ground` is the Z coordinate of the shadow plane.
- Commit stock and tool pose in the **same** `add()`. For continuous removal, subtract the entire swept volume since the previous pose. The vertical cylinder example works because the cylinder overlaps all prior cutting depths inside the blank. Keep the native result for the next operation. See `tule docs genau`.

Only changed oriented triangles and corner normals create new intervals. Positions are float32, normals signed 16-bit. Renumbering costs nothing. To reduce comparison work, update only affected tiles. If every vertex moves, measure size on a short sample first.

## Precomputed geometry

`from tule.replay import Pack` exposes the packet writer for offline jobs. Frame numbers here are zero-based. All intervals are half open. For example, [2, 5) is visible on frames 2, 3 and 4. The viewer's frame field starts at 1.

```python
import numpy as np
from tule.replay import Pack

p = Pack("recording", frames=300, fps=60, window=120)
try:
    a = p.body("membrane")
    m = p.material("film", color="#5da8ad")
    xyz = np.array([[[0,0,0], [1,0,0], [0,1,0]]], dtype=np.float32)
    p.spans(a, 0, 300, xyz, np.broadcast_to([0,0,1], xyz.shape), material=m)
    stats = p.finish()
finally:
    p.close()
```

Submit as many `spans(body, birth, death, positions, normals, material)` batches as needed. Positions and normals are (N,3,3) triangle corners in local space. Birth, death and material can each be scalars or integer arrays of length N. `track(body, matrices)` takes (frames,3,4) or (frames,4,4) placements, all zeros for hidden frames. The advanced writer accepts positive-determinant affine transforms. `cue(frame, label, chapter=True)` marks a chapter. By default this uses just NumPy and gzip. Optional `codec="meshopt"` also needs the Python meshoptimizer extension.

## Keeping large recordings outside the workspace

Use `tule replay push recording -o lib/recording.json` on the project machine, or add `-p project-name` on a signed-in computer. Rerunning checks hashes and resumes. It stores immutable packets privately in this project and writes an index descriptor without credentials.

Keep the JSON in the same project's `lib/`. In `src/study.py`, use `from tule import replay` and `replay.attach("study", "lib/recording.json", title="Study")`. Run `tule build study`. Save the descriptor and generation script. Use a scratch folder outside the workspace for large intermediate files. Removing the project removes its archives. Re-upload for another project.

Share only with permission. A frozen link exposes the published geometry. Use share update to replace it.
