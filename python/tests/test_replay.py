"""Exercise the wire layout separately from the writer, including live sets."""
import base64
import gzip
import json
import struct

import numpy as np
import pytest

from tule import box, outputs, replay


def inspect(path):
    packets = []
    meta = json.loads(gzip.decompress((path/"scene.tgr").read_bytes()))
    for i, size in enumerate(meta["sizes"]):
        raw = (path/f"p{i:06d}.tgd").read_bytes()
        assert len(raw) == size
        p = gzip.decompress(raw)
        if p[:4] == b"TGM1":
            packets.append(None)
            continue
        magic, flags, body, nv, nt, vlen, ilen, start, stop = struct.unpack_from("<4s8I", p)
        assert magic == b"TGD1" and not (flags & 1)
        assert vlen == 20*nv and ilen == 12*nt
        v = np.frombuffer(p, dtype="3f4,3i2,u2", count=nv, offset=36)
        idx = np.frombuffer(p, "<u4", count=nt*3, offset=36+vlen).reshape(-1, 3)
        life = np.frombuffer(p, "<u4", offset=36+vlen+ilen).reshape(-1, 2) if flags & 2 else np.tile([start, stop], (nt, 1))
        packets.append((body, v[idx], life))
    counts = np.zeros((meta["frames"], len(meta["bodies"])), int)
    for t in range(meta["frames"]):
        for i, packet in enumerate(packets):
            if packet is None:
                continue
            body, _, life = packet
            live = (life[:, 0] <= t) & (t < life[:, 1])
            if live.any():
                assert i in meta["blocks"][t//meta["window"]]
            counts[t, body] += live.sum()
    return meta, [p for p in packets if p is not None], counts


def test_diff_preserves_winding_duplicates_and_split_normals(monkeypatch, tmp_path):
    monkeypatch.setenv("TULE_OUTPUTS", str(tmp_path))
    p = np.eye(3)
    with outputs.replay("study", fps=30, window=2) as r:
        r.add((p, [[0, 1, 2], [2, 0, 1]]), chapter="Begin")
        r.add((p[::-1], [[1, 0, 2]]))
        r.add((p, [[1, 2, 0]]))
        r.add((p, [[1, 0, 2]]))
        r.add((p, [[1, 0, 2]], np.eye(3)))
        r.add(None)
        r.add((p, [[1, 0, 2]], np.eye(3)), label="Back", temperature=30)
    m, pages, counts = inspect(tmp_path/"study")
    assert counts[:, 0].tolist() == [2,1,1,1,1,0,1]
    assert sorted([tuple(k) for _, _, life in pages for k in life]) == [(0,1),(0,3),(3,4),(4,5),(6,7)]
    assert m["cues"] == [[6, "Back", {"temperature": 30}]]
    assert m["chapters"] == [[0, "Begin", {}]]
    assert m["fps"] == 30 and m["peak"] == 2
    assert "lighting" not in m


def test_lighting_changes_only_the_viewer_index(monkeypatch, tmp_path):
    monkeypatch.setenv("TULE_OUTPUTS", str(tmp_path))
    for name in ("neutral", "soft"):
        with outputs.replay(name, lighting=name) as r:
            r.add((np.eye(3), [[0, 1, 2]]))
    assert inspect(tmp_path/"soft")[0]["lighting"] == "soft"
    for packet in (tmp_path/"neutral").glob("*.tgd"):
        assert (tmp_path/"soft"/packet.name).read_bytes() == packet.read_bytes()
    with pytest.raises(ValueError, match="lighting"):
        outputs.replay("invalid", lighting="no-such-light")


def test_patches_and_tracks(monkeypatch, tmp_path):
    monkeypatch.setenv("TULE_OUTPUTS", str(tmp_path))
    pose = np.eye(4)
    with outputs.replay("study", window=2) as r:
        r.body("pieces")
        r.body("head", box(4), finish="Black oxide")
        for i in range(6):
            pose[0, 3] = i*2
            if i <= 1:
                r.patch("pieces", i, (np.eye(3)+i, [[0,1,2]]))
            if i == 2:
                r.patch("pieces", 1, None)
            r.add(transforms={"head": pose if i < 4 else None})
    meta, pages, counts = inspect(tmp_path/"study")
    assert counts[:, 0].tolist() == [1,2,1,1,1,1]
    assert sum(len(life) for _, _, life in pages) == 14
    assert meta["motion"][-1] == -1
    assert meta["bodies"][1]["animated"]
    assert meta["materials"][1]["finish"] == "Black oxide"
    assert meta["bounds"][3] >= 6
    for j, i in enumerate(meta["motion"][:2]):
        track = gzip.decompress((tmp_path/f"study/p{i:06d}.tgd").read_bytes())
        assert struct.unpack_from("<4s4I", track) == (b"TGM1", j*2, 2, 1, 1)
        assert np.frombuffer(track, "<f4", offset=20).reshape(2,3,4)[:,0,3].tolist() == [j*4, j*4+2]


def test_record_genau_and_attach(monkeypatch, tmp_path):
    monkeypatch.setenv("TULE_OUTPUTS", str(tmp_path))
    g = pytest.importorskip("genau")
    s = g.box(9)
    with outputs.replay("part") as r:
        r.add(s)
        r.add(s.mesh)
        r.add(s-g.cylinder(3, 14, n=32).at(5, 5, -1))
        r.add(s-s)
    _, pages, counts = inspect(tmp_path/"part")
    assert counts[0,0] == counts[1,0] == 12 and counts[2,0] > 12 and not counts[3,0]
    assert not any((life == 1).any() for _, _, life in pages)
    assert any(((p["f1"] != 0).sum(axis=2) > 1).any() for _,p,_ in pages)
    index = (tmp_path/"part/scene.tgr").read_bytes()
    ref = {"version": 1, "archive": "b"*64, "index": base64.b64encode(index).decode()}
    replay.attach("large", ref, title="Result")
    assert json.loads((tmp_path/"large/output.json").read_text())["archive"] == ref["archive"]
    assert (tmp_path/"large/scene.tgr").read_bytes() == index
    assert not list((tmp_path/"large").glob("*.tgd"))
    with pytest.raises(ValueError):
        replay.attach("bad", dict(ref, archive="../other"))


def test_invalid_inputs(monkeypatch, tmp_path):
    monkeypatch.setenv("TULE_OUTPUTS", str(tmp_path))
    for item in [(np.eye(3), [[0,1,-1]]), (np.eye(3), [[2,0,3]]), (np.eye(3), [[1,2,0]], [1,0,0])]:
        with pytest.raises(ValueError), outputs.replay("bad") as r:
            r.add(item)
    with pytest.raises(ValueError, match="last body"), outputs.replay("bad") as r:
        r.body("a", box(2))
    with pytest.raises(ValueError, match="rotation"), outputs.replay("bad") as r:
        r.add(box(2), transforms={"stock": np.diag([3,1,1,1])})
    with pytest.raises(ValueError, match="camera"), outputs.replay("bad", camera={}) as r:
        r.add(box(2))
    assert not (tmp_path/"bad/output.json").exists()


def test_precomputed_intervals(tmp_path):
    pack = replay.Pack(tmp_path, frames=900, window=30)
    a = pack.body("layer")
    m = pack.material("copper", color="#bc7245", metal=.7)
    p = np.eye(3)[None]
    with pytest.raises(ValueError):
        pack.spans(a, 0, 901, p, p)
    pack.spans(a, 3, 890, p, p, m)
    pack.spans(a, 200, 201, p, p, m)
    pack.finish()
    _, pages, counts = inspect(tmp_path)
    assert sum(len(life) for _, _, life in pages) == 2
    assert counts.sum() == 888 and counts[200,0] == 2


def test_first_window_and_packet_ranges_do_not_prefetch_later_faces(tmp_path, monkeypatch):
    from tule import _geometry_stream
    monkeypatch.setattr(_geometry_stream, "MAX_FACES", 2)
    pack = replay.Pack(tmp_path, frames=960, window=10)
    a = pack.body("layer")
    pack.material("copper")
    p = np.eye(3)[None]
    births = [0, 15, 140, 80, 130, 100, 143, 85, 131, 107]
    for t in births:
        pack.spans(a, t, 893, p, p)
    pack.finish()
    meta, pages, counts = inspect(tmp_path)
    assert len(meta["blocks"][0]) == 1
    assert sum(len(pages[i][2]) for i in meta["blocks"][0]) == 1
    for i, (_, _, life) in enumerate(pages):
        assert len(life) <= 2
        expected = range(int(life[:, 0].min())//10, 90)
        assert [j for j, ids in enumerate(meta["blocks"]) if i in ids] == list(expected)
    assert counts[:, 0].sum() == sum(893-t for t in births)


def test_read_frame_is_random_access_and_uses_only_matching_placements(tmp_path):
    pack = replay.Pack(tmp_path, frames=10, window=4)
    a = pack.body("stock")
    b = pack.body("cutter")
    pack.material("steel")
    pack.material("gold")
    p = np.eye(3)[None]
    n = np.broadcast_to([1, 1, 0], p.shape)
    pack.spans(a, 0, 5, p, n)
    pack.spans(a, 5, 10, p+7, n)
    pack.spans(b, 0, 10, p, n, 1)
    poses = np.zeros((10, 3, 4), np.float32)
    poses[4:6, :, :3] = np.diag([2, 1, 1])
    poses[4:6, 0, 3] = [12, 14]
    pack.track(b, poses)
    meta = pack.finish(ground=-4)
    old = replay.read_frame(tmp_path, 5)
    assert old.number == 5 and old.ground == -4
    assert [v.name for v in old.parts] == ["stock", "cutter"]
    assert old.parts[1].material["name"] == "gold"
    assert old.parts[1].positions[:, 0].max() == 14
    np.testing.assert_allclose(old.parts[1].normals[0], [1/np.sqrt(5), 2/np.sqrt(5), 0], rtol=1e-6)
    assert len(replay.read_frame(tmp_path, 1).parts) == len(replay.read_frame(tmp_path, -1).parts) == 1
    with pytest.raises(ValueError, match="frames 1 to 10"):
        replay.read_frame(tmp_path, 0)
    packets = {i: (tmp_path/f"p{i:06d}.tgd").read_bytes() for i in range(len(meta["sizes"]))}
    for f in tmp_path.glob("*.tgd"):
        f.unlink()
    (tmp_path/"output.json").write_text(json.dumps({"archive": "a"*64}))
    seen = []

    def fetch(archive, i):
        assert archive == "a"*64
        seen.append(i)
        return packets[i]

    new = replay.read_frame(tmp_path, -5, fetch=fetch)
    assert sorted(seen) == sorted(meta["blocks"][1]+[meta["motion"][1]])
    assert new.parts[1].positions[:, 0].max() == 16
    assert new.parts[0].positions.min() == 7
    assert old.parts[0].positions.min() == 0
    with pytest.raises(ValueError, match="length mismatch"):
        replay.read_frame(tmp_path, 5, fetch=lambda *args: b"x")
