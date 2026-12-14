import * as THREE from "three";
import { sceneBuffers, studioDevice, StudioPath, StudioFrame } from "./studio-path.js";

function buildInput(studio) {
  const matrix = new THREE.Matrix4();
  const normal = new THREE.Matrix3();
  const parts = [];
  let nv = 0,
    nf = 0;
  for (const mesh of studio.parts.values()) {
    const geo = mesh.geometry;
    const count = mesh.isInstancedMesh ? mesh.count : 1;
    if (!geo.index || !geo.attributes.normal) return null;
    nv += geo.attributes.position.count * count;
    nf += (geo.index.count * count) / 3;
    if (nv > 3000000 || nf > 1600000 || parts.length + count > 8000) return null;
    const uniforms = mesh.material.uniforms;
    for (let i = 0; i < count; i++) {
      if (mesh.isInstancedMesh) {
        mesh.getMatrixAt(i, matrix);
        matrix.premultiply(mesh.matrixWorld);
      } else matrix.copy(mesh.matrixWorld);
      normal.getNormalMatrix(matrix);
      parts.push({
        positions: geo.attributes.position.array,
        normals: geo.attributes.normal.array,
        indices: geo.index.array,
        transform: matrix.toArray(),
        rotation: normal.toArray(),
        albedo: uniforms.albedo.value.toArray(),
        finish: uniforms.finish.value.toArray(),
        grain: uniforms.grain.value.toArray(),
        local: matrix.clone().invert().toArray(),
      });
    }
  }
  return nf ? parts : null;
}

// Keep using the viewer's WebGL canvas for interaction, face picking and
// overlays. The second canvas presents the same WebGPU integrator as replay
// only once there is a sample for this exact pose and camera.
export class Reflections {
  constructor(studio) {
    this.studio = studio;
    this.viewer = studio.viewer;
    const gl = this.viewer.renderer.getContext();
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    this.software = /swiftshader|llvmpipe|software|softpipe/i.test(renderer);
    const compact = matchMedia("(pointer:coarse)").matches || navigator.deviceMemory <= 4;
    this.pixelBudget = compact ? 1_150_000 : 3_200_000;
    this.disabled = this.software || !navigator.gpu || typeof Worker === "undefined";
    this.version = -1;
    this.generation = 0;
    this.disposed = false;
  }

  // Camera changes preserve the hierarchy. Revision changes release it, even
  // if its worker or a submitted batch has not yet finished.
  cancel() {
    ++this.generation;
    this.pass = null;
    this.studio.samples = 0;
    if (this.canvas) this.canvas.style.display = "none";
  }

  release() {
    this.cancel();
    this.version = -1;
    this.worker?.terminate();
    this.worker = null;
    this.data = null;
    this.skipped = false;
    for (const b of Object.values(this.scene ?? {})) b.destroy();
    this.scene = null;
    this.path?.reset();
  }

  closeDevice() {
    this.path?.dispose();
    this.path = null;
    this.context?.unconfigure();
    this.context = null;
    this.canvas?.remove();
    this.canvas = null;
    this.device?.destroy();
    this.device = null;
  }

  dispose() {
    this.disposed = true;
    this.release();
    this.closeDevice();
  }

  fail(err) {
    if (this.disposed || this.disabled) return;
    this.disabled = true;
    this.release();
    this.closeDevice();
    this.viewer.dirty = true;
    console.warn("Studio preview retained", err);
  }

  async open() {
    const device = await studioDevice();
    if (this.disposed || this.disabled) return device.destroy();
    this.device = device;
    device.lost.then((e) => { if (device === this.device) this.fail(e.message); });
    device.addEventListener("uncapturederror", (e) => { if (device === this.device) this.fail(e.error); });
    const canvas = this.canvas = document.createElement("canvas");
    Object.assign(canvas.style, {
      position: "absolute", inset: "0", width: "100%", height: "100%", display: "none", pointerEvents: "none",
    });
    canvas.setAttribute("aria-hidden", "true");
    this.viewer.renderer.domElement.after(canvas);
    this.context = canvas.getContext("webgpu");
    this.context.configure({
      device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const path = new StudioPath(device, this.context);
    try {
      await path.init(true);
      if (device === this.device) this.path = path;
    } finally {
      if (path !== this.path) path.dispose();
    }
  }

  build() {
    const parts = buildInput(this.studio);
    this.version = this.studio.version;
    if (!parts) {
      this.skipped = true;
      return;
    }
    if (!this.opening) this.opening = this.open().catch((e) => this.fail(e));
    const worker = this.worker = new Worker(new URL("./studio-worker.js", import.meta.url), { type: "module" });
    worker.onmessage = ({data}) => {
      if (this.worker !== worker) return;
      worker.terminate();
      this.worker = null;
      this.data = data;
      this.skipped = !data;
    };
    worker.onerror = (e) => {
      if (this.worker === worker) this.fail(e.message);
    };
    // The original arrays belong to CAD picking and later animation frames.
    worker.postMessage({parts, frame:this.studio.frame.toArray()});
  }

  step() {
    if (this.disabled || this.disposed || this.pass || this.skipped) return;
    const {studio, viewer} = this;
    if (this.version !== studio.version) this.build();
    if (!this.path || this.worker || this.skipped) return;
    if (!this.scene) {
      this.scene = sceneBuffers(this.device, this.data);
      this.data = null;
    }
    const {camera} = viewer;
    const {x,y} = studio.resolution;
    const scale = Math.min(1, Math.sqrt(this.pixelBudget / (x*y)), this.device.limits.maxTextureDimension2D / Math.max(x,y));
    const w = Math.max(1,Math.round(x*scale)), h = Math.max(1,Math.round(y*scale));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.path.assembly(this.scene, camera.matrixWorld.elements, studio.frame.toArray(),
      camera.fov, w, h, camera.projectionMatrix.elements);
    const generation = ++this.generation;
    const current = () => this.generation === generation && this.version === viewer.revision &&
      !viewer.dirty && !viewer.playing && !viewer.loading && viewer.drawingStudio && !document.hidden;
    const pass=this.pass=new StudioFrame(this.path,current,n=>{
      studio.samples=n;
      this.canvas.style.display="block";
    });
    this.run(pass,false);
  }

  // A view that becomes hidden mid-pass can resume on the next visible tick.
  async run(pass,full) {
    try {
      const valid=await (full?pass.finish():pass.render());
      if (pass===this.pass && valid && pass.current()) return true;
      if (pass===this.pass) this.cancel();
    } catch(e) {
      if (pass===this.pass) this.fail(e);
    }
    return false;
  }

  finish() {
    return this.pass ? this.run(this.pass,true) : false;
  }

  present() {
    if (this.studio.samples) this.path.draw(this.studio.samples - 1, true, false);
  }
}
