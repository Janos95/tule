"""Genau integration, exercised against the distributed wheel in machine CI."""
import json
import numpy as np
import pytest

import tule
from tule import Mesh, outputs, genau as g

native = pytest.importorskip("genau")


def test_no_mesh_round_trip_for_native_operands():
    a = g.box(20)
    b = g.cylinder(3, 22, n=32).at(10, 10, -1)
    cut = g.cut(a, b)
    assert cut.changed and cut.remaining.volume + cut.removed.volume == pytest.approx(8000)
    assert g.solid(cut.remaining) is cut.remaining
    assert g.solid(cut.remaining.mesh).mesh is cut.remaining.mesh
    assert not g.cut(cut.remaining, b).changed


def test_exact_conversion_and_provenance():
    a = tule.box(3, 4, 5).to_genau()
    assert a.volume == pytest.approx(60)
    mesh = g.mesh(a)
    assert mesh.to_genau().volume == pytest.approx(60)
    assert g.solid((mesh.positions, mesh.indices)).volume == pytest.approx(60)
    assert np.array_equal(mesh.face_ids, a.triangle_polygon)
    assert np.array_equal(mesh.normals[mesh.indices], a.corner_normals)
    with pytest.raises(native.NotClosedError):
        g.solid((np.eye(3), [[0, 1, 2]]))


def test_render_preserves_names_and_corner_normals(monkeypatch, tmp_path):
    monkeypatch.setenv("TULE_OUTPUTS", str(tmp_path))
    shape = (g.box(20) - g.cylinder(4, 22, n=24).at(10, 10, -1)).named("Pocket", "#ccddee")
    outputs.part("stock", shape, studio=True)
    meta = json.loads((tmp_path / "stock/output.json").read_text())
    assert meta["name"] == "Pocket" and meta["color"].lower() == "#ccddee"
    mesh = Mesh.load(tmp_path / "stock/stock.ply")
    np.testing.assert_allclose(mesh.positions[mesh.indices], shape.positions[shape.indices])
    np.testing.assert_allclose(mesh.normals[mesh.indices], shape.corner_normals, atol=1e-6)
    outputs.part("kernel", shape.mesh)
    assert (tmp_path / "kernel/kernel.ply").exists()


def test_whole_component_not_measured_by_new_faces():
    s = g.box(4) | g.box(1).at(8, 0, 0)
    result = g.cut(s, g.box(3).at(7, -1, -1))
    assert result.changed and result.removed.volume == 1
    assert not np.any(result.remaining.mesh.source_mesh)
    assert g.cut(result.remaining, g.box(4)).changed
    assert len(g.mesh(g.box(1) - g.box(2)).indices) == 0
