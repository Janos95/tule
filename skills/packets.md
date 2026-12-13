# Large geometry recordings and project archives

Use `tule docs replay` for the high-level API and reading individual frames.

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

## Transfer sizes

The player commits an entire window's geometry and placements together. A seek opens the matching window directly. During playback it starts fetching the next window, reusing packets shared by both. Long-lived surfaces have separate start groups so the first window can open without later edits. To estimate transfer sizes use the `blocks`, `motion` and `sizes` arrays returned by `Pack.finish()`. Each window needs the packet numbers in its block and, if nonnegative, its motion packet. Count only newly needed numbers for continuous playback.
