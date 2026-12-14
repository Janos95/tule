import { SceneIndex, preparedRoots } from "./studio-index.js";
import { replayPlan, changePlan } from "./replay-index.js";
import { createPath, StudioFrame, uploadMaterials, studioDevice, STUDIO_DELAY } from "./studio-path.js";

// A measured response for each finish. Other projects can tint the metal or
// use ordinary painted surfaces with the same lighting and shadow passes.
export function finishTable(meta) {
  const t = new Float32Array(meta.materials.length * 8);
  const samples = ["Aluminium", "Fixture", "Ground steel", "Titanium nitride", "Black oxide", "Hardened steel"];
  meta.materials.forEach((m, i) => {
    const which = samples.indexOf(m.finish === undefined ? m.name : m.finish);
    const color = /^#[a-f0-9]{6}$/i.test(m.color) ? m.color : "#acb5be";
    const rgb = [1, 3, 5].map((j) => parseInt(color.slice(j, j + 2), 16) / 255);
    const ref = which >= 0 ? which : m.roughness < 0.25 ? 2 : 0;
    const shade = which >= 0 ? [1, 1, 1] : rgb.map((c) => c * (1 + m.metal * 0.245));
    t.set([...shade, 1, ref, which >= 0 ? 1 : m.metal, m.roughness, +(which === 0)], i * 8);
  });
  return t;
}

export async function studioAtlas(meta) {
  const url = new URL(meta.lighting === "soft" ? "./studio-soft.png" : "./studio-metals.png", import.meta.url);
  const r = await fetch(url);
  if (!r.ok) throw new Error("Studio lighting could not be loaded");
  return createImageBitmap(await r.blob(), { colorSpaceConversion: "none" });
}

// Playback, scrubbing and orbiting trace paths through the same
// triangles as the still. There is no second lighting or geometry pass.
export class StudioGPU {
  static async create(canvas, meta, lost) {
    const device = await studioDevice();
    const result = new StudioGPU(device, canvas, meta, lost);
    try {
      await result.init();
      return result;
    } catch (e) {
      result.dispose();
      throw e;
    }
  }

  constructor(device, canvas, meta, lost) {
    this.device = device;
    this.canvas = canvas;
    this.meta = meta;
    this.kind = "WebGPU";
    this.fail = (e) => {
      if (!this.closed) lost(e);
    };
    this.frame = -1;
    this.samples = 0;
  }

  async init() {
    const d = this.device;
    d.lost.then(this.fail);
    d.addEventListener("uncapturederror", (e) => this.fail(e.error));
    this.index = new SceneIndex(d, this.meta.bodies.length);
    const [path, image] = await Promise.all([createPath(d, this.canvas), studioAtlas(this.meta)]);
    this.path = path;
    this.materials = uploadMaterials(d, finishTable(this.meta));
    this.atlas = d.createTexture({
      size: [image.width, image.height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    d.queue.copyExternalImageToTexture({ source: image }, { texture: this.atlas }, [image.width, image.height]);
    image.close();
    this.lights = { 2: this.atlas.createView(), 3: d.createSampler({ magFilter: "linear", minFilter: "linear" }) };
  }

  async prepare(block, background = false) {
    const plan = replayPlan(this.meta, block.pages, block.w, this.key);
    const result = await this.index.prepare(plan.base, plan.tail, background);
    // Build the visibility schedule during prefetch, not on the first
    // display tick of the new geometry window.
    const roots = preparedRoots(result, this.index.active);
    const edits = changePlan(this.meta, block.motion, block.w, roots);
    return { result, key: plan.key, edits };
  }

  activate({ result, key, edits }) {
    if (!result.primary && !result.resident && key !== this.key) throw new Error("Stale Studio index");
    this.index.activate(result);
    this.key = key;
    this.plan = edits;
    this.frame = -1;
  }

  resize(w, h) {
    this.fullWidth = w;
    this.fullHeight = h;
  }
  get width() {
    return this.canvas.width;
  }
  get height() {
    return this.canvas.height;
  }
  get inFlight() {
    return this.path.inFlight;
  }

  camera(view, w, h) {
    this.path.replay(this.index, this.materials, this.lights, this.meta, view, this.frame, w, h);
  }

  render(view, pages, poses, frame) {
    if (frame !== this.frame) {
      this.index.update(poses);
      this.frame = frame;
      this.triangles = pages.reduce((n, p) => n + (this.index.visible[p.body] ? p.countAt(frame) : 0), 0);
    }
    this.camera(view, ...this.path.replaySize(this.fullWidth, this.fullHeight, frame));
    this.path.moving(this.plan?.future[frame - this.plan.first]);
    this.traced = true;
    this.samples = 1;
  }

  cancelRefinement() {
    clearTimeout(this.timer);
    this.pass = null;
  }

  settled() {
    return !!this.pass?.settled;
  }

  async finish() {
    const pass = this.pass;
    if (!pass) return false;
    try {
      return (await pass.finish()) && pass.current();
    } catch (e) {
      if (pass.current()) this.fail(e);
      return false;
    }
  }

  refine(view) {
    this.cancelRefinement();
    this.timer = setTimeout(async () => {
      if (this.closed) return;
      const pass = (this.pass = new StudioFrame(
        this.path,
        () => this.pass === pass && !this.closed,
        (n) => {
          this.samples = n;
        },
      ));
      try {
        this.camera(view, this.fullWidth, this.fullHeight);
        await pass.render();
      } catch (e) {
        if (pass.current()) this.fail(e);
      }
    }, STUDIO_DELAY);
  }

  presentAgain() {
    this.path.present();
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.cancelRefinement();
    this.index?.dispose();
    this.path?.dispose();
    this.device.destroy();
  }
}
