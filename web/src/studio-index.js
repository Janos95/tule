// One array of local-space trees serves both moving and still scenes.
// Only the small tree of world-space instances and their placements
// changes when a part moves. Each box has two unsigned links.
const sizes = { points: 16, triangles: 16, bounds: 32, times: 8 };
const MiB = 1 << 20;

export function layoutFor(count) {
  if (!Number.isInteger(count) || count < 1 || count > 8000) throw new Error("Invalid Studio body count");
  // A replay body can have a persistent root and a changing root.
  return { points: 0, triangles: 0, bounds: 4 * count * sizes.bounds, times: 0 };
}

// Each row of a 3x4 affine map followed by its inverse transpose, padded
// to vec4 alignment. Preserve the ray parameter for nonuniform scale.
export function writePose(target, body, m) {
  const [a, b, c, x, d, e, f, y, g, h, i, z] = m;
  const A = e * i - f * h,
    B = f * g - d * i,
    C = d * h - e * g;
  const D = c * h - b * i,
    E = a * i - c * g,
    F = b * g - a * h;
  const G = b * f - c * e,
    H = c * d - a * f,
    I = a * e - b * d;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || det === 0 || !Number.isFinite(x + y + z)) return false;
  const t = 1 / det;
  target.set(
    [a, b, c, x, d, e, f, y, g, h, i, z, A * t, B * t, C * t, 0, D * t, E * t, F * t, 0, G * t, H * t, I * t, 0],
    24 * body,
  );
  for (let j = body * 24; j < (body + 1) * 24; j++) if (!Number.isFinite(target[j])) return false;
  return true;
}

// Local boxes have two vec4 rows. Return a padded world box (lo, hi).
export function transformBox(b, poses, m, world) {
  for (let j = 0; j < 3; j++) {
    const k = m + 4 * j;
    let lo = poses[k + 3],
      hi = lo;
    for (let i = 0; i < 3; i++) {
      const a = poses[k + i] * b[i],
        c = poses[k + i] * b[i + 4];
      lo += Math.min(a, c);
      hi += Math.max(a, c);
    }
    const pad = 2e-6 * Math.max(1, Math.abs(lo), Math.abs(hi));
    world[j] = lo - pad;
    world[j + 3] = hi + pad;
  }
}

// Stackless instance traversal. A miss jumps straight to the end of a
// subtree. A leaf has the body index and the start of its local tree.
export function instanceTree(roots, poses, visible, out) {
  const active = [];
  const links = new Uint32Array(out.buffer, out.byteOffset, out.length);
  for (const r of roots) {
    if (!visible[r.body]) continue;
    transformBox(r.box, poses, 24 * r.body, (r.world ??= new Float32Array(6)));
    active.push(r);
  }
  let used = 0;
  function write(first, end) {
    const offset = 8 * used++;
    if (end === first + 1) {
      const { world: b, body, root } = active[first];
      out.set([b[0], b[1], b[2], 0, b[3], b[4], b[5], 0], offset);
      links[offset + 3] = 0x80000000 | body;
      links[offset + 7] = root;
      return;
    }
    let size = -1,
      axis = 0,
      mid = 0;
    for (let j = 0; j < 3; j++) {
      let lo = Infinity,
        hi = -Infinity,
        L = Infinity,
        H = -Infinity;
      for (let i = first; i < end; ++i) {
        const b = active[i].world;
        lo = Math.min(lo, b[j]);
        hi = Math.max(hi, b[j + 3]);
        const c = b[j] + b[j + 3];
        L = Math.min(L, c);
        H = Math.max(H, c);
      }
      out[offset + j] = lo;
      out[offset + 4 + j] = hi;
      if (H - L > size) {
        size = H - L;
        axis = j;
        mid = (H + L) / 2;
      }
    }
    let cut = first;
    for (let i = first; i < end; i++) {
      const item = active[i],
        b = item.world;
      if (b[axis] + b[axis + 3] < mid) {
        active[i] = active[cut];
        active[cut++] = item;
      }
    }
    // Bound both recursion and construction cost on lopsided clusters.
    if (Math.min(cut - first, end - cut) * 8 < end - first) cut = (first + end) >>> 1;
    write(first, cut);
    write(cut, end);
    links[offset + 3] = used;
    out[offset + 7] = 0;
  }
  // A short flat list lets adjacent rays test the same instance together.
  // Diverging at several parent nodes costs more than a few slab tests.
  // Larger assemblies benefit from skipping whole groups on a miss.
  if (active.length <= 24) {
    for (let i = 0; i < active.length; i++) write(i, i + 1);
  } else write(0, active.length);
  return used;
}

function createBuffer(device, size) {
  return device.createBuffer({
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
}

function free(buffers) {
  for (const b of Object.values(buffers ?? {})) b.destroy();
}

// Use the same roots to predict upcoming edits and to activate the scene.
export function preparedRoots({ resident, primary, changes }, active) {
  if (resident) return resident.roots;
  const fixed = primary ?? active.base;
  return changes ? [...fixed.roots, ...changes.roots] : fixed.roots;
}

// The worker writes offsets in bytes at the outer boundary. Shader indices
// are elements. Reserve space for edits, growing by device copy if necessary.
function upload(device, { primary, changes }, previous, writes) {
  const old = primary ? null : previous.scene;
  const fixed = primary ?? previous.base;
  const end = changes?.offsets ?? fixed.offsets;
  const buffers = {};
  let copy;
  try {
    for (const key of Object.keys(sizes)) {
      const need = Math.max(sizes[key], end[key]);
      const limit = device.limits.maxStorageBufferBindingSize;
      if (need > limit) throw new RangeError("Studio storage limit");
      if (old && old[key].size >= need) {
        buffers[key] = old[key];
        continue;
      }
      const extra = changes ? Math.min(12 * MiB, Math.max(MiB, end[key] - fixed.offsets[key])) : 0;
      buffers[key] = createBuffer(device, Math.min(limit, need + extra));
      if (old && fixed.offsets[key]) {
        copy ??= device.createCommandEncoder();
        copy.copyBufferToBuffer(old[key], 0, buffers[key], 0, fixed.offsets[key]);
      }
    }
    // Prefetched edits already live on the device. A single submission
    // swaps the tail after the last draw that reads the old contents.
    if (changes?.scene) {
      for (const [key, buffer] of Object.entries(changes.scene)) {
        copy ??= device.createCommandEncoder();
        copy.copyBufferToBuffer(buffer, 0, buffers[key], fixed.offsets[key], buffer.size);
      }
    }
    if (copy) device.queue.submit([copy.finish()]);
    for (const bank of [primary, changes]) {
      if (!bank || bank.scene) continue;
      for (const chunk of bank.chunks) {
        for (const [key, array] of Object.entries(chunk.arrays)) {
          if (!array.byteLength) continue;
          if (writes) writes.push({ buffer: buffers[key], offset: chunk.offsets[key], array });
          else device.queue.writeBuffer(buffers[key], chunk.offsets[key], array);
        }
      }
    }
  } catch (e) {
    for (const [key, b] of Object.entries(buffers)) if (b !== old?.[key]) b.destroy();
    throw e;
  }
  for (const [key, b] of Object.entries(previous?.scene ?? {})) if (b !== buffers[key]) b.destroy();
  return {
    scene: buffers,
    base: { roots: fixed.roots, offsets: fixed.offsets },
    roots: preparedRoots({ primary, changes }, previous),
  };
}

// Cloning a complete replay window in one postMessage or uploading it
// with one writeBuffer can stall input for multiple frames. Spread the
// copies across browser tasks. The visible buffers stay read-only.
const SLICE = 4 * MiB;
async function yieldForInput(signal) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  signal.throwIfAborted();
}

async function sendPackets(worker, data, signal) {
  const packets = [];
  const collect = (plan) =>
    plan && {
      ...plan,
      groups: plan.groups.map((g) => ({
        ...g,
        parts: g.parts.map((p) => packets.push(p) - 1),
      })),
    };
  const base = collect(data.base),
    tail = collect(data.tail);
  let pending = 0;
  for (const packet of packets) {
    worker.postMessage({ packet });
    pending += packet.vertices.byteLength + packet.indices.byteLength + (packet.life?.byteLength ?? 0);
    if (pending >= SLICE) {
      await yieldForInput(signal);
      pending = 0;
    }
  }
  worker.postMessage({ ...data, base, tail });
}

async function stageWrites(queue, writes, signal) {
  let pending = 0;
  for (const { buffer, offset, array } of writes) {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let i = 0; i < bytes.length; i += SLICE) {
      const n = Math.min(SLICE, bytes.length - i);
      queue.writeBuffer(buffer, offset + i, bytes, i, n);
      pending += n;
      if (pending >= SLICE) {
        await yieldForInput(signal);
        pending = 0;
      }
    }
  }
}

export class SceneIndex {
  constructor(device, count) {
    this.device = device;
    this.layout = layoutFor(count);
    this.world = new Float32Array(this.layout.bounds / 4);
    this.matrices = new Float32Array(count * 24);
    this.visible = new Uint8Array(count);
    this.poses = createBuffer(device, this.matrices.byteLength);
  }
  abort() {
    this.job?.abort();
    this.job = null;
    free(this.staged?.scene);
    this.staged = null;
  }

  // A cancelled prefetch never overwrites the active scene. Keep the
  // changing tail cheap. A replacement base gets its own GPU allocation.
  async prepare(base, tail, background = false) {
    this.abort();
    const layout = base ? this.layout : this.active.base.offsets;
    const limit = this.device.limits.maxStorageBufferBindingSize;
    if (!base && !tail) return { primary: null, changes: null };
    const worker = new Worker(new URL("./studio-worker.js", import.meta.url), { type: "module" });
    const task = (this.job = new AbortController());
    const { signal } = task;
    const input = { base, tail, layout, limit };
    try {
      const result = await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data.value));
        worker.onerror = (e) => reject(new Error(e.message || "Studio worker failed"));
        if (background) sendPackets(worker, input, signal).catch(reject);
        else worker.postMessage(input);
      });
      signal.throwIfAborted();
      if (!background) return result;
      const writes = [];
      if (!result.primary) {
        // A rolling edit window shares its base with the active scene.
        // Upload only the edits, leaving both the base and the visible
        // tail untouched until activation. The worker uses final offsets.
        const { roots, offsets, chunks } = result.changes;
        const changes = (this.staged = { roots, offsets, scene: {} });
        for (const key of Object.keys(sizes)) {
          const size = offsets[key] - layout[key];
          if (!size) continue;
          const buffer = (changes.scene[key] = createBuffer(this.device, size));
          for (const chunk of chunks) {
            writes.push({ buffer, offset: chunk.offsets[key] - layout[key], array: chunk.arrays[key] });
          }
        }
        await stageWrites(this.device.queue, writes, signal);
        signal.throwIfAborted();
        return { changes };
      }
      const resident = (this.staged = upload(this.device, result, null, writes));
      await stageWrites(this.device.queue, writes, signal);
      signal.throwIfAborted();
      return { resident };
    } catch (e) {
      if (this.job === task) this.abort();
      throw e;
    } finally {
      worker.terminate();
      if (this.job === task) this.job = null;
    }
  }
  activate(result) {
    const staged = result.resident || (result.changes?.scene && result.changes);
    if (staged && staged !== this.staged) throw new Error("Stale prefetched scene");
    if (result.resident) {
      free(this.scene);
      this.active = this.staged;
      this.staged = null;
    } else {
      try {
        this.active = upload(this.device, result, this.active);
      } finally {
        if (staged) this.abort();
      }
    }
    this.scene = this.active.scene;
  }
  update(poses) {
    const { visible, matrices, device, world } = this;
    if (poses.length !== visible.length) throw new Error("Studio pose count changed");
    for (let i = 0; i < poses.length; ++i) visible[i] = poses[i] && writePose(matrices, i, poses[i]) ? 1 : 0;
    this.count = instanceTree(this.active.roots, matrices, visible, world);
    if (this.count) {
      device.queue.writeBuffer(this.scene.bounds, 0, world, 0, 8 * this.count);
      device.queue.writeBuffer(this.poses, 0, matrices);
    }
    return this.count;
  }
  dispose() {
    this.abort();
    this.poses.destroy();
    free(this.scene);
    this.active = this.scene = null;
  }
}
