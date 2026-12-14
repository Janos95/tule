import { pathShaders } from "./path-wgsl.js";

// Limit submitted work so a new frame can replace a view in progress.
// Every invalidation starts again at index zero. The display filter never
// writes to the sum used by subsequent samples or a raw PNG capture.
export const STUDIO_SAMPLES = 32;
export const STUDIO_DELAY = 105;

// A complete denoising pass can cost almost as much as a short path.
// Keep the queue shallow for interaction, independently of how frequently
// we repaint. The accumulated samples are identical at every presentation.
export function showSample(end, goal, sinceDisplay) {
  return end === goal || (end >= 4 && sinceDisplay >= 90);
}

// Estimate a time budget after four and eight samples. Finish each
// quadrant of the subpixel pattern. The short probes include presentation
// and filtering, and exclude waiting for the scene and shaders.
export function autoSamples(count, elapsed, limit = STUDIO_SAMPLES) {
  const estimate = (850 * count) / Math.max(1, elapsed);
  return Math.max(count, Math.min(limit, 4 * Math.round(estimate / 4)));
}

export async function traceFrame(path, current, onProgress, target = STUDIO_SAMPLES, start = 0) {
  let goal = target || STUDIO_SAMPLES,
    i = start,
    chunk = 1,
    displayed = -Infinity,
    elapsed = 0;
  while (current() && i < goal) {
    const t = performance.now();
    const checkpoint = !target && i < 8 ? Math.min(goal, i < 4 ? 4 : 8) : goal;
    const end = Math.min(i + chunk, checkpoint);
    const show = showSample(end, checkpoint, t - displayed);
    for (let j = i; j < end; ++j) path.draw(j, show && j === end - 1);
    await path.device.queue.onSubmittedWorkDone();
    if (!current()) return;
    const done = performance.now(),
      dt = done - t;
    elapsed += dt;
    if (!target && (end === 4 || end === 8)) goal = autoSamples(end, elapsed);
    if (show) {
      displayed = done;
      onProgress(end);
    }
    chunk = end < 4 ? 1 : Math.max(1, Math.min(6, Math.round((54 * (end - i)) / Math.max(1, dt))));
    i = end;
  }
  if (current() && !start) path.motion?.estimate(path.width, path.height, i, elapsed);
}

// One frame belongs to one camera and one set of body transforms. A
// request for an export can extend a settled frame. Concurrent callers
// share the continuation, and the first camera change cancels both.
export class StudioFrame {
  constructor(path, current, progress) {
    this.path = path;
    this.current = current;
    this.progress = progress;
    this.samples = 0;
    this.settled = false;
  }

  async render(target = 0) {
    if (!this.current()) return false;
    this.settled = false;
    await traceFrame(
      this.path,
      this.current,
      (n) => {
        this.samples = n;
        this.progress(n);
      },
      target,
      this.samples,
    );
    return (this.settled = this.current());
  }

  finish() {
    if (this.final) return this.final;
    if (!this.settled || !this.current()) return Promise.resolve(false);
    return (this.final = this.render(STUDIO_SAMPLES));
  }
}

export async function studioDevice() {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter || adapter.info?.isFallbackAdapter) throw new Error("No accelerated WebGPU device");
  const size = Math.min(256 << 20, adapter.limits.maxStorageBufferBindingSize, adapter.limits.maxBufferSize);
  return adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: size } });
}

export async function createPath(device, canvas, assembly = false) {
  const ctx = canvas.getContext("webgpu");
  ctx.configure({
    device,
    format: navigator.gpu.getPreferredCanvasFormat(),
    alphaMode: "opaque",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
  });
  const path = new StudioPath(device, ctx);
  try {
    return await path.init(assembly);
  } catch (e) {
    path.dispose();
    throw e;
  }
}

export function uploadMaterials(device, values) {
  const buffer = device.createBuffer({
    size: values.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, values);
  return buffer;
}

// Adapt only the number of pixels traced during motion. Queue fences
// measure actual GPU completion, excluding missed input events and vsync.
export class MotionBudget {
  constructor() {
    this.pixels = 960 * 540;
    this.full = this.pixels;
    this.recent = [];
  }

  size(w, h, refresh = false) {
    // Reusing rays during a local edit can support a larger grid than
    // rotating the entire assembly. Size the first full trace in advance.
    if (refresh && this.pixels > 1.15 * this.full) {
      // A buffer resize can inflate the first timing. Limit its effect
      // to a single step and let subsequent completions refine the budget.
      this.pixels = Math.max(this.full, this.pixels * 0.65);
      this.recent.length = 0;
    }
    const scale = Math.min(1, Math.sqrt(this.pixels / (w * h)));
    return [Math.max(1, Math.round(scale * w)), Math.max(1, Math.round(scale * h))];
  }

  // A stationary sample already measures the cost of the scene. Avoid
  // waiting for five missed frames before scaling an expensive close-up.
  estimate(width, height, count, ms) {
    if (count < 4 || !Number.isFinite(ms) || ms <= 0) return;
    const pixels = (width * height * count) / ms;
    if (this.pixels > 18 * pixels) {
      this.pixels = Math.max(512 * 288, 11 * pixels);
      this.recent.length = 0;
    }
  }

  observe(ms, fullArea = 0) {
    if (!Number.isFinite(ms) || ms <= 0) return;
    if (fullArea && ms < 55) {
      const target = Math.max(512 * 288, Math.min(1380 * 776, (14 * fullArea) / ms));
      this.full += 0.3 * (target - this.full);
    }
    const a = this.recent;
    a.push(ms);
    if (a.length < 5) return;
    const typical = a.slice().sort((a, b) => a - b)[2];
    // Completion includes browser scheduling. On a 60 Hz display a
    // short run of 17–19 ms fences can still finish one frame per tick.
    // Leave headroom around that boundary to avoid a one-way drop in
    // resolution as the GPU changes clock rates.
    if (typical > 20 || typical < 11.5) {
      const factor = Math.max(0.5, Math.min(1.5, 14 / typical));
      this.pixels = Math.max(512 * 288, Math.min(1380 * 776, this.pixels * factor));
      a.length = 0;
    } else a.shift();
  }
}
export async function shader(device, code, label) {
  const m = device.createShaderModule({ code, label });
  const errors = (await m.getCompilationInfo()).messages.filter((q) => q.type === "error");
  if (errors.length) throw new Error(label + " " + errors.map((q) => q.lineNum + " " + q.message).join("\n"));
  return m;
}
function group(d, p, resources) {
  const entries = Object.entries(resources).map(([k, resource]) => ({ binding: +k, resource }));
  return d.createBindGroup({ layout: p.getBindGroupLayout(0), entries });
}

// The first four rays cover all four quadrants. The first eight each get
// their own row and column. Four small shifts stratify the 32-ray set.
const OFFSETS = [0.5, -0.5, -0.5, 1.5, -1.5, -1.5, 1.5, 0.5];
const SUBPIXELS = [1, -3, -5, 5, 5, 1, -3, -5, -1, 3, 7, -7, -7, -1, 3, 7];

export class StudioPath {
  constructor(device, context) {
    this.device = device;
    this.ctx = context;
    this.params = new Float32Array(68);
    this.uniform = device.createBuffer({
      size: this.params.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.denoise = true;
    this.bounces = 5;
    this.motion = new MotionBudget();
    this.inFlight = 0;
  }

  async init(assembly = false) {
    const d = this.device;
    const { trace, resolve } = pathShaders(assembly);
    const [r, f] = await Promise.all([shader(d, trace, "Studio paths"), shader(d, resolve, "Studio denoiser")]);
    const format = navigator.gpu.getPreferredCanvasFormat();
    [this.trace, this.floor, this.filter, this.spread, this.finish, this.expand, this.display, this.smooth, this.blur] =
      await Promise.all([
        d.createComputePipelineAsync({ layout: "auto", compute: { module: r, entryPoint: "integrate" } }),
        d.createComputePipelineAsync({ layout: "auto", compute: { module: r, entryPoint: "floorLight" } }),
        d.createComputePipelineAsync({ layout: "auto", compute: { module: f, entryPoint: "clean" } }),
        d.createComputePipelineAsync({ layout: "auto", compute: { module: f, entryPoint: "spread" } }),
        d.createComputePipelineAsync({ layout: "auto", compute: { module: f, entryPoint: "finish" } }),
        d.createComputePipelineAsync({ layout: "auto", compute: { module: f, entryPoint: "expand" } }),
        d.createRenderPipelineAsync({
          layout: "auto",
          vertex: { module: f, entryPoint: "triangle" },
          fragment: { module: f, entryPoint: "show", targets: [{ format }] },
        }),
        d.createRenderPipelineAsync({
          layout: "auto",
          vertex: { module: f, entryPoint: "triangle" },
          fragment: { module: f, entryPoint: "smoothEdges", targets: [{ format }] },
        }),
        d.createComputePipelineAsync({ layout: "auto", compute: { module: r, entryPoint: "blurFloor" } }),
      ]);
    this.linear = d.createSampler({ minFilter: "linear", magFilter: "linear" });
    return this;
  }

  reset() {
    this.previous = null;
    this.set =
      this.floorSet =
      this.blurSet =
      this.shared =
      this.filterSet =
      this.spreadSet =
      this.finishSet =
      this.expandSet =
      this.displaySet =
        null;
    this.radiance?.destroy();
    this.guide?.destroy();
    this.shadows?.destroy();
    this.light?.destroy();
    this.empty?.destroy();
    this.scene = null;
    this.capacity = null;
    this.width = 0;
  }

  size(width, height) {
    if (this.capacity && width <= this.capacity[0] && height <= this.capacity[1]) {
      this.width = width;
      this.height = height;
      return;
    }
    this.reset();
    this.capacity = [width, height];
    const d = this.device;
    this.width = width;
    this.height = height;
    const pixels = () => d.createBuffer({ size: width * height * 16, usage: GPUBufferUsage.STORAGE });
    this.radiance = pixels();
    this.guide = pixels();
    const texture = () =>
      d.createTexture({
        size: [width, height],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      });
    this.light = texture();
    this.empty = texture();
    this.shared = { 0: { buffer: this.uniform }, 4: { buffer: this.radiance }, 5: { buffer: this.guide } };
    this.filterSet = group(d, this.filter, { ...this.shared, 6: this.light.createView(), 7: this.empty.createView() });
    this.spreadSet = group(d, this.spread, { ...this.shared, 6: this.empty.createView(), 7: this.light.createView() });
    this.finishSet = group(d, this.finish, { ...this.shared, 6: this.light.createView(), 7: this.empty.createView() });
    this.expandSet = group(d, this.expand, { ...this.shared, 6: this.empty.createView(), 7: this.light.createView() });
    this.shadows = d.createBuffer({
      // Ground sum, horizontal blur and expiry for the four shadow rays.
      size: (2 * Math.ceil(width / 4) + width) * Math.ceil(height / 4) * 4,
      usage: GPUBufferUsage.STORAGE,
    });
    this.blurSet = group(d, this.blur, { 0: { buffer: this.uniform }, 9: { buffer: this.shadows } });
    this.displaySet = group(d, this.display, {
      ...this.shared,
      7: this.empty.createView(),
      8: { buffer: this.shadows },
    });
  }

  bind(index, materials, width, height, lights) {
    this.size(width, height);
    if (this.scene !== index.scene || this.materials !== materials) {
      this.scene = index.scene;
      this.materials = materials;
      const { points, triangles, bounds, times } = index.scene;
      const geo = {
        6: { buffer: points },
        7: { buffer: triangles },
        8: { buffer: bounds },
        11: { buffer: index.poses },
        12: { buffer: times },
      };
      this.floorSet = group(this.device, this.floor, {
        0: { buffer: this.uniform },
        ...geo,
        9: { buffer: this.shadows },
      });
      this.set = group(this.device, this.trace, { ...this.shared, ...geo, 1: { buffer: materials }, ...lights });
    }
  }

  replay(index, materials, lights, meta, view, frame, width, height) {
    this.bind(index, materials, width, height, lights);
    const p = this.params,
      b = meta.bounds;
    const s = Math.max(0.0001, b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    p.fill(0);
    for (let i = 0; i < 3; ++i) {
      p[i] = view.target[i] + 6 * s * view.eye[i];
      p[28 + i] = (b[i] + b[i + 3]) / 2;
    }
    p[3] = s / 350;
    p.set(view.right, 4);
    p.set(view.up, 8);
    p.set(view.eye, 12);
    p[15] = 12 * s;
    p[16] = width;
    p[17] = height;
    p[18] = view.width / width;
    p[22] = meta.ground ?? b[2];
    p[23] = +(meta.ground != null);
    p[27] = +(meta.lighting === "soft");
    p[31] = 1 / s;
    p[40] = frame;
    p[41] = index.count;
  }

  assembly(index, materials, matrix, frame, fov, width, height, projection) {
    this.bind(index, materials, width, height);
    const p = this.params;
    p.fill(0);
    for (let i = 0; i < 3; ++i) p[i] = (matrix[12 + i] - frame[i]) / frame[3];
    p[3] = 1 / 350;
    p.set(matrix.slice(0, 12), 4);
    p[15] = Math.max(4, Math.hypot(p[0], p[1], p[2]) + 3);
    p[16] = width;
    p[17] = height;
    p[18] = (2 * Math.tan((Math.PI * fov) / 360)) / height;
    p[19] = 1;
    if (projection) {
      p[18] = 2 / (height * projection[5]);
      p[32] = width * 0.5 * projection[8];
      p[33] = -height * 0.5 * projection[9];
    }
    p[23] = 1;
    p[31] = frame[3];
    p[41] = index.count;
  }

  replaySize(width, height, frame) {
    const prev = this.previous;
    return this.motion.size(width, height, prev?.reuse && prev.through < frame);
  }

  moving(region) {
    const t = performance.now();
    const p = this.params;
    const prev = this.previous;
    // Only a forward step on the same mesh, lens and sampling grid may
    // use a previously certified path. Poses and face times are accounted
    // for in the bounds. Perspective assemblies never use this cache.
    if (region && p[19] === 0) {
      const view = p.slice(0, 20);
      p[43] = +(
        prev?.set === this.set &&
        prev.frame < p[40] &&
        prev.through >= p[40] &&
        prev.bounces === this.bounces &&
        view.every((x, i) => x === prev.view[i])
      );
      // A hold is also common between operations and after a turntable
      // stops. The entire resolved image is valid until the first edit.
      // Feeding cheap copies to the resolution controller would predict
      // an unrealistically large pixel budget for the next moving frame.
      if (p[43] && prev.fixedUntil >= p[40] && prev.denoise === this.denoise && this.image) {
        prev.frame = p[40];
        this.present();
        return;
      }
      p.set(region.bounds, 44);
      p[36] = region.through;
      p[37] = +region.any;
      this.previous = {
        view,
        set: this.set,
        frame: p[40],
        bounces: this.bounces,
        denoise: this.denoise,
        fixedUntil: region.any ? p[40] : region.through,
        through: region.through,
        reuse: !!p[43],
      };
    } else {
      p[43] = 0;
      p[36] = 0;
      this.previous = null;
    }
    const fullArea = region && !p[43] ? p[16] * p[17] : 0;
    this.draw(0, true, true, true);
    this.inFlight++;
    this.device.queue.onSubmittedWorkDone().then(
      () => {
        this.inFlight--;
        this.motion.observe(performance.now() - t, fullArea);
      },
      () => {
        this.inFlight--;
      },
    );
  }

  // Retain the last complete presentation independently of the next sample.
  // Captures during playback see the same image as the user, including
  // between two submissions or while preparing full-size accumulation.
  destination() {
    const canvas = this.ctx.canvas,
      w = this.width,
      h = this.height;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    if (!this.image || this.image.width !== w || this.image.height !== h) {
      this.image?.destroy();
      this.screen?.destroy();
      this.screen = null;
      this.image = this.device.createTexture({
        size: [w, h],
        format: navigator.gpu.getPreferredCanvasFormat(),
        usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
      });
    }
    return this.ctx.getCurrentTexture();
  }

  present() {
    if (!this.image) return;
    const out = this.ctx.getCurrentTexture();
    const enc = this.device.createCommandEncoder();
    enc.copyTextureToTexture({ texture: this.image }, { texture: out }, [this.image.width, this.image.height]);
    this.device.queue.submit([enc.finish()]);
  }

  draw(index, show = true, trace = true, moving = false) {
    // A capture can land between submission and the progress callback.
    // Redisplay the most recent sum, including samples already in the queue.
    if (!moving) this.previous = null;
    if (trace) this.submitted = index;
    else index = this.submitted;
    const p = this.params;
    p[20] = this.bounces;
    p[21] = +this.denoise;
    p[42] = +moving;
    p[24] = index;
    const j = 2 * (index % 8),
      k = 2 * (Math.floor(index / 8) % 4),
      block = Math.floor(index / 32);
    p[25] = ((SUBPIXELS[j] / 16 + OFFSETS[k] / 32 + block * 0.754877666 + 0.5) % 1) - 0.5;
    p[26] = ((SUBPIXELS[j + 1] / 16 + OFFSETS[k + 1] / 32 + block * 0.569840296 + 0.5) % 1) - 0.5;
    if (moving) p[25] = p[26] = 0;
    const d = this.device;
    d.queue.writeBuffer(this.uniform, 0, p);
    const enc = d.createCommandEncoder();
    const dispatch = (pipeline, set, tile = 8, tileY = tile) => {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, set);
      pass.dispatchWorkgroups(Math.ceil(this.width / tile), Math.ceil(this.height / tileY));
      pass.end();
    };
    if (trace) {
      dispatch(this.trace, this.set);
      dispatch(this.floor, this.floorSet, 32);
    }
    if (show) {
      if (this.denoise) {
        dispatch(this.blur, this.blurSet, 8, 32);
        dispatch(this.filter, this.filterSet);
        dispatch(this.spread, this.spreadSet);
        dispatch(this.finish, this.finishSet);
        dispatch(this.expand, this.expandSet);
      }
      const dst = this.destination();
      const paint = (pipeline, set, view) => {
        const pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }] });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, set);
        pass.draw(3);
        pass.end();
      };
      if (moving && this.denoise) {
        if (!this.screen) {
          this.screen = d.createTexture({
            size: [this.width, this.height],
            format: navigator.gpu.getPreferredCanvasFormat(),
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
          });
          this.screenView = this.screen.createView();
          this.smoothSet = group(d, this.smooth, { 10: this.screenView, 13: this.linear });
        }
        paint(this.display, this.displaySet, this.screenView);
        paint(this.smooth, this.smoothSet, dst.createView());
      } else paint(this.display, this.displaySet, dst.createView());
      enc.copyTextureToTexture({ texture: dst }, { texture: this.image }, [this.width, this.height]);
    }
    d.queue.submit([enc.finish()]);
  }

  dispose() {
    this.reset();
    this.image?.destroy();
    this.screen?.destroy();
    this.uniform.destroy();
    this.ctx.unconfigure();
  }
}
