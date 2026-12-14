import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "./trace-layout.js";
import { replayPlan, changePlan } from "../src/replay-index.js";
import { SceneIndex, layoutFor } from "../src/studio-index.js";
import { buildIndex } from "../src/studio-worker.js";
import { radixOrder, spatialOrder } from "../src/radix-order.js";

test("radix sorting is stable across full unsigned values", () => {
  const keys = Uint32Array.of(0xffffffff, 80, 0, 103, 0xffffffff, 0x80000000, 80, 0);
  const ids = Uint32Array.of(7, 5, 6, 3, 4, 2, 1, 0);
  const expected = ids.slice().sort((a, b) => keys[a] - keys[b]);
  for (const bits of [10, 12]) {
    const out = radixOrder(keys, ids.slice(), 0xffffffff, bits);
    assert.deepEqual(out, expected);
  }
});

test("Morton codes retain coincident points and handle zero extent", () => {
  const rows = [
    [17, 49, 66],
    [17, 19, -5],
    [-2, 49, -5],
    [-2, 19, -5],
    [-2, 19, 66],
    [17, 49, 66],
  ];
  const original = Float32Array.from(rows.flat());
  const ids = Uint32Array.of(0, 1, 2, 3, 4, 5);
  const keys = spatialOrder(original, ids);
  assert.deepEqual([...ids], [3, 1, 2, 4, 0, 5]);
  assert.deepEqual([...keys], [0, 0x09249249, 0x12492492, 0x24924924, 0x3fffffff, 0x3fffffff]);
  const flat = spatialOrder(original.fill(1), ids);
  assert.deepEqual([...flat], [0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...ids], [3, 1, 2, 4, 0, 5]);
});

const meta = { fps: 60, window: 10, frames: 450 };
const limit = 4 << 20;
function mesh(body, count, first = 0, stop = meta.frames) {
  const vertices = new Uint8Array(count * 3 * 20);
  const points = new Float32Array(vertices.buffer),
    packed = new Int16Array(vertices.buffer);
  const indices = Uint32Array.from({ length: count * 3 }, (_, i) => i);
  for (let i = 0; i < indices.length; i++) {
    points.set([((i / 3) | 0) * 2 + (i % 3 === 1 ? 1 : 0), i % 3 === 2 ? 1 : 0, body], 5 * i);
    packed[10 * i + 8] = 32767;
    packed[10 * i + 9] = body % 3;
  }
  return { vertices, indices, body, first, stop };
}

test("replay reuse requires identical packet objects and a valid time interval", () => {
  const fixed = mesh(0, 10),
    plate = mesh(1, 6, 0, 400),
    cut = mesh(1, 3, 10, 14);
  const first = replayPlan(meta, [fixed, plate, cut], 1);
  assert.equal(first.key.pages.size, 2);
  assert.equal(first.base.groups.length, 2);
  assert.deepEqual(first.base.range, [0, 160]);
  assert.deepEqual(first.tail.range, [10, 20]);
  const next = replayPlan(meta, [plate, fixed], 2, first.key);
  assert.equal(first.key, next.key);
  assert.equal(next.base, null);
  assert.equal(next.tail, null);
  assert(replayPlan(meta, [{ ...fixed }, plate], 2, first.key).base);
  assert(replayPlan(meta, [fixed], 2, first.key).base);
  const future = replayPlan(meta, [fixed, plate], 16, next.key);
  assert(future.base);
  assert(replayPlan(meta, [fixed, plate], 15, future.key).base);
  const last = replayPlan(meta, [fixed], 44);
  assert.deepEqual(last.base.range, [320, 450]);
  assert.equal(replayPlan(meta, [fixed], 0, last.key).base, null);
});

function mockDevice(t) {
  const usage = globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4 };
  t.after(() => {
    if (usage) globalThis.GPUBufferUsage = usage;
    else delete globalThis.GPUBufferUsage;
  });
  const writes = [],
    copies = [];
  return {
    limits: { maxStorageBufferBindingSize: limit },
    writes,
    copies,
    createBuffer: ({ size }) => ({
      size,
      data: new Uint8Array(size),
      destroy() {
        this.destroyed = true;
      },
    }),
    createCommandEncoder: () => ({
      copyBufferToBuffer(src, i, dst, j, n) {
        copies.push([src, dst, n]);
        assert(!src.destroyed && !dst.destroyed);
        dst.data.set(src.data.subarray(i, i + n), j);
      },
      finish() {},
    }),
    queue: {
      submit() {},
      writeBuffer: (buffer, start, a, begin = 0, len = a.length) => {
        writes.push([buffer, start, len * a.BYTES_PER_ELEMENT]);
        const chunk = a.subarray(begin, begin + len);
        buffer.data.set(new Uint8Array(a.buffer, chunk.byteOffset, chunk.byteLength), start);
      },
    },
  };
}
function contents(index) {
  const out = index.scene;
  const uploaded = {
    points: new Float32Array(out.points.data.buffer),
    triangles: new Uint32Array(out.triangles.data.buffer),
    bounds: new Float32Array(out.bounds.data.buffer),
  };
  return inspect(uploaded, index.active.roots);
}

test("partial uploads agree with fresh builds through forward, empty, reversed and growing windows", (t) => {
  const device = mockDevice(t);
  const index = new SceneIndex(device, 5);
  const stock = [mesh(4, 76), mesh(4, 32)],
    tool = mesh(3, 12, 10, 20);
  let key;
  for (const edit of [
    [tool],
    [mesh(1, 29, 10, 20), mesh(4, 13, 10, 20)],
    [],
    [mesh(4, 1, 10, 20)],
    [mesh(3, 23500, 10, 20)],
    [tool],
  ]) {
    const pages = [...stock, ...edit];
    const plan = replayPlan(meta, pages, 1, key);
    const layout = key ? index.active.base.offsets : index.layout;
    const result = buildIndex({ ...plan, layout, limit });
    device.writes.length = 0;
    index.activate(result);
    if (key) {
      for (const [buffer, start] of device.writes) {
        const name = Object.keys(index.scene).find((k) => index.scene[k] === buffer);
        assert(start >= layout[name]);
      }
    }
    key = plan.key;
    const fresh = new SceneIndex(device, 5);
    fresh.activate(buildIndex({ ...replayPlan(meta, pages, 1), layout: layoutFor(5), limit }));
    assert.deepEqual(contents(index), contents(fresh));
    fresh.dispose();
  }
  assert(device.copies.length >= 1);
  for (const [src, dst] of device.copies) {
    assert(src.destroyed);
    assert(!dst.destroyed);
  }
  const before = contents(index);
  const offsets = { ...index.active.base.offsets, points: limit + 16 };
  assert.throws(() => index.activate({ changes: { offsets } }), /storage limit/);
  assert.deepEqual(contents(index), before);
  index.dispose();
  assert(index.poses.destroyed);
});

test("invisible instances and an empty window produce no stale instance hits", (t) => {
  const device = mockDevice(t);
  const index = new SceneIndex(device, 2);
  const plans = replayPlan(meta, [mesh(0, 7), mesh(1, 2, 0, 10)], 0);
  index.activate(buildIndex({ ...plans, layout: index.layout, limit }));
  const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  assert.equal(index.update([m, m]), 2);
  assert.equal(index.update([null, m]), 1);
  assert.equal(new Uint32Array(index.world.buffer)[3], 0x80000001);
  assert.equal(index.update([null, null]), 0);
  assert.throws(() => index.update([m]), /count/);
  index.activate(buildIndex({ ...replayPlan(meta, [], 1), layout: index.layout, limit }));
  assert.equal(index.update([m, m]), 0);
  index.dispose();
});

test("reuse bounds include disappearing faces, replacements and the exact last frame", () => {
  const page = mesh(0, 3);
  page.life = Uint32Array.of(0, 12, 12, 15, 15, 450);
  const m = { ...meta, bodies: [{}] };
  const plan = replayPlan(m, [page], 1);
  const { primary } = buildIndex({ ...plan, layout: layoutFor(1), limit });
  const { roots } = primary;
  assert.deepEqual([...roots[0].events.get(12)], [0, 0, 0, 0, 3, 1, 0, 0]);
  const { first, future } = changePlan(m, null, 1, roots);
  assert.equal(first, 10);
  assert.equal(future[0].through, 19);
  assert(future[0].bounds[0] <= 0 && future[0].bounds[12] >= 5);
  assert(future[2].bounds[0] > 1.99 && future[2].bounds[0] <= 2);
  assert(future[2].bounds[12] >= 5);
  assert.equal(future[5].any, false);
  assert.equal(future[8].through, 19);
  assert.equal(future[9].through, 19);
  assert.equal(future[9].any, false);
  assert.equal(future[10], undefined);
  assert.equal(changePlan(m, null, 1, [{ ...roots[0], events: false }]), null);
});

test("a static interval reuses samples exactly until the next change or window boundary", () => {
  const m = { ...meta, window: 100, bodies: [{}] };
  const frameBounds = Float32Array.of(-1, -1, -1, 0, 1, 1, 1, 0);
  const roots = [{ body: 0, box: frameBounds, events: new Map([[150, frameBounds]]) }];
  const { first, future } = changePlan(m, null, 1, roots);
  assert.equal(first, 100);
  assert.equal(future[0].through, 149);
  assert.equal(future[33].any, false);
  assert.equal(future[33].through, 149);
  assert.equal(future[34].any, true);
  assert.equal(future[34].through, 150);
  assert.equal(future[49].any, true);
  assert.equal(future[50].any, false);
  assert.equal(future[50].through, 199);
  assert.equal(future[99].through, 199);
  assert.equal(future.length, 100);
});

test("a table rotation expires earlier paths at the rotation, without losing the preceding cuts", () => {
  const m = { ...meta, window: 32, bodies: Array.from({ length: 6 }, () => ({})) };
  const face = Float32Array.of(-1, -1, -1, 0, 1, 1, 1, 0);
  const table = Float32Array.of(-100, -100, -100, 0, 100, 100, 100, 0);
  const roots = m.bodies.map((_, body) => ({
    body,
    box: table,
    events: new Map([
      [19, table],
      [20, table],
    ]),
  }));
  roots[0].events.set(8, face);
  roots[0].events.set(17, face);
  roots[1].events.set(16, face);
  const { future } = changePlan(m, null, 0, roots);
  assert.equal(future[0].through, 16);
  assert.equal(future[3].through, 18);
  assert.equal(future[3].any, true);
  assert(future[3].bounds[12] < 2);
  assert.equal(future[17].through, 18);
  assert.equal(future[17].any, false);
  assert.equal(future[18].through, 18);
  assert.equal(future[19].through, 19);
  assert.equal(future[20].through, 31);
});

test("the fifth distinct body limits lookahead even with one edit per frame", () => {
  const m = { ...meta, window: 32, bodies: Array.from({ length: 6 }, () => ({})) };
  const roots = m.bodies.map((_, body) => {
    const x = body * 10;
    const box = Float32Array.of(x, 0, 0, 0, x + 1, 1, 1, 0);
    return { body, box, events: new Map([[6 - body, box]]) };
  });
  const { future } = changePlan(m, null, 0, roots);
  assert.equal(future[0].through, 4);
  assert.deepEqual(
    Array.from(future[0].bounds.slice(0, 4), Math.round).sort((a, b) => a - b),
    [20, 30, 40, 50],
  );
  assert.equal(future[1].through, 5);
  assert.equal(future[2].through, 18);
  assert.equal(future[6].any, false);
});

test("a moving or hidden body's old and new world extents are both invalidated", () => {
  const poses = new Float32Array(121);
  const clip = { kind: "motion", first: 10, frames: 10, poses };
  const m = { ...meta, bodies: [{ animated: true }] };
  const root = { body: 0, box: Float32Array.of(0, 0, 0, 0, 2, 4, 6, 0) };
  poses.set([1, 0, 0, 20, 0, 1, 0, 0, 0, 0, 1, 0], 1);
  for (let j = 2; j < 10; j++) poses.set([0, -1, 0, -3, 2, 0, 0, 0, 0, 0, 1, 0], 1 + j * 12);
  const { future } = changePlan(m, clip, 1, [root]);
  assert(future[0].bounds[0] <= -7 && future[0].bounds[12] >= 22);
  assert(future[1].bounds[0] <= -7 && future[1].bounds[12] < -2.99);
  assert(future[1].bounds[16] >= 4 && future[1].bounds[20] >= 6);
  assert.equal(future[2].any, false);
});

function mockWorker(t) {
  const saved = globalThis.Worker;
  let open = 0;
  globalThis.Worker = class {
    constructor() {
      open++;
      this.packets = [];
    }
    postMessage(data) {
      if (data.packet) {
        this.packets.push(data.packet);
        return;
      }
      for (const plan of [data.base, data.tail]) {
        for (const group of plan?.groups ?? []) group.parts = group.parts.map((i) => this.packets[i]);
      }
      const value = buildIndex(data);
      queueMicrotask(() => this.onmessage({ data: { value } }));
    }
    terminate() {
      open--;
    }
  };
  t.after(() => {
    if (saved) globalThis.Worker = saved;
    else delete globalThis.Worker;
  });
  return () => open;
}

test("staged edits preserve the live tail until activation, including growth and cancellation", async (t) => {
  const open = mockWorker(t);
  const d = mockDevice(t);
  const index = new SceneIndex(d, 2);
  const stock = mesh(0, 9);
  const first = replayPlan(meta, [stock, mesh(1, 7, 0, 10)], 0);
  index.activate(buildIndex({ ...first, layout: index.layout, limit }));
  const before = contents(index);
  const plan = () => replayPlan(meta, [stock, mesh(0, 10, 10, 19), mesh(1, 22600, 12, 20)], 1, first.key);
  const load = () => index.prepare(null, plan().tail, true);
  const a = await load();
  assert.equal(open(), 0);
  assert.deepEqual(contents(index), before);
  const transfer = Object.values(a.changes.scene);
  assert.equal(transfer.length, 4);
  const b = await load();
  assert(transfer.every((x) => x.destroyed));
  assert.throws(() => index.activate(a), /Stale/);
  assert.deepEqual(contents(index), before);
  const calls = d.writes.length;
  index.activate(b);
  assert.equal(d.writes.length, calls);
  assert(Object.values(b.changes.scene).every((x) => x.destroyed));
  const fresh = new SceneIndex(d, 2);
  fresh.activate(buildIndex({ base: first.base, tail: plan().tail, layout: index.layout, limit }));
  assert.deepEqual(contents(index), contents(fresh));
  for (const [k,buffer] of Object.entries(index.scene)) {
    const n = fresh.scene[k].size;
    assert.deepEqual(buffer.data.slice(0, n), fresh.scene[k].data.slice(0, buffer.size));
  }
  assert.throws(() => index.activate(b), /Stale/);
  index.dispose();
  fresh.dispose();
});

test("prefetch, cancellation during upload and stale swap keep the live scene intact", async (t) => {
  const open = mockWorker(t);
  const d = mockDevice(t);
  d.limits.maxStorageBufferBindingSize = 16 << 20;
  const index = new SceneIndex(d, 2);
  const first = replayPlan(meta, [mesh(0, 4)], 0);
  index.activate(buildIndex({ ...first, layout: index.layout, limit }));
  const before = index.scene;
  const requested = mesh(1, 13);
  const next = replayPlan(meta, [requested], 1);
  const prefetched = await index.prepare(next.base, null, true);
  assert.equal(index.scene, before);
  assert(!before.points.destroyed);
  const staged = prefetched.resident.scene;
  const queued = replayPlan(meta, [mesh(1, 92000)], 2);
  const write = d.queue.writeBuffer;
  let target;
  d.queue.writeBuffer = (buffer, ...args) => {
    write(buffer, ...args);
    if (!target) {
      target = buffer;
      index.abort();
    }
  };
  await assert.rejects(index.prepare(queued.base, null, true), { name: "AbortError" });
  d.queue.writeBuffer = write;
  assert(target.destroyed && staged.points.destroyed);
  assert.throws(() => index.activate(prefetched), /Stale/);
  assert.equal(index.scene, before);
  assert(!before.points.destroyed);
  assert.equal(contents(index).length, 4);
  index.activate(await index.prepare(next.base, null, true));
  assert(before.points.destroyed);
  assert.equal(contents(index).length, 13);
  assert.equal(open(), 0);
  index.dispose();
});
