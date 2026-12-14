// The active mesh often consists of a long-lived body, a small changing
// surface, and other moving bodies. Put the stable pages in the first
// subtree. Replace the second subtree and the root on each subsequent seek.
// This leaves one ordinary hierarchy for the shader to traverse.
const BLOCKS = ["points", "triangles", "bounds"];
const ROOT = 32; // one Box

export function fixedPages(pages, space, total, meta, minimum = 1_000_000) {
  if (!space || total < minimum) return null;
  const horizon = Math.min(meta.window,Math.ceil(meta.fps * 2));
  const entries = new WeakMap();
  let count = 0, triangles = 0;
  for (const p of pages) {
    if (p.body !== space.body || !p.count) continue;
    // The time window is a performance heuristic. The exact check below
    // decides whether we can use these faces on another frame.
    const before = p.events && p.cursor ? p.life[p.events[p.cursor-1]] : p.first;
    const after = p.events && p.cursor < p.events.length ? p.life[p.events[p.cursor]] : p.stop;
    if (before > Math.max(0,p.frame-horizon) || after <= Math.min(meta.frames-1,p.frame+horizon)) continue;
    entries.set(p,{count:p.count, cursor:p.cursor});
    triangles += p.count;
    count++;
  }
  if (!count || triangles < total * .75 || triangles === total) return null;
  return {entries, count, body:space.body, triangles};
}

export function canRetain(fixed, pages) {
  // A packet's vertices, original indices and sorted lifetime events are
  // immutable. The same event cursor identifies the same set of live faces
  // even when a backward seek changed their order in the draw buffer.
  let count = 0;
  for (const page of pages) {
    const saved = fixed.entries.get(page);
    if (!saved) continue;
    if (page.body !== fixed.body || page.count !== saved.count || page.cursor !== saved.cursor) return false;
    count++;
  }
  return count === fixed.count;
}

// Worker side. All offsets in the shader are in elements, never bytes.
function relocate(tree, offsets) {
  const t = tree.triangles, b = tree.bounds;
  if (offsets.points) {
    const v = offsets.points/16;
    for (let i=0; i<t.length; i+=4) {
      t[i] += v;
      t[i+1] += v;
      t[i+2] += v;
    }
  }
  for (let i=0; i<b.length; i+=8) {
    if (b[i+3] < 0) b[i+3] -= offsets.triangles/16;
    else b[i+7] += offsets.bounds/ROOT;
  }
}

export function joinTrees(base, tail, previous) {
  let layout = previous;
  if (base) {
    relocate(base,{points:0,triangles:0,bounds:ROOT});
    layout = {
      points:base.points.byteLength, triangles:base.triangles.byteLength,
      bounds:base.bounds.byteLength+ROOT, box:base.bounds.slice(0,8),
    };
  }
  if (!tail) {
    // Keep an empty leaf when the last moving object disappears.
    const bounds = layout.box.slice();
    bounds[3]=-1; bounds[7]=0;
    tail={points:new Float32Array(),triangles:new Uint32Array(),bounds};
  }
  relocate(tail,layout);
  const a = layout.box, b = tail.bounds;
  const root = new Float32Array(8);
  let distance=-1;
  for (let i=0; i<3; i++) {
    root[i]=Math.min(a[i],b[i]);
    root[i+4]=Math.max(a[i+4],b[i+4]);
    const delta=Math.abs(a[i]+a[i+4]-b[i]-b[i+4]);
    if (delta>distance) {
      root[3]=i;
      distance=delta;
    }
  }
  root[7]=layout.bounds/ROOT;
  return {root,layout,base,tail};
}

// Browser side. Never modify existing buffers until all three ranges fit.
// A larger edit falls back to the normal full build.
export function uploadTrees(device, data, buffers) {
  const {base,tail,root,layout}=data;
  const limit=device.limits.maxStorageBufferBindingSize;
  const size={};
  for (const k of BLOCKS) {
    const used=layout[k]+tail[k].byteLength;
    if (used>(buffers ? buffers[k].size : limit)) return null;
    const spare=Math.min(8<<20,Math.max(1<<20,tail[k].byteLength));
    size[k]=Math.min(limit,used+spare);
  }
  const scene=buffers ?? {};
  try {
    for (const k of BLOCKS) {
      if (base) {
        scene[k]=device.createBuffer({size:size[k],usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(scene[k],k==="bounds" ? ROOT : 0,base[k]);
      }
      if (tail[k].length) device.queue.writeBuffer(scene[k],layout[k],tail[k]);
    }
    device.queue.writeBuffer(scene.bounds,0,root);
  } catch(e) {
    if (base) for (const buffer of Object.values(scene)) buffer.destroy();
    throw e;
  }
  return scene;
}
