"""Commands for the machine (they work on a laptop too, for local files).

    tule screenshot -o view.png [--output NAME | FILE] [--view iso] [--labels] [--size 1200]
        [--azimuth DEG --elevation DEG --distance MM | --fit] [--target X,Y,Z | --target-part NAME] [--fov 30]
        [--size WxH] [--hide PART]... [--no-edges] [--cameras cams.json -o FOLDER]   (camera.py)
    tule inspect FILE [--json]
    tule docs [topic]
    tule snapshot          (on the machine: asks the local tule-agent to save /workspace now)

Outputs live in $TULE_OUTPUTS, else $TULE_WORKSPACE/outputs, else
/workspace/outputs if /workspace exists, else ./outputs.
"""

from __future__ import annotations

import json
import io
import os
import re
import socket
import struct
import subprocess
import sys

GEOMETRY = (".step", ".stp", ".stl", ".ply", ".obj", ".glb")
SOCKET = os.environ.get("TULE_AGENT_SOCKET", "/run/tule/agent.sock")
DOC_ORDER = ["index", "setup", "loop", "modeling", "outputs", "drawings", "sheetmetal", "occt", "annotations", "fea", "topopt", "golden-paths"]


from . import CliError


# ---------------------------------------------------------------- where things are


def outputs_root() -> str:
    if os.environ.get("TULE_OUTPUTS"):
        return os.environ["TULE_OUTPUTS"]
    if os.environ.get("TULE_WORKSPACE"):
        return os.path.join(os.environ["TULE_WORKSPACE"], "outputs")
    if os.path.isdir("/workspace"):
        return "/workspace/outputs"
    return os.path.abspath("outputs")


def on_machine() -> bool:
    return bool(os.environ.get("TULE_WORKSPACE")) or os.path.isdir("/workspace")


def _newest_mtime(path: str) -> float:
    if os.path.isfile(path):
        return os.stat(path).st_mtime
    t = 0.0
    for d, _, files in os.walk(path):
        for f in files:
            try:
                t = max(t, os.stat(os.path.join(d, f)).st_mtime)
            except OSError:
                pass
    return t


def find_output(name: str | None, path: str | None) -> str:
    """A file or output folder: FILE as given, --output NAME in the outputs folder, or the newest output."""
    if path:
        if os.path.exists(path):
            return path
        if os.sep not in path.rstrip(os.sep):  # tule screenshot motion: an output's name
            name = path.rstrip(os.sep)
        else:
            raise CliError(f"{path}: no such file or folder")
    root = outputs_root()
    if name:
        for cand in [os.path.join(root, name)] + [os.path.join(root, name + ext) for ext in GEOMETRY]:
            if os.path.exists(cand):
                return cand
        have = ", ".join(sorted(os.listdir(root))) if os.path.isdir(root) else "none"
        raise CliError(f"no output {name!r} in {root} (outputs: {have})")
    if not os.path.isdir(root):
        raise CliError(f"no outputs folder at {root}; pass a file, or write an output first (tule docs outputs)")
    entries = [os.path.join(root, e) for e in os.listdir(root) if not e.startswith(".")]
    entries = [e for e in entries if os.path.isdir(e) or e.lower().endswith(GEOMETRY)]
    if not entries:
        raise CliError(f"{root} is empty; write an output first (tule docs outputs)")
    return max(entries, key=_newest_mtime)


# ---------------------------------------------------------------- loading


def read_stl(path: str):
    """(n, 3, 3) float32 triangles from a binary or ASCII STL."""
    import numpy as np

    with open(path, "rb") as f:
        data = f.read()
    if len(data) >= 84:
        n = struct.unpack_from("<I", data, 80)[0]
        if 84 + 50 * n == len(data):
            rec = np.frombuffer(data, dtype=np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")]), count=n, offset=84)
            return rec["v"].astype(np.float32)
    pts = [list(map(float, line.split()[1:4])) for line in data.decode(errors="replace").splitlines()
           if line.strip().startswith("vertex")]
    return np.asarray(pts, dtype=np.float32).reshape(-1, 3, 3)


def smooth_normals(tri, crease_deg: float = 35.0):
    """Per-corner normals for a triangle soup: averaged over corners at the same point, except across creases."""
    import numpy as np

    tri = np.asarray(tri, dtype=np.float64)
    fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])  # area-weighted
    unit = fn / np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-30)
    P = tri.reshape(-1, 3)
    q = np.round(P / (1e-6 * (np.ptp(P, axis=0).max() or 1.0))).astype(np.int64)
    _, vid = np.unique(q, axis=0, return_inverse=True)
    vid = vid.reshape(-1)
    acc = np.zeros((vid.max() + 1, 3))
    np.add.at(acc, vid, np.repeat(fn, 3, axis=0))
    vn = acc[vid]
    vn /= np.maximum(np.linalg.norm(vn, axis=1, keepdims=True), 1e-30)
    corner = np.repeat(unit, 3, axis=0)
    keep = (vn * corner).sum(1) > np.cos(np.radians(crease_deg))
    return np.where(keep[:, None], vn, corner).astype(np.float32)


def _need_tule():
    try:
        import tule  # noqa: F401
    except ImportError:
        raise CliError("this needs the tule modeling package (it is on every Tule machine; locally: pip install -e python)") from None


def load_items(path: str, full: bool = False) -> list[tuple[str, object]]:
    """[(name, Shape, Mesh or triangles)] for a STEP, PLY, OBJ, STL or glTF (.glb) file; full: a STEP
    assembly's parts by their paths ("arm/finger"), not their own names."""
    ext = os.path.splitext(path)[1].lower()
    base = os.path.splitext(os.path.basename(path))[0]
    if ext in (".ply", ".obj"):
        from tule import Mesh

        m = Mesh.load(path)
        return [(m.name or base, m)]
    if ext == ".stl":
        with open(path, "rb") as fh:
            head = fh.read(80)
        if head.startswith(b"tule mesh"):  # a tule.Mesh: its regions
            try:
                from tule import Mesh
            except ImportError:
                Mesh = None
            if Mesh is not None:
                m = Mesh.load(path)
                return [(m.name or base, m)]
        return [(base, read_stl(path))]
    if ext == ".glb":
        return read_glb(path, base)
    if ext not in (".step", ".stp"):
        raise CliError(f"{path}: unsupported file type {ext or '(none)'}; use STEP, STL, GLB, a PDF or a chart (*.vl.json)"
                       + ("; read an image directly" if ext in (".png", ".jpg", ".jpeg", ".svg") else
                          "; a document: read the .md itself, and screenshot each chart (*.vl.json) it shows"
                          if ext == ".md" else "; a chart is a *.vl.json; read a table's data directly"
                          if ext == ".json" else ""))
    _need_tule()
    from tule import Assembly, import_step

    item = import_step(path)
    if isinstance(item, Assembly):
        return [(n if full else n.rsplit("/", 1)[-1], s) for n, s in item.parts()]
    return [(item.name or base, item)]


def read_glb(path: str, base: str) -> list[tuple[str, object]]:
    """[(mesh name, (n, 3, 3) float32 triangles)], placed as the file places them."""
    try:
        import trimesh
    except ImportError:
        raise CliError("reading a .glb needs trimesh: pip install trimesh") from None
    try:
        scene = trimesh.load(path, force="scene")
    except Exception as e:  # noqa: BLE001 - trimesh raises many kinds
        raise CliError(f"{path}: not a readable glTF ({e})") from None
    out = []
    for node in scene.graph.nodes_geometry:
        matrix, geom = scene.graph[node]
        mesh = scene.geometry[geom]
        if not len(getattr(mesh, "faces", ())):
            continue
        out.append((str(node or geom or base), mesh.copy().apply_transform(matrix).triangles.astype("float32")))
    if not out:
        raise CliError(f"{path}: the glTF has no triangles")
    return out


def to_parts(path: str, color: str | None = None, name: str | None = None, material: dict | None = None):
    return items_to_parts(load_items(path, full=True), color, name, material)


def items_to_parts(items, color: str | None = None, name: str | None = None, material: dict | None = None):
    """Meshes to draw for [(name, Shape or STL triangles)]. ``material``: {"metal", "roughness"}
    (output.json's), else the one the color or the part carries (``part.material``)."""
    import numpy as np

    from .render import Part

    items = list(items)
    out = []
    paths = []  # (first part of an item, its path)
    for nm, item in items:
        paths.append((len(out), nm if "/" in nm and not name else ""))
        nm = nm.rsplit("/", 1)[-1]
        if getattr(item, "kind", None) == "implicit":
            raise CliError(f"{name or nm} is an implicit: mesh it first (body.to_mesh(cell=0.4))")
        if getattr(item, "kind", None) == "mesh":  # a tule.Mesh: smooth within regions, lines at borders and creases
            from tule.mesh import shaded

            if not item.triangles:
                print(f"tule: {name or nm} is an empty mesh; not drawn", file=sys.stderr)
                continue
            P, T, keep = item._weld_arrays()
            F = item.face_ids[keep].astype(np.int64)
            V, N, I = shaded(P, T, F, normals=item._exact_normals if item._welded_flag else None)  # exact normals: an implicit body's gradient
            tags: dict[int, list[str]] = {}
            for t, regions in item._tags.items():
                for i in regions:
                    tags.setdefault(int(i), []).append(t)
            out.append(Part(name or nm, V.astype(np.float32), N.astype(np.float32), I, F,
                            _rgb(color or item.color), tags, int(F.max()) + 1 if len(F) else 0))
            continue
        if isinstance(item, np.ndarray):  # STL
            out.append(Part(name or nm, item.reshape(-1, 3), smooth_normals(item),
                            np.arange(3 * len(item)).reshape(-1, 3), np.zeros(len(item), np.int64),
                            _rgb(color), {}, 0))
            continue
        from tule import tessellate

        if hasattr(item, "indices") and hasattr(item, "positions"):  # a tule Mesh (a topopt result's .mesh, tessellate())
            out.append(Part(name or nm, np.asarray(item.positions), np.asarray(item.normals), np.asarray(item.indices),
                            np.zeros(len(item.indices), np.int64), _rgb(color), {}, 0))
            continue
        if not item.faces:
            print(f"tule: {name or nm} is empty (no faces); not drawn", file=sys.stderr)
            continue
        lo, hi = item.bounds
        diag = max((hi - lo).length, 1e-6)
        m = tessellate(item, tolerance=diag / 2000, angular=0.2)
        tags: dict[int, list[str]] = {}
        for t in item.tags:
            try:
                ids = item.faces[t].ids
            except Exception:  # an edge-only tag
                continue
            for i in ids:
                tags.setdefault(i, []).append(t)
        from tule.io import faceted

        if faceted(m.triangles, len(item.faces)):  # a mesh made a solid: drawn as a mesh (creases), not a face per triangle
            out.append(Part(name or nm, m.positions, m.normals, m.indices, np.zeros(m.triangles, np.int64),
                            _rgb(color or item.color), {}, 0))
            continue
        out.append(Part(name or nm, m.positions, m.normals, m.indices, m.face_ids,
                        _rgb(color or item.color), tags, len(item.faces)))
    for k, (start, path) in enumerate(paths):
        item = items[k][1]
        mat = _material(material or getattr(color, "material", None) or getattr(item, "material", None))
        for p in out[start:paths[k + 1][0] if k + 1 < len(paths) else len(out)]:
            p.path = path
            p.material = mat
    return out


def _material(m) -> tuple | None:
    """(metal, roughness) from {"metal", "roughness"}, or None (the default look)."""
    if not isinstance(m, dict):
        return None
    try:
        return (min(1.0, max(0.0, float(m.get("metal", 0)))), min(1.0, max(0.0, float(m.get("roughness", 0.62)))))
    except (TypeError, ValueError):
        return None


def _rgb(c):
    """(r, g, b), or (r, g, b, a) for a see-through color ("#rrggbbaa")."""
    if not c:
        return None
    if isinstance(c, (list, tuple)):
        v = tuple(float(x) for x in c[:4])
        return v if len(v) == 4 and v[3] < 1 else v[:3]
    h = c.lstrip("#")
    if len(h) in (3, 4):
        h = "".join(ch * 2 for ch in h)
    try:
        v = tuple(int(h[i:i + 2], 16) / 255 for i in range(0, len(h), 2))
    except ValueError:
        return None
    return v if len(v) == 4 and v[3] < 1 else v[:3] if len(v) in (3, 4) else None


def _numbered(files: list[str]) -> bool:
    return len(files) > 1 and all(re.search(r"\d+\.\w+$", f) for f in files)


SEVERITY = {"error": (0.86, 0.16, 0.13), "warning": (0.95, 0.60, 0.10), "info": (0.20, 0.50, 0.90), "ok": (0.20, 0.68, 0.33)}
ROLES = {"fixed": (0.20, 0.45, 0.90), "load": (0.93, 0.42, 0.10), "keep": (0.55, 0.40, 0.80), "avoid": (0.50, 0.50, 0.50)}
PALETTE = [(0.10, 0.62, 0.62), (0.80, 0.30, 0.55), (0.55, 0.65, 0.15), (0.45, 0.35, 0.75), (0.85, 0.65, 0.10)]


# the viewer's value scale (web/src/overlay.js), low to high
RAMP = [(0x3b, 0x4c, 0xc0), (0x6f, 0x92, 0xf3), (0xaa, 0xc7, 0xfd), (0xf2, 0xe5, 0xa0), (0xf7, 0xa8, 0x89), (0xe2, 0x69, 0x52), (0xb4, 0x04, 0x26)]


def _ramp(t: float) -> tuple:
    x = min(1.0, max(0.0, t)) * (len(RAMP) - 1)
    i = min(len(RAMP) - 2, int(x))
    return tuple((a + (b - a) * (x - i)) / 255 for a, b in zip(RAMP[i], RAMP[i + 1]))


def _is_value(spec: dict) -> bool:
    v = spec.get("value")
    return isinstance(v, (int, float)) and not isinstance(v, bool) and not spec.get("severity") and spec.get("role") is None


def _overlay_color(spec: dict) -> tuple:
    if spec.get("color"):
        return _rgb(spec["color"]) or PALETTE[0]
    if spec.get("severity") in SEVERITY:
        return SEVERITY[spec["severity"]]
    role = spec.get("role")
    if role in ROLES:
        return ROLES[role]
    return PALETTE[sum(map(ord, str(role or ""))) % len(PALETTE)]


def _placed(parts, transform):
    """Parts moved by an output.json "transform" (16 numbers or a 4x4, row-major)."""
    import dataclasses

    import numpy as np

    if transform is None:
        return parts
    m = np.asarray(transform, dtype=np.float64).reshape(4, 4)
    R, t = m[:3, :3], m[:3, 3]
    return [dataclasses.replace(p, positions=(p.positions @ R.T + t).astype(np.float32),
                                normals=(p.normals @ R.T).astype(np.float32)) for p in parts]


MAX_DRAWN = 8_000_000  # triangles tule screenshot draws: placed copies past this are refused, not drawn for minutes


def read_transforms(spec, folder: str, jpath: str = "output.json"):
    """An assembly entry's "transforms" as (N, 4, 4): a list of 4x4 (or 16 numbers, row-major) each, or
    the name of a .npy in the folder ((N, 4, 4), (N, 3, 4), (N, 16) or (N, 12))."""
    import numpy as np

    if isinstance(spec, str):
        path = os.path.join(folder, spec)
        if os.path.basename(spec) != spec or not os.path.exists(path):
            raise CliError(f"{jpath}: transforms file {spec!r} is not in {folder}")
        a = np.load(path, allow_pickle=False)
    else:
        a = np.asarray(spec, dtype=np.float64)
    a = np.asarray(a, dtype=np.float64)
    if a.ndim == 2 and a.shape[1] in (12, 16):
        a = a.reshape(len(a), a.shape[1] // 4, 4)
    if a.ndim != 3 or a.shape[1:] not in ((4, 4), (3, 4)) or not np.isfinite(a).all():
        raise CliError(f"{jpath}: \"transforms\" must be N matrices, 4x4 row-major (or a .npy of shape (N, 4, 4)), got shape {a.shape}")
    out = np.zeros((len(a), 4, 4))
    out[:, :3] = a[:, :3]
    out[:, 3, 3] = 1
    return out


def copies(parts, transforms, name: str = "", drawn: list | None = None):
    """Parts placed at each of ``transforms`` (N, 4, 4): one part per part, its copies merged. ``drawn``: a
    running count of triangles (one item) checked against MAX_DRAWN."""
    import dataclasses

    import numpy as np

    T = np.asarray(transforms, dtype=np.float64).reshape(-1, 4, 4)
    n = len(T)
    total = n * sum(len(p.indices) for p in parts)
    if drawn is not None:
        drawn[0] += total
    if (drawn[0] if drawn is not None else total) > MAX_DRAWN:
        raise CliError(f"{name}: {n:,} copies of {sum(len(p.indices) for p in parts):,} triangles is more than tule screenshot "
                       f"draws ({MAX_DRAWN:,} triangles in all); screenshot the part's own file, or a smaller output")
    R, t = T[:, :3, :3], T[:, :3, 3]
    flip = np.linalg.det(R) < 0  # a mirrored copy: its triangles turned around
    out = []
    for p in parts:
        P = (np.einsum("nij,vj->nvi", R, p.positions.astype(np.float64)) + t[:, None]).reshape(-1, 3)
        N = np.einsum("nij,vj->nvi", R, p.normals.astype(np.float64)).reshape(-1, 3)
        N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-20)
        I = np.asarray(p.indices, dtype=np.int64).reshape(-1, 3)
        I = np.where(flip[:, None, None], I[None, :, ::-1], I[None]) + (np.arange(n) * len(p.positions))[:, None, None]
        out.append(dataclasses.replace(p, positions=P.astype(np.float32), normals=N.astype(np.float32),
                                       indices=I.reshape(-1, 3), face_ids=np.tile(p.face_ids, n),
                                       colors=np.tile(p.colors, (n, 1)) if p.colors is not None else None,
                                       copies=n * p.copies))
    return out


RAMP_RGB = [tuple(c / 255 for c in rgb) for rgb in RAMP]


def ramp_array(t):
    """The ramp's colors at t in [0, 1] (an array): (n, 3)."""
    import numpy as np

    stops = np.asarray(RAMP_RGB)
    x = np.clip(np.nan_to_num(np.asarray(t, dtype=np.float64), nan=0.5), 0, 1) * (len(stops) - 1)
    i = np.minimum(len(stops) - 2, x.astype(int))
    return stops[i] + (stops[i + 1] - stops[i]) * (x - i)[:, None]


def pick_field(fields: list, want: str | None, jpath: str) -> dict:
    """The field to show: the first, or the one whose label (or 1-based number) is ``want``."""
    if not want:
        return fields[0]
    labels = [str(f.get("label", "")) for f in fields]
    if want.isdigit() and 1 <= int(want) <= len(fields):
        return fields[int(want) - 1]
    for f, label in zip(fields, labels):
        if want.lower() in label.lower():
            return f
    raise CliError(f"{jpath}: no field {want!r}; fields: {', '.join(labels)}")


def load_field(path: str, spec: dict, jpath: str):
    """A field's grid from its .npy file: (nx, ny, nz) or (nx, ny, nz, 3) floats."""
    import numpy as np

    try:
        grid = np.load(path, allow_pickle=False)
    except (OSError, ValueError) as e:
        raise CliError(f"{path}: not a NumPy .npy file ({e})") from None
    ok = grid.ndim == 3 or (grid.ndim == 4 and grid.shape[3] == 3)
    if not ok or not isinstance(spec.get("origin"), list) or len(spec["origin"]) != 3 or not float(spec.get("step") or 0) > 0:
        raise CliError(f"{jpath}: field {spec.get('label')!r} needs a (nx, ny, nz[, 3]) grid, an origin and a step "
                       f"(got shape {grid.shape})")
    return grid.astype(np.float64)


def surface_field(spec: dict, file_in, jpath: str, part=None):
    """A field on its own surface mesh as a render Part (vertices split per B-rep face, so edges stay
    sharp; moved by ``deform`` × the vectors), the value per vertex (a vector's length), and deform."""
    import numpy as np

    from .render import Part

    def arr(name, what):
        try:
            return np.load(file_in(str(name)), allow_pickle=False)
        except (OSError, ValueError, TypeError) as e:
            raise CliError(f"{jpath}: field {spec.get('label')!r}: cannot read its {what} {name!r} ({e})") from None

    mesh = spec["mesh"]
    P = arr(mesh.get("vertices"), "vertices").astype(np.float64)
    T = arr(mesh.get("triangles"), "triangles").astype(np.int64)
    F = arr(mesh["faces"], "faces").astype(np.int64) if mesh.get("faces") else np.zeros(len(T), np.int64)
    V = arr(spec.get("file"), "values").astype(np.float64)
    if P.ndim != 2 or P.shape[1] != 3 or T.ndim != 2 or T.shape[1] != 3 or F.shape != (len(T),) or \
            V.shape not in ((len(P),), (len(P), 3)) or (len(T) and (T.min() < 0 or T.max() >= len(P))):
        raise CliError(f"{jpath}: field {spec.get('label')!r}: a surface is vertices (n, 3), triangles (m, 3), faces (m,) "
                       f"and values (n,) or (n, 3); got {P.shape}, {T.shape}, {F.shape}, {V.shape}")
    deform = float(spec.get("deform") or 0) if V.ndim == 2 else 0.0
    if deform:
        P = P + deform * V
    mag = np.linalg.norm(V, axis=1) if V.ndim == 2 else V
    # a vertex per (vertex, face): smooth inside a face, sharp across its edges
    key, inv = np.unique(np.stack([T.reshape(-1), np.repeat(F, 3)], 1), axis=0, return_inverse=True)
    inv = inv.reshape(-1, 3)
    pos = P[key[:, 0]]
    fn = np.cross(pos[inv[:, 1]] - pos[inv[:, 0]], pos[inv[:, 2]] - pos[inv[:, 0]])
    nrm = np.zeros_like(pos)
    for c in range(3):
        np.add.at(nrm, inv[:, c], fn)
    nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-30)
    out = Part(part.name if part else "field", pos.astype(np.float32), nrm.astype(np.float32), inv, F,
               part.color if part else None, dict(part.tags) if part else {}, part.faces if part else int(F.max(initial=0) + 1))
    return out, mag[key[:, 0]], deform


def refine(part, longest: float, cap: int = 400_000):
    """Splits the triangles of a render Part until no edge is longer than ``longest`` (or the mesh has
    ``cap`` triangles), so a field sampled at the vertices shows as it is on a coarse mesh (a flat face
    is two triangles). Split edges are shared: no cracks."""
    import numpy as np

    P, N, T, F = (part.positions.astype(np.float64), part.normals.astype(np.float64),
                       part.indices.astype(np.int64).reshape(-1, 3), part.face_ids.astype(np.int64))
    while len(T) < cap:
        a, b = T, np.roll(T, -1, axis=1)  # edge k of a triangle: corner k to corner k+1
        long_ = np.linalg.norm(P[a] - P[b], axis=2) > longest
        if not long_.any():
            break
        lo, hi = np.minimum(a, b)[long_], np.maximum(a, b)[long_]
        keys, inv = np.unique(lo * len(P) + hi, return_inverse=True)
        i, j = keys // len(P), keys % len(P)
        mid = np.full(T.shape, -1)
        mid[long_] = len(P) + inv
        nm = N[i] + N[j]
        P = np.vstack([P, (P[i] + P[j]) / 2])
        N = np.vstack([N, nm / np.maximum(np.linalg.norm(nm, axis=1, keepdims=True), 1e-12)])
        out, faces = [], []
        for t, m, f in zip(T, mid, F):
            k = int((m >= 0).sum())
            if k == 0:
                tris = [t]
            elif k == 3:
                tris = [(t[0], m[0], m[2]), (m[0], t[1], m[1]), (m[2], m[1], t[2]), (m[0], m[1], m[2])]
            else:
                r = int(np.argmax(m >= 0)) if k == 1 else int(np.argmin(m >= 0))  # the split (k=1) or kept (k=2) edge
                c = [t[(r + q) % 3] for q in range(3)]
                e = [m[(r + q) % 3] for q in range(3)]
                if k == 1:
                    tris = [(c[0], e[0], c[2]), (e[0], c[1], c[2])]
                else:  # edges 1 and 2 split, edge 0 (c0-c1) kept
                    tris = [(c[0], c[1], e[1]), (c[0], e[1], e[2]), (e[2], e[1], c[2])]
            out += tris
            faces += [f] * len(tris)
        T, F = np.array(out, dtype=np.int64), np.array(faces, dtype=np.int64)
    part.positions, part.normals = P.astype(np.float32), N.astype(np.float32)
    part.indices, part.face_ids = T.astype(np.uint32), F.astype(part.face_ids.dtype)
    return part


def sample_grid(grid, origin, step: float, points):
    """Trilinear interpolation of a node grid at points (clamped to the grid), as the viewer does."""
    import numpy as np

    N = np.array(grid.shape[:3])
    q = np.clip((np.asarray(points, dtype=np.float64) - np.asarray(origin, dtype=np.float64)) / step, 0, N - 1)
    b = np.minimum(np.floor(q).astype(np.int64), np.maximum(N - 2, 0))
    t = q - b
    out = 0
    for c in ((0, 0, 0), (0, 0, 1), (0, 1, 0), (0, 1, 1), (1, 0, 0), (1, 0, 1), (1, 1, 0), (1, 1, 1)):
        w = np.prod([t[:, d] if c[d] else 1 - t[:, d] for d in range(3)], axis=0)
        idx = np.minimum(b + np.array(c), N - 1)
        v = grid[idx[:, 0], idx[:, 1], idx[:, 2]]
        out = out + (w[:, None] * v if v.ndim == 2 else w * v)
    return out


def scene(target: str, frame: int | None = None, field: str | None = None):
    """(parts, overlay or None, caption) for a file or an output folder (its output.json, or inferred);
    a sequence shows its last frame, or ``frame`` (negative counts from the end); ``field`` picks an
    overlay's field by label (default: the first)."""
    import numpy as np

    from .render import Overlay

    if os.path.isfile(target):
        return to_parts(target), None, os.path.basename(target)
    meta = None
    jpath = os.path.join(target, "output.json")
    if os.path.exists(jpath):
        try:
            with open(jpath) as f:
                meta = json.load(f)
        except ValueError as e:
            raise CliError(f"{jpath}: not valid JSON ({e})") from None
    folder = os.path.basename(os.path.normpath(target))
    files = sorted(f for f in os.listdir(target) if f.lower().endswith(GEOMETRY) and not f.startswith("."))
    kind = (meta or {}).get("kind")
    overlay = None

    def file_in(name):
        p = os.path.join(target, name)
        if not os.path.exists(p):
            raise CliError(f"{jpath} names {name!r}, which is not in {target}")
        return p

    if kind == "assembly":
        parts = []
        drawn, placed = [0], 0
        for e in meta.get("parts", []):
            ps = to_parts(file_in(e["file"]), e.get("color"), (e.get("name") or "").rsplit("/", 1)[-1] or None, e.get("material"))
            for p in ps:
                p.path = e.get("name") or p.path
            if e.get("transforms") is not None:  # placed copies: the file once, drawn at each placement
                T = read_transforms(e["transforms"], target, jpath)
                ps = copies(ps, T, e.get("name") or e["file"], drawn)
                placed += len(T) - 1
            else:
                drawn[0] += sum(len(p.indices) for p in ps)
            parts += _placed(ps, e.get("transform"))
        caption = f"{folder} (assembly, {len(parts) + placed:,} parts)"
    elif kind == "replay":
        _need_tule()
        from tule.replay import read_frame
        from .render import Part
        try:
            decoded = read_frame(target, -1 if frame is None else frame)
            parts = [Part(p.name, p.positions, p.normals, p.indices, np.zeros(len(p.indices), np.int32),
                          _rgb(p.material["color"]), material=(p.material["metal"], p.material["roughness"]))
                     for p in decoded.parts]
        except (OSError, ValueError, KeyError) as e:
            raise CliError(f"{folder}: {e}") from None
        caption = f"{folder} (replay, frame {decoded.number} / {decoded.count})"
    elif kind == "sequence":
        frames = meta.get("frames") or []
        if not frames:
            raise CliError(f"{jpath}: the sequence has no frames yet")
        # counted from 1, as the viewer's slider (7 / 16); -1 is the last
        n = len(frames)
        i = n - 1 if frame is None else frame - 1 if 1 <= frame <= n else n + frame if -n <= frame <= -1 else None
        if i is None:
            raise CliError(f"{folder} has frames 1 to {n}, not {frame}")
        fr = frames[i]
        if fr.get("parts"):  # a motion frame: parts placed
            parts = [q for e in fr["parts"] for q in _placed(to_parts(file_in(e["file"]), e.get("color"), e.get("name"), e.get("material")), e.get("transform"))]
        else:
            parts = to_parts(file_in(fr["file"]))
        vals = ", ".join(f"{k} {v:.4g}" for k, v in (fr.get("values") or {}).items())
        caption = f"{folder}: frame {i + 1} of {len(frames)} ({meta.get('status', 'done')})" + (f", {fr['label']}" if fr.get("label") else "") + (f", {vals}" if vals else "")
    elif kind in ("part", "overlay"):
        name = meta.get("file") or (files[0] if files else None)
        if not name:
            raise CliError(f"{jpath}: no \"file\" and no geometry in {target}")
        parts = to_parts(file_in(name), meta.get("color"), material=meta.get("material"))
        caption = f"{folder}/{name}"
        if kind == "overlay":
            overlay = Overlay()
            faces = {k: (v if isinstance(v, dict) else {"label": str(v)}) for k, v in (meta.get("faces") or {}).items()}
            vals = [f["value"] for f in faces.values() if _is_value(f)]
            sc = meta.get("scale") if isinstance(meta.get("scale"), dict) else {}
            lo = float(sc["min"]) if isinstance(sc.get("min"), (int, float)) else min(vals, default=0.0)
            hi = float(sc["max"]) if isinstance(sc.get("max"), (int, float)) else max(vals, default=1.0)
            unit = f" {sc['unit']}" if sc.get("unit") else ""
            for fid, spec in faces.items():
                try:
                    key = (0, int(str(fid).lstrip("f")))
                except ValueError:
                    raise CliError(f"{jpath}: face key {fid!r} is not a face id (use \"12\" for f12)") from None
                if _is_value(spec):
                    t = (spec["value"] - lo) / (hi - lo) if hi > lo else 0.5
                    overlay.faces[key] = {"color": _ramp(t), "label": spec.get("label") or f"{spec['value']:.3g}{unit}"}
                    continue
                overlay.faces[key] = {"color": _overlay_color(spec), "label": spec.get("label") or spec.get("role") or spec.get("severity") or ""}
            for a in meta.get("arrows") or []:
                if "at" not in a or "dir" not in a:
                    raise CliError(f"{jpath}: every arrow needs \"at\" and \"dir\" (got {a})")
                overlay.arrows.append(a)
            caption += f" (overlay, {len(overlay.faces)} faces, {len(overlay.arrows)} arrows)"
            fields = [f for f in meta.get("fields") or [] if isinstance(f, dict)]
            if fields and isinstance(fields[0], dict) and isinstance(pick_field(fields, field, jpath).get("mesh"), dict):
                spec = pick_field(fields, field, jpath)
                surf, mag, deform = surface_field(spec, file_in, jpath, parts[0] if parts else None)
                flo, fhi = float(spec.get("min", mag.min())), float(spec.get("max", mag.max()))
                surf.colors = ramp_array((mag - flo) / (fhi - flo) if fhi > flo else np.full(len(mag), 0.5))
                parts = [surf] + parts[1:]
                overlay.scale = {"label": spec.get("label") or "value", "unit": spec.get("unit") or "",
                                 "min": flo, "max": fhi, "note": spec.get("note") or "", "deform": deform, "colors": RAMP_RGB}
                others = [f.get("label") for f in fields if f is not spec]
                caption += f" · {spec.get('label')}" + (f" (also: {', '.join(others)}; --field)" if others else "")
            elif fields:
                spec = pick_field(fields, field, jpath)
                grid = load_field(file_in(str(spec.get("file"))), spec, jpath)
                deform = float(spec.get("deform") or 0) if grid.ndim == 4 else 0.0
                for p in parts:
                    refine(p, 1.5 * float(spec["step"]))
                    v = sample_grid(grid, spec["origin"], float(spec["step"]), p.positions)
                    mag = np.linalg.norm(v, axis=1) if v.ndim == 2 else v
                    flo, fhi = float(spec.get("min", mag.min())), float(spec.get("max", mag.max()))
                    p.colors = ramp_array((mag - flo) / (fhi - flo) if fhi > flo else np.full(len(mag), 0.5))
                    if deform:
                        p.positions = (p.positions + deform * v).astype(np.float32)
                overlay.scale = {"label": spec.get("label") or "value", "unit": spec.get("unit") or "",
                                 "min": flo, "max": fhi, "note": spec.get("note") or "", "deform": deform, "colors": RAMP_RGB}
                others = [f.get("label") for f in fields if f is not spec]
                caption += f" · {spec.get('label')}" + (f" (also: {', '.join(others)}; --field)" if others else "")
            elif vals:
                overlay.scale = {"label": sc.get("label") or "value", "unit": sc.get("unit") or "",
                                 "min": lo, "max": hi, "colors": RAMP_RGB}
    elif kind is None:
        if not files:
            raise CliError(f"{target}: no STEP or STL files in this output")
        if _numbered(files):
            parts = to_parts(os.path.join(target, files[-1]))
            caption = f"{folder}/{files[-1]} (last of {len(files)} frames)"
        else:
            parts = [p for f in files for p in to_parts(os.path.join(target, f))]
            caption = folder if len(files) > 1 else f"{folder}/{files[0]}"
    else:
        raise CliError(f"{jpath}: unknown kind {kind!r} (part, assembly, sequence, replay, overlay)")
    if meta and meta.get("title"):
        caption = f"{meta['title']}: {caption}"
    return parts, overlay, caption


# ---------------------------------------------------------------- commands


def remote(args, argv: list[str], out: str | None = None):
    """Runs a machine command on project args.project's machine over tule ssh (from your own
    computer); its stdout goes to the file out (a PNG) or to ours."""
    import shlex

    which = ["--machine", args.machine] if getattr(args, "machine", None) else []
    cmd = [sys.executable, "-m", "tule_cli", "ssh", "-p", args.project, *which, "--", shlex.join(argv)]
    if out is None:
        sys.exit(subprocess.call(cmd))
    with open(out, "wb") as f:
        r = subprocess.run(cmd, stdout=f, stderr=subprocess.PIPE, text=True)
    # the machine says where it wrote: here that is out, not its stdout
    said = r.stderr.replace("the PNG to stdout", f"{out} (from {args.project}'s machine)")
    sys.stderr.write(said)
    if r.returncode:
        os.remove(out)
        sys.exit(r.returncode)
    if "tule: wrote" not in said:
        print(f"tule: wrote {out} (from {args.project}'s machine)", file=sys.stderr)


def _write_png(args, data: bytes, what: str):
    if args.o == "-":
        sys.stdout.buffer.write(data)
        sys.stdout.flush()
        out = "the PNG to stdout"
    else:
        out = os.path.abspath(args.o)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, "wb") as f:
            f.write(data)
    print(f"tule: wrote {out}: {what}", file=sys.stderr)


def _chart(args):
    """A Vega-Lite chart as the viewer draws it, its data files (csv, tsv, json) beside it read in."""
    if not os.path.isfile(args.file):
        raise CliError(f"no such file: {args.file}")
    try:
        import vl_convert
    except ImportError:
        raise CliError("rendering a chart needs vl-convert-python (pip install vl-convert-python); "
                       "or read its data file and check the numbers") from None
    try:
        with open(args.file) as f:
            spec = json.load(f)
    except ValueError as e:
        raise CliError(f"{args.file}: not JSON: {e}") from None
    here = os.path.dirname(os.path.abspath(args.file))

    def inline(v):  # vl-convert loads no local files: the data goes in the spec
        if isinstance(v, list):
            return [inline(x) for x in v]
        if not isinstance(v, dict):
            return v
        v = {k: inline(x) for k, x in v.items()}
        url = (v.get("data") or {}).get("url") if isinstance(v.get("data"), dict) else None
        if isinstance(url, str):
            path = os.path.normpath(os.path.join(here, url))
            if os.path.dirname(path) != here or not os.path.isfile(path):
                raise CliError(f"{args.file}: data {url!r}: a chart reads only files next to it")
            ext = os.path.splitext(path)[1].lower().lstrip(".")
            fmt = {"type": ext if ext in ("csv", "tsv") else "json", **(v["data"].get("format") or {})}
            v["data"] = {"values": open(path).read(), "format": fmt}
        return v

    spec = inline(spec)
    vega = "/vega/v" in str(spec.get("$schema", ""))
    try:
        if vega:
            data = vl_convert.vega_to_png(spec, scale=args.size / 600)
        else:
            if spec.get("width", "container") == "container":
                spec["width"] = 600
            spec.setdefault("height", 320)
            data = vl_convert.vegalite_to_png(spec, scale=args.size / 600)
    except ValueError as e:
        raise CliError(f"{args.file}: {str(e).strip()[-400:]}") from None
    _write_png(args, data, f"the chart {args.file}")


def _pdf_page(args):
    import shutil
    import subprocess
    import tempfile

    if not os.path.isfile(args.file):
        raise CliError(f"no such file: {args.file}")
    if not shutil.which("pdftoppm"):
        raise CliError("rendering a PDF needs pdftoppm (apt-get install poppler-utils)")
    page = args.frame or 1
    with tempfile.TemporaryDirectory() as d:
        r = subprocess.run(["pdftoppm", "-png", "-f", str(page), "-l", str(page), "-scale-to", str(args.size), "-singlefile",
                            args.file, os.path.join(d, "p")], capture_output=True, text=True)
        if r.returncode:
            raise CliError(f"cannot render page {page} of {args.file}: {r.stderr.strip()[-300:]}")
        data = open(os.path.join(d, "p.png"), "rb").read()
    _write_png(args, data, f"page {page} of {args.file} (--frame N for another page)")


CAMERA_KEYS = ("azimuth", "elevation", "distance", "fov", "fit", "target", "target_part", "cam")


def _camera_args(args) -> dict:
    """The camera options given on the command line, as a batch camera's keys."""
    out = {k: getattr(args, k) for k in CAMERA_KEYS if getattr(args, k, None) is not None and getattr(args, k) is not False}
    if args.height:
        out["size"] = [args.size, args.height]
    return out


def _forward(args) -> list[str]:
    """The options to pass on to the machine (tule screenshot -p)."""
    argv = ["--view", args.view, "--size", f"{args.size}x{args.height}" if args.height else str(args.size)]
    argv += (["--output", args.output] if args.output else []) + (["--labels"] if args.labels else [])
    argv += ["--frame", str(args.frame)] if args.frame is not None else []
    argv += ["--field", args.field] if args.field else []
    for k in ("azimuth", "elevation", "distance", "fov", "target", "target_part", "cam"):
        if getattr(args, k) is not None:
            argv += [f"--{k.replace('_', '-')}={getattr(args, k)}"]
    argv += ["--fit"] if args.fit else []
    for h in args.hide or []:
        argv += [f"--hide={h}"]
    argv += [] if args.edges else ["--no-edges"]
    argv += [f"--section={args.section}"] if args.section else []
    return argv


def cmd_screenshot(args):
    try:
        from .camera import parse_size

        args.size, args.height = parse_size(args.size)
    except ValueError as e:
        raise CliError(str(e)) from None
    if args.project:  # from your own computer: render on the machine, write the PNG here
        argv = ["tule", "screenshot", *([args.file] if args.file else []), "-o", "-", *_forward(args)]
        if args.cameras:
            return _remote_batch(args, argv)
        return remote(args, argv, None if args.o == "-" else args.o)
    if args.output and not args.file and os.path.splitext(args.output)[1].lower() in (".pdf", ".png", ".jpg", ".jpeg", ".svg", ".json", ".md"):
        args.file, args.output = os.path.join(outputs_root(), args.output), None  # --output drawing/drawing.pdf
    if args.file and args.file.lower().endswith(".pdf"):  # a drawing: its page as the sheet looks
        return _pdf_page(args)
    if args.file and args.file.lower().endswith(".vl.json"):
        return _chart(args)
    try:
        from .render import VIEWS, prepare, render
    except ImportError as e:
        raise CliError(f"tule screenshot needs numpy and Pillow ({e.name} is missing): pip install numpy pillow") from None
    if args.view not in VIEWS:
        raise CliError(f"unknown view {args.view!r}; use one of {', '.join(VIEWS)}")
    batch = _read_cameras(args.cameras) if args.cameras else None
    target = find_output(args.output, args.file)
    t0 = __import__("time").time()
    parts, overlay, caption = scene(target, args.frame, args.field)
    import numpy as np

    if not any(len(p.indices) for p in parts):
        raise CliError(f"{args.output or args.file or target}: nothing to draw (no shape with faces)")
    prep = prepare(parts)
    if batch is not None:
        return _batch(args, prep, overlay, target, batch, __import__("time").time() - t0)
    spec = _camera_args(args)
    hidden = _hidden(prep, args.hide or [])
    if spec or args.section or any(c is not None for _, c in hidden):
        img, rep, cam, hidden = _shoot(prep, overlay, {"view": args.view, "hide": args.hide or [], "edges": args.edges,
                                                       "labels": args.labels, "size": [args.size, args.height],
                                                       **({"section": args.section} if args.section else {}), **spec})
        what = f"{img.width}×{img.height}, camera az {_g(cam.azimuth)} el {_g(cam.elevation)} distance {_g(cam.distance)} mm " \
               f"target {_vec(cam.target)} fov {_g(cam.fov)}"
    else:
        shown = [p for i, p in enumerate(prep.parts) if i not in {i for i, _ in hidden}]
        if not shown:
            raise CliError("nothing to draw: every part is hidden")
        P = np.concatenate([p.positions for p in shown if len(p.positions)])
        size = P.max(0) - P.min(0)
        caption += " · size " + " x ".join(_g(v) for v in size)
        img, rep = render(shown, args.view, args.size, args.labels, overlay, caption, edges=args.edges)
        what, cam = f"{img.width}×{img.height}, view {args.view}", None
    if args.o == "-":  # to stdout, e.g. to your own computer: tule ssh -p bracket -- tule screenshot -o - > view.png
        out = "the PNG to stdout"
        buf = io.BytesIO()
        img.save(buf, "PNG")
        sys.stdout.buffer.write(buf.getvalue())
        sys.stdout.flush()
    else:
        out = os.path.abspath(args.o)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        tmp = out + ".tmp.png"
        img.save(tmp)
        os.replace(tmp, out)
    lines = [f"tule: wrote {out} ({what}): {target}"]
    if cam is not None:
        sec = f"&section={args.section}" if args.section else ""
        lines.append(f"  viewer link: ?{_link(cam, args.hide)}{sec}  (the same camera in the browser; here: --cam={cam.param()})")
        lines.append(f"  in view: {_in_view(rep)}")
    lines += _face_report(args, parts, overlay, rep, f"this camera" if cam is not None else args.view)
    print("\n".join(lines), file=sys.stderr if args.o == "-" else sys.stdout)


def _face_report(args, parts, overlay, rep, where: str) -> list[str]:
    lines = []
    if (args.labels or overlay is not None) and not any(p.faces for p in parts):
        lines.append("  no labels: a mesh (STL) has no B-rep faces; write STEP to get face ids")
    elif args.labels or overlay is not None:
        lines.append(f"  labeled: {_ids(rep['labeled'])}")
        if rep["small"]:
            lines.append(f"  visible but too small to label: {_ids(rep['small'])}")
    hidden = rep["hidden"] if args.labels or overlay is not None else []  # only when face ids are asked for
    if len(hidden) > 12:  # a count, and the faces that matter by name
        tagged = rep.get("hidden_tagged") or []
        lines.append(f"  {len(hidden)} faces not visible from {where}" + (f", tagged: {_ids(tagged)}" if tagged else "")
                     + " (try another view)")
    elif hidden:
        lines.append(f"  not visible from {where}: {_ids(hidden)} (try another view)")
    return lines


def _in_view(rep) -> str:
    shares = list(rep.get("parts", {}).items())
    if not shares:
        return "nothing (the camera sees no part: check --target and --distance)"
    top = ", ".join(f"{n} {100 * v:.0f}%" if v >= 0.005 else f"{n} <1%" for n, v in shares[:6])
    return top + (f" and {len(shares) - 6} more" if len(shares) > 6 else "") + f"; {100 * rep['covered']:.0f}% of the picture"


def _link(cam, hide) -> str:
    return f"cam={cam.param()}" + _link_hide(hide)


def _link_hide(hide) -> str:
    from urllib.parse import quote

    return f"&hide={quote(','.join(hide), safe='/,[]')}" if hide else ""


def _hidden(prep, names) -> list:
    from .render import select

    out = []
    for n in names:
        for x in str(n).split(","):
            if x.strip():
                try:
                    out += select(prep, x.strip())
                except ValueError as e:
                    raise CliError(f"--hide: {e}") from None
    return out


def _shoot(prep, overlay, spec: dict):
    """One picture through the camera that spec (a batch camera's keys) describes: (image, report, Camera, hidden)."""
    from .camera import FOV, Camera, clamp_elevation, direction_angles, fit_distance, parse_cam, parse_size, parse_vec
    from .render import VIEWS, best_iso, bounds, render_camera, select

    try:
        W, H = parse_size(spec.get("size") or 1200)
        if not H:
            H = round(W * 3 / 4)
        view = spec.get("view") or "iso"
        if view not in VIEWS:
            raise ValueError(f"unknown view {view!r}; use one of {', '.join(VIEWS)}")
        hidden = _hidden(prep, spec.get("hide") or [])
        base = parse_cam(spec["cam"]) if spec.get("cam") else None
        if base is not None:
            az, el, fov, target, dist = base.azimuth, base.elevation, base.fov, base.target, base.distance
        else:
            az, el = direction_angles(best_iso(prep.parts) if view == "iso" else VIEWS[view])
            fov, target, dist = FOV, None, None
        az = float(spec["azimuth"]) if spec.get("azimuth") is not None else az
        el = clamp_elevation(float(spec["elevation"]) if spec.get("elevation") is not None else el)
        fov = float(spec["fov"]) if spec.get("fov") is not None else fov
        if not 0.1 <= fov <= 170:
            raise ValueError(f"fov is the vertical field of view, 0.1 to 170 degrees, not {fov:g}")
        sel = None
        if spec.get("target_part"):
            sel = select(prep, str(spec["target_part"]))
        lo, hi = bounds(prep, sel, hidden)
        if spec.get("target") is not None:
            target = parse_vec(spec["target"])
        elif target is None or sel is not None:
            target = tuple(float(v) for v in (lo + hi) / 2)
        if spec.get("distance") is not None:
            dist = float(spec["distance"])
            if not dist > 0:
                raise ValueError(f"distance is mm from the target to the camera, more than 0, not {dist:g}")
        cam = Camera(az, el, dist or 1.0, tuple(target), fov)
        if spec.get("distance") is None and (dist is None or spec.get("fit") or sel is not None):
            cam = Camera(az, el, fit_distance(lo, hi, cam, W / H), tuple(target), fov)
        edges = spec.get("edges", True)
        section = None
        if spec.get("section"):
            from .render import parse_section

            ax, off, flip = parse_section(spec["section"])
            if off is None:  # through the middle of what is drawn
                plo, phi = bounds(prep, None, hidden)
                off = float(plo[ax] + phi[ax]) / 2
            section = (ax, off, flip)
        img, rep = render_camera(prep, cam, W, H, hidden, edges=edges is not False, labels=bool(spec.get("labels")),
                                 overlay=overlay, section=section)
    except ValueError as e:
        raise CliError(str(e)) from None
    return img, rep, cam, hidden


def _read_cameras(path: str):
    """A batch's cameras: [{name?, azimuth, elevation, ...}] or {"defaults": {...}, "cameras": [...]}."""
    try:
        text = sys.stdin.read() if path == "-" else open(path).read()
        data = json.loads(text)
    except OSError as e:
        raise CliError(f"--cameras {path}: {e.strerror}") from None
    except ValueError as e:
        raise CliError(f"--cameras {path}: not JSON ({e})") from None
    defaults = {}
    if isinstance(data, dict):
        defaults, data = data.get("defaults") or {}, data.get("cameras")
    if not isinstance(data, list) or not data or not all(isinstance(c, dict) for c in data) or not isinstance(defaults, dict):
        raise CliError(f"--cameras {path}: a list of cameras ({{\"azimuth\": 30, \"elevation\": 20, ...}}), "
                       f"or {{\"defaults\": {{...}}, \"cameras\": [...]}}")
    known = set(CAMERA_KEYS) | {"name", "size", "hide", "edges", "labels", "view", "section"}
    for i, c in enumerate([defaults, *data]):
        bad = sorted(set(c) - known)
        if bad:
            raise CliError(f"--cameras {path}: unknown key {bad[0]!r} (keys: {', '.join(sorted(known))})")
    return [{**defaults, **c, "hide": list(_listed(defaults.get("hide"))) + list(_listed(c.get("hide")))} for c in data]


def _listed(v):
    return [] if v is None else [v] if isinstance(v, str) else list(v)


def _batch(args, prep, overlay, target, cams, load_s: float):
    """Many pictures of one scene (loaded once) into the folder -o, named by each camera's "name", with
    cameras.json: each picture's camera as numbers (and its viewer link) and the parts in view."""
    import tarfile
    import time

    names, seen = [], set()
    for i, c in enumerate(cams):
        n = re.sub(r"[^A-Za-z0-9._-]+", "-", str(c.get("name") or f"{i + 1:04d}")).strip("-.") or f"{i + 1:04d}"
        if n in seen:
            raise CliError(f"--cameras: two cameras are named {n!r}")
        seen.add(n)
        names.append(n)
    to_tar = args.o == "-"
    if to_tar:
        tar = tarfile.open(fileobj=sys.stdout.buffer, mode="w|")
    else:
        folder = os.path.abspath(args.o if args.o != "view.png" else "views")
        if os.path.splitext(folder)[1].lower() == ".png":
            raise CliError("with --cameras, -o is a folder (the pictures are <name>.png in it)")
        os.makedirs(folder, exist_ok=True)
    base = {"view": args.view, "edges": args.edges, "labels": args.labels, "size": [args.size, args.height], **_camera_args(args)}
    manifest = []
    t0 = time.time()

    def put(name: str, data: bytes):
        if to_tar:
            info = tarfile.TarInfo(name)
            info.size, info.mtime = len(data), int(time.time())
            tar.addfile(info, io.BytesIO(data))
        else:
            out = os.path.join(folder, name)
            with open(out + ".tmp", "wb") as f:
                f.write(data)
            os.replace(out + ".tmp", out)

    specs = [{**base, **{k: v for k, v in c.items() if k != "name"}, "hide": [*(args.hide or []), *c["hide"]]} for c in cams]
    for n, spec in zip(names, specs):  # every camera checked before the first picture
        try:
            _check(prep, spec)
        except CliError as e:
            raise CliError(f"camera {n!r}: {e}") from None
    # several at once: forked workers share the loaded scene as it is (nothing is sent to them); by default
    # on Linux (the machines), where fork is safe for numpy
    auto = (os.cpu_count() or 1) if sys.platform.startswith("linux") else 1
    jobs = max(1, min(args.jobs or min(auto, 4), 16, len(specs)))  # each draws in its own memory (~0.5 GB at 7M triangles)
    global _BATCH
    _BATCH = (prep, overlay)

    def done(results):
        for n, spec, (png, size, camd, rep) in zip(names, specs, results):
            put(f"{n}.png", png)
            manifest.append({"name": n, "file": f"{n}.png", "size": size, **camd, "hide": spec["hide"],
                             "link": f"cam={camd['cam']}" + _link_hide(spec["hide"]), "in_view": rep["parts"], "covered": rep["covered"]})

    if jobs > 1:
        import multiprocessing
        import warnings
        from concurrent.futures import ProcessPoolExecutor

        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)  # "multi-threaded, fork may deadlock": the workers only draw
            with ProcessPoolExecutor(jobs, mp_context=multiprocessing.get_context("fork")) as pool:
                done(pool.map(_one, specs, chunksize=2))
    else:
        done(map(_one, specs))
    took = time.time() - t0
    put("cameras.json", (json.dumps({"source": target, "cameras": manifest}, indent=1) + "\n").encode())
    if to_tar:
        tar.close()
        sys.stdout.flush()
    where = "the pictures to stdout (a tar)" if to_tar else folder
    print(f"tule: wrote {len(manifest)} pictures and cameras.json to {where}: {target}\n"
          f"  loaded in {load_s:.1f} s, then {took:.1f} s for the pictures ({took / len(manifest):.2f} s each, {jobs} at a time)",
          file=sys.stderr if to_tar else sys.stdout)


_BATCH = None  # (prepared scene, overlay) while a batch runs: forked workers find it here


def _one(spec):
    prep, overlay = _BATCH
    img, rep, cam, _ = _shoot(prep, overlay, spec)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue(), [img.width, img.height], cam.as_dict(), {"parts": rep["parts"], "covered": rep["covered"]}


def _check(prep, spec):
    """A camera's names and numbers, checked (as _shoot reads them) without drawing."""
    from .camera import parse_cam, parse_size, parse_vec
    from .render import VIEWS, select

    try:
        parse_size(spec.get("size") or 1200)
        if (spec.get("view") or "iso") not in VIEWS:
            raise ValueError(f"unknown view {spec['view']!r}; use one of {', '.join(VIEWS)}")
        _hidden(prep, spec.get("hide") or [])
        if spec.get("cam"):
            parse_cam(spec["cam"])
        if spec.get("target") is not None:
            parse_vec(spec["target"])
        if spec.get("target_part"):
            select(prep, str(spec["target_part"]))
        for k in ("azimuth", "elevation", "distance", "fov"):
            if spec.get(k) is not None and not isinstance(spec[k], (int, float)) or isinstance(spec.get(k), bool):
                float(spec[k])
    except (ValueError, TypeError) as e:
        raise CliError(str(e)) from None


def _remote_batch(args, argv):
    """--cameras with -p: the cameras go to the machine on stdin, the pictures come back as a tar."""
    import shlex
    import tarfile

    try:
        data = sys.stdin.buffer.read() if args.cameras == "-" else open(args.cameras, "rb").read()
    except OSError as e:
        raise CliError(f"--cameras {args.cameras}: {e.strerror}") from None
    folder = os.path.abspath(args.o if args.o not in ("-", "view.png") else "views")
    which = ["--machine", args.machine] if getattr(args, "machine", None) else []
    cmd = [sys.executable, "-m", "tule_cli", "ssh", "-p", args.project, *which, "--", shlex.join([*argv, "--cameras", "-"])]
    r = subprocess.run(cmd, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode:
        sys.stderr.write(r.stderr.decode(errors="replace"))
        sys.exit(r.returncode)
    os.makedirs(folder, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(r.stdout), mode="r:") as tar:
        for m in tar.getmembers():
            if not m.isfile() or os.path.basename(m.name) != m.name:
                continue
            with open(os.path.join(folder, m.name), "wb") as f:
                f.write(tar.extractfile(m).read())
    sys.stderr.write(r.stderr.decode(errors="replace").replace("the pictures to stdout (a tar)", f"{folder} (from {args.project}'s machine)"))


def _ids(names: list[str]) -> str:
    return ", ".join(names) if names else "none"


def _g(x: float) -> str:
    if 1e4 <= abs(x) < 1e12:
        return f"{x:.0f}"
    s = f"{x:.4g}"
    return "0" if s in ("-0", "0") else s


def _vec(v) -> str:
    return "(" + ", ".join(_g(c) for c in v) + ")"


def _dir(v) -> str:
    for i, a in enumerate("xyz"):
        if abs(abs(v[i]) - 1) < 1e-6:
            return ("+" if v[i] > 0 else "-") + a
    return _vec(v)


def inspect_file(path: str) -> list[dict]:
    import numpy as np

    out = []
    for name, item in load_items(path):
        if isinstance(item, np.ndarray):
            tri = item.astype(np.float64)
            vol = float(np.einsum("ij,ij->i", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])).sum() / 6)
            P = tri.reshape(-1, 3)
            out.append({"name": name, "kind": "mesh", "triangles": len(tri), "bounds": [P.min(0).tolist(), P.max(0).tolist()],
                        "size": (P.max(0) - P.min(0)).tolist(), "volume": abs(vol)})
            continue
        if not hasattr(item, "solids"):  # a tule.Mesh (PLY/OBJ outputs, meshed implicit bodies): no B-rep faces
            lo, hi = item.bounds
            out.append({"name": name, "kind": "mesh", "triangles": item.triangles, "color": item.color,
                        "bounds": [list(lo), list(hi)], "size": list(hi - lo), "volume": abs(item.volume),
                        "area": item.area, "closed": item.is_closed, "regions": item.regions, "tags": list(item.tags)})
            continue
        lo, hi = item.bounds
        faces = item.faces.info()
        tag_faces = {}
        for t in item.tags:
            try:
                tag_faces[t] = [f"f{i}" for i in item.faces[t].ids]
            except Exception:
                tag_faces[t] = [f"e{i}" for i in item.edges[t].ids]
        out.append({
            "name": name, "kind": "solid", "color": item.color, "tags": tag_faces,
            "bounds": [list(lo), list(hi)], "size": list(hi - lo),
            "volume": item.volume, "area": item.area, "valid": item.is_valid,
            "solids": len(item.solids), "edges": len(item.edges), "vertices": len(item.vertices),
            "faces": faces,
        })
    return out


def cmd_inspect(args):
    if args.project:
        return remote(args, ["tule", "inspect", *args.file, *(["--json"] if args.json else [])])
    files = []
    for path in args.file:
        if os.path.isdir(path):
            found = [os.path.join(path, f) for f in sorted(os.listdir(path)) if f.lower().endswith(GEOMETRY)]
            if not found:
                raise CliError(f"{path}: no STEP, STL or GLB files")
            files += found
        elif os.path.exists(path):
            files.append(path)
        else:
            raise CliError(f"{path}: no such file")
    result = {f: inspect_file(f) for f in files}
    if args.json:
        print(json.dumps(result, indent=1, default=float))
        return
    for f, parts in result.items():
        print(f"{f}: {len(parts)} part{'s' if len(parts) != 1 else ''}")
        for p in parts:
            if p["kind"] == "mesh":
                print(f"  mesh {p['name']!r}: {p['triangles']} triangles, size {' x '.join(_g(v) for v in p['size'])}, "
                      f"bounds {_vec(p['bounds'][0])}..{_vec(p['bounds'][1])}, volume {_g(p['volume'])}")
                if "closed" in p:
                    tags = f"; tags: {', '.join(p['tags'])}" if p["tags"] else ""
                    print(f"    color {p['color'] or 'none'}  area {_g(p['area'])}  {p['regions']} region(s)  "
                          f"{'closed' if p['closed'] else 'OPEN (not watertight)'}{tags}")
                continue
            tags = "; ".join(f"{t} {', '.join(ids)}" for t, ids in p["tags"].items()) or "none"
            print(f"  part {p['name']!r} color {p['color'] or 'none'}")
            print(f"    size {' x '.join(_g(v) for v in p['size'])}  bounds {_vec(p['bounds'][0])}..{_vec(p['bounds'][1])}")
            print(f"    volume {_g(p['volume'])}  area {_g(p['area'])}  {p['solids']} solid(s)  {'valid' if p['valid'] else 'INVALID (check the last operation)'}")
            print(f"    {len(p['faces'])} faces, {p['edges']} edges, {p['vertices']} vertices; tags: {tags}")
            for fc in p["faces"]:
                extra = ""
                if "normal" in fc:
                    extra = f"normal {_dir(fc['normal'])}"
                if "radius" in fc:
                    extra = f"r {_g(fc['radius'])}"
                t = f"  [{', '.join(fc['tags'])}]" if fc.get("tags") else ""
                print(f"    f{fc['id']:<3} {fc['type']:<8} area {_g(fc['area']):<8} center {_vec(fc['center']):<22} {extra}{t}")


def skills_dir() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    for d in (os.environ.get("TULE_SKILLS"), "/opt/tule/skills", os.path.join(here, "..", "..", "skills"),
              os.path.join(here, "skills")):  # the last: in the installed CLI (web/build.mjs puts them there)
        if d and os.path.isdir(d):
            return os.path.normpath(d)
    raise CliError("cannot find the agent instructions (skills/); set TULE_SKILLS to the folder")


def topics(d: str) -> list[str]:
    names = [f[:-3] for f in os.listdir(d) if f.endswith(".md")]
    return sorted(names, key=lambda n: (DOC_ORDER.index(n) if n in DOC_ORDER else len(DOC_ORDER), n))


def summary(path: str) -> str:
    """The first line after the title."""
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#"):
                return line
    return ""


def _sig(name: str, obj) -> str:
    import inspect

    class Ann(str):  # string annotations (from __future__ import annotations) shown as written
        def __repr__(self):
            return self.strip("'\"")

    if isinstance(obj, property) or not callable(obj):
        return name
    try:
        sig = inspect.signature(obj)
    except (TypeError, ValueError):
        return name
    ann = lambda a: Ann(a) if isinstance(a, str) else a  # noqa: E731
    params = [p.replace(annotation=ann(p.annotation)) for p in sig.parameters.values()
              if p.name != "self" and not p.name.startswith("_")]  # _private: internal
    return name + str(sig.replace(parameters=params, return_annotation=ann(sig.return_annotation)))


def _first(obj) -> str:
    import inspect

    doc = inspect.getdoc(obj.fget if isinstance(obj, property) else obj) or ""
    return doc.split("\n\n")[0].replace("\n", " ")


def _lookup(name: str):
    """The library object a name like ``Shape.fillet``, ``fea.static`` or ``FaceSelection`` means, or None."""
    import importlib
    import inspect
    import sys

    try:
        tule = importlib.import_module("tule")
    except ImportError:
        return None
    path = name.removeprefix("tule.").split(".")
    if path[0].startswith("_"):
        return None
    try:
        obj = importlib.import_module("tule." + path[0])
    except ImportError:
        obj = getattr(tule, path[0], None)
    if obj is None:  # a class the library returns but does not export (FaceSelection, Step)
        obj = next((getattr(m, path[0]) for n, m in sorted(sys.modules.items()) if n.startswith("tule.") and m
                    and inspect.isclass(getattr(m, path[0], None)) and getattr(m, path[0]).__module__ == n), None)
    for part in path[1:]:
        if obj is None:
            break
        obj = inspect.getattr_static(obj, part, None) if inspect.isclass(obj) else getattr(obj, part, None)
    return None if obj is tule else obj


def reference(name: str) -> str | None:
    """Signatures and docs of a library name (``Shape``, ``Shape.fillet``, ``outputs``,
    ``fea.solve``): a function in full, a class or module as a list of its public members."""
    import inspect

    obj = _lookup(name)
    if obj is None:
        return None
    if isinstance(obj, (staticmethod, classmethod)):
        obj = obj.__func__
    title = _sig(name, obj)
    if not (inspect.isclass(obj) or inspect.ismodule(obj)):
        doc = inspect.getdoc(obj.fget if isinstance(obj, property) else obj) or ""
        return f"{title}\n\n{doc}\n" if doc else f"{title}\n"
    lines = [("class " if inspect.isclass(obj) else "") + title, "", inspect.getdoc(obj) or "", ""]
    if inspect.ismodule(obj):
        members = [(n, v) for n, v in vars(obj).items() if not n.startswith("_")
                   and (inspect.isclass(v) or inspect.isfunction(v)) and getattr(v, "__module__", "") == obj.__name__]
    else:
        members = [(n, v) for n, v in vars(obj).items() if not n.startswith("_")
                   and (callable(v) or isinstance(v, (property, staticmethod, classmethod)))]
        for base in obj.__mro__[1:]:
            if base.__module__.startswith("tule"):
                members += [(n, v) for n, v in vars(base).items() if not n.startswith("_") and n not in dict(members)
                            and (callable(v) or isinstance(v, (property, staticmethod, classmethod)))]
    for n, v in members:
        if isinstance(v, (staticmethod, classmethod)):
            v = v.__func__
        lines.append(f"  {_sig(n, v)}")
        if _first(v):
            lines.append(f"      {_first(v)}")
    return "\n".join(lines).rstrip() + "\n"


def _close_names(name: str) -> list[str]:
    """Library names like ``name`` (FaceSelection: Faces, Selection)."""
    import difflib
    import inspect
    import sys

    if _lookup("Shape") is None:
        return []
    have = {n for m, mod in list(sys.modules.items()) if m.startswith("tule.") and mod
            for n, v in vars(mod).items() if not n.startswith("_") and (inspect.isclass(v) or inspect.isfunction(v))
            and getattr(v, "__module__", "") == m}
    low = {n.lower(): n for n in have}
    parts = [p for p in _camel_parts(name) if len(p) > 3]
    hits = [low[p.lower()] for p in parts if p.lower() in low]
    return list(dict.fromkeys(hits + difflib.get_close_matches(name, sorted(have), n=3, cutoff=0.6)))[:4]


def _camel_parts(name: str) -> list[str]:
    import re

    return re.findall(r"[A-Z][a-z]+s?|[a-z]+", name) + [w + "s" for w in re.findall(r"[A-Z][a-z]+", name)]


def _no_member(owner: str, name: str) -> str:
    import difflib

    obj = _lookup(owner)
    have = [n for n in dir(obj) if not n.startswith("_")
            and (getattr(getattr(obj, n), "__module__", None) or "tule").startswith("tule")]
    close = difflib.get_close_matches(name, have, n=3, cutoff=0.6)
    return (f"{owner} has no {name!r}" + (f"; close: {', '.join(close)}" if close else "")
            + f" (tule docs {owner} lists what it has)")


def cmd_docs(args):
    d = skills_dir()
    names = topics(d)
    if not args.topic:
        print("tule docs <topic>:")
        for n in names:
            print(f"  {n:<13} {summary(os.path.join(d, n + '.md'))}")
        print("or a library name for its signatures and docs: tule docs Shape, tule docs outputs.sequence, tule docs tule.fea")
        return
    if args.topic not in names:
        ref = reference(args.topic)
        if ref is None and "." in args.topic and _lookup(args.topic.rsplit(".", 1)[0]) is not None:
            raise CliError(_no_member(*args.topic.rsplit(".", 1)))
        if ref is None and re.fullmatch(r"[A-Za-z][\w-]*", args.topic):
            word = re.compile(rf"\b{re.escape(args.topic)}", re.I)
            hits = sorted(((len(word.findall(open(os.path.join(d, n + ".md")).read())), n) for n in names if n != "index"),
                          reverse=True)
            hits = [n for k, n in hits if k]
            if hits:
                print(f"tule: no topic {args.topic!r}; showing {hits[0]}, where it comes up most"
                      + (f" (also: {', '.join(hits[1:4])})" if hits[1:] else ""), file=sys.stderr)
                with open(os.path.join(d, hits[0] + ".md")) as f:
                    sys.stdout.write(f.read())
                return
        if ref is None:
            close = _close_names(args.topic.split(".")[0])
            raise CliError(f"no topic {args.topic!r}" + (f"; library names close to it: {', '.join(close)}" if close else "")
                           + f"; topics: {', '.join(names)}, or a library name (tule docs Shape.fillet)")
        sys.stdout.write(ref)
        return
    with open(os.path.join(d, args.topic + ".md")) as f:
        sys.stdout.write(f.read())


def local_request(msg: dict, timeout: float = 900) -> dict:
    """One request to the tule-agent on this machine (line-delimited JSON over its Unix socket)."""
    if not os.path.exists(SOCKET):
        raise CliError(f"no tule-agent socket at {SOCKET}: is tule-agent running? (it is the machine's entrypoint)")
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(SOCKET)
        s.sendall(json.dumps(msg).encode() + b"\n")
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
    except OSError as e:
        raise CliError(f"tule-agent at {SOCKET}: {e}") from None
    finally:
        s.close()
    try:
        r = json.loads(buf)
    except ValueError:
        raise CliError(f"tule-agent at {SOCKET} sent no answer") from None
    if r.get("error"):
        raise CliError(f"tule-agent: {r['error']}")
    return r


def snapshot_here():
    r = local_request({"op": "snapshot", "reason": "manual"})
    print(f"tule: snapshot {r['snapshot']}" + ("" if r.get("changed", True) else " (nothing changed since)"))


def add_commands(add):
    """Registers the machine commands with the CLI's `add(name, fn, help, project)`."""
    sp = add("screenshot", cmd_screenshot, "render an output or a STEP/STL file to PNG (the agent's eyes)", project=False)
    sp.add_argument("file", nargs="?", help="a STEP/STL file, an output folder (default: the newest output), a PDF drawing or a chart (*.vl.json)")
    sp.add_argument("-o", default="view.png", help="the PNG to write, or - for stdout (default: view.png)")
    sp.add_argument("--output", help="an output's name in the outputs folder")
    sp.add_argument("--view", default="iso", help="iso (default), front, back, left, right, top, bottom")
    sp.add_argument("--labels", action="store_true", help="label visible faces with their ids and tags (f12 · load)")
    sp.add_argument("--size", default="1200", help="image width in pixels (default 1200), or WxH (a camera: exactly that)")
    sp.add_argument("--azimuth", type=float, help="camera: degrees about +Z from +X toward +Y (front is -90)")
    sp.add_argument("--elevation", type=float, help="camera: degrees above the XY plane")
    sp.add_argument("--distance", type=float, help="camera: mm from the target (default: --fit)")
    sp.add_argument("--fov", type=float, help="camera: vertical field of view in degrees (default 30, as the viewer)")
    sp.add_argument("--fit", action="store_true", help="camera: back off until the target part (or everything shown) fits")
    sp.add_argument("--target", help="camera: the point looked at, X,Y,Z in mm (default: the middle of what is framed)")
    sp.add_argument("--target-part", help="camera: frame this part or group by name (heatshield, ship/flaps, tiles[17])")
    sp.add_argument("--cam", help="camera: az,el,distance,tx,ty,tz[,fov], the viewer link's cam= (Copy view link)")
    sp.add_argument("--hide", action="append", help="a part or group not drawn (repeat, or comma-separated)")
    sp.add_argument("--section", help="a cutaway, as the viewer's Section: AXIS[:OFFSET][:flip], e.g. y:0 (keeps y >= 0; "
                    "no offset: through the middle), z:1200:flip; where a part is cut open it shows a hatched cap")
    sp.add_argument("--edges", action=__import__("argparse").BooleanOptionalAction, default=True,
                    help="draw the CAD edges and outlines (default); --no-edges for many small parts or to compare with photos")
    sp.add_argument("--cameras", help="a JSON file (or - for stdin) of cameras, one picture each into the folder -o, the model "
                    "loaded once: [{\"name\": \"fins\", \"azimuth\": 45, \"elevation\": 10, \"target_part\": \"fins\"}, ...] "
                    "or {\"defaults\": {...}, \"cameras\": [...]}; keys as the options (distance, target [x, y, z], fov, fit, "
                    "cam, size, hide, edges, labels, view); -o/cameras.json lists each camera as numbers and the parts in view")
    sp.add_argument("--jobs", type=int, help="with --cameras: pictures drawn at once (default on Linux: the cores, up to 4)")
    sp.add_argument("--frame", type=int, help="sequence or replay frame, from 1 as in the viewer (default last, -2 previous), or PDF page")
    sp.add_argument("--page", type=int, dest="frame", help="a PDF's page, from 1 (a datasheet's drawing)")
    sp.add_argument("-p", "--project", help="from your own computer: render on this project's machine, write the PNG here")
    sp.add_argument("--field", help="an overlay field to color by, by label (default: the first; e.g. displacement)")
    sp.add_argument("--machine", help="with -p: which machine (when several run)")
    sp = add("inspect", cmd_inspect, "parts, bounds, volume, faces with ids, types, areas and tags", project=False)
    sp.add_argument("file", nargs="+", help="STEP/STL files or output folders")
    sp.add_argument("--json", action="store_true", help="print JSON instead of text")
    sp.add_argument("-p", "--project", help="from your own computer: inspect files on this project's machine")
    sp.add_argument("--machine", help="with -p: which machine (when several run)")
    sp = add("docs", cmd_docs, "the agent instructions: tule docs lists topics, tule docs <topic> prints one", project=False)
    sp.add_argument("topic", nargs="?")
