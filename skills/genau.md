# Exact mesh Booleans with Genau

Tule machines include the compiled `genau` package. `from tule import genau as g` exposes its modeling functions, low-level kernel and the two conversion helpers below. See `help(g.cut)` and `help(g.kernel.boolean_many)` on the machine. Use millimetres consistently.

```python
from tule import genau as g, outputs

stock = g.box(80, 50, 12)
tool = g.cylinder(4, 14, n=64).at(16, 25, -1)
cut = g.cut(stock, tool)
assert cut.changed
stock = cut.remaining
for x in (32, 48, 64):
    stock = stock - g.cylinder(4, 14, n=64).at(x, 25, -1)
outputs.part("perforated", stock.named("Plate", "#b2bec7"), studio=True)
```

Use `a | b`, `a & b` and `a - b` for union, intersection and difference. Use `g.cut(stock, first_tool, *other_tools)` for removed material too. It evaluates both solids in one arrangement. A tool can remove a complete component and leave zero cutter faces. In that case `cut.changed` is still true. `cut.removed.volume` gives an approximate measurement in cubic model units.

Keep the returned solid for later cuts. Input vertices are float32. Genau retains exact plane intersections across chained Booleans. Transforms can round coordinates again. Cylinders and spheres are polygonal, so choose their resolution for the smallest feature.

## Moving between Tule representations

- Use `cad.to_genau(tolerance=0.02, angular=0.15)` to tessellate a CAD part once. Tolerance is in mm and angular deflection is in radians. Keep the original for STEP and drawings.
- A closed oriented `tule.Mesh` has `mesh.to_genau()`. `g.solid((positions, triangles))` takes indexed arrays. Both enter the same kernel without a file conversion.
- Pass a Genau shape directly to `outputs.part`, or use `g.mesh(stock, material={"metal": 0.95, "roughness": 0.3})` in an assembly. The default PLY output retains the analytic normals on each side of a sharp edge. STL drops those normals.
- `g.kernel.cut(a.mesh, tool.mesh)` returns a pair of low-level results with `source_mesh` and `source_polygon` for each output polygon. These refer to the inputs of that operation. They can change between frames.

For a straight tool translation, `g.hull(tool_at_start, tool_at_end)` is a sweep only when the tool is convex and does not rotate. Split a curved feed into segments. Apply each sweep before publishing the frame whose tool is at that segment's end.
