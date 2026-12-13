"""Seekable recordings of changing triangle meshes.

Use outputs.replay() for snapshots or changed tiles, Pack for precomputed
triangle lifetimes, and attach() for a project archive made by tule replay push.
No frames are rendered or stored as images.
"""
from __future__ import annotations

import base64
import gzip
import io
import json
import re
import tempfile
from pathlib import Path

import numpy as np

from . import genau, outputs
from ._geometry_stream import LIGHTING, MAX_PACKET, Pack, _write
from ._replay_frame import Frame, FramePart, read_frame  # noqa: F401

_IDENTITY = np.eye(4, dtype="<f4")[:3]
_EMPTY = object()
# One corner is position xyz and shading normal xyz. Multiset keys include a
# duplicate rank. This keeps coincident triangles when one copy disappears.
_KEY = np.dtype([("corners", "V72"), ("rank", "<u4")])
_SPAN = np.dtype([("corners", "V72"), ("birth", "<u4"), ("death", "<u4")])


def _keys(item):
    if item is None:
        return np.empty(0, _KEY)
    if genau.is_solid(item):
        item = genau.solid(item)
        points, faces, normals = item.positions, item.indices, item.corner_normals
    elif isinstance(item, (tuple, list)) and len(item) in (2, 3):
        points, faces = item[:2]
        normals = item[2] if len(item) == 3 else None
    else:
        mesh = item.to_mesh()
        points, faces, normals = mesh.positions, mesh.indices, mesh.normals
    points = np.asarray(points, dtype="<f4")
    faces = np.asarray(faces)
    if not faces.size:
        return np.empty(0, _KEY)
    if (points.ndim != 2 or points.shape[1] != 3 or faces.ndim != 2 or faces.shape[1] != 3
            or faces.dtype.kind not in "ui" or faces.min() < 0 or faces.max() >= len(points)):
        raise ValueError("expected (n, 3) points and (m, 3) integer triangle indices in range")
    p = points[faces]
    if normals is None or not np.size(normals):
        n = np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0])
        n = np.broadcast_to(n[:, None, :], p.shape)
    else:
        n = np.asarray(normals, dtype="<f4")
        if n.shape == points.shape:
            n = n[faces]
        if n.shape != p.shape:
            raise ValueError("provide one normal per vertex or per triangle corner")
    if not np.isfinite(n).all() or not np.isfinite(p).all():
        raise ValueError("non-finite replay geometry")
    length = np.linalg.norm(n, axis=2, keepdims=True)
    n = np.divide(n, length, out=np.zeros_like(n), where=length > 0)
    tri = np.concatenate((p, n), axis=2).astype("<f4", copy=False)
    tri[tri == 0] = 0  # normalize signed zeros
    # The smallest cyclic permutation is independent of vertex/face numbering
    # and does not match the reverse winding. Compare bytes, never tolerances.
    keys = np.ascontiguousarray(tri).reshape(-1, 18).view("V72").ravel()
    for shift in (1, 2):
        other = np.roll(tri, shift, axis=1).reshape(-1, 18).view("V72").ravel()
        # void scalars support equality, but ordering requires a record type.
        pair = np.column_stack((keys, other)).view([("v", "V72")])
        pair.sort(axis=1, order="v")
        keys = pair[:, 0]["v"]
    keys.sort()
    out = np.empty(len(keys), _KEY)
    out["corners"] = keys
    seq = np.arange(len(keys), dtype=np.uint32)
    out["rank"] = seq - np.maximum.accumulate(np.where(np.r_[True, keys[1:] != keys[:-1]], seq, 0))
    return out


def _matrix(value):
    if value is None:
        return np.zeros((3, 4), dtype="<f4")
    t = np.asarray(value, dtype="<f4")
    if t.shape == (4, 4) and np.array_equal(t[3], (0, 0, 0, 1)):
        t = t[:3]
    if t.shape != (3, 4) or not np.isfinite(t).all():
        raise ValueError("expected a 3x4 or 4x4 rigid placement, or None to hide a body")
    r = t[:, :3]
    if not np.allclose(r @ r.T, np.eye(3), atol=1e-4) or np.linalg.det(r) <= 0:
        raise ValueError("placements need a rotation and translation")
    return t.copy()


def _publish(folder, meta, title, archive=None):
    data = dict(kind="replay", file="scene.tgr", frameCount=meta["frames"], fps=meta["fps"],
                bytes=sum(meta["sizes"]), peak=meta["peak"])
    if title:
        data["title"] = title
    if archive:
        data["archive"] = archive
    outputs._write_json(str(folder), data)
    return str(folder)


def attach(name, descriptor, *, title=None):
    """Write an output backed by immutable packets in the same Tule project.

    Pass the path to the JSON descriptor that 'tule replay push' returned.
    This reads only the small local index and does not require a network call.
    """
    ref = json.loads(Path(descriptor).read_text()) if not isinstance(descriptor, dict) else descriptor
    if ref.get("version") != 1 or not re.fullmatch(r"[a-f0-9]{64}", ref.get("archive", "")):
        raise ValueError("invalid project replay descriptor")
    data = base64.b64decode(ref["index"], validate=True)
    if not 16 < len(data) <= MAX_PACKET:
        raise ValueError("invalid replay index size")
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as f:
        raw = f.read((20 << 20)+1)
    if len(raw) > 20 << 20:
        raise ValueError("replay index too large")
    meta = json.loads(raw)
    if meta.get("version") != 1:
        raise ValueError("unsupported replay index")
    folder = Path(outputs._folder(name))
    _write(folder/"scene.tgr", data)
    return _publish(folder, meta, title, ref["archive"])


class Replay:
    """Record frames in a with block. Store only live faces, spool expired ones."""

    def __init__(self, name, *, fps=60, window=240, title=None, camera=None, ground=None, lighting="neutral"):
        if not isinstance(window, int) or not 1 <= window <= 4096 or not 0 < fps <= 240:
            raise ValueError("use 1 to 4096 frames per window, and fps between 0 and 240")
        if lighting not in LIGHTING:
            raise ValueError("lighting must be neutral or soft")
        self.fps, self.window, self.title = fps, window, title
        self.camera, self.ground = camera, ground
        self.lighting = lighting
        self.folder = outputs._folder(name)
        self.frames = 0
        self._temp = tempfile.TemporaryDirectory(prefix="tule-live-")
        self._live, self._pending = {}, {}
        self._materials, self._tracks = {}, {}
        self._marks = []
        self._paths = {}
        self._closed = False

    def __enter__(self):
        return self

    def __exit__(self, exc, *_):
        if exc is None and not self._closed:
            self.finish()
        else:
            self.close()

    def body(self, name, mesh=None, *, color="#acb5be", metal=0., roughness=.38, finish=None):
        """Declare a named body, optionally with geometry fixed in its local coordinates."""
        if self._closed or not isinstance(name, str) or not name or name in self._materials:
            raise ValueError("expected a new, nonempty body name on an open recording")
        self._materials[name] = dict(color=color, metal=metal, roughness=roughness, finish=finish)
        self._paths[name] = Path(self._temp.name)/str(len(self._paths))
        if mesh is not None:
            self.patch(name, None, mesh)
        return name

    def patch(self, body, key, mesh):
        """Replace one local tile for the next frame. None removes that tile."""
        if self._closed:
            raise ValueError("recording closed")
        if body not in self._materials:
            self.body(body)
        self._pending[body, key] = _keys(mesh)

    def _expire(self, name, keys, births):
        if len(keys):
            data = np.empty(len(keys), _SPAN)
            data["corners"], data["birth"], data["death"] = keys["corners"], births, self.frames
            with self._paths[name].open("ab") as out:
                data.tofile(out)

    def _update(self, tile, keys):
        born = np.full(len(keys), self.frames, dtype=np.uint32)
        old = self._live.get(tile)
        if old is not None:
            prev, starts = old
            if np.array_equal(prev, keys):
                return
            i = np.searchsorted(prev, keys)
            match = (i < len(prev)) & (keys == prev[i.clip(max=len(prev)-1)])
            retired = np.ones(len(prev), dtype=bool)
            retired[i[match]] = False
            self._expire(tile[0], prev[retired], starts[retired])
            born[match] = starts[i[match]]
        if len(keys):
            self._live[tile] = keys, born
        else:
            self._live.pop(tile, None)

    def add(self, mesh=_EMPTY, *, meshes=None, transforms=None, label=None, chapter=None, **values):
        """Commit a frame. Missing bodies, tiles and placements hold their previous value.

        The positional mesh belongs to 'stock'. Named meshes replace the unkeyed
        tile of each body. Use transforms={name: None} to hide, identity to show.
        """
        if self._closed:
            raise ValueError("recording closed")
        if mesh is not _EMPTY:
            self.patch("stock", None, mesh)
        for name, item in (meshes or {}).items():
            self.patch(name, None, item)
        for name, t in (transforms or {}).items():
            if name not in self._materials:
                raise ValueError(f"unknown body {name!r}")
            self._tracks.setdefault(name, []).append((self.frames, _matrix(t)))
        for tile, keys in self._pending.items():
            self._update(tile, keys)
        self._pending.clear()
        if label is not None or values:
            self._marks.append((self.frames, label or "", False, values))
        if chapter is not None:
            self._marks.append((self.frames, chapter, True, {}))
        self.frames += 1

    def finish(self):
        """Close live intervals and write scene.tgr, its packets and output.json."""
        if self._closed:
            raise ValueError("recording closed")
        try:
            if self._pending:
                raise ValueError("call add() after the last body or tile change")
            return self._finish()
        finally:
            self.close()

    def _finish(self):
        for (name, _), (keys, births) in self._live.items():
            self._expire(name, keys, births)
        self._live.clear()
        pack = Pack(self.folder, self.frames, self.fps, window=self.window)
        materials = {}
        try:
            for name, look in self._materials.items():
                body = pack.body(name)
                key = tuple(look.values())
                if key not in materials:
                    materials[key] = pack.material(name, **look)
                if self._paths[name].exists():
                    with self._paths[name].open("rb") as data:
                        while len(batch := np.fromfile(data, _SPAN, 100_000)):
                            a = batch["corners"].copy().view("<f4").reshape(-1, 3, 6)
                            pack.spans(body, batch["birth"], batch["death"], a[:, :, :3], a[:, :, 3:], materials[key])
                if name in self._tracks:
                    t = np.empty((self.frames, 3, 4), dtype="<f4")
                    start, last = 0, _IDENTITY
                    for frame, pose in self._tracks[name]:
                        t[start:frame] = last
                        start, last = frame, pose
                    t[start:] = last
                    pack.track(body, t)
            for frame, label, chapter, values in self._marks:
                pack.cue(frame, label, chapter=chapter, **values)
            meta = pack.finish(camera=self.camera, ground=self.ground, lighting=self.lighting)
            return _publish(self.folder, meta, self.title)
        finally:
            pack.close()

    def close(self):
        self._temp.cleanup()
        self._closed = True
