// Build a compact binary bounding-volume hierarchy off the main thread.
// The inputs are copies. The original part indices remain available to CAD
// picking while the hierarchy is constructed. Point and normal textures
// keep shared vertices, including separate normals on sharp edges.
const BINS = 12;
const LEAF = 6;
const DEPTH = 28;
const WIDTH = 2048;
const texture = (n, Type = Float32Array) => new Type(Math.ceil(n / WIDTH) * WIDTH * 4);

export function buildStudioScene(parts, frame) {
  if (frame.length !== 4 || !frame.every(Number.isFinite) || !(frame[3] > 0)) throw new RangeError("Invalid Studio bounds");
  let nv = 0,
    nf = 0;
  for (const p of parts) {
    if (p.positions.length % 3 || p.normals.length !== p.positions.length || p.indices.length % 3)
      throw new RangeError("Invalid Studio geometry");
    nv += p.positions.length / 3;
    nf += p.indices.length / 3;
  }
  if (!nf || nf > 1600000 || nv > 3000000) throw new RangeError("Scene exceeds Studio tracing budget");
  const points = texture(nv),
    normals = texture(nv),
    faces = texture(nf, Uint32Array);
  // Six texels per instance. Wood grain uses the inverse placement to
  // reconstruct millimetre coordinates from the normalised model frame.
  const materials = texture(parts.length * 6);
  const centre = new Float32Array(3 * nf);
  const low = new Float32Array(3 * nf),
    high = new Float32Array(3 * nf);
  const order = new Uint32Array(nf);
  let v = 0,
    f = 0;
  for (let k = 0; k < parts.length; ++k) {
    const p = parts[k];
    const m = p.transform,
      r = p.rotation;
    const start = v;
    materials.set(p.albedo, 24 * k);
    materials.set(p.finish, 24 * k + 4);
    materials.set(p.grain, 24 * k + 8);
    const inv = p.local;
    for (let d = 0; d < 3; ++d) {
      const at = 24 * k + 12 + 4 * d;
      for (let j = 0; j < 3; ++j) materials[at + j] = inv[d + 4 * j] * frame[3];
      materials[at + 3] = inv[d] * frame[0] + inv[d + 4] * frame[1] + inv[d + 8] * frame[2] + inv[d + 12];
    }
    for (let j = 0; j < p.positions.length; j += 3, ++v) {
      const x = p.positions[j],
        y = p.positions[j + 1],
        z = p.positions[j + 2];
      const a = p.normals[j],
        b = p.normals[j + 1],
        c = p.normals[j + 2];
      for (let d = 0; d < 3; ++d) {
        points[4 * v + d] = (m[d] * x + m[d + 4] * y + m[d + 8] * z + m[d + 12] - frame[d]) / frame[3];
        normals[4 * v + d] = a * r[d] + b * r[d + 3] + c * r[d + 6];
        if (!Number.isFinite(points[4 * v + d]) || !Number.isFinite(normals[4 * v + d])) throw new RangeError("Invalid Studio vertex");
      }
    }
    for (let j = 0; j < p.indices.length; j += 3, ++f) {
      const a = p.indices[j] + start,
        b = p.indices[j + 1] + start,
        c = p.indices[j + 2] + start;
      if (a < start || b < start || c < start || a >= v || b >= v || c >= v) throw new Error("Invalid Studio triangle");
      faces[4 * f] = a;
      faces[4 * f + 1] = b;
      faces[4 * f + 2] = c;
      faces[4 * f + 3] = k;
      for (let d = 0; d < 3; ++d) {
        const x = points[4 * a + d],
          y = points[4 * b + d],
          z = points[4 * c + d];
        low[3 * f + d] = Math.min(x, y, z);
        high[3 * f + d] = Math.max(x, y, z);
        centre[3 * f + d] = (x + y + z) / 3;
      }
      order[f] = f;
    }
  }

  const bins = new Uint32Array(BINS);
  const lo = new Float32Array(BINS * 3),
    hi = new Float32Array(BINS * 3);
  const leftArea = new Float64Array(BINS);
  // A node occupies two RGBA texels. Children are in depth-first order.
  // The left child follows its parent, the right child has an explicit index.
  let nodes = new Float32Array(8 * Math.ceil(nf * 0.72 + 1024));
  let next = 0,
    rootArea = 0,
    work = 0;
  function split(begin, end, depth) {
    const index = next++;
    if (8 * index === nodes.length) {
      const a = new Float32Array(nodes.length * 2);
      a.set(nodes);
      nodes = a;
    }
    let x = Infinity,
      y = x,
      z = x,
      X = -x,
      Y = -x,
      Z = -x;
    for (let j = begin; j < end; ++j) {
      const i = 3 * order[j];
      x = Math.min(x, low[i]);
      y = Math.min(y, low[i + 1]);
      z = Math.min(z, low[i + 2]);
      X = Math.max(X, high[i]);
      Y = Math.max(Y, high[i + 1]);
      Z = Math.max(Z, high[i + 2]);
    }
    const offset = index * 8;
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
      nodes[offset + 3] = -1 - begin;
      nodes[offset + 7] = end - begin;
      return index;
    }

    let cost = Infinity,
      axis = 0,
      mid = 0;
    // Bin centroids along each axis, then minimize the sum of the two
    // surface areas weighted by the number of triangles on each side.
    for (let d = 0; d < 3; ++d) {
      const origin = nodes[offset + d],
        span = nodes[offset + 4 + d] - origin;
      if (span < 1e-9) continue;
      const step = BINS / span;
      bins.fill(0);
      lo.fill(Infinity);
      hi.fill(-Infinity);
      for (let j = begin; j < end; ++j) {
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
    let pivot = begin;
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
    const capacity = LEAF * 2 ** (DEPTH - depth - 1);
    if (pivot === begin || pivot === end || Math.max(pivot - begin, end - pivot) > capacity) pivot = (begin + end) >>> 1;
    nodes[offset + 3] = axis;
    split(begin, pivot, depth + 1);
    const right = split(pivot, end, depth + 1);
    nodes[offset + 7] = right;
    return index;
  }
  split(0, nf, 0);
  // Thousands of superposed surfaces can make every ray visit the entire
  // hierarchy. Retain the raster view in that case, instead of submitting
  // a pathological shader workload or truncating the intersection search.
  if (!rootArea || work / rootArea > 800) return null;
  const bounds = texture(2 * next);
  bounds.set(nodes.subarray(0, 8 * next));
  const triangles = texture(nf, Uint32Array);
  for (let j = 0; j < nf; ++j) {
    const i = order[j] * 4;
    for (let k = 0; k < 4; ++k) triangles[4 * j + k] = faces[i + k];
  }
  return { points, normals, triangles, bounds, materials };
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope)
  self.onmessage = ({ data }) => {
    const out = buildStudioScene(data.parts, data.frame);
    self.postMessage(out, out ? Object.values(out).map((v) => v.buffer) : []);
  };
