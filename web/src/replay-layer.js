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
  if (!m || !pages.every(p => !p.events && !p.first && p.stop === frames)) return false;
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
