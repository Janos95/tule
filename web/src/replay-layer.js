// Large recordings often change only a small part of the model in a shot.
// Keep an unlit layer of stationary geometry. A prediction of the next
// change can save work, but only exact checks authorize reuse.
export class ReplayLayer {
  constructor(threshold = 1_000_000) {
    this.threshold = threshold;
    this.fixed = new Map();
  }

  clear() {
    this.fixed.clear();
    this.camera = null;
  }

  select(active, matrices, view, frame) {
    // Compare the actual float32 camera and pose uniforms sent to the GPU.
    // The caller excludes jittered samples and resets on a resize.
    const sameView = this.camera?.every((v,i) => v === view[i]);
    const sameBody = (body) => {
      const first = body * 24;
      for (let i = first; i < first + 24; ++i)
        if (this.matrices[i] !== matrices[i]) return false;
      return true;
    };
    if (sameView && this.fixed.size) {
      const live = [];
      let matches = 0;
      for (const item of active) {
        const p = item.page, saved = this.fixed.get(p);
        if (!saved) { live.push(item); continue; }
        // Deleting the last face reduces count without rewriting indices.
        if (p.version !== saved.version || p.count !== saved.count || !sameBody(p.body)) break;
        matches++;
      }
      if (matches === this.fixed.size) return { live };
    }

    this.fixed.clear();
    const bake = [], live = [];
    let triangles = 0;
    if (sameView) {
      for (const item of active) {
        const p = item.page;
        const until = p.events ? p.life[p.events[p.cursor]] : p.stop;
        if (until > frame + 30 && sameBody(p.body)) {
          bake.push(item);
          triangles += p.count;
        } else live.push(item);
      }
    }
    this.camera = view.slice(0,26);
    this.matrices = matrices.slice();
    if (triangles < this.threshold) return null;
    for (const {page} of bake) this.fixed.set(page,{ version:page.version, count:page.count });
    return { bake, live };
  }
}

// One body can also rotate on a turntable. In this case keep the ray
// hierarchy in object space. Matching triangle counts alone do not show that
// the faces are unchanged, so check packet identity and every lifetime.
export function singleMesh(meta) {
  const first = meta.blocks[0];
  return meta.bodies.length === 1 && first.length > 0 &&
    meta.blocks.every(block => block.length === first.length && block.every((id,i) => id === first[i]));
}

export function rigidPlacement(pages, m, frames) {
  return isRigid(m) && pages.every(p => !p.events && !p.first && p.stop === frames);
}
function isRigid(m) {
  if (!m || !m.every(Number.isFinite)) return false;
  for (let i=0; i<3; i++) for (let j=i; j<3; j++) {
    const dot = m[i*4]*m[j*4]+m[i*4+1]*m[j*4+1]+m[i*4+2]*m[j*4+2];
    if (Math.abs(dot - +(i===j)) > 1e-6) return false;
  }
  const det = (m[1]*m[6]-m[2]*m[5])*m[8] + (m[2]*m[4]-m[0]*m[6])*m[9] + (m[0]*m[5]-m[1]*m[4])*m[10];
  return det > 0;
}

// Choose a basis in the model's ground plane using only the height row of
// the pose. A spin around world Z preserves that row exactly. Project the
// light and receiver into this basis each frame instead of redrawing all
// shadow casters. A tilt or lift changes the key and requires a fresh map.
export function floorBasis(m,bounds,span) {
  const dx = Math.max(Math.abs(m[3]-bounds[0]),Math.abs(m[3]-bounds[3]));
  const dy = Math.max(Math.abs(m[7]-bounds[1]),Math.abs(m[7]-bounds[4]));
  if (Math.hypot(dx,dy) > span) return null; // distant origin, keep the world projection
  const [x,y,z,h] = m.subarray(8,12);
  let [a,b,c] = Math.abs(z)<.93 ? [-y,x,0] : [z,0,-x];
  const norm = Math.hypot(a,b,c);
  a/=norm; b/=norm; c/=norm;
  const cos = a*m[0]+b*m[1]+c*m[2], sin = a*m[4]+b*m[5]+c*m[6];
  return {
    key: [x,y,z,h],
    axes: [a,b,c,cos, y*c-z*b,z*a-x*c,x*b-y*a,sin],
  };
}
// Use the main moving body's axes for the entire search. A long axis-aligned
// slot can occupy hundreds of overlapping world-space boxes after a rotation.
// All geometry still participates. Only a proper rigid transform preserves the
// ray parameter and the scale of the point-to-surface offsets.
export function replaySpace(pages, poses) {
  const counts = new Uint32Array(poses.length);
  let body = -1;
  for (const page of pages) {
    const k = page.body;
    if (poses[k] && page.count) {
      counts[k] += page.count;
      if (body < 0 || counts[k] > counts[body]) body = k;
    }
  }
  if (body < 0 || !isRigid(poses[body])) return null;
  return { body, matrix: Float32Array.from(poses[body]) };
}

// The first three rows place a point. The last three transform its normal.
// Premultiplying both by the same inverse rotation preserves non-uniform
// scales on other bodies, which cannot themselves serve as the reference.
export function replayMatrix(matrices, body, space) {
  const begin = body * 24;
  const m = matrices.slice(begin, begin + 24);
  if (!space) return m;
  if (space.body === body) {
    m.fill(0);
    m[0] = m[5] = m[10] = m[12] = m[17] = m[22] = 1;
    return m;
  }
  const a = space.matrix;
  for (const offset of [0, 12]) {
    for (let i = 0; i < 3; ++i) {
      for (let j = 0; j < 4; ++j) {
        let v = 0;
        for (let k = 0; k < 3; ++k) {
          let t = matrices[begin + offset + k * 4 + j];
          if (!offset && j === 3) t -= a[k * 4 + 3];
          v += a[k * 4 + i] * t;
        }
        m[offset + i * 4 + j] = v;
      }
    }
  }
  return m;
}

// Repeated missed refreshes are expensive on high-DPI displays. A preview
// can use fewer pixels while moving. Keep all geometry and the same camera.
// Never change the resolution or sample sequence of a stationary view.
export class MotionScale {
  constructor() { this.reset(); }

  reset() {
    this.scale = 1;
    this.pending = [];
  }

  frame(now) {
    const times = this.pending;
    if (now - times.at(-1) > 120) {
      times.length = 0;
      this.scale = 1;
    }
    times.push(now);
    if (times.length >= 7) {
      const elapsed = times.at(-1) - times[0];
      const missed = times.slice(1).filter((t,i)=>t-times[i]>23).length;
      if (elapsed > 132 && missed >= 3 && this.scale > .5) {
        this.scale = Math.max(.5, this.scale * .70);
        times.length = 0;
      } else times.shift();
    }
    return this.scale;
  }

  size(w,h) {
    if(this.scale===1)return [w,h];
    const s=Math.min(1,Math.max(this.scale,Math.sqrt((960*540)/(w*h))));
    return [Math.max(1,Math.round(w*s)),Math.max(1,Math.round(h*s))];
  }
}
