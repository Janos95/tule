import { placements } from "./replay-codec.js";
import { transformBox } from "./studio-index.js";

// Replays load the faces in a short window. Keep a second, longer interval
// for packets that persist across windows. Every triangle still carries its
// exact birth and death frames when it changes during the relevant interval.
const GROUP = 16;

function plan(pages, range) {
  const groups = new Map();
  for (const p of pages) {
    if (!groups.has(p.body)) groups.set(p.body, { body: p.body, parts: [] });
    const { vertices, indices, first, stop, life } = p;
    // Only copy the immutable geometry to the worker. The playback cursor
    // and WebGL draw indices stay in the browser.
    groups.get(p.body).parts.push({ vertices, indices, first, stop, life });
  }
  return { range, groups: Array.from(groups.values()) };
}

export function replayPlan(meta, pages, w, previous) {
  const start = w * meta.window;
  const stop = Math.min(start + meta.window, meta.frames);
  const epoch = Math.floor(w / GROUP) * GROUP * meta.window;
  const end = Math.min(epoch + GROUP * meta.window, meta.frames);
  const stable = [],
    edits = [];
  let always = true;
  for (const p of pages) {
    if (p.first <= epoch && p.stop >= end) {
      stable.push(p);
      if (p.life || p.first !== 0 || p.stop !== meta.frames) always = false;
    } else edits.push(p);
  }
  // Packet identity and the interval both matter. A backward seek can
  // require triangles that were already dead in a later interval.
  const stamp = always ? -1 : epoch;
  const reuse =
    previous &&
    previous.stamp === stamp &&
    previous.pages.size === stable.length &&
    stable.every((p) => previous.pages.has(p));
  return {
    key: reuse ? previous : { stamp, pages: new Set(stable) },
    base: reuse ? null : plan(stable, [epoch, end]),
    tail: edits.length ? plan(edits, [start, stop]) : null,
  };
}

// Conservative future edit bounds for a fixed camera. A moving instance
// contributes its entire old and new extents, even when it becomes hidden.
// A stationary one contributes the union of the faces added and removed.
// Never predict past the end of the current set of geometry buffers.
export function changePlan(meta, clip, w, roots) {
  const first = w * meta.window;
  const n = Math.min(meta.window, meta.frames - first);
  if (n < 2 || n * (meta.bodies.length + roots.length) > 65536 || roots.some((r) => r.events === false)) return null;
  const edits = new Map();
  const changed = new Uint8Array(n);
  const empty = () => new Float32Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  function include(box, b) {
    for (let j = 0; j < 3; j++) {
      box[j] = Math.min(box[j], b[j]);
      box[j + 3] = Math.max(box[j + 3], b[j + 3]);
    }
  }
  let prev = placements(meta, clip, first),
    next = [];
  for (let i = 1; i < n; i++) {
    const t = first + i;
    placements(meta, clip, t, next);

    for (const r of roots) {
      const a = prev[r.body],
        b = next[r.body];
      if (!a && !b) continue;
      const moving = a !== b && (!a || !b || a.some((x, j) => x !== b[j]));
      const event = r.events?.get(t);
      if (!moving && !event) continue;
      changed[i] = 1;
      let times = edits.get(r.body);
      if (!times) edits.set(r.body, (times = []));
      const box = (times[i] ??= empty());
      const tmp = new Float32Array(6);
      if (moving) {
        if (a) {
          transformBox(r.box, a, 0, tmp);
          include(box, tmp);
        }
        if (b) {
          transformBox(r.box, b, 0, tmp);
          include(box, tmp);
        }
      } else {
        transformBox(event, a, 0, tmp);
        include(box, tmp);
      }
    }
    const old = prev;
    prev = next;
    next = old;
  }
  // The shader tests four regions in parallel. If a fifth body moves,
  // shorten the prediction to the frame just before that change. A table
  // rotation should not cause 16 full redraws during the preceding cut.
  if (edits.size > 64) return null;
  const bodies = Array.from(edits.values(), (times) => ({ times, next: n }));
  const future = [];
  const fixed = new Float32Array(24);
  let nextEdit = n;
  for (let i = n - 1; i >= 0; i--) {
    if (changed[i + 1]) {
      nextEdit = i + 1;
      for (const b of bodies) if (b.times[nextEdit]) b.next = nextEdit;
      if (bodies.length > 4) bodies.sort((a, b) => a.next - b.next);
    }
    const last = Math.min(i + 16, (bodies[4]?.next ?? n) - 1);
    // The whole scene stays still. Expire exactly before its next edit
    // or at the buffer boundary, whichever comes first.
    if (nextEdit > last) {
      future[i] = { bounds: fixed, through: first + nextEdit - 1, any: false };
      continue;
    }
    const bounds = new Float32Array(24);
    let lane = 0;
    for (const { times, next } of bodies) {
      if (next > last) continue;
      const box = empty();
      for (let j = next; j <= last; j++) if (times[j]) include(box, times[j]);
      if (lane === 4 || !box.every(Number.isFinite)) {
        lane = 5;
        break;
      }
      for (let d = 0; d < 6; d++) bounds[4 * d + lane] = box[d];
      lane++;
    }
    if (lane > 4) continue;
    if (lane) for (let j = 0; j < 24; j += 4) bounds.fill(bounds[j], j + lane, j + 4);
    future[i] = { bounds, through: first + last, any: lane > 0 };
  }
  return { first, future };
}
