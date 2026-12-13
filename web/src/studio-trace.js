import * as THREE from "three";
import { quad, sampleFragment, displayFragment } from "./studio-integrator.js";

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

const texture = (array) => {
  const ints = array instanceof Uint32Array;
  const tex = new THREE.DataTexture(
    array,
    2048,
    array.length / 8192,
    ints ? THREE.RGBAIntegerFormat : THREE.RGBAFormat,
    ints ? THREE.UnsignedIntType : THREE.FloatType
  );
  tex.needsUpdate = true;
  return tex;
};

function screenPass(fragmentShader, values) {
  const material = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value }])),
    vertexShader: "precision highp float;\n" + quad,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
  });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  screen.frustumCulled = false;
  return screen;
}

// No GPU scene copy or worker is created while a study plays or an output
// is arriving. A changed pose invalidates the old tree. A camera move only
// restarts accumulation and keeps the static scene.
export class Reflections {
  constructor(studio) {
    this.studio = studio;
    this.viewer = studio.viewer;
    this.renderer = this.viewer.renderer;
    this.version = -1;
    const gl = this.renderer.getContext();
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    this.software = /swiftshader|llvmpipe|software|softpipe/i.test(renderer);
    const compact = matchMedia("(pointer:coarse)").matches || navigator.deviceMemory <= 4;
    this.pixelBudget = compact ? 1_150_000 : 3_200_000;
    this.limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.disabled =
      this.software || this.limit < 2048 || typeof Worker === "undefined" || !this.renderer.extensions.has("EXT_color_buffer_float");
    this.fences = [];
  }

  release() {
    const gl = this.renderer.getContext();
    for (const fence of this.fences) gl.deleteSync(fence);
    this.fences.length = 0;
    this.worker?.terminate();
    this.worker = null;
    if (this.textures) for (const v of Object.values(this.textures)) v.dispose();
    this.textures = null;
    for (const pass of [this.integrate, this.display]) {
      pass?.material.dispose();
      pass?.geometry.dispose();
    }
    this.integrate = this.display = null;
    for (const t of this.targets ?? []) t.dispose();
    this.targets = null;
    this.version = -1;
    this.studio.samples = 0;
  }

  start() {
    const input = buildInput(this.studio);
    this.version = this.studio.version;
    if (!input) return;
    const worker = new Worker(new URL("./studio-worker.js", import.meta.url), { type: "module" });
    this.worker = worker;
    worker.onerror = (err) => {
      if (this.worker !== worker) return;
      console.warn("Studio preview retained", err.message);
      this.release();
      this.disabled = true;
    };
    worker.onmessage = ({ data }) => {
      if (this.worker !== worker) return;
      worker.terminate();
      this.worker = null;
      if (!data || Object.values(data).some((a) => a.length > this.limit * 8192)) return;
      this.textures = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, texture(v)]));
      this.integrate = screenPass(sampleFragment, {
        ...this.textures,
        unproject: this.studio.projection,
        frame: this.studio.frame,
        cameraPosition: this.viewer.camera.position,
        iteration: 0,
        jitter: new THREE.Vector2(),
        pixelAngle: 0,
        prior: null,
        priorGuide: null,
        contact: this.studio.shadowMap.texture,
      });
      this.display = screenPass(displayFragment, { baseGuide: null, radiance: null, samples: 1 });
    };
    worker.postMessage({ parts: input, frame: this.studio.frame.toArray() });
  }

  // At most two outstanding frames. Queuing every sample on a slower GPU
  // can leave the user waiting for an old view after beginning an orbit.
  available(gl) {
    while (this.fences.length) {
      const state = gl.clientWaitSync(this.fences[0], 0, 0);
      if (state === gl.TIMEOUT_EXPIRED) break;
      gl.deleteSync(this.fences.shift());
      if (state === gl.WAIT_FAILED) throw new Error("Studio fence failed");
    }
    return this.fences.length < 2;
  }

  step() {
    if (this.disabled) return;
    if (this.version !== this.studio.version) {
      this.release();
      this.start();
    }
    if (!this.integrate || this.studio.samples >= 32) return;
    const r = this.renderer;
    const gl = r.getContext();
    if (gl.isContextLost() || !this.available(gl)) return;
    const screen = r.getDrawingBufferSize(new THREE.Vector2());
    const scale = Math.min(1, this.limit / screen.x, this.limit / screen.y, Math.sqrt(this.pixelBudget / (screen.x * screen.y)));
    const w = Math.max(1, Math.floor(scale * screen.x)),
      h = Math.max(1, Math.floor(scale * screen.y));
    if (!this.targets) {
      this.targets = [0, 1].map(
        () =>
          new THREE.WebGLRenderTarget(w, h, {
            type: THREE.HalfFloatType,
            count: 2,
            depthBuffer: false,
          })
      );
    }
    const n = this.studio.samples;
    const old = this.targets[1 - (n % 2)],
      next = this.targets[n % 2];
    old.setSize(w, h);
    next.setSize(w, h);
    const u = this.integrate.material.uniforms;
    u.iteration.value = n;
    u.pixelAngle.value = (2 * Math.tan(THREE.MathUtils.degToRad(this.viewer.camera.fov) / 2)) / h;
    u.jitter.value.set((((n * 0.7548776662 + 0.5) % 1) - 0.5) / w, (((n * 0.569840291 + 0.5) % 1) - 0.5) / h);
    u.prior.value = old.textures[0];
    u.priorGuide.value = old.textures[1];
    const target = r.getRenderTarget();
    const handler = r.debug.onShaderError;
    let failed = false;
    r.debug.onShaderError = () => {
      failed = true;
    };
    try {
      r.setRenderTarget(next);
      if (n === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error("Studio framebuffer unavailable");
      r.render(this.integrate, this.viewer.camera);
      r.setRenderTarget(target);
      this.studio.samples++;
      if (n >= 3) this.present();
      if (failed) throw new Error("Shader compilation failed");
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (fence) {
        this.fences.push(fence);
        // Before the first display pass we only draw offscreen. WebKit
        // may otherwise wait for a canvas update before submitting these.
        gl.flush();
      }
    } finally {
      r.debug.onShaderError = handler;
      r.setRenderTarget(target);
    }
  }

  present() {
    const n = this.studio.samples;
    if (!this.display || !n) return;
    const current = this.targets[(n - 1) % 2];
    const u = this.display.material.uniforms;
    u.baseGuide.value = current.textures[1];
    u.radiance.value = current.textures[0];
    u.samples.value = n;
    this.renderer.render(this.display, this.viewer.camera);
  }
}
