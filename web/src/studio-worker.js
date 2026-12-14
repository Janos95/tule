import { spatialOrder } from "./radix-order.js";
import { joinTrees } from "./replay-index.js";

// Build a compact binary bounding-volume hierarchy off the main thread.
// The inputs are copies. The original part indices remain available to CAD
// picking while the hierarchy is constructed. Point and normal buffers
// keep shared vertices, including separate normals on sharp edges.
const BINS = 8;
const LEAF = 6;
const DEPTH = 28;
// Shared vertices and split normals fit a single 16-byte storage element.
function octahedral(nx, ny, nz) {
  const inv = 1 / (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1);
  const u = nz < 0 ? (nx < 0 ? -1 : 1) * (1 - Math.abs(ny) * inv) : nx * inv;
  const v = nz < 0 ? (ny < 0 ? -1 : 1) * (1 - Math.abs(nx) * inv) : ny * inv;
  return (Math.round(u * 32767) & 65535) | (Math.round(v * 32767) << 16);
}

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
  const points = new Float32Array(nv * 4),
    packed = new Uint32Array(points.buffer),
    normal = new Float64Array(3),
    faces = new Uint32Array(nf * 4);
  // Six vec4s per instance. Wood grain uses the inverse placement to
  // reconstruct millimetre coordinates from the normalised model frame.
  const materials = new Float32Array(parts.length * 24);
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
        normal[d] = a * r[d] + b * r[d + 3] + c * r[d + 6];
        if (!Number.isFinite(points[4 * v + d]) || !Number.isFinite(normal[d])) throw new RangeError("Invalid Studio vertex");
      }
      packed[4 * v + 3] = octahedral(normal[0],normal[1],normal[2]);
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

  const result = hierarchy(centre, low, high, order, faces);
  return result && { points, ...result, materials };
}

// A shared packed layout for the CAD and replay compute
// shader. The leaf ranges are offsets in the reordered triangle array.
function hierarchy(centre, low, high, order, faces) {
  const nf = order.length;
  const keys=nf>2_000_000?spatialOrder(centre,order):null;
  const bins = new Uint32Array(BINS);
  const lo = new Float32Array(BINS * 3),
    hi = new Float32Array(BINS * 3);
  const leftArea = new Float64Array(BINS);
  // A node occupies two vec4s. Children are in depth-first order.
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
    const offset = index * 8;
    let cost=Infinity, axis=0, mid=0;
    // Use a linear BVH for the largest meshes. Morton order gives each
    // subtree a contiguous range. Only leaves need to scan the geometry.
    const coarse = keys && end-begin > LEAF && depth<DEPTH;
    let pivot = begin;
    if (coarse) {
      // Adjacent points share high bits. Split on the first one that
      // differs and keep depth-first child numbering for the tracer.
      const bit=31-Math.clz32(keys[begin]^keys[end-1]);
      if(bit>=0){
        axis=bit%3;
        const mask=1<<bit;
        let right=end-1;
        while(pivot<right){
          const k=(pivot+right)>>>1;
          if(keys[k]&mask)right=k;
          else pivot=k+1;
        }
      }
    } else {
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

    // Smaller trees can afford the binned surface-area heuristic.
    for (let d = 0; d < 3; ++d) {
      const origin = nodes[offset + d],
        span = nodes[offset + 4 + d] - origin;
      if (span < 1e-9) continue;
      const step = BINS / span;
      bins.fill(0);
      lo.fill(Infinity);
      hi.fill(-Infinity);
      // The sample only chooses the split. Bounds and membership still
      // use every face. Avoid three extra full scans at each large parent.
      const stride = Math.max(1, Math.floor((end - begin) / 384));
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
    const capacity = LEAF * 2 ** (DEPTH - depth - 1);
    if (pivot === begin || pivot === end || Math.max(pivot - begin, end - pivot) > capacity) pivot = (begin + end) >>> 1;
    nodes[offset + 3] = axis;
    split(begin, pivot, depth + 1);
    const right = split(pivot, end, depth + 1);
    nodes[offset + 7] = right;
    if (coarse) {
      for (let d=0; d<3; ++d) {
        nodes[offset+d]=Math.min(nodes[offset+8+d],nodes[8*right+d]);
        nodes[offset+4+d]=Math.max(nodes[offset+12+d],nodes[8*right+4+d]);
      }
      const w=nodes[offset+4]-nodes[offset], h=nodes[offset+5]-nodes[offset+1], z=nodes[offset+6]-nodes[offset+2];
      const area=w*h+h*z+z*w;
      if(!index)rootArea=area;
      work+=area;
    }
    return index;
  }
  split(0, nf, 0);
  // Thousands of superposed surfaces can make every ray visit the entire
  // hierarchy. Retain the raster view in that case, instead of submitting
  // a pathological shader workload or truncating the intersection search.
  if (!rootArea || work / rootArea > 800) return null;
  const bounds = nodes.slice(0, 8 * next);
  const triangles = new Uint32Array(nf * 4);
  for (let j = 0; j < nf; ++j) {
    const i = order[j] * 4;
    for (let k = 0; k < 4; ++k) triangles[4 * j + k] = faces[i + k];
  }
  return { triangles, bounds };
}

// Replay packets can contain several generations of a corner. Compact just
// the live indices of this frame and transform them on a background thread.
// Octahedral normals share one 16-byte storage element with each world point.
export function buildReplayScene(pages, maxBytes) {
  let nf = 0, nv = 0;
  for (const p of pages) {
    const used = new Uint8Array(p.vertices.byteLength / 20);
    if (p.indices.length % 3 || p.vertices.byteLength % 20) throw new Error("Invalid replay triangles");
    nf += p.indices.length / 3;
    for (let i=0; i<p.indices.length; i++) {
      const j = p.indices[i];
      if (j >= used.length) throw new Error("Invalid replay vertex");
      if (!used[j]) { used[j] = 1; nv++; }
    }
  }
  if (!nf || nf > 10000000 || Math.max(nf, nv) * 16 > maxBytes) return null;
  const points = new Float32Array(nv * 4), bits = new Uint32Array(points.buffer);
  const faces = new Uint32Array(nf * 4), order = new Uint32Array(nf);
  const centre = new Float32Array(nf * 3), low = new Float32Array(nf * 3), high = new Float32Array(nf * 3);
  let v = 0, f = 0;
  for (const p of pages) {
    const m = p.matrix, rows = new Uint32Array(p.vertices.byteLength / 20);
    const xyz = new Float32Array(p.vertices.buffer), n = new Int16Array(p.vertices.buffer);
    for (let i=0; i<p.indices.length; i+=3, f++) {
      for (let t=0; t<3; t++) {
        const id = p.indices[i+t];
        if (!rows[id]) {
          const k = 5*id, j = 10*id+6;
          const x = xyz[k], y = xyz[k+1], z = xyz[k+2];
          for (let d=0; d<3; d++) {
            const r = 4*d;
            points[4*v+d] = m[r]*x + m[r+1]*y + m[r+2]*z + m[r+3];
            if (!Number.isFinite(points[4*v+d])) throw new Error("Invalid placement");
          }
          const a = n[j], b = n[j+1], c = n[j+2];
          const nx = m[12]*a+m[13]*b+m[14]*c, ny = m[16]*a+m[17]*b+m[18]*c, nz = m[20]*a+m[21]*b+m[22]*c;
          bits[4*v+3] = octahedral(nx,ny,nz);
          rows[id] = ++v;
        }
        faces[4*f+t] = rows[id]-1;
      }
      // Replay materials need eight bits. Keep the source body's number
      // beside it for object-space surface finishes at any placement.
      faces[4*f+3] = n[10*p.indices[i]+9] | (p.body << 8);
      order[f] = f;
      for (let j=0; j<3; j++) {
        const x = points[faces[4*f]*4+j], y = points[faces[4*f+1]*4+j], z = points[faces[4*f+2]*4+j];
        low[3*f+j] = Math.min(x,y,z);
        high[3*f+j] = Math.max(x,y,z);
        centre[3*f+j] = (x+y+z)/3;
      }
    }
  }
  const bvh = hierarchy(centre, low, high, order, faces);
  if (!bvh || bvh.bounds.byteLength > maxBytes || bvh.triangles.byteLength > maxBytes) return null;
  return { points, ...bvh };
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope)
  self.onmessage = ({ data }) => {
    if (data.fixed || data.layout) {
      const base = data.fixed ? buildReplayScene(data.fixed, data.limit) : null;
      const tail = data.replay.length ? buildReplayScene(data.replay, data.limit) : null;
      if ((data.fixed && !base) || (data.replay.length && !tail)) {
        self.postMessage(null);
        return;
      }
      const joined = joinTrees(base, tail, data.layout);
      const arrays = [...Object.values(base ?? {}), ...Object.values(joined.tail)];
      self.postMessage(joined, arrays.map(a => a.buffer));
      return;
    }
    const out = data.replay ? buildReplayScene(data.replay, data.limit) : buildStudioScene(data.parts, data.frame);
    self.postMessage(out, out ? Object.values(out).map((v) => v.buffer) : []);
  };
