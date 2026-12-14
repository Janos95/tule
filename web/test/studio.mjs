// No GPU or network required. Walk the same packed node/face layout as the
// WebGPU shader and check the full set of triangles, even coincident ones.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStudioScene } from "../src/studio-worker.js";

function part(n, shift = 0, spacing = (k) => k) {
  const positions = new Float32Array(9 * n);
  const normals = new Float32Array(positions.length);
  const indices = Uint32Array.from({ length: 3 * n }, (_, i) => i);
  for (let i = 0; i < n; i++) {
    const x = spacing(i);
    positions.set([x, 0, 0, x + 1, 0, 0, x, 0, 1], i * 9);
    normals.set([0, -1, 0, 0, -1, 0, 0, -1, 0], i * 9);
  }
  // A quarter turn around Z, then a translation.
  return {
    positions,
    normals,
    indices,
    transform: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, shift, 0, 0, 1],
    rotation: [0, 1, 0, -1, 0, 0, 0, 0, 1],
    local: [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, shift, 0, 1],
    albedo: [1, 0.5, 0.25, 0.25],
    finish: [0, 0.375, 0.5, 1],
    grain: [0, 1, 0],
  };
}

test("a moving instance keeps local grain, face data and optical properties", () => {
  const a = part(1, 3);
  const b = { ...part(1, 5), positions: a.positions, indices: a.indices };
  const { points, materials, triangles } = buildStudioScene([a, b], [1, 0, -1, 8]);
  assert.deepEqual([...points.slice(0, 3)], [0.25, 0, 0.125]);
  assert.deepEqual([...points.slice(12, 15)], [0.5, 0, 0.125]);
  // The fourth word is the octahedral encoding of the rotated normal +X.
  assert.equal(new Uint32Array(points.buffer)[3],32767);
  assert.deepEqual([...triangles.slice(0, 8)], [0, 1, 2, 0, 3, 4, 5, 1]);
  assert.deepEqual([...a.indices], [0, 1, 2]);
  assert.deepEqual([...materials.slice(24, 35)], [...b.albedo, ...b.finish, ...b.grain]);
  for (let i = 0; i < 6; i++)
    for (let d = 0; d < 3; d++) {
      const m = Math.floor(i / 3) * 24 + 12 + 4 * d;
      let local = materials[m + 3];
      for (let k = 0; k < 3; k++) local += materials[m + k] * points[4 * i + k];
      assert.equal(local, a.positions[3 * (i % 3) + d]);
    }
});

test("packed BVH preserves every triangle with shared, coincident and highly skewed bounds", () => {
  const parts = [part(8193, 0, () => 0), part(2109, -2, (k) => k * k), part(2201, 2, (k) => 1.01 ** k)];
  const expected = parts.reduce((s, p) => s + p.indices.length / 3, 0);
  const data = buildStudioScene(parts, [0, 0, 0, 100]);
  const { points, bounds, triangles } = data;
  const seen = new Set();
  assert.equal(points.length,expected*3*4);
  assert.equal(triangles.length,expected*4);
  assert.equal(data.materials.length,parts.length*24);
  assert.equal(bounds.length%8,0);
  function visit(i, depth) {
    assert.ok(depth <= 28);
    const offset = 8 * i,
      axis = bounds[offset + 3],
      other = bounds[offset + 7];
    if (axis >= 0) {
      assert.ok(axis <= 2);
      assert.equal(visit(i + 1, depth + 1), other);
      return visit(other, depth + 1);
    }
    assert.ok(other >= 1 && other <= 6);
    for (let t = 0; t < other; ++t) {
      const j = 4 * (-1 - axis + t);
      assert.ok(triangles[j + 3] < parts.length);
      assert.ok(!seen.has(triangles[j]));
      seen.add(triangles[j]);
      for (let k = 0; k < 3; ++k)
        for (let d = 0; d < 3; ++d) {
          const p = points[4 * triangles[j + k] + d];
          assert.ok(p >= bounds[offset + d] && p <= bounds[offset + 4 + d]);
        }
    }
    return i + 1;
  }
  visit(0, 0);
  assert.equal(seen.size, expected);
});

test("bad geometry and over-budget inputs never reach a GPU texture", () => {
  const frame = [0, 0, 0, 1];
  const invalid = part(1);
  invalid.indices[2] = 3;
  assert.throws(() => buildStudioScene([invalid], frame), /triangle/);
  assert.throws(() => buildStudioScene([part(1)], [0, 0, 0, 0]), /bounds/);
  assert.throws(() => buildStudioScene([part(1, Infinity)], frame), /vertex/);
  assert.throws(() => buildStudioScene(Array(1601).fill(part(1000)), frame), /budget/);
  assert.equal(buildStudioScene([part(4096, 0, () => 1)], frame), null);
});
