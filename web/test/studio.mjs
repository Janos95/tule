// No GPU or network required. Walk the same packed node/face layout as the
// WebGPU shader and check the full set of triangles, even coincident ones.
import assert from "node:assert/strict";
import test from "node:test";
import { buildBank } from "../src/studio-worker.js";
import { instanceTree, layoutFor, writePose } from "../src/studio-index.js";
import { inspect } from "./trace-layout.js";
import { assemblyPose, assemblyGroups, aligned, movementClasses } from "../src/studio.js";

const empty = { points: 0, triangles: 0, bounds: 0, times: 0 };
function build(parts, limit = 1 << 24) {
  const { roots, chunks } = buildBank({ range: [0, 1], groups: [{ body: 0, parts }] }, empty, limit);
  return { roots, ...chunks[0].arrays };
}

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
  };
}

test("CAD copies share a local hierarchy while their world bounds move independently", () => {
  const a = part(1, 3),
    b = part(1, 5);
  const frame = [1, 0, -1, 8];
  const input = { range: [0, 1], groups: [{ instances: [0, 1], parts: [a] }] };
  const { chunks, roots } = buildBank(input, layoutFor(2), 1 << 20);
  assert.equal(chunks.length, 1);
  const { points, triangles } = chunks[0].arrays;
  assert.deepEqual([...points.slice(0, 3)], [0, 0, 0]);
  assert.equal(new Uint32Array(points.buffer)[3], (-32767 << 16) >>> 0);
  assert.deepEqual([...triangles], [0, 1, 2, 0]);
  assert.deepEqual([...a.indices], [0, 1, 2]);
  const poses = new Float32Array(48),
    world = new Float32Array(64);
  writePose(poses, 0, assemblyPose(a.transform, frame));
  writePose(poses, 1, assemblyPose(b.transform, frame));
  assert.equal(instanceTree(roots, poses, [1, 1], world), 2);
  const links = new Uint32Array(world.buffer);
  assert.equal(links[3], 0x80000000);
  assert.equal(links[11], 0x80000001);
  assert.equal(links[7], links[15]);
  assert(Math.abs(world[0] - 0.25) < 1e-5 && Math.abs(world[12] - 0.5) < 1e-5);
  assert(Math.abs(world[2] - 0.125) < 1e-5 && Math.abs(world[6] - 0.25) < 1e-5);
  poses[27] = -2;
  assert.equal(instanceTree(roots, poses, [0, 1], world), 1);
  assert.equal(links[3], 0x80000001);
  assert(Math.abs(world[0] + 2) < 1e-5);
  assert.equal(instanceTree(roots, poses, [0, 0], world), 0);
});

test("switching between a short list and escape links keeps visible instances", () => {
  const count = 52;
  const roots = Array.from({ length: count }, (_, body) => ({ body, box: [0, 0, 0, 0, 1, 1, 1, 0], root: 2 * body }));
  const poses = new Float32Array(count * 24),
    world = new Float32Array(32 * count),
    links = new Uint32Array(world.buffer);
  for (let i = 0; i < count; i++) writePose(poses, i, [1, 0, 0, i * 2, 0, 1, 0, 0, 0, 0, 1, 0]);
  for (const n of [24, 25, 52, 18, 0, 1, 26, 24]) {
    const visible = roots.map((_, i) => (i + 7) % count < n);
    const end = instanceTree(roots, poses, visible, world);
    for (let i = 0; i < count; i++) {
      const x = i * 2 + 0.5;
      const hits = [];
      let k = 0;
      while (k < end) {
        const link = links[8 * k + 3],
          inside = world[8 * k] <= x && x <= world[8 * k + 4];
        if (link < 0x80000000) {
          assert(link > k && link <= end);
          k = inside ? k + 1 : link;
        } else {
          if (inside) hits.push([link & 0x7fffffff, links[8 * k + 7]]);
          k++;
        }
      }
      assert.deepEqual(hits, visible[i] ? [[i, 2 * i]] : []);
    }
  }
});

test("unit and skewed instance bounds have valid stackless escape offsets", () => {
  const count = 500;
  const { roots } = buildBank(
    { range: [0, 1], groups: [{ instances: Array.from({ length: count }, (_, i) => i), parts: [part(1)] }] },
    layoutFor(count),
    1 << 20,
  );
  const poses = new Float32Array(24 * count),
    world = new Float32Array(32 * count),
    visible = roots.map((r) => r.body % 5 !== 4);
  for (let i = 0; i < count; i++) writePose(poses, i, [1, 0, 0, i % 2 ? 1.04 ** i : 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  const end = instanceTree(roots, poses, visible, world),
    seen = [];
  function check(i, parent) {
    const box = world.slice(8 * i, 8 * i + 8);
    if (parent)
      for (let d = 0; d < 3; d++) {
        assert(parent[d] <= box[d] && box[4 + d] <= parent[4 + d]);
      }
    const link = new Uint32Array(box.buffer)[3];
    if (link >= 0x80000000) {
      seen.push(link & 0x7fffffff);
      return i + 1;
    }
    const stop = check(check(i + 1, box), box);
    assert.equal(stop, link);
    return stop;
  }
  assert.equal(check(0), end);
  assert.deepEqual(
    seen.sort((a, b) => a - b),
    roots.filter((r) => visible[r.body]).map((r) => r.body),
  );
});

test("packed BVH preserves every triangle with shared, coincident and highly skewed bounds", () => {
  const parts = [part(8193, 0, () => 0), part(2109, -2, (k) => k * k), part(2201, 2, (k) => 1.01 ** k)];
  const expected = parts.reduce((s, p) => s + p.indices.length / 3, 0);
  const data = build(parts);
  const { points, bounds, triangles } = data;
  assert.equal(points.length, expected * 3 * 4);
  assert.equal(triangles.length, expected * 4);
  assert.equal(data.times.length, 0);
  assert.equal(bounds.length % 8, 0);
  assert.equal(inspect(data, data.roots).length, expected);
  const first = new Set();
  for (let i = 0; i < triangles.length; i += 4) first.add(triangles[i]);
  assert.equal(first.size, expected);
});

test("bad geometry and over-budget inputs never reach a GPU buffer", () => {
  const invalid = part(1);
  invalid.indices[2] = 3;
  assert.throws(() => build([invalid]), /vertex index/);
  invalid.indices[2] = 2;
  invalid.positions[1] = Infinity;
  assert.throws(() => build([invalid]), /vertex/);
  assert.throws(() => build([part(1000)], 4096), /budget/);
  assert.throws(() => build([part(4096, 0, () => 1)]), /Overlapping/);
  for (const n of [0, 8001, -1, NaN, 1.5]) assert.throws(() => layoutFor(n), /body count/);
});

test("parts that move together share a tree without merging materials or future motion", () => {
  const pose = (x) => [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0];
  const frames = [0, 1, 2].map((t) => ({ parts: [{}, { transform: pose(t) }, {}, { transform: pose(t) }, {}] }));
  assert.deepEqual([...movementClasses(frames, 5)], [0, 1, 0, 1, 0]);
  assert.deepEqual([...movementClasses([frames[0], { parts: [] }], 5)], [0, 1, 2, 3, 4]);
  const groups = [0, 1, 2, 3].map((entry) => ({ instances: [entry], entry, parts: [part(1)] }));
  groups.push({ instances: [4, 5], entry: 4, parts: [part(1)] });
  const poses = Array.from({ length: 6 }, () => pose(0));
  const batches = assemblyGroups(groups, poses, frames);
  assert.equal(batches.length, 3);
  const { chunks, roots } = buildBank({ range: [0, 1], groups: batches }, layoutFor(6), 1 << 20);
  assert.deepEqual(
    roots.map((r) => r.body),
    [0, 1, 4, 5],
  );
  assert.deepEqual(
    chunks.map(({ arrays }) => [...arrays.triangles.filter((_, i) => i % 4 === 3)]),
    [[1, 3], [2, 4], [0]],
  );
  poses[1] = pose(5);
  poses[3] = pose(5);
  poses[4] = null;
  poses[5] = pose(-2);
  assert(aligned(batches, poses));
  poses[2] = null;
  assert(!aligned(batches, poses));
  const hidden = assemblyGroups(groups, poses, frames);
  assert.equal(hidden.length, 4);
  assert(aligned(hidden, poses));
  poses[3] = pose(17);
  assert(!aligned(hidden, poses));
  assert.equal(assemblyGroups(groups, poses, frames).length, 5);
  assert.equal(assemblyGroups(groups, poses, null).length, 5);
});

test("split bounds cover the entire original face including flat, reversed and sliver edges", () => {
  const a = part(2048);
  const expected = new Map();
  for (let j = 0; j < 24; j++) {
    const x = j * 7 + 0.1;
    const y = [x, 120, -30],
      z = [x + 0.01, 120.2, 90],
      w = [x + 1, 118, j % 3 === 0 ? -30 : j % 3 === 1 ? 90 : 12];
    const spin = (p) => p.map((_, i) => p[(i + j) % 3]);
    const p = [spin(y), spin(z), spin(w)];
    if (j % 2) p.reverse();
    a.positions.set(p.flat(), 9 * j);
    const row = Array.from(a.positions.subarray(9 * j, 9 * j + 9));
    expected.set(row.toString(), { row, regions: [] });
  }
  const data = build([a], 256 << 20);
  assert(data.triangles.length > 4 * 2048);
  assert(data.triangles.length <= 4 * 2048 * 1.32);
  assert.equal(data.points.length, 2048 * 12);
  inspect(data, data.roots, (box, t) => {
    const coords = [];
    for (let i = 0; i < 3; i++) coords.push(...data.points.subarray(4 * t[i], 4 * t[i] + 3));
    const special = expected.get(coords.toString());
    if (special) special.regions.push(box);
  });
  for (const { row, regions } of expected.values()) {
    assert(regions.length > 1);
    for (let i = 0; i <= 80; i++)
      for (let j = 0; j <= 80 - i; j++) {
        const p = [0, 1, 2].map((d) => (i * row[d] + j * row[d + 3] + (80 - i - j) * row[d + 6]) / 80);
        assert(regions.some((b) => p.every((x, d) => x >= b[d] && x <= b[d + 4])));
      }
  }
  // The same model is still accepted on a device with no space for
  // extra search references. The simpler leaf bounds cover each vertex.
  const lean = build([a], 1 << 20);
  assert.equal(inspect(lean, lean.roots).length, 2048);
});
