"""Tule's bridge to Genau. Exact solids stay in Genau until a display/export boundary.

Use the native API through this module, e.g. ``genau.box(10) - genau.sphere(4)``.
``solid`` converts a Tule mesh or tessellates a CAD part once. ``mesh`` converts in
the other direction with each polygon's own analytic normals, including the
inward-facing walls of Boolean cuts.
"""
from __future__ import annotations

from importlib import import_module

import numpy as np

from .errors import TuleError
from .mesh import Mesh


def _engine():
    try:
        return import_module("genau")
    except ModuleNotFoundError as exc:
        if exc.name != "genau":
            raise
        raise TuleError("the Genau Python extension is missing", op="genau",
                        hint="Use a current Tule machine or install the matching Genau wheel locally.") from exc


def __getattr__(name):
    # Keep ordinary CAD usable in standalone installations without Genau.
    if name.startswith("_") and name != "__version__":
        raise AttributeError(name)
    api = _engine()
    if name in api.__all__ or name in ("kernel", "__version__"):
        return getattr(api, name)
    raise AttributeError(name)


def __dir__():
    return sorted(set(globals()) | set(_engine().__all__) | {"kernel", "__version__"})


def is_solid(value):
    """Recognize native high- and low-level solids without importing the extension on regular CAD paths."""
    if not type(value).__module__.startswith("genau."):
        return False
    g = _engine()
    return isinstance(value, (g.Shape, g.kernel.Solid, g.kernel.PolyMesh))


def solid(item, tolerance=0.05, angular=0.2):
    """Convert a Tule Shape, Mesh or (points, triangles) to a Genau solid.

    CAD is tessellated with tolerance in mm and angular deflection in radians.
    Starting vertices are float32. Later Booleans on this value retain exact
    planes. A native Shape is returned unchanged.
    """
    from .shape import Shape
    g = _engine()
    if isinstance(item, g.Shape):
        return item
    if isinstance(item, g.kernel.Solid):
        return g.Shape(solid=item)
    if isinstance(item, g.kernel.PolyMesh):
        return g.Shape(raw=item)
    if isinstance(item, Shape):
        item = item.to_mesh(tolerance=tolerance, angular=angular)
    if not isinstance(item, Mesh):
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            raise TuleError("expected a Shape, Mesh or (points, triangles)", op="genau.solid")
        item = Mesh(*item)
    if not np.isfinite(item.positions).all():
        raise TuleError("all input positions must be finite", op="genau.solid")
    # The kernel identifies coincident vertices. Do not weld by distance, as
    # that could close a real clearance or change contact topology.
    native = g.kernel.union((item.positions, item.indices))
    return g.Shape(solid=native).named(item.name, item.color)


def mesh(item, *, name=None, color=None, material=None) -> Mesh:
    """Make a display mesh with split normals. Retain the input for subsequent cuts."""
    g = _engine()
    if isinstance(item, (g.kernel.Solid, g.kernel.PolyMesh)):
        item = solid(item)
    if not isinstance(item, g.Shape):
        raise TuleError("expected a Genau Shape or kernel solid", op="genau.mesh")
    tri = item.indices
    # Mesh normals are per vertex. Share only matching position/normal pairs.
    normals = np.ascontiguousarray(item.corner_normals.reshape(-1, 3), np.float32)
    keys = np.column_stack((tri.reshape(-1), normals.view(np.uint32))).astype(np.uint32, copy=False)
    _, unique, inverse = np.unique(keys.view("V16").reshape(-1), return_index=True, return_inverse=True)
    p = item.positions[tri.reshape(-1)[unique]]
    return Mesh(p, inverse.reshape(-1, 3), normals=normals[unique], face_ids=item.triangle_polygon,
                name=item.name if name is None else name, color=item.color if color is None else color, material=material)
