"""Read a single recorded geometry frame, including its matching body transforms."""
from __future__ import annotations

import gzip
import io
import json
import re
import struct
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import NamedTuple

import numpy as np

from ._geometry_stream import MAX_FACES, MAX_INDEX, MAX_PACKET, VERTEX, packet_name


class FramePart(NamedTuple):
    """One visible body/material pair. Geometry is in world space, normals per vertex."""
    name: str
    body: int
    material: dict
    placement: np.ndarray
    positions: np.ndarray
    indices: np.ndarray
    normals: np.ndarray


class Frame(NamedTuple):
    number: int
    count: int
    fps: float
    parts: tuple[FramePart, ...]
    camera: dict | None
    ground: float | None


def _check(ok, reason="malformed geometry packet"):
    if not ok:
        raise ValueError(reason)


def _inflate(data):
    _check(16 < len(data) <= MAX_PACKET)
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as f:
        buf = f.read(MAX_INDEX+1)
    _check(len(buf) <= MAX_INDEX, "expanded packet is too large")
    return buf


def _get(file):
    with file.open("rb") as f:
        return f.read(MAX_PACKET+1)


def _poses(meta, packet, t):
    visible = {i: np.eye(4, dtype=np.float32) for i, b in enumerate(meta["bodies"]) if not b.get("animated")}
    if packet is None:
        return visible
    tag, first, count, n = struct.unpack_from("<4s3I", packet)
    window = meta["window"]
    _check(tag == b"TGM1" and first == t//window*window and count == min(window, meta["frames"]-first)
           and n <= len(meta["bodies"]) and len(packet) == 16 + (4+48*count)*n, "motion window mismatch")
    seen = set()
    for i in range(n):
        start = 16 + i*(4+48*count)
        body, = struct.unpack_from("<I", packet, start)
        _check(body < len(meta["bodies"]) and body not in seen and meta["bodies"][body].get("animated"))
        seen.add(body)
        mat = np.frombuffer(packet, "<f4", 12, offset=start+4+48*(t-first)).reshape(3, 4)
        if mat.any():
            _check(np.isfinite(mat).all() and np.linalg.det(mat[:, :3]) > 0, "invalid placement")
            visible[body] = np.eye(4, dtype=np.float32)
            visible[body][:3] = mat
    return visible


def _unpack(packet, t, meta, visible, pieces):
    tag, flags, body, nv, nt, vl, il, first, stop = struct.unpack_from("<4s8I", packet)
    end = 36+vl+il
    _check(tag == b"TGD1" and flags <= 3 and body < len(meta["bodies"]) and 0 < nt <= MAX_FACES
           and 0 < nv <= 3*nt and first < stop <= meta["frames"] and vl and il
           and len(packet) == end + (nt*8 if flags & 2 else 0))
    if body not in visible or not first <= t < stop:
        return
    if flags & 2:
        life = np.frombuffer(packet, "<u4", offset=end).reshape(-1, 2)
        _check(np.all((first <= life[:, 0]) & (life[:, 0] < life[:, 1]) & (life[:, 1] <= stop)))
        active = (life[:, 0] <= t) & (t < life[:, 1])
        if not active.any():
            return
    if flags & 1:
        try:
            import meshoptimizer as codec
        except ImportError:
            raise ValueError("this recording needs meshoptimizer (pip install meshoptimizer==0.2.30a0)") from None
        v = codec.decode_vertex_buffer(nv, VERTEX.itemsize, packet[36:36+vl], dtype=VERTEX)
        idx = codec.decode_index_buffer(3*nt, 4, packet[36+vl:end]).reshape(-1, 3)
    else:
        _check(vl == nv*VERTEX.itemsize and il == nt*12)
        v = np.frombuffer(packet, VERTEX, nv, 36)
        idx = np.frombuffer(packet, "<u4", nt*3, 36+vl).reshape(-1, 3)
    _check(idx.max() < nv and v["m"].max() < len(meta["materials"]) and np.isfinite(v["p"]).all())
    if flags & 2:
        idx = idx[active]
    material = v["m"][idx[:, 0]]
    for code in np.unique(material):
        # Compact away every vertex unreferenced by this frame. In particular
        # a hidden tool or a future cut must not change the screenshot bounds.
        tri = idx[material == code]
        remap = np.zeros(nv, np.uint32)
        remap[tri] = 1
        used = remap.astype(bool)
        np.cumsum(remap, out=remap)
        pieces.setdefault((body, int(code)), []).append((v[used], remap[tri]-1))


def _part(meta, body, code, transform, pieces):
    offsets = np.cumsum([0]+[len(v) for v, _ in pieces], dtype=np.uint32)
    idx = np.concatenate([tri+o for o, (_, tri) in zip(offsets, pieces)])
    v = np.concatenate([v for v, _ in pieces])
    r = transform[:3, :3]
    p = v["p"] @ r.T + transform[:3, 3]
    n = v["n"].astype(np.float32) @ np.linalg.inv(r)
    n /= np.maximum(1.e-30, np.linalg.norm(n, axis=1, keepdims=True))
    return FramePart(meta["bodies"][body]["name"], body, meta["materials"][code], transform, p, idx, n)


def read_frame(folder, frame=1, *, fetch=None):
    """Decode one frame of a replay directory. Frames start at 1, -1 is last.

    Attached recordings use the current Tule machine's project. Outside Tule
    supply fetch(archive, packet_number) returning compressed bytes. Standalone
    directories need no credentials and never make network requests.
    """
    path = Path(folder)
    try:
        meta = json.loads(_inflate(_get(path/"scene.tgr")))
        count, w, sizes = meta["frames"], meta["window"], meta["sizes"]
        _check(meta["version"] == 1 and 1 <= count <= 10_000_000 and 1 <= w <= 4096
               and 0 < len(sizes) <= 100_000 and 0 < len(meta["bodies"]) <= 2048
               and 0 < len(meta["materials"]) <= 256, "invalid replay index")
        if not isinstance(frame, int) or not (1 <= abs(frame) <= count):
            raise ValueError(f"recording has frames 1 to {count}, got {frame}")
        t = frame-1 if frame > 0 else count+frame
        ids = meta["blocks"][t//w]
        motion = meta["motion"][t//w]
        _check(len(ids) <= 4096 and len(set(ids)) == len(ids) and motion not in ids, "invalid replay window")
        out = path/"output.json"
        archive = json.loads(out.read_bytes()).get("archive") if out.exists() else None
        if archive is not None:
            _check(re.fullmatch("[a-f0-9]{64}", archive), "invalid replay archive")
            if fetch is None:
                try:
                    from tule_cli.replay import machine_reader
                except ImportError:
                    raise ValueError("open this archive on a Tule machine or supply fetch=") from None
                fetch = machine_reader()

        def read(i):
            _check(type(i) is int and 0 <= i < len(sizes) and 16 < sizes[i] <= MAX_PACKET)
            data = _get(path/packet_name(i)) if archive is None else fetch(archive, i)
            _check(len(data) == sizes[i], "geometry packet length mismatch")
            return _inflate(data)

        visible = _poses(meta, None if motion == -1 else read(motion), t)
        pieces = {}
        if archive is None:
            for i in ids:
                _unpack(read(i), t, meta, visible, pieces)
        else:
            with ThreadPoolExecutor(max_workers=6) as pool:
                for start in range(0, len(ids), 6):
                    for packet in pool.map(read, ids[start:start+6]):
                        _unpack(packet, t, meta, visible, pieces)
        parts = tuple(_part(meta, b, m, visible[b], pieces.pop((b, m))) for b, m in sorted(pieces))
        return Frame(t+1, count, meta["fps"], parts, meta.get("camera"), meta.get("ground"))
    except (KeyError, IndexError, struct.error, EOFError, gzip.BadGzipFile, zlib.error, TypeError) as e:
        raise ValueError(f"invalid replay data ({e})") from None
