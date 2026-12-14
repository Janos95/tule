// Renderer contracts that do not require WebGPU or a browser.
import assert from "node:assert/strict";
import test from "node:test";
import { Matrix4, PerspectiveCamera, Vector3 } from "three";
import { writePose } from "../src/studio-index.js";
import { MotionBudget, StudioPath, StudioFrame, autoSamples, traceFrame, STUDIO_SAMPLES } from "../src/studio-path.js";

const base = [0, -1, 0, 10, 1, 0, 0, -3, 0, 0, 1, 2];
const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
test("motion adapts to sustained GPU load, ignores spikes and respects viewport limits", () => {
  const budget = new MotionBudget();
  for (const cost of [13, 14, 200, 12, 14]) budget.observe(cost);
  assert.deepEqual(budget.size(1920, 1080), [960, 540]);
  for (const cost of [16.9, 17.5, 17, 18.1, 18.7, 17.7, 13]) budget.observe(cost);
  assert.deepEqual(budget.size(1920, 1080), [960, 540]);
  for (let i = 0; i < 20; i++) budget.observe(30);
  assert.deepEqual(budget.size(1920, 1080), [512, 288]);
  assert.deepEqual(budget.size(320, 240), [320, 240]);
  for (let i = 0; i < 45; i++) budget.observe(4);
  assert.deepEqual(budget.size(2560, 1440), [1380, 776]);
  for (const cost of [NaN, -1, Infinity]) budget.observe(cost);
  assert.deepEqual(budget.size(700, 700), [700, 700]);
  budget.estimate(1920, 1080, 8, 1040);
  assert.deepEqual(budget.size(1920, 1080), [559, 314]);
  budget.estimate(1920, 1080, 8, 1800);
  assert.deepEqual(budget.size(1920, 1080), [512, 288]);
});

test("a replay anticipates a full redraw only when the last reusable frame expires", () => {
  const motion = new MotionBudget();
  const path = Object.assign(Object.create(StudioPath.prototype), { motion });
  for (let i = 0; i < 25; i++) motion.observe(7);
  const large = motion.size(1920, 1080);
  assert.deepEqual(large, [1380, 776]);
  path.previous = { through: 17, reuse: true };
  assert.deepEqual(path.replaySize(1920, 1080, 17), large);
  const [w, h] = path.replaySize(1920, 1080, 18);
  assert(w >= 1100 && w < 1200);
  assert.deepEqual(motion.size(1920, 1080), [w, h]);
  assert.equal(motion.recent.length, 0);
  for (let i = 0; i < 24; i++) motion.observe(7, 1280 * 720);
  assert.deepEqual(path.replaySize(1920, 1080, 18), large);
  for (let i = 0; i < 24; i++) motion.observe(14, 600 * 338);
  path.previous.reuse = false;
  assert.deepEqual(path.replaySize(1920, 1080, 19), large);
  path.previous.reuse = true;
  assert.deepEqual(path.replaySize(480, 270, 19), [480, 270]);
});

test("nonuniform and reflected transforms preserve ray distance and local coordinates", () => {
  const poses = new Float32Array(24);
  for (const m of [
    I,
    base,
    [2, 0, 0, 12, 0, 0.5, 0, 1, 0, 0, -1, 4],
    [0.2, 0.9, 0, -1, -0.9, 0.2, 0.5, 5, 0, 0.6, 4, -40],
  ]) {
    assert(writePose(poses, 0, m));
    const matrix = new Matrix4().set(...m, 0, 0, 0, 1);
    const p = new Vector3(3, 12, 4),
      d = new Vector3(0.4, 0.6, -2);
    const object = new Vector3();
    for (const distance of [0, 1, 49.25]) {
      const q = p.clone().addScaledVector(d, distance);
      const [x, y, z] = q
        .clone()
        .applyMatrix4(matrix)
        .toArray()
        .map((v, i) => v - m[4 * i + 3]);
      for (let j = 0; j < 3; j++) object.setComponent(j, x * poses[12 + j] + y * poses[16 + j] + z * poses[20 + j]);
      assert(object.distanceTo(q) < 1e-5);
    }
    const n = new Vector3(0.5, 0.3, 0.1);
    const out = n.clone().transformDirection(matrix.clone().invert().transpose());
    const packed = new Vector3(
      ...[12, 16, 20].map((i) => n.x * poses[i] + n.y * poses[i + 1] + n.z * poses[i + 2]),
    ).normalize();
    assert(packed.distanceTo(out) < 1e-6);
  }
  for (const m of [
    [0, ...I.slice(1)],
    [NaN, ...I.slice(1)],
    [1, 0, 0, Infinity, ...I.slice(4)],
  ]) {
    assert(!writePose(poses, 0, m));
  }
});

test("CAD rays agree with Three.js for asymmetric viewports and scaled drawing buffers", () => {
  // Supply an existing scene to isolate camera packing from GPU allocations.
  const scene = {};
  const path = { bind() {}, scene, params: new Float32Array(68) };
  const cam = new PerspectiveCamera(32, 16 / 9, 0.1, 10000);
  cam.position.set(-100, -114, 50);
  cam.up.set(0, 0, 1);
  cam.lookAt(10, 12, 3);
  cam.updateMatrixWorld();
  const w = 1280,
    h = 720;
  for (const [x, y] of [
    [-131, 50],
    [0, 0],
    [130, -12],
  ]) {
    cam.setViewOffset(1920, 1080, x, y, 1920, 1080);
    StudioPath.prototype.assembly.call(
      path,
      scene,
      null,
      cam.matrixWorld.elements,
      [10, 12, 0, 100],
      cam.fov,
      w,
      h,
      cam.projectionMatrix.elements,
    );
    const p = path.params;
    assert.deepEqual([...p.slice(36, 39)], [0, 0, 0]);
    for (const [u, v] of [
      [0.5, 0.5],
      [w - 1, h - 1],
      [w / 2, h / 2],
    ]) {
      const dir = new Vector3((u - w / 2 + p[32]) * p[18], -(v - h / 2 + p[33]) * p[18], -1).transformDirection(
        new Matrix4().fromArray(cam.matrixWorld.elements),
      );
      const ref = new Vector3((2 * u) / w - 1, 1 - (2 * v) / h, 0.5).unproject(cam).sub(cam.position).normalize();
      assert(dir.distanceTo(ref) < 1e-6);
    }
  }
});

test("progress only counts completed GPU work and a cancelled frame cannot report another sample", async () => {
  const submitted = [],
    progress = [];
  let valid = true,
    finished = 0;
  const path = {
    draw(i, show) {
      submitted.push([i, show]);
    },
    device: {
      queue: {
        async onSubmittedWorkDone() {
          if (++finished === 2) valid = false;
        },
      },
    },
  };
  await traceFrame(
    path,
    () => valid,
    (n) => progress.push(n),
  );
  assert.deepEqual(submitted, [
    [0, false],
    [1, false],
  ]);
  assert.deepEqual(progress, []);
  submitted.length = progress.length = 0;
  await traceFrame(
    path,
    () => true,
    (n) => progress.push(n),
  );
  assert.deepEqual(
    submitted.map(([i]) => i),
    Array.from({ length: STUDIO_SAMPLES }, (_, i) => i),
  );
  assert.deepEqual(
    progress,
    submitted.filter(([, show]) => show).map(([i]) => i + 1),
  );
  assert.equal(progress.at(-1), STUDIO_SAMPLES);
});

test("the automatic sample budget stays stratified and includes work already finished", () => {
  assert.equal(autoSamples(4, 1), 32);
  assert.equal(autoSamples(4, 165), 20);
  assert.equal(autoSamples(4, 775), 4);
  assert.equal(autoSamples(8, 1180), 8);
  assert.equal(autoSamples(8, 421), 16);
  for (let t = 0; t <= 1750; ++t) {
    for (const n of [4, 8]) {
      const goal = autoSamples(n, t);
      assert(goal >= n && goal <= STUDIO_SAMPLES && goal % 4 === 0);
    }
  }
});

test("an export continues exactly once from the last settled ray and cancels on a new camera", async () => {
  const submitted = [],
    progress = [];
  let valid = true;
  const path = {
    draw(index) {
      submitted.push(index);
    },
    device: { queue: { async onSubmittedWorkDone() {} } },
  };
  const make = () =>
    new StudioFrame(
      path,
      () => valid,
      (n) => progress.push(n),
    );
  const first = make();
  await first.render(8);
  assert(first.settled);
  assert.deepEqual(await Promise.all([first.finish(), first.finish()]), [true, true]);
  assert(first.settled);
  assert.equal(progress.at(-1), 32);
  assert.deepEqual(
    submitted,
    Array.from({ length: 32 }, (_, i) => i),
  );
  const next = make();
  await next.render(4);
  const stop = next.finish();
  valid = false;
  assert(!(await stop));
  assert.equal(progress.at(-1), 4);
  assert(!next.settled);
});

test("a motion sample is reusable only across forward frames in the same camera, scene and grid", () => {
  const events = [];
  const stub = {
    params: new Float32Array(68),
    set: {},
    bounces: 5,
    inFlight: 0,
    device: { queue: { onSubmittedWorkDone: () => Promise.resolve() } },
    motion: { observe() {} },
    draw() {
      events.push(this.params[43]);
    },
  };
  const advance = (frame, width = 480, cache = true) => {
    stub.params[16] = width;
    stub.params[40] = frame;
    StudioPath.prototype.moving.call(
      stub,
      cache ? { bounds: new Float32Array(24), through: frame + 5, any: false } : null,
    );
  };
  advance(1);
  advance(2);
  advance(3, 640);
  advance(4, 640);
  advance(2, 640);
  advance(3, 640);
  stub.params[12] = 0.001;
  advance(4, 640);
  advance(4, 640);
  stub.set = {};
  advance(5, 640);
  advance(6, 640, false);
  advance(7, 640);
  advance(8, 640);
  stub.params[19] = 1;
  advance(9, 640);
  assert.deepEqual(events, [0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0]);
});

test("an unchanged hold preserves the presentation without charging copies to the GPU budget", async () => {
  let draws = 0,
    copies = 0,
    times = 0;
  const stub = {
    params: new Float32Array(68),
    set: {},
    image: {},
    bounces: 5,
    denoise: true,
    inFlight: 0,
    device: { queue: { onSubmittedWorkDone: () => Promise.resolve() } },
    motion: {
      observe() {
        times++;
      },
    },
    draw() {
      draws++;
    },
    present() {
      copies++;
    },
  };
  const region = { bounds: new Float32Array(24), through: 46, any: false };
  const visit = (frame, plan = region) => {
    stub.params[40] = frame;
    StudioPath.prototype.moving.call(stub, plan);
  };
  visit(1);
  visit(12);
  visit(45);
  visit(46);
  assert.equal(draws, 1);
  assert.equal(copies, 3);
  visit(47, { ...region, any: true, through: 49 });
  visit(48);
  visit(20);
  stub.denoise = false;
  visit(21);
  stub.params[0]++;
  visit(22);
  assert.equal(draws, 6);
  await Promise.resolve();
  assert.equal(times, draws);
  assert.equal(stub.inFlight, 0);
});
