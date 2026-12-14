import { spatialOrder } from "./radix-order.js";

// Build a compact binary bounding-volume hierarchy off the main thread.
// The inputs are copies. The original part indices remain available to CAD
// picking while the hierarchy is constructed. Point and normal buffers
// keep shared vertices, including separate normals on sharp edges.
const BINS = 8;

const DEPTH = 28;
// Shared vertices and split normals fit a single 16-byte storage element.
function octahedral(nx, ny, nz) {
  const inv = 1 / (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1);
  const u = nz < 0 ? (nx < 0 ? -1 : 1) * (1 - Math.abs(ny) * inv) : nx * inv;
  const v = nz < 0 ? (ny < 0 ? -1 : 1) * (1 - Math.abs(nx) * inv) : ny * inv;
  return (Math.round(u * 32767) & 65535) | (Math.round(v * 32767) << 16);
}

// The leaves point into the reordered face references, shared between
// assemblies and replays. Interior links here are local binary child IDs.
// pack() converts them to GPU addresses after collapsing the tree.
function hierarchy(centre, low, high, order, firstFace, firstNode) {
  const nf = order.length;
  const keys = nf > 2_000_000 ? spatialOrder(centre, order) : null;
  const LEAF = keys ? 5 : 3;
  const bins = new Uint32Array(BINS);
  const lo = new Float32Array(BINS * 3),
    hi = new Float32Array(BINS * 3);
  const leftArea = new Float64Array(BINS);
  // A leaf is encoded as (count << 24) | firstTriangle. An interior
  // link names the first of two adjacent children.
  let nodes = new Float32Array(8 * Math.ceil(nf * (keys ? 0.72 : 1) + 1024));
  let links = new Uint32Array(nodes.buffer);
  let next = 1,
    rootArea = 0,
    work = 0;
  function split(begin, end, depth, index) {
    if (8 * index >= nodes.length) {
      const a = new Float32Array(nodes.length * 2);
      a.set(nodes);
      nodes = a;
      links = new Uint32Array(nodes.buffer);
    }
    const offset = index * 8;
    let cost = Infinity,
      axis = 0,
      mid = 0;
    // Use a linear BVH for the largest meshes. Morton order gives each
    // subtree a contiguous range. Only leaves need to scan the geometry.
    const coarse = keys && end - begin > LEAF && depth < DEPTH;
    let pivot = begin;
    if (coarse) {
      // Adjacent points share high bits. Split on the first one that
      // differs and allocate their two boxes side by side.
      const bit = 31 - Math.clz32(keys[begin] ^ keys[end - 1]);
      if (bit >= 0) {
        const mask = 1 << bit;
        let right = end - 1;
        while (pivot < right) {
          const k = (pivot + right) >>> 1;
          if (keys[k] & mask) right = k;
          else pivot = k + 1;
        }
      }
    } else {
      let x = Infinity,
        y = x,
        z = x,
        X = -x,
        Y = -x,
        Z = -x;
      let u = Infinity,
        v = u,
        w = u,
        U = -u,
        V = -u,
        W = -u;
      for (let j = begin; j < end; ++j) {
        const i = 3 * order[j];
        u = Math.min(u, centre[i]);
        v = Math.min(v, centre[i + 1]);
        w = Math.min(w, centre[i + 2]);
        U = Math.max(U, centre[i]);
        V = Math.max(V, centre[i + 1]);
        W = Math.max(W, centre[i + 2]);
        x = Math.min(x, low[i]);
        y = Math.min(y, low[i + 1]);
        z = Math.min(z, low[i + 2]);
        X = Math.max(X, high[i]);
        Y = Math.max(Y, high[i + 1]);
        Z = Math.max(Z, high[i + 2]);
      }
      const area = (X - x) * (Y - y) + (Y - y) * (Z - z) + (Z - z) * (X - x);
      if (!index) rootArea = area;
      work += area;
      nodes[offset] = x;
      nodes[offset + 1] = y;
      nodes[offset + 2] = z;
      nodes[offset + 4] = X;
      nodes[offset + 5] = Y;
      nodes[offset + 6] = Z;
      if (end - begin <= LEAF || depth >= DEPTH) {
        work += area * (end - begin);
        links[offset + 3] = ((end - begin) << 24) | (firstFace + begin);
        return;
      }

      // Smaller trees can afford the binned surface-area heuristic.
      for (let d = 0; d < 3; ++d) {
        const origin = d === 0 ? u : d === 1 ? v : w,
          span = (d === 0 ? U : d === 1 ? V : W) - origin;
        if (span < 1e-9) continue;
        const step = BINS / span;
        bins.fill(0);
        lo.fill(Infinity);
        hi.fill(-Infinity);
        // The sample only chooses the split. Bounds and membership still
        // use every face. Avoid three extra full scans at each large parent.
        const stride = Math.max(1, Math.floor((end - begin) / 512));
        for (let j = begin; j < end; j += stride) {
          const i = 3 * order[j];
          const b = Math.min(BINS - 1, Math.max(0, ((centre[i + d] - origin) * step) | 0));
          ++bins[b];
          for (let l = 0; l < 3; ++l) {
            lo[3 * b + l] = Math.min(lo[3 * b + l], low[i + l]);
            hi[3 * b + l] = Math.max(hi[3 * b + l], high[i + l]);
          }
        }
        for (let pass = 0; pass < 2; ++pass) {
          let minX = Infinity,
            minY = Infinity,
            minZ = Infinity;
          let maxX = -Infinity,
            maxY = -Infinity,
            maxZ = -Infinity,
            n = 0;
          for (let j = 0; j < BINS - 1; ++j) {
            const b = pass ? BINS - 1 - j : j,
              k = 3 * b;
            n += bins[b];
            minX = Math.min(minX, lo[k]);
            minY = Math.min(minY, lo[k + 1]);
            minZ = Math.min(minZ, lo[k + 2]);
            maxX = Math.max(maxX, hi[k]);
            maxY = Math.max(maxY, hi[k + 1]);
            maxZ = Math.max(maxZ, hi[k + 2]);
            const w = maxX - minX,
              h = maxY - minY,
              t = maxZ - minZ;
            const a = n ? n * (w * h + w * t + h * t) : Infinity;
            if (!pass) leftArea[b] = a;
            else if (a + leftArea[b - 1] < cost) {
              cost = a + leftArea[b - 1];
              axis = d;
              mid = origin + b / step;
            }
          }
        }
      }
    }
    if (Number.isFinite(cost)) {
      for (let j = begin; j < end; ++j) {
        const id = order[j];
        if (centre[3 * id + axis] < mid) {
          order[j] = order[pivot];
          order[pivot++] = id;
        }
      }
    }
    // Even a pathological, badly skewed split must fit the shader's stack
    // without dropping triangles from the last leaf.
    const capacity = LEAF << (DEPTH - depth - 1);
    if (pivot === begin || pivot === end || Math.max(pivot - begin, end - pivot) > capacity)
      pivot = (begin + end) >>> 1;
    const left = next,
      right = next + 1;
    next += 2;
    split(begin, pivot, depth + 1, left);
    split(pivot, end, depth + 1, right);
    links[offset + 3] = left;
    if (coarse) {
      for (let d = 0; d < 3; ++d) {
        nodes[offset + d] = Math.min(nodes[8 * left + d], nodes[8 * right + d]);
        nodes[offset + 4 + d] = Math.max(nodes[8 * left + 4 + d], nodes[8 * right + 4 + d]);
      }
      const w = nodes[offset + 4] - nodes[offset],
        h = nodes[offset + 5] - nodes[offset + 1],
        z = nodes[offset + 6] - nodes[offset + 2];
      const area = w * h + h * z + z * w;
      if (!index) rootArea = area;
      work += area;
    }
  }
  split(0, nf, 0, 0);
  // Thousands of superposed surfaces can make every ray visit the entire
  // hierarchy. Retain the ordinary viewer in that case, instead of submitting
  // a pathological shader workload or truncating the intersection search.
  if (!(rootArea > 0) || !Number.isFinite(work) || work / rootArea > 800) return null;

  return pack(nodes, links, next, firstNode);
}

// Collapse two binary levels per step. A maximum of 14 levels, with
// at most three pending siblings per level, fits the 42-slot ray stack.
// Only the child boxes use 8-bit bounds. Indexing never rounds a vertex.
function pack(nodes, links, length, firstNode) {
  const f = new Float32Array(8 * (length + 1)),
    u = new Uint32Array(f.buffer);
  let used = 0;
  const ids = new Uint32Array(4 * 16);
  const slots = [3, 7, 14, 15];
  function emit(j, depth) {
    const parent = 8 * j;
    if (links[parent + 3] >>> 24) return links[parent + 3];
    const offset = used;
    used += 16;
    const cell = depth * 4;
    let n = 0;
    for (let branch = 0; branch < 2; branch++) {
      const k = links[parent + 3] + branch;
      if (links[8 * k + 3] >>> 24) ids[cell + n++] = k;
      else {
        ids[cell + n++] = links[8 * k + 3];
        ids[cell + n++] = links[8 * k + 3] + 1;
      }
    }
    for (let d = 0; d < 3; d++) {
      const lo = nodes[parent + d],
        hi = nodes[parent + d + 4];
      const e = 2e-6 * Math.max(1, Math.abs(lo), Math.abs(hi));
      const a = (f[offset + d] = Math.fround(lo - e));
      const s = (f[offset + 4 + d] = Math.fround(hi + e - a));
      let low = 0,
        high = 0;
      for (let i = 0; i < n; i++) {
        const p = 8 * ids[cell + i] + d;
        const bottom = Math.max(0, Math.floor(((nodes[p] - a) * 255) / s - 0.001));
        const top = Math.min(255, Math.ceil(((nodes[p + 4] - a) * 255) / s + 0.001));
        low |= bottom << (8 * i);
        high |= top << (8 * i);
      }
      u[offset + 8 + 2 * d] = low;
      u[offset + 9 + 2 * d] = high;
    }
    for (let i = 0; i < 4; i++) u[offset + slots[i]] = i < n ? emit(ids[cell + i], depth + 1) : 0xffffffff;
    return firstNode + offset / 8;
  }
  const root = emit(0, 0);
  return { box: nodes.slice(0, 8), root, bounds: f.slice(0, used) };
}

// Split only a triangle's search bounds. The original vertices, normals,
// material and lifetime are used for each reference. Long skinny triangles
// from Boolean operations otherwise span many unrelated areas of a surface.
function sliceBounds(low, high, centre, order, faces, points, firstVertex, n) {
  const budget = order.length - n;
  if (budget <= 0) return n;
  const scores = new Float32Array(n);
  const exponents = new Uint32Array(scores.buffer);
  const bins = new Uint32Array(2048);
  for (let i = 0; i < n; i++) {
    const k = i * 3;
    const dx = high[k] - low[k],
      dy = high[k + 1] - low[k + 1],
      dz = high[k + 2] - low[k + 2];
    scores[i] = Math.max(dx, dy, dz);
    bins[exponents[i] >>> 20]++;
  }
  // Each bucket groups the exponent and three leading mantissa bits
  // of positive float32 lengths. Clipping is in full precision.
  // Allocate a fixed number of duplicates to the largest boxes first.
  // A histogram lets us solve for the threshold without sorting faces.
  let upper = bins.length - 1;
  while (upper > 0 && !bins[upper]) upper--;
  if (!upper) return n;
  let cutoff = upper;
  for (; cutoff > 0; cutoff--) {
    let spent = 0;
    for (let j = cutoff + 1; j <= upper; j++) {
      if (bins[j]) spent += bins[j] * Math.min(31, Math.floor(2 ** ((j - cutoff) / 8)) - 1);
    }
    if (spent > budget) break;
  }
  // Use the last affordable distribution, even if many faces tie at
  // the cutoff. No preference for early faces in packet order.
  const copies = new Uint8Array(bins.length);
  for (let j = cutoff + 1; j <= upper; j++) copies[j] = Math.min(32, Math.floor(2 ** ((j - cutoff - 1) / 8)));
  let next = n;
  for (let i = 0; i < n; i++) {
    const count = copies[exponents[i] >>> 20];
    if (count < 2) continue;
    const k = i * 3;
    const dx = high[k] - low[k],
      dy = high[k + 1] - low[k + 1],
      dz = high[k + 2] - low[k + 2];
    const axis = dz >= Math.max(dx, dy) ? 2 : dx >= dy ? 0 : 1;
    let a = (faces[i * 4] - firstVertex) * 4,
      b = (faces[i * 4 + 1] - firstVertex) * 4,
      c = (faces[i * 4 + 2] - firstVertex) * 4;
    let swap;
    if (points[a + axis] > points[b + axis]) {
      swap = a;
      a = b;
      b = swap;
    }
    if (points[b + axis] > points[c + axis]) {
      swap = b;
      b = c;
      c = swap;
    }
    if (points[a + axis] > points[b + axis]) {
      swap = a;
      a = b;
      b = swap;
    }
    const x = points[a + axis],
      y = points[b + axis],
      z = points[c + axis];
    if (!(z > x)) continue;
    const t = (y - x) / (z - x);
    for (let j = 0; j < count; j++) {
      const p = j === 0 ? i : next++;
      const f0 = j / count,
        f1 = (j + 1) / count;
      order[p] = p;
      if (j) for (let d = 0; d < 4; d++) faces[p * 4 + d] = faces[i * 4 + d];
      // Cross sections between the longest edge and the opposite two.
      for (let d = 0; d < 3; d++) {
        const A = points[a + d],
          B = points[b + d],
          C = points[c + d];
        const l0 = A + (C - A) * f0,
          l1 = A + (C - A) * f1;
        const r0 = f0 < t ? A + (B - A) * (f0 / t) : B + (C - B) * ((f0 - t) / (1 - t));
        const r1 = f1 <= t ? A + (B - A) * (f1 / t) : B + (C - B) * ((f1 - t) / (1 - t));
        const mid = f0 <= t && t <= f1 ? B : r0;
        const lo = Math.min(l0, l1, r0, r1, mid),
          hi = Math.max(l0, l1, r0, r1, mid);
        const pad = 2e-6 * Math.max(1, Math.abs(lo), Math.abs(hi));
        low[p * 3 + d] = lo - pad;
        high[p * 3 + d] = hi + pad;
        centre[p * 3 + d] = (lo + hi) * 0.5;
      }
    }
  }
  return next;
}

// Build each body's geometry once in local coordinates. A placement
// change only affects the tree of instances.
function meshTree(group, range, offsets, limit, budget) {
  const [from, until] = range;
  let nf = 0,
    nv = 0,
    spans = 0;
  // Omit faces that never exist during this range and discard time tests
  // for those active throughout. Bounds, time and poses are all inclusive
  // of the first frame and exclusive of the next window.
  for (const p of group.parts) {
    const n = p.indices.length / 3;
    if (!Number.isInteger(n)) throw new Error("Invalid Studio triangles");
    const count = p.vertices ? p.vertices.byteLength / 20 : p.positions.length / 3;
    if (!Number.isInteger(count) || (!p.vertices && p.normals.length !== count * 3))
      throw new Error("Invalid Studio vertices");
    nv += count;
    if (p.life) {
      if (p.life.length !== 2 * n) throw new Error("Invalid face times");
      for (let i = 0; i < 2 * n; i += 2) {
        if (p.life[i + 1] <= from || p.life[i] >= until) continue;
        nf++;
        if (p.life[i] > from || p.life[i + 1] < until) spans++;
      }
    } else if (p.first == null || (p.first < until && p.stop > from)) {
      nf += n;
      if (p.first > from || p.stop < until) spans += n;
    }
  }
  if (!nf) return null;
  const firstFace = offsets.triangles / 16,
    firstVertex = offsets.points / 16;
  if ((offsets.faces ?? 0) + nf > 10_000_000 || (firstFace + nf) * 16 > limit || nv > 32_000_000)
    throw new RangeError("Studio mesh budget exceeded");
  const points = new Float32Array(4 * Math.min(nv, nf * 3));
  const bits = new Uint32Array(points.buffer);
  // Preserve room for later bodies or replay pages on smaller devices.
  // Up to 10M inputs at 1.32 references per triangle fit 24-bit links.
  const extra = Math.min(nf > 2_000_000 ? 0.12 : 0.32, limit / (16 * 10_000_000) - 1);
  const maxFaces = nf < 1000 || extra <= 0 ? nf : Math.floor(nf * (1 + extra));
  const faces = new Uint32Array(4 * maxFaces),
    times = new Uint32Array(spans * 2);
  const low = new Float32Array(maxFaces * 3),
    high = new Float32Array(maxFaces * 3);
  const centre = new Float32Array(maxFaces * 3),
    order = new Uint32Array(maxFaces);
  // Keep a sparse index of local bounds for every birth AND death.
  // The same face positions used for traversal define these bounds.
  let events = spans ? new Map() : null;
  function edit(t, f) {
    if (!events || t <= from || t >= until) return;
    let b = events.get(t);
    if (!b) {
      if (events.size >= 4096 || --budget.events < 0) {
        events = false;
        return;
      }
      b = new Float32Array([Infinity, Infinity, Infinity, 0, -Infinity, -Infinity, -Infinity, 0]);
      events.set(t, b);
    }
    for (let j = 0; j < 3; j++) {
      b[j] = Math.min(b[j], low[3 * f + j]);
      b[4 + j] = Math.max(b[4 + j], high[3 * f + j]);
    }
  }
  let v = 0,
    f = 0,
    k = 0;
  for (const part of group.parts) {
    const { indices, life, vertices } = part;
    const xyz = vertices
      ? new Float32Array(vertices.buffer, vertices.byteOffset, vertices.byteLength / 4)
      : part.positions;
    const ns = vertices ? new Int16Array(vertices.buffer, vertices.byteOffset, vertices.byteLength / 2) : part.normals;
    const count = vertices ? vertices.byteLength / 20 : xyz.length / 3;
    const rows = new Uint32Array(count);
    for (let i = 0; i < indices.length; i += 3) {
      const first = life ? life[(i / 3) * 2] : (part.first ?? from);
      const stop = life ? life[(i / 3) * 2 + 1] : (part.stop ?? until);
      if (stop <= from || first >= until) continue;
      for (let a = 0; a < 3; ++a) {
        const id = indices[i + a];
        if (id >= count) throw new Error("Invalid Studio vertex index");
        if (!rows[id]) {
          const j = vertices ? id * 5 : id * 3;
          const r = vertices ? id * 10 + 6 : id * 3;
          const x = xyz[j],
            y = xyz[j + 1],
            z = xyz[j + 2];
          const nx = ns[r],
            ny = ns[r + 1],
            nz = ns[r + 2];
          if (!Number.isFinite(x + y + z) || !Number.isFinite(nx + ny + nz)) throw new Error("Invalid Studio vertex");
          points[4 * v] = x;
          points[4 * v + 1] = y;
          points[4 * v + 2] = z;
          bits[4 * v + 3] = octahedral(nx, ny, nz);
          rows[id] = ++v;
        }
        faces[4 * f + a] = rows[id] - 1 + firstVertex;
      }
      // Replays store a finish in the low byte and an optional time
      // index above it. CAD stores a 1-based surface or 0 for an instance.
      let tag = vertices ? ns[indices[i] * 10 + 9] : (part.surface ?? 0);
      if (first > from || stop < until) {
        times[2 * k] = first;
        times[2 * k + 1] = stop;
        tag |= (offsets.times / 8 + ++k) << 8;
      }
      faces[4 * f + 3] = tag;
      order[f] = f;
      const ia = 4 * (faces[4 * f] - firstVertex),
        ib = 4 * (faces[4 * f + 1] - firstVertex),
        ic = 4 * (faces[4 * f + 2] - firstVertex);
      for (let j = 0; j < 3; j++) {
        const x = points[ia + j],
          y = points[ib + j],
          z = points[ic + j];
        low[3 * f + j] = Math.min(x, y, z);
        high[3 * f + j] = Math.max(x, y, z);
        centre[3 * f + j] = 0.5 * (low[3 * f + j] + high[3 * f + j]);
      }
      if (events) {
        if (first > from) edit(first, f);
        if (stop < until) edit(stop, f);
      }
      ++f;
    }
  }
  if (f !== nf || k !== spans) throw new Error("Inconsistent Studio geometry");
  const total = sliceBounds(low, high, centre, order, faces, points, firstVertex, nf);
  const tree = hierarchy(
    centre.subarray(0, 3 * total),
    low,
    high,
    order.subarray(0, total),
    firstFace,
    offsets.bounds / 32,
  );
  if (!tree) throw new RangeError("Overlapping Studio geometry");
  // Reorder faces and vertices in the same pass. Keep each normal
  // paired with its vertex, including split normals on a sharp edge.
  const compact = new Uint32Array(v * 4);
  const triangles = new Uint32Array(total * 4);
  const map = new Uint32Array(v);
  let next = 0;
  for (let i = 0; i < total; i++) {
    const face = order[i] * 4;
    for (let j = 0; j < 3; ++j) {
      const old = faces[face + j] - firstVertex;
      if (!map[old]) {
        const at = next * 4,
          src = old * 4;
        compact[at] = bits[src];
        compact[at + 1] = bits[src + 1];
        compact[at + 2] = bits[src + 2];
        compact[at + 3] = bits[src + 3];
        map[old] = ++next;
      }
      triangles[4 * i + j] = firstVertex + map[old] - 1;
    }
    triangles[4 * i + 3] = faces[face + 3];
  }
  return { points: new Float32Array(compact.buffer), times, events, inputs: nf, triangles, ...tree };
}

export function buildBank(plan, layout, limit) {
  const offsets = { ...layout };
  const roots = [];
  const chunks = [];
  const budget = { events: 65536 };
  for (const group of plan.groups) {
    const value = meshTree(group, plan.range, offsets, limit, budget);
    if (!value) continue;
    const { root, box, events, inputs, ...arrays } = value;
    for (const body of group.instances ?? [group.body]) roots.push({ body, root, box, events });
    chunks.push({ arrays, offsets: { ...offsets } });
    offsets.faces = (offsets.faces ?? 0) + inputs;
    for (const [name, view] of Object.entries(arrays)) {
      offsets[name] += view.byteLength;
      if (offsets[name] > limit) throw new RangeError("Studio storage limit");
    }
  }
  return { offsets, roots, chunks };
}

export function buildIndex({ base, tail, layout, limit }) {
  const primary = base ? buildBank(base, layout, limit) : null;
  const changes = tail ? buildBank(tail, primary?.offsets ?? layout, limit) : null;
  return { primary, changes };
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  const packets = [];
  self.onmessage = ({ data }) => {
    try {
      if (data.packet) {
        packets.push(data.packet);
        return;
      }
      // During playback large banks arrive a packet at a time.
      if (packets.length)
        for (const plan of [data.base, data.tail]) {
          for (const g of plan?.groups ?? []) g.parts = g.parts.map((i) => packets[i]);
        }
      const value = buildIndex(data);
      const buffers = [];
      for (const bank of Object.values(value)) {
        if (bank) for (const { arrays } of bank.chunks) for (const a of Object.values(arrays)) buffers.push(a.buffer);
      }
      self.postMessage({ value }, buffers);
    } catch (error) {
      self.postMessage({ error: error.message });
    }
  };
}
