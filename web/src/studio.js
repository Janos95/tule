import * as THREE from "three";
import { SceneIndex } from "./studio-index.js";
import { StudioFrame, createPath, studioDevice, STUDIO_DELAY, uploadMaterials } from "./studio-path.js";

function limited(value, max = 1) {
  return Number.isFinite(value) ? THREE.MathUtils.clamp(value, 0, max) : 0;
}

// Refine equivalence classes by frame. Parts starting at the same pose
// can move independently later, e.g. the doors of an assembly. Missing
// data or a very long sequence is handled by keeping its entries separate.
export function movementClasses(frames, count) {
  const classes = new Uint32Array(count);
  if (!frames?.length || !count) return classes;
  const separate = () => classes.map((_, i) => i);
  if (count * frames.length > 250000) return separate();
  for (const f of frames) {
    if (f.parts?.length !== count) return separate();
    const ids = new Map();
    for (let i = 0; i < count; i++) {
      const key = classes[i] + "|" + (f.parts[i]?.transform ?? "");
      if (!ids.has(key)) ids.set(key, ids.size);
      classes[i] = ids.get(key);
    }
    if (ids.size === count) break;
  }
  return classes;
}

// Index co-moving parts once in a common coordinate system. A nonzero
// surface tag selects the original part's material. Repeated copies of
// one mesh retain a single shared tree and independent placements.
export function assemblyGroups(groups, poses, frames) {
  const count = frames?.[0]?.parts?.length ?? 0;
  const classes = movementClasses(frames, count);
  const out = [],
    byPlacement = new Map();
  for (const group of groups) {
    const [body] = group.instances;
    if (group.instances.length !== 1) {
      out.push(group);
      continue;
    }
    const track = frames?.length ? (classes[group.entry] ?? "entry" + (group.entry ?? body)) : 0;
    const key = track + "|" + (poses[body]?.join(",") ?? "hidden");
    let shared = byPlacement.get(key);
    if (!shared) {
      shared = { body, parts: [] };
      byPlacement.set(key, shared);
      out.push(shared);
    }
    shared.parts.push({ ...group.parts[0], surface: 1 + body });
  }
  return out;
}

// A visibility change, a custom placement or a new animation can split
// an existing group. Check the actual matrices before every pose update.
export function aligned(groups, poses) {
  for (const group of groups) {
    if (group.instances) continue;
    const a = poses[group.body];
    for (const part of group.parts) {
      const b = poses[part.surface - 1];
      if (a !== b && (!a || !b || a.some((x, i) => x !== b[i]))) return false;
    }
  }
  return true;
}

// Materials and transforms are indexed by instance. The triangle data of
// repeated parts is indexed only once, even when the placements change.
function prepareParts(viewer, previous) {
  const groups = [],
    poses = [],
    surfaces = [];
  const box = viewer.bounds,
    size = box.getSize(new THREE.Vector3()),
    c = box.getCenter(new THREE.Vector3());
  const frame = [c.x, c.y, box.min.z, Math.max(size.x, size.y, size.z, 1e-6)];
  const matrix = new THREE.Matrix4();
  const grain = new THREE.Vector3();
  let reuse = !!previous;
  viewer.group.updateMatrixWorld(true);
  for (const part of viewer.group.children) {
    const source = part.children[0],
      base = source.material;
    const geometry = source.geometry,
      { position, normal } = geometry.attributes;
    if (!geometry.index || !normal || !base?.color) throw new Error("Unsupported Studio mesh");
    const input = { positions: position.array, normals: normal.array, indices: geometry.index.array };
    const count = source.isInstancedMesh ? source.count : 1;
    if (poses.length + count > 8000) throw new RangeError("Too many instances for Studio");
    const old = previous?.groups[groups.length],
      data = old?.parts[0];
    reuse &&=
      old?.instances.length === count &&
      data.positions === input.positions &&
      data.normals === input.normals &&
      data.indices === input.indices;
    const instances = [];
    groups.push({ instances, parts: [input], entry: part.userData.mesh.entry });
    const look = part.userData.mesh.material ?? {};
    grain.set(0, 0, 0);
    if (Array.isArray(look.grain) && look.grain.length === 3 && look.grain.every(Number.isFinite))
      grain.fromArray(look.grain).normalize();
    const material = [
      ...base.color.toArray(),
      base.opacity,
      base.metalness,
      Math.max(0.045, base.roughness),
      limited(look.coat),
      limited(look.emission, 5),
      ...grain.toArray(),
      0,
    ];
    for (let i = 0; i < count; i++) {
      instances.push(poses.length);
      surfaces.push(...material);
      if (!part.visible || base.opacity <= 0) {
        poses.push(null);
        continue;
      }
      if (source.isInstancedMesh) {
        source.getMatrixAt(i, matrix);
        matrix.premultiply(source.matrixWorld);
      } else matrix.copy(source.matrixWorld);
      poses.push(assemblyPose(matrix.elements, frame));
    }
  }
  reuse &&= groups.length === previous.groups.length && aligned(previous.batches, poses);
  const batches = reuse ? previous.batches : assemblyGroups(groups, poses, viewer.studioSequence);
  return { frame, groups, poses, batches, surfaces: new Float32Array(surfaces), reuse };
}

// Three uses column-major matrices, while replays use 3x4 rows. Keep
// assembly coordinates near the origin for the camera and ground plane.
export function assemblyPose(m, frame) {
  const s = 1 / frame[3];
  return [
    s * m[0],
    s * m[4],
    s * m[8],
    s * (m[12] - frame[0]),
    s * m[1],
    s * m[5],
    s * m[9],
    s * (m[13] - frame[1]),
    s * m[2],
    s * m[6],
    s * m[10],
    s * (m[14] - frame[2]),
  ];
}

export class Studio {
  constructor(viewer) {
    this.viewer = viewer;
    this.version = -1;
    this.samples = 0;
    const compact = matchMedia("(pointer:coarse)").matches || navigator.deviceMemory <= 4;
    this.pixelBudget = compact ? 1_150_000 : 3_200_000;
    this.disabled = !navigator.gpu || typeof Worker === "undefined";
    if (!this.disabled) this.open().catch((e) => this.fail(e));
  }

  async open() {
    const device = await studioDevice();
    if (this.disposed) return device.destroy();
    this.device = device;
    device.lost.then((e) => this.fail(e.message));
    device.addEventListener("uncapturederror", (e) => this.fail(e.error));
    const canvas = (this.canvas = document.createElement("canvas"));
    Object.assign(canvas.style, {
      position: "absolute",
      inset: "0",
      width: "100%",
      height: "100%",
      display: "none",
      pointerEvents: "none",
    });
    canvas.setAttribute("aria-hidden", "true");
    this.viewer.renderer.domElement.after(canvas);
    const path = await createPath(device, canvas, true);
    if (this.disposed || this.disabled) return path.dispose();
    this.path = path;
    this.viewer.dirty = true;
  }

  release() {
    this.pass = null;
    this.samples = 0;
    this.version = -1;
    this.index?.dispose();
    this.index = null;
    this.materials?.destroy();
    this.materials = null;
    this.parts = null;
    this.path?.reset();
    if (this.canvas) this.canvas.style.display = "none";
  }

  dispose() {
    this.disposed = true;
    this.release();
    this.path?.dispose();
    this.canvas?.remove();
    this.device?.destroy();
  }

  fail(reason) {
    if (this.disposed || this.disabled) return;
    this.disabled = true;
    this.dispose();
    this.viewer.dirty = true;
    console.warn("Using the regular viewer", reason);
  }

  sync() {
    const parts = prepareParts(this.viewer, this.parts);
    if (!parts.reuse) {
      this.release();
      const index = (this.index = new SceneIndex(this.device, parts.poses.length));
      index
        .prepare({ groups: parts.batches, range: [0, 1] }, null)
        .then((result) => {
          if (this.index !== index) return;
          index.activate(result);
          index.update(this.parts.poses);
          this.viewer.dirty = true;
        })
        .catch((e) => {
          if (this.index === index) this.fail(e);
        });
      this.materials = uploadMaterials(this.device, parts.surfaces);
    } else {
      if (!parts.surfaces.every((x, i) => x === this.parts.surfaces[i]))
        this.device.queue.writeBuffer(this.materials, 0, parts.surfaces);
      if (this.index.scene) this.index.update(parts.poses);
    }
    this.parts = parts;
    this.version = this.viewer.revision;
  }

  setCamera(moving) {
    const { camera, renderer } = this.viewer;
    const { x, y } = renderer.getDrawingBufferSize(new THREE.Vector2());
    const scale = Math.min(
      1,
      Math.sqrt(this.pixelBudget / (x * y)),
      this.device.limits.maxTextureDimension2D / Math.max(x, y),
    );
    let w = Math.max(1, Math.round(x * scale)),
      h = Math.max(1, Math.round(y * scale));
    if (moving) [w, h] = this.path.motion.size(w, h);
    camera.updateMatrixWorld();
    this.path.assembly(
      this.index,
      this.materials,
      camera.matrixWorld.elements,
      this.parts.frame,
      camera.fov,
      w,
      h,
      camera.projectionMatrix.elements,
    );
  }

  render() {
    this.pass = null;
    if (this.path && !this.disabled) {
      try {
        if (this.path.inFlight >= 2) {
          this.viewer.dirty = true;
          return;
        }
        if (this.version !== this.viewer.revision) this.sync();
        if (this.index.scene) {
          this.setCamera(true);
          this.path.moving();
          this.samples = 1;
          this.canvas.style.display = "block";
          this.readyAt = performance.now() + STUDIO_DELAY;
          return;
        }
      } catch (e) {
        this.fail(e);
      }
    }
    // The ordinary viewer stays usable during device startup and while
    // a new mesh is indexed. Camera changes never go through this block.
    this.viewer.renderer.render(this.viewer.scene, this.viewer.camera);
  }

  settled() {
    return this.disabled || !!this.pass?.settled;
  }

  refine(t) {
    if (!this.samples || this.pass || t < this.readyAt || document.hidden) return;
    const v = this.viewer;
    const pass = (this.pass = new StudioFrame(
      this.path,
      () =>
        this.pass === pass &&
        this.version === v.revision &&
        !v.dirty &&
        !v.playing &&
        !v.loading &&
        v.drawingStudio &&
        !document.hidden,
      (n) => {
        this.samples = n;
      },
    ));
    this.run(pass, false);
  }

  async run(pass, full) {
    try {
      if (!full) this.setCamera(false);
      const ok = await (full ? pass.finish() : pass.render());
      if (ok && pass.current()) return true;
      if (pass === this.pass) this.pass = null;
    } catch (e) {
      if (pass === this.pass) this.fail(e);
    }
    return false;
  }

  finish() {
    return this.pass ? this.run(this.pass, true) : false;
  }

  present() {
    if (this.samples) this.path.present();
    else this.render();
  }
}
