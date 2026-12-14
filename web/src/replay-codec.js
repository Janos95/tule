import { radixOrder } from "./radix-order.js";

// Geometry streams are untrusted project files. Decode into fixed-size
// typed arrays, with bounds checks before the mesh ever reaches a GPU.
export const MAX_PACKET = 12 << 20;
const positive = (x, max) => Number.isInteger(x) && x > 0 && x <= max;
const vector = (v, n) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
function check(condition, message = "invalid geometry packet") {
  if (!condition) throw new Error(message);
}

export async function inflate(buffer, limit = 20 << 20) {
  check(buffer.byteLength > 16 && buffer.byteLength <= MAX_PACKET, "invalid compressed size");
  const size = new DataView(buffer).getUint32(buffer.byteLength - 4, true);
  check(size > 0 && size <= limit, "geometry packet too large");
  const out = new Uint8Array(size);
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      check(offset + value.length <= size);
      out.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  check(offset === size);
  return out;
}

export async function indexOfReplay(buffer) {
  const m = JSON.parse(new TextDecoder().decode(await inflate(buffer)));
  check(m?.version === 1 && positive(m.frames, 10000000) && m.fps > 0 && m.fps <= 240 &&
    Number.isFinite(m.fps) && positive(m.window, 4096) && vector(m.bounds, 6) &&
    m.bounds.slice(0,3).every((x,i)=>x<=m.bounds[i+3]), "unsupported replay format");
  check(Array.isArray(m.bodies) && positive(m.bodies.length, 2048) && m.bodies.every((p) => typeof p?.name === "string"));
  check(Array.isArray(m.materials) && positive(m.materials.length, 256) && m.materials.every((q) =>
    typeof q?.color === "string" && Number.isFinite(q.roughness) && Number.isFinite(q.metal)));
  check(Array.isArray(m.sizes) && positive(m.sizes.length, 100000) && m.sizes.every((s) => positive(s, MAX_PACKET)));
  const count = Math.ceil(m.frames / m.window);
  const packet = (n) => Number.isInteger(n) && n >= 0 && n < m.sizes.length;
  check(Array.isArray(m.motion) && m.motion.length === count && m.motion.every((i) => i === -1 || packet(i)));
  check(Array.isArray(m.blocks) && m.blocks.length === count && m.blocks.every((a) =>
    Array.isArray(a) && a.length <= 4096 && a.every(packet) && new Set(a).size === a.length));
  for (const list of [m.cues, m.chapters]) {
    check(Array.isArray(list) && list.every((c, i) => Array.isArray(c) && Number.isInteger(c[0]) &&
      c[0] >= 0 && c[0] < m.frames && typeof c[1] === "string" && (i < 1 || c[0] >= list[i-1][0])));
  }
  if (m.camera) check(vector(m.camera.target, 3) && m.camera.width > 0 &&
    [m.camera.azimuth, m.camera.elevation, m.camera.width].every(Number.isFinite));
  check(m.ground == null || Number.isFinite(m.ground));
  check(m.lighting == null || m.lighting === "neutral" || m.lighting === "soft");
  return m;
}

// A count every 128 births or deaths lets Studio report a frame's
// visible triangle count without building a second mesh on the CPU.
const RANK_BITS = 7;
function liveRanks(events) {
  const ranks = new Uint32Array((events.length >>> RANK_BITS) + 1);
  const mask = (1 << RANK_BITS) - 1;
  let n = 0;
  for (let i = 0; i < events.length; ++i) {
    n += events[i] & 1 ? -1 : 1;
    if ((i & mask) === mask) ranks[(i + 1) >>> RANK_BITS] = n;
  }
  return ranks;
}

export async function decodePacket(buffer, limits) {
  const bytes = await inflate(buffer);
  check(bytes.length >= 16);
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  const header = new Uint32Array(bytes.buffer, 0, Math.min(9, bytes.length >>> 2));
  if (magic === "TGM1") {
    const [, first, frames, n] = header;
    check(positive(frames, limits.window) && first + frames <= limits.frames && n <= limits.bodies &&
      bytes.length === 16 + n * (4 + 48 * frames));
    const poses = new Float32Array(bytes.buffer, 16);
    const ids = new Uint32Array(bytes.buffer, 16);
    for (let k = 0; k < poses.length; ++k) {
      if (k % (12 * frames + 1)) check(Number.isFinite(poses[k]));
      else check(ids[k] < limits.bodies);
    }
    return { kind: "motion", first, frames, poses };
  }
  const [, flags, body, nv, nt, vlen, ilen, first, stop] = header;
  check(magic === "TGD1" && flags <= 3 && body < limits.bodies && positive(nt, 140000) &&
    positive(nv, nt * 3) && first < stop && stop <= limits.frames);
  const end = 36 + vlen + ilen;
  check(bytes.length === end + (flags & 2 ? 8 * nt : 0));
  const v = bytes.subarray(36, 36 + vlen), t = bytes.subarray(36 + vlen, end);
  let vertices, indices;
  if (flags & 1) {
    const { MeshoptDecoder } = await import("three/addons/libs/meshopt_decoder.module.js");
    await MeshoptDecoder.ready;
    vertices = new Uint8Array(nv * 20);
    indices = new Uint32Array(nt * 3);
    MeshoptDecoder.decodeVertexBuffer(vertices, nv, 20, v);
    MeshoptDecoder.decodeIndexBuffer(new Uint8Array(indices.buffer), nt * 3, 4, t);
  } else {
    check(vlen === nv * 20 && ilen === nt * 12);
    vertices = v.slice();
    indices = new Uint32Array(t.slice().buffer);
  }
  const f = new Float32Array(vertices.buffer), ui = new Uint16Array(vertices.buffer);
  for (let i = 0; i < nv; ++i) {
    check(Number.isFinite(f[5*i]) && Number.isFinite(f[5*i+1]) && Number.isFinite(f[5*i+2]));
    check(ui[10*i + 9] < limits.materials);
  }
  for (let i = 0; i < indices.length; ++i) check(indices[i] < nv);
  if (!(flags & 2)) return { kind: "mesh", first, stop, body, vertices, indices };
  const life = new Uint32Array(bytes.slice(end).buffer);
  let events = new Uint32Array(life.length);
  for (let i = 0; i < life.length; i += 2) {
    check(first <= life[i] && life[i] < life[i+1] && life[i+1] <= stop);
    events[i] = i;
    events[i+1] = i+1;
  }
  // The event index doubles as the face id plus a birth/death bit.
  if (events.length < 2048) events.sort((i,j) => life[i]-life[j]);
  else events = radixOrder(life, events, stop);
  return { kind: "mesh", first, stop, body, vertices, indices, life, events, ranks: liveRanks(events) };
}

export function upperBound(a, t, value = (v) => v[0]) {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (value(a[mid]) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Dense draw indices and two inverse maps. Removing a triangle copies the
// last live one into its slot. Only touched index ranges need GPU writes.
export class Faces {
  constructor(packet) {
    Object.assign(this, packet);
    this.frame = -1;
    this.version = 0;
    this.cursor = 0;
    this.live = this.life ? null : this.indices;
    this.count = this.life ? 0 : this.indices.length / 3;
  }

  countAt(t) {
    if (t < this.first || t >= this.stop) return 0;
    if (!this.life) return this.indices.length / 3;
    const end = upperBound(this.events, t, (i) => this.life[i]);
    const block = end >>> RANK_BITS;
    const ranks = (this.ranks ??= liveRanks(this.events));
    let n = ranks[block];
    for (let i = block << RANK_BITS; i < end; ++i) n += this.events[i] & 1 ? -1 : 1;
    return n;
  }

  write(slot, face) {
    this.bySlot[slot] = face;
    this.byFace[face] = slot;
    const k = face * 3, j = slot * 3, live = this.live, tri = this.indices;
    live[j] = tri[k]; live[j+1] = tri[k+1]; live[j+2] = tri[k+2];
    this.lo = Math.min(this.lo, slot);
    this.hi = Math.max(this.hi, slot + 1);
  }

  event(id, reverse) {
    const face = id >>> 1;
    if ((id & 1) === reverse) this.write(this.count++, face);
    else {
      const slot = this.byFace[face];
      if (slot !== --this.count) this.write(slot, this.bySlot[this.count]);
    }
  }

  seek(t) {
    if (!this.life) {
      this.count = this.first <= t && t < this.stop ? this.indices.length / 3 : 0;
      this.frame = t;
      return;
    }
    if (this.frame === t) return;
    // Only the ordinary viewer needs a compact, mutable draw list.
    if (!this.live) {
      this.live = new Uint32Array(this.indices.length);
      this.bySlot = new Uint32Array(this.indices.length / 3);
      this.byFace = new Uint32Array(this.indices.length / 3);
    }
    this.lo = Infinity;
    this.hi = 0;
    if (this.frame < 0 || Math.abs(this.frame - t) > 80) {
      const times = this.life;
      this.count = 0;
      for (let i = 0; i < times.length; i += 2)
        if (times[i] <= t && t < times[i+1]) this.write(this.count++, i >>> 1);
      this.cursor = upperBound(this.events, t, (i) => times[i]);
    } else if (t > this.frame) {
      while (this.cursor < this.events.length && this.life[this.events[this.cursor]] <= t) this.event(this.events[this.cursor++], 0);
    } else {
      while (this.cursor > 0 && this.life[this.events[this.cursor-1]] > t) this.event(this.events[--this.cursor], 1);
    }
    if (this.hi > this.lo) this.version++;
    this.frame = t;
  }
}

// Returns null for a hidden body. The affine matrices are row-major 3x4.
export function placements(meta, clip, t, out = []) {
  out.length = meta.bodies.length;
  for (let i = 0; i < out.length; ++i) out[i] = meta.bodies[i].animated ? null : IDENTITY;
  if (clip) {
    const index = t - clip.first;
    check(index >= 0 && index < clip.frames && clip.kind === "motion", "motion and geometry out of sync");
    const stride = 1 + 12 * clip.frames;
    const ids = new Uint32Array(clip.poses.buffer, clip.poses.byteOffset, clip.poses.length);
    for (let i = 0; i < clip.poses.length; i += stride) {
      const start = i + 1 + index * 12;
      const row = clip.poses.subarray(start, start + 12);
      if (row.some((v) => v !== 0)) out[ids[i]] = row;
    }
  }
  return out;
}
const IDENTITY = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0]);
