import { Faces } from "./replay-codec.js";

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort",cancel);
      resolve();
    },ms);
    signal.addEventListener("abort",cancel,{once:true});
  });
}

// Windows can span thousands of individual transfers over a long session.
// Retry the one missing packet, retaining completed ones and the last frame.
// Never retry access errors, an invalid index, or decoder failures.
export async function readPacket(read, id, signal, bytes, wait = delay) {
  const delays = [250, 900, 2400];
  for (let attempt=0; ; attempt++) {
    signal.throwIfAborted();
    const abort = new AbortController();
    const cancel = () => abort.abort(signal.reason);
    signal.addEventListener("abort",cancel,{once:true});
    const timer = setTimeout(() => abort.abort(),45000);
    try {
      const data = await read(id, abort.signal);
      signal.throwIfAborted();
      if (data.byteLength !== bytes) {
        throw Object.assign(new Error("geometry packet has the wrong length"),{shortRead:data.byteLength < bytes});
      }
      return data;
    } catch (err) {
      signal.throwIfAborted();
      const status = err.status;
      if (!(abort.signal.aborted || err.shortRead || err instanceof TypeError ||
            status === 408 || status === 429 || status >= 500 && status < 600)) throw err;
      if (attempt === delays.length) {
        throw Object.assign(new Error("The geometry download was interrupted", {cause:err}),{retryable:true});
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort",cancel);
    }
    await wait(delays[attempt],signal);
  }
}

// The recording's windows are seek checkpoints, not copies of the whole
// mesh. Keep the current window while preparing the next one. An aborted
// seek can share all packets that are still needed with its replacement.
export class PacketStream {
  constructor(index, read, release) {
    this.m = index;
    this.read = read;
    this.release = release;
    this.limits = { bodies:index.bodies.length, materials:index.materials.length, window:index.window, frames:index.frames };
    this.worker = new Worker(new URL("./replay-worker.js", import.meta.url), {type:"module"});
    this.worker.onmessage = ({data:{id,value,error}}) => {
      const job = this.pending.get(id);
      if (!job) return;
      this.pending.delete(id);
      if (error) job.reject(new Error(error));
      else job.resolve(value);
    };
    this.worker.onerror = (e) => {
      this.failure = new Error(e.message || "geometry decoder failed");
      for (const task of this.pending.values()) task.reject(this.failure);
      this.pending.clear();
    };
    this.packets = new Map();
    this.pending = new Map();
    this.queue = [];
    this.active = new Set();
    this.wanted = new Set();
    this.serial = this.running = this.bytes = 0;
    this.closed = false;
  }

  ids(w) {
    if (!this.m.blocks[w]) return [];
    const motion = this.m.motion[w];
    return motion < 0 ? this.m.blocks[w] : [motion, ...this.m.blocks[w]];
  }

  discardUnused() {
    for (const [id,item] of this.packets) {
      if (this.wanted.has(id) || this.active.has(id)) continue;
      this.packets.delete(id);
      if (item.data?.kind === "mesh") this.release(item.data);
      item.abort.abort();
      item.reject(new DOMException("seek cancelled","AbortError"));
    }
    this.queue = this.queue.filter((item) => !item.abort.signal.aborted);
  }

  async load(item) {
    const {id,abort:{signal}} = item;
    if (this.failure) throw this.failure;
    const source = await readPacket(this.read,id,signal,this.m.sizes[id]);
    if (signal.aborted) throw new DOMException("seek cancelled","AbortError");
    if (this.failure) throw this.failure;
    this.bytes += source.byteLength;
    const data = await new Promise((resolve,reject) => {
      const token = ++this.serial;
      this.pending.set(token,{resolve,reject});
      this.worker.postMessage({id:token,buffer:source,limits:this.limits},[source]);
    });
    if (!signal.aborted) item.data = data.kind === "mesh" ? new Faces(data) : data;
    return item.data;
  }

  pump() {
    while (this.running < 6 && this.queue.length && !this.closed) {
      const item = this.queue.shift();
      this.running++;
      this.load(item).then(item.resolve,(err) => {
        if (this.packets.get(item.id) === item) this.packets.delete(item.id);
        item.reject(err);
      }).finally(()=>{this.running--;this.pump();});
    }
  }

  request(w, progress) {
    const ids = this.ids(w);
    this.wanted = new Set(ids);
    this.discardUnused();
    const total = ids.reduce((n,i)=>n+this.m.sizes[i],0);
    let done = 0;
    const tasks = ids.map((id) => {
      if (!this.packets.has(id)) {
        const item = {id,abort:new AbortController()};
        item.promise = new Promise((resolve,reject)=>Object.assign(item,{resolve,reject}));
        this.packets.set(id,item);
        this.queue.push(item);
      }
      return this.packets.get(id).promise.then((data)=>{
        done += this.m.sizes[id];
        progress?.(done,total);
        return data;
      });
    });
    this.pump();
    return Promise.all(tasks).then((all) => {
      const motion = this.m.motion[w] < 0 ? null : all.shift();
      if (all.some((x)=>x?.kind !== "mesh") || (this.m.motion[w] >= 0 &&
          (motion?.kind !== "motion" || motion.first !== w*this.m.window ||
           motion.frames !== Math.min(this.m.window,this.m.frames-motion.first)))) {
        throw new Error("mismatched geometry and motion windows");
      }
      return {w, pages:all, motion};
    });
  }

  use(w) {
    this.active = new Set(this.ids(w));
    this.wanted.clear();
    this.discardUnused();
  }

  close() {
    this.closed = true;
    this.active.clear(); this.wanted.clear();
    this.discardUnused();
    this.worker.terminate();
    for (const task of this.pending.values()) task.reject(new DOMException("closed","AbortError"));
    this.pending.clear();
  }
}
