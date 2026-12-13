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
