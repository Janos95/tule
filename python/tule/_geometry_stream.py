"""Geometry replay packet writer. Requires NumPy, no CAD or rendering dependencies.

Time is integral. Birth is inclusive, death exclusive. Group faces by similar
lifetimes and store each triangle once, even when it spans many checkpoints.
Each seek window lists all packets it needs. Sequential playback usually
fetches just the next group of edits and its transforms.
"""
from __future__ import annotations

import gzip
import json
import math
import os
import re
import struct
import tempfile
from pathlib import Path

import numpy as np

VERSION = 1
MAX_PACKET = 12 << 20
MAX_FACES = 140_000
MAX_INDEX = 20 << 20
FINISHES = ("Aluminium", "Fixture", "Ground steel", "Titanium nitride", "Black oxide", "Hardened steel")
LIGHTING = ("neutral", "soft")
VERTEX = np.dtype([("p", "<f4", (3,)), ("n", "<i2", (3,)), ("m", "<u2")])
FACE = np.dtype([("time", "<u4", (2,)), ("v", VERTEX, (3,))])


def _indexed(vertices, codec):
    if codec == "meshopt":
        # Optional acceleration for precomputed datasets. The same WebGPU
        # layout is used by the portable NumPy encoder.
        import meshoptimizer as mo
        data = vertices.view("<u4").reshape(-1, 5)
        remap = np.empty(len(data), np.uint32)
        count = mo.generate_vertex_remap(remap, indices=np.arange(len(data), dtype=np.uint32), vertices=data)
        if not (1 <= count <= len(data)) or remap.max() >= count:
            raise RuntimeError("invalid meshoptimizer remap")
        unique = np.empty((count, 5), np.uint32)
        mo.remap_vertex_buffer(unique, data, remap=remap)
        return count, mo.encode_vertex_buffer(unique), mo.encode_index_buffer(remap)
    unique, inv = np.unique(vertices.view("V20"), return_inverse=True)
    return len(unique), unique.tobytes(), inv.astype("<u4").tobytes()


def _geometry(body, records, codec):
    corners = np.ascontiguousarray(records["v"]).reshape(-1)
    n, vertices, indices = _indexed(corners, codec)
    times = records["time"]
    start, stop = int(times[:, 0].min()), int(times[:, 1].max())
    varies = bool((times != times[0]).any())
    flags = int(codec == "meshopt") | (2 if varies else 0)
    head = struct.pack("<4s8I", b"TGD1", flags, body, n, len(records), len(vertices), len(indices), start, stop)
    data = head + vertices + indices + (times.tobytes() if varies else b"")
    return gzip.compress(data, compresslevel=4, mtime=0), n


def _write(path, data):
    tmp = path.with_name(path.name + ".tule-tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def packet_name(i):
    return f"p{i:06d}.tgd"


class Pack:
    """Low-level writer for explicit, partitioned triangle lifetimes and rigid tracks.

    Consecutive calls to spans() may cover disjoint tiles of the same body.
    Precomputed jobs can feed these independently. The writer holds one input
    tile and a bounded batch of packets. Positions are float32 in object space.
    """
    def __init__(self, directory, frames, fps=60, *, window=240, codec="raw"):
        if not isinstance(frames, int) or not 1 <= frames <= 10_000_000:
            raise ValueError("frames must be an integer between 1 and 10 million")
        if not 1 <= window <= 4096 or int(window) != window or not 0 < fps <= 240:
            raise ValueError("use 1 to 4096 frames per window, and fps between 0 and 240")
        if codec not in ("raw", "meshopt"):
            raise ValueError("codec must be raw or meshopt")
        self.count, self.fps, self.window, self.codec = frames, fps, int(window), codec
        self.directory = Path(directory)
        self.directory.mkdir(exist_ok=True, parents=True)
        self._tmp = tempfile.TemporaryDirectory(prefix="tule-geometry-")
        self._queues = {}
        self._changes = np.zeros(frames+1, dtype=np.int64)
        self._parts = []
        self._data = []
        self._tracks = {}
        self._blocks = [[] for _ in range(math.ceil(frames/self.window))]
        self._poses = [-1] * len(self._blocks)
        self._extents = {}
        self._looks = []
        self._marks = []
        self._cues = []
        self._done = False

    def material(self, name, color="#acb5be", *, metal=0., roughness=.38, finish=None):
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
            raise ValueError("color must be #rrggbb")
        if finish is not None and finish not in FINISHES:
            raise ValueError("unknown studio finish")
        if not (0 <= metal <= 1 and 0 <= roughness <= 1):
            raise ValueError("metal and roughness must be between 0 and 1")
        if len(self._looks) >= 256:
            raise ValueError("a recording can have up to 256 materials")
        self._looks.append(dict(name=str(name), color=color, metal=float(metal), roughness=float(roughness), finish=finish))
        return len(self._looks)-1

    def body(self, name):
        if len(self._parts) >= 2048:
            raise ValueError("a recording can have up to 2048 bodies")
        self._parts.append({"name": str(name)})
        return len(self._parts)-1

    def cue(self, frame, label, *, chapter=False, **metadata):
        if not 0 <= frame < self.count or int(frame) != frame:
            raise ValueError("cue is outside the recording")
        (self._marks if chapter else self._cues).append([int(frame), str(label), metadata])

    def _put(self, data):
        if len(self._data) >= 100_000:
            raise ValueError("more than 100,000 packets in a recording")
        if not 0 < len(data) <= MAX_PACKET:
            raise ValueError(f"packet size out of range ({len(data)} bytes)")
        index = len(self._data)
        _write(self.directory/packet_name(index), data)
        self._data.append(len(data))
        return index

    def _flush(self, key, final=False):
        body = key[0]
        path = self._queues[key]
        if not path.exists():
            return
        # Several independently submitted tiles may each span many minutes.
        # Bin consecutive packets by birth, retaining locality within each
        # window. This spreads transfers across playback without buffering a
        # whole simulation or changing the order of corners within any face.
        batch = 4 * MAX_FACES
        if not final and path.stat().st_size < batch * FACE.itemsize:
            return
        with path.open("rb") as f:
            while True:
                a = np.fromfile(f, dtype=FACE, count=batch)
                if not len(a):
                    break
                order = np.argsort(a["time"][:, 0] // self.window, kind="stable") if len(a)>MAX_FACES else None
                for i in range(0, len(a), MAX_FACES):
                    part = a if order is None else a[order[i:i+MAX_FACES]]
                    data, _ = _geometry(body, part, self.codec)
                    index = self._put(data)
                    lo = int(part["time"][:, 0].min()) // self.window
                    hi = (int(part["time"][:, 1].max())-1) // self.window
                    for j in range(lo, hi+1):
                        self._blocks[j].append(index)
        path.unlink()

    def spans(self, body, birth, death, positions, normals, material=0):
        """Write (n,3,3) corner arrays. Time and material can be scalars or per-face arrays."""
        if self._done or not isinstance(body, int) or not 0 <= body < len(self._parts):
            raise ValueError("unknown body or recording already closed")
        p = np.asarray(positions, dtype="<f4")
        if p.ndim != 3 or p.shape[1:] != (3, 3):
            raise ValueError("positions must have shape (faces, 3, 3)")
        if not len(p):
            return
        n = np.asarray(normals, dtype="<f4")
        if n.shape != p.shape or not np.isfinite(p).all() or not np.isfinite(n).all():
            raise ValueError("positions and normals must be finite matching corner arrays")
        a, b, m = [np.broadcast_to(np.asarray(k), (len(p),)) for k in (birth, death, material)]
        if any(k.dtype.kind not in "ui" for k in (a,b,m)) or a.min() < 0 or b.max() > self.count or np.any(b <= a):
            raise ValueError("expected integer face lifetimes with 0 <= birth < death <= frames")
        if m.min() < 0 or m.max() >= len(self._looks):
            raise ValueError("unknown material")
        old = self._extents.get(body, (np.inf, -np.inf))
        self._extents[body] = (np.minimum(old[0], p.min(axis=(0,1))), np.maximum(old[1], p.max(axis=(0,1))))
        np.add.at(self._changes, a, 1)
        np.add.at(self._changes, b, -1)
        records = np.empty(len(p), FACE)
        records["time"][:, 0] = a
        records["time"][:, 1] = b
        records["v"]["p"] = p
        # Keep shading discontinuities. Indices share only matching corners.
        records["v"]["n"] = np.rint(n.clip(-1, 1)*32767).astype("<i2")
        records["v"]["m"] = m[:, None]

        # Align long intervals to coarser windows. Each active face belongs
        # to exactly one packet. The short-lived edit sets remain small.
        lo = a.astype(np.int64)//self.window
        last = (b.astype(np.int64)-1)//self.window
        stride = 1 << np.maximum(0, np.frexp(last-lo+1)[1].astype(np.int64)-2)
        # Keep the first window independent. Otherwise a long-lived face
        # born minutes later can inflate the initial download dramatically.
        start_stride = np.minimum(stride, 1 << np.maximum(0, np.frexp(lo)[1].astype(np.int64)-1))
        left = lo//start_stride*start_stride
        right = np.minimum((last//stride+1)*stride, len(self._blocks))
        width = len(self._blocks)+1
        group = left*width+right
        order = np.argsort(group, kind="stable")
        group = group[order]
        for ids in np.split(order, np.flatnonzero(group[1:] != group[:-1])+1):
            k = ids[0]
            key = (body, int(left[k]), int(right[k]))
            path = self._queues.setdefault(key, Path(self._tmp.name)/("%d-%d-%d" % key))
            with path.open("ab") as f:
                records[ids].tofile(f)
            self._flush(key)

    def track(self, body, transforms):
        """Set animated placements. A zero matrix means hidden. Omitted tracks use identity."""
        T = np.asarray(transforms, dtype="<f4")
        if not isinstance(body, int) or not 0 <= body < len(self._parts) or T.shape not in ((self.count, 3, 4), (self.count, 4, 4)):
            raise ValueError("one row-major 3x4 or affine 4x4 matrix per frame and body")
        if not np.isfinite(T).all():
            raise ValueError("transforms must be finite")
        if T.shape[1] == 4 and not np.all((T[:,3,:] == (0,0,0,1)).all(axis=1) | ~(T != 0).any(axis=(1,2))):
            raise ValueError("expected affine transforms")
        r = T[:,:3,:3][(T[:,:3,:] != 0).any(axis=(1, 2))]
        if np.any(np.linalg.det(r) <= 0):
            raise ValueError("placements must preserve orientation")
        self._tracks[body] = T[:,:3,:]

    def _motion(self):
        for i in range(len(self._blocks)):
            a = self.window*i
            b = min(a+self.window, self.count)
            tracks = [(obj, matrices[a:b]) for obj,matrices in self._tracks.items() if matrices[a:b].any()]
            if not tracks:
                continue
            if len(tracks) * (4 + (b-a)*48) + 16 > MAX_INDEX:
                raise ValueError("motion packet too large, reduce the window")
            data = bytearray(struct.pack("<4sIII", b"TGM1", a, b-a, len(tracks)))
            for obj, t in tracks:
                data.extend(struct.pack("<I", obj))
                data.extend(t.tobytes())
            self._poses[i] = self._put(gzip.compress(data, compresslevel=5, mtime=0))
        for body in self._tracks:
            self._parts[body]["animated"] = True

    def _bounds(self):
        low, high = np.full(3,np.inf), np.full(3,-np.inf)
        for key,(mn,mx) in self._extents.items():
            if key in self._tracks:
                t = self._tracks[key]
                t = t[(t != 0).any(axis=(1,2))]
                if not len(t):
                    continue
                center = t[:,:,:3]@((mn+mx)*.5) + t[:,:,3]
                reach = np.abs(t[:,:,:3])@((mx-mn)*.5)
                mn, mx = (center-reach).min(axis=0), (center+reach).max(axis=0)
            low, high = np.minimum(low,mn), np.maximum(high,mx)
        if not np.isfinite(low).all():
            raise ValueError("no visible geometry in the recording")
        return [*low, *high]

    def finish(self, *, camera=None, ground=None, bounds=None, lighting="neutral"):
        """Finish the packet set and atomically publish the index last."""
        if self._done:
            raise ValueError("recording already closed")
        if lighting not in LIGHTING:
            raise ValueError("lighting must be neutral or soft")
        for key in self._queues:
            self._flush(key, final=True)
        self._motion()
        counts = self._changes.cumsum()[:-1]
        if not len(self._data) or not counts.max():
            raise ValueError("empty recording")
        if any(len(block)>4096 for block in self._blocks):
            raise ValueError("too many packets in a window, use fewer independent bodies")
        if camera is not None:
            if (not isinstance(camera, dict) or np.shape(camera.get("target")) != (3,)
                    or not all(isinstance(camera.get(k), (float, int)) for k in ("azimuth", "elevation", "width"))
                    or not camera["width"] > 0):
                raise ValueError("camera needs target, azimuth, elevation and a positive width")
            camera = dict(camera, target=[float(x) for x in camera["target"]])
        bounds = np.asarray(self._bounds() if bounds is None else bounds, dtype=float)
        if bounds.shape != (6,) or not np.all(bounds[:3] <= bounds[3:]):
            raise ValueError("expected bounds [xmin, ymin, zmin, xmax, ymax, zmax]")
        meta = dict(version=VERSION, frames=self.count, fps=float(self.fps), window=self.window,
                    bodies=self._parts, materials=self._looks, bounds=bounds.tolist(),
                    blocks=self._blocks, motion=self._poses, sizes=self._data,
                    chapters=sorted(self._marks, key=lambda v:v[0]), cues=sorted(self._cues, key=lambda v:v[0]),
                    peak=int(counts.max()), camera=camera, ground=None if ground is None else float(ground))
        if lighting != "neutral":
            meta["lighting"] = lighting
        data = json.dumps(meta, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
        packed = gzip.compress(data, compresslevel=6, mtime=0)
        if len(data) > MAX_INDEX or len(packed) > MAX_PACKET:
            raise ValueError("replay index too large, use larger windows or fewer cues")
        _write(self.directory/"scene.tgr", packed)
        self.close()
        return meta

    def close(self):
        self._tmp.cleanup()
        self._done = True
