import assert from "node:assert/strict";

// Follow the same packed links as WGSL, checking every four-way node,
// triangle range and vertex. Include the root even for a single leaf.
export function inspect({ points, triangles, bounds }, roots, visit) {
  const vb = new Uint32Array(points.buffer, points.byteOffset, points.length);
  const links = new Uint32Array(bounds.buffer, bounds.byteOffset, bounds.length);
  const result = [],
    nodes = new Set(),
    seen = new Set();
  function walk(box, link, depth) {
    assert(depth <= 14);
    const count = link >>> 24;
    if (!count) {
      assert.equal(link & 1, 0);
      assert(!nodes.has(link));
      nodes.add(link);
      const start = link * 8;
      assert(start + 16 <= bounds.length);
      let children = 0;
      for (const offset of [3, 7, 14, 15]) {
        const next = links[start + offset];
        if (next === 0xffffffff) break;
        const b = new Float64Array(8);
        const shift = 8 * children++;
        // Decoded boxes may expand. Every triangle at a leaf must lie
        // inside the intersection of *all* boxes on the path to it.
        for (let j = 0; j < 3; j++) {
          const origin = bounds[start + j],
            span = bounds[start + 4 + j];
          const lo = (links[start + 8 + 2 * j] >>> shift) & 255;
          const hi = (links[start + 9 + 2 * j] >>> shift) & 255;
          assert(lo <= hi);
          b[j] = Math.max(box[j], origin + span * (lo / 255));
          b[j + 4] = Math.min(box[j + 4], origin + span * (hi / 255));
          assert(b[j] <= b[j + 4]);
        }
        walk(b, next, depth + 1);
      }
      assert(children >= 2);
      return;
    }
    assert(count <= 6);
    const start = link & 0xffffff;
    for (let i = start; i < start + count; i++) {
      assert(!seen.has(i));
      seen.add(i);
      const k = 4 * i,
        row = [triangles[k + 3]];
      if (visit) visit(box, triangles.subarray(k, k + 4));
      for (let m = 0; m < 3; m++) {
        const v = 4 * triangles[k + m];
        if (!visit) for (let d = 0; d < 3; d++) assert(box[d] <= points[v + d] && points[v + d] <= box[d + 4]);
        row.push(...vb.subarray(v, v + 4));
      }
      result.push(row.join(","));
    }
  }
  for (const r of roots) walk(r.box, r.root, 0);
  return result.sort();
}
