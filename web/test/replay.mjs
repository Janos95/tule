import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { indexOfReplay, decodePacket, placements, Faces } from "../src/replay-codec.js";
import { buildIndex } from "../src/studio-worker.js";
import { replayPlan } from "../src/replay-index.js";
import { layoutFor } from "../src/studio-index.js";
import { readPacket } from "../src/replay-stream.js";
import { Replay } from "../src/replay.js";
import { StudioGPU } from "../src/studio-gpu.js";

test("waiting for a still distinguishes motion, completed rays and the ordinary viewer",()=>{
  const renderer=Object.assign(Object.create(StudioGPU.prototype),{triangles:1000,samples:1,traced:true});
  const replay=Object.assign(Object.create(Replay.prototype),{renderer,studio:true,presented:true,frame:4,wanted:4});
  assert.equal(replay.settled(),false);
  renderer.samples=8;
  renderer.pass={settled:false};
  assert.equal(replay.settled(),false);
  renderer.pass.settled=true;
  assert.equal(replay.settled(),true);
  for(const flag of ["waiting","playing","failure","switching","dirty","closed"]){
    replay[flag]=true;
    assert.equal(replay.settled(),false);
    replay[flag]=false;
  }
  replay.renderer={}; // WebGL preview
  assert.equal(replay.settled(),true);
  replay.wanted++;
  assert.equal(replay.settled(),false);
});

test("Play waits for the initial GPU frame before starting the replay clock", () => {
  const renderer = { inFlight: 1 };
  const shown = [];
  const replay = Object.assign(Object.create(Replay.prototype), {
    renderer, playing: true, t0: 0, frame: 0, wanted: 0, speed: 1, presented: true,
    m: { frames: 60, fps: 60, window: 60, blocks: [[]], bodies: [] },
    active: { w: 0, pages: [], motion: null }, orbit: { view() {} },
    poses: [], kick() {}, update(t) { shown.push(t) }, notice() {},
  });
  renderer.render = () => {};
  replay.draw(20);
  replay.draw(120);
  assert.equal(replay.t0, 0);
  renderer.inFlight = 0;
  replay.draw(137);
  assert.equal(replay.t0, 137);
  assert.equal(replay.wanted, 0);
  replay.draw(154);
  assert.deepEqual(shown, [1]);
});

test("only uninterrupted playback can queue a third frame behind a slow rotation", () => {
  const renderer = { inFlight: 0, render() {} };
  const replay = Object.assign(Object.create(Replay.prototype), {
    renderer, playing: true, t0: 0, frame: 0, wanted: 0, speed: 1, presented: true, draws: 0,
    m: { frames: 100, fps: 60, window: 100, blocks: [[]], bodies: [] },
    active: { w: 0, pages: [], motion: null }, orbit: { view() {} },
    poses: [], kick() {}, update() {}, notice() {}, resize() {},
  });
  replay.draw(100);
  renderer.inFlight = 2;
  replay.draw(117);
  assert.equal(replay.frame, 1);
  renderer.inFlight = 3;
  replay.draw(133);
  assert.equal(replay.frame, 1);
  renderer.inFlight = 2;
  replay.dirty = true;
  replay.draw(150);
  assert.equal(replay.frame, 1);
  renderer.inFlight = 1;
  replay.draw(167);
  assert.equal(replay.frame, 4);
  assert.equal(replay.draws, 2);
});

test("a stale animation tick cannot count time from before Play", () => {
  const shown = [];
  const replay = Object.assign(Object.create(Replay.prototype), {
    renderer: { inFlight: 0, render() {} }, frame: 0, wanted: 0, speed: 1, presented: true,
    m: { frames: 60, fps: 60, window: 60, blocks: [[]], bodies: [] },
    ui: { play: { setAttribute() {} } }, active: { w: 0, pages: [], motion: null },
    orbit: { view() {}, resize() {} }, poses: [], kick() {}, resize() {},
    update(t) { shown.push(t) }, notice() {},
  });
  const before = performance.now();
  replay.play(true);
  // The browser had already timestamped a frame when the main thread was busy.
  replay.draw(before - 50);
  const first = performance.now() + 1;
  replay.draw(first);
  replay.draw(first + 1000 / 60);
  assert.deepEqual(shown, [0, 1]);
});

test("rounding a quantized animation clock does not exchange a hold for a skip", () => {
  // Browser animation ticks can differ from the recording by less than
  // one microsecond per frame. Exercise a full hour and multiple crossings
  // of the half-sample boundary, in both directions.
  for (const interval of [16.666, 16.667, 1001/60]) {
    const frames = 250000;
    const replay = Object.assign(Object.create(Replay.prototype), {
      renderer: { inFlight: 0, render() {} }, playing: true, t0: 0,
      frame: 0, wanted: 0, speed: 1, presented: true, draws: 0,
      m: { frames, fps: 60, window: frames, blocks: [[]], bodies: [] },
      active: { w: 0, pages: [], motion: null }, orbit: { view() {} },
      poses: [], kick() {}, update() {}, notice() {},
    });
    const tick = i => Math.round(10 * (14.376 + interval * i)) / 10;
    let holds = 0, skips = 0;
    for (let i = 0; i <= 216000; i++) {
      const prev = replay.frame;
      replay.draw(tick(i));
      const ideal = (tick(i) - tick(0)) * 0.06;
      assert(Math.abs(replay.frame - ideal) <= .531);
      const step = replay.frame - prev;
      assert(step >= 0 && step <= 2);
      if (i && !step) holds++;
      if (step === 2) skips++;
    }
    assert.equal(Math.min(skips, holds), 0, `${interval} ms gave ${holds} holds and ${skips} skips`);
    // Real missed ticks must still catch up to the wall clock.
    replay.draw(tick(216012));
    assert(Math.abs(replay.frame - (tick(216012)-tick(0))*.06) <= .531);
  }
});

test("a pending PNG does not capture a different seek or a later output", async (t) => {
  let finish,
    ready = false;
  const old = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    finish = callback;
  };
  t.after(() => {
    if (old) globalThis.requestAnimationFrame = old;
    else delete globalThis.requestAnimationFrame;
  });
  const canvas = {};
  const renderer = { settled: () => ready };
  const replay = Object.assign(Object.create(Replay.prototype), {
    renderer,
    canvas,
    studio: true,
    presented: true,
    frame: 0,
    wanted: 0,
  });
  assert.equal(await replay.image(false), canvas);
  const waiting = replay.image(true);
  ready = true;
  replay.frame = replay.wanted = 1;
  finish();
  assert.equal(await waiting, null);
  assert.equal(await replay.image(true), canvas);
  // Invalidate in the same turn as capture, before the first presentation.
  replay.dirty = true;
  const rescheduled = replay.image(true);
  replay.frame = replay.wanted = 2;
  replay.dirty = false;
  finish();
  assert.equal(await rescheduled, null);
  replay.switching = true;
  const switched = replay.image(true);
  replay.openTicket = {};
  replay.switching = false;
  finish();
  assert.equal(await switched, null);
  // A capture requested during this particular switch may complete.
  replay.switching = true;
  const correct = replay.image(true);
  replay.switching = false;
  finish();
  assert.equal(await correct, canvas);
  ready = false;
  const closing = replay.image(true);
  replay.closed = true;
  finish();
  assert.equal(await closing, null);
});

test("packet retries preserve the requested id through a dropped, incomplete or busy response",async()=>{
  const responses=[new TypeError("connection failed"),new ArrayBuffer(2),Object.assign(new Error(),{status:503}),new ArrayBuffer(5)];
  const waits=[];
  const answer=await readPacket(async(id,signal)=>{
    assert.equal(id,9);
    assert.equal(signal.aborted,false);
    const item=responses.shift();
    if(item instanceof Error)throw item;
    return item;
  },9,new AbortController().signal,5,async ms=>waits.push(ms));
  assert.equal(answer.byteLength,5);
  assert.deepEqual(waits,[250,900,2400]);
  assert.equal(responses.length,0);
});

test("packet retries are bounded and never poll for denied access",async()=>{
  for(const status of [400,401,403,404,410,408,429,502]){
    const transient=[408,429,502].includes(status);
    let calls=0;
    const denied=Object.assign(new Error("rejected"),{status});
    await assert.rejects(readPacket(async()=>{
      calls++;
      throw denied;
    },1,new AbortController().signal,1,async()=>{}),
    err=>transient?err.retryable===true&&err.cause===denied:err===denied);
    assert.equal(calls,transient?4:1);
  }
});

test("seeking or closing cancels both active and delayed transfers",async()=>{
  for(const waiting of [false,true]){
    const job = new AbortController();
    let calls=0;
    const task=readPacket(async (id,signal)=>{
      calls++;
      if(waiting)throw new TypeError("offline");
      return new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)));
    },7,job.signal,16);
    await new Promise(resolve=>setTimeout(resolve,5));
    job.abort();
    await assert.rejects(task,{name:"AbortError"});
    assert.equal(calls,1);
  }
});

const compressed = (...parts) => Uint8Array.from(gzipSync(Buffer.concat(parts.map(a => Buffer.from(a.buffer))))).buffer;
const limits = {frames:500,window:4,bodies:2,materials:1};
function packet({life=[0,10, 10,15, 10,20, 11,12], vertex=2, mat=0, frames=500}={}) {
  const p = new Float32Array(15);
  const n = new Int16Array(p.buffer);
  p[5]=1;p[11]=1;
  for(let i=0;i<3;i++){n[8+i*10]=32767;n[9+i*10]=mat;}
  const nt = Math.max(1,life.length/2);
  const cells = new Uint32Array(nt*3);
  for(let i=0;i<nt;i++)cells.set([0,1,vertex],i*3);
  const header = new Uint32Array([0x31444754, life.length ? 2:0, 0, 3, nt, 60, 12*nt, 0, frames]);
  return compressed(header,p,cells,new Uint32Array(life));
}

test("large packets retain stable event IDs across radix boundaries and coincident edits", async () => {
  for (const frames of [499,4095,4096,4097,215142,10000000]) {
    const life = new Uint32Array(8200);
    for (let i = 0; i < life.length; i += 2) {
      life[i] = ((i % 73) * 4621) % frames;
      life[i+1] = i % 3 === 0 ? frames : life[i]+1;
    }
    const result = await decodePacket(packet({life,frames}), {...limits,frames});
    const order = Uint32Array.from(life, (_,i) => i).sort((i,j) => life[i]-life[j]);
    assert.deepEqual(result.events, order);
    const page = new Faces(result);
    const at = [0, 1, 8, 23, frames - 1, frames, 17, 4];
    const counts = at.map((t) => page.countAt(t));
    assert.equal(page.live, null);
    for (const [i, t] of at.entries()) {
      page.seek(t);
      assert.equal(page.count, counts[i]);
      assert.equal(page.countAt(t), counts[i]);
    }
  }
});

test("lifetimes are half open with simultaneous births and deaths, including backwards seeks",async()=>{
  const f=new Faces(await decodePacket(packet(),limits));
  for(const t of [0,1,9,10,11,12,11,10,9,15,19,20,0,489,11,499]){
    f.seek(t);
    const expected=[];
    for(let i=0;i<f.life.length;i+=2)if(f.life[i]<=t&&t<f.life[i+1])expected.push(i/2);
    assert.equal(f.countAt(t),expected.length);
    assert.deepEqual([...f.bySlot.subarray(0,f.count)].sort(),expected);
  }
  const fixed=new Faces(await decodePacket(packet({life:[]}),limits));
  fixed.seek(499);
  assert.equal(fixed.count,1);
});

test("the changed index range is sufficient to update a device buffer after arbitrary jumps",()=>{
  let x=12;
  const rand=n=>((x=(Math.imul(1664525,x)+1013904223)>>>0)>>>4)%n;
  const n=1000;
  const life=new Uint32Array(n*2);
  for(let i=0;i<life.length;i+=2){life[i]=rand(180);life[i+1]=life[i]+1+rand(78);}
  const events=Uint32Array.from(life,(_,i)=>i).sort((a,b)=>life[a]-life[b]);
  const f=new Faces({indices:Uint32Array.from({length:n*3},(_,i)=>i),events,life});
  const gpu=new Uint32Array(f.indices.length);
  let version=0,t=0;
  for(let step=0;step<750;step++){
    t=step%61===0?rand(256):(256+t+rand(9)-4)%256;
    f.seek(t);
    if(version!==f.version){
      const lo=f.lo*3;
      gpu.set(f.live.subarray(lo,3*Math.min(f.hi,f.count)),lo);
      version=f.version;
    }
    const want=[];
    for(let i=0;i<n;i++)if(life[i*2]<=t&&life[i*2+1]>t)want.push(i);
    assert.deepEqual([...f.bySlot.subarray(0,f.count)].sort((a,b)=>a-b),want);
    for(let i=0;i<f.count;i++){
      assert.equal(f.byFace[f.bySlot[i]],i);
      for(let j=0;j<3;j++)assert.equal(gpu[i*3+j],f.bySlot[i]*3+j);
    }
  }
});

test("hidden and rigid tracks change atomically with the frame",async()=>{
  const m={bodies:[{animated:true},{animated:true},{}]};
  const clip=await decodePacket(compressed(new Uint32Array([0x314d4754,12,2,1,1]),
    new Float32Array(12),new Float32Array([1,0,0,7,0,1,0,0,0,0,1,0])),limits);
  assert.deepEqual(placements(m,clip,12).map(p=>p?.[3]??null),[null,null,0]);
  assert.deepEqual(placements(m,clip,13).map(p=>p?.[3]??null),[null,7,0]);
  assert.throws(()=>placements(m,clip,14));
});

test("bad vertices, packet boundaries, motion and index references never reach the GPU",async()=>{
  for(const raw of [packet({vertex:3}),packet({mat:9}),packet({life:[2,2]}),packet({life:[5,501]}),
      compressed(new Uint32Array([0x314d4754,10,4,1,9])),packet().slice(0,-1)]) {
    await assert.rejects(()=>decodePacket(raw,limits));
  }
  const m={version:1,frames:30,fps:30,window:30,bounds:[0,0,0,1,1,1],bodies:[{name:"tile"}],
    materials:[{name:"mat",color:"#111111",metal:.5,roughness:.1}],sizes:[82],motion:[-1],blocks:[[0]],chapters:[],cues:[]};
  const encode=o=>compressed(new TextEncoder().encode(JSON.stringify({...m,...o})));
  assert.deepEqual(await indexOfReplay(encode({})),m);
  assert.equal((await indexOfReplay(encode({lighting:"soft"}))).lighting,"soft");
  for(const changes of [{lighting:"missing"},{blocks:[[0,0]]},{blocks:[[1]]},{motion:[8]},{fps:0},{window:1},{cues:[[30,"end"]]}])
    await assert.rejects(()=>indexOfReplay(encode(changes)));
});

test("the ray hierarchy agrees with CPU face visibility at every frame, in either direction",async()=>{
  const f=new Faces(await decodePacket(packet(),limits));
  for(const w of [0,2,3,4,5,2,1]){
    const {base,tail}=replayPlan(limits,[f],w);
    const trees=buildIndex({base,tail,layout:layoutFor(2),limit:1<<20});
    for(let t=w*4;t<w*4+4;t++){
      f.seek(t);
      let visible=0;
      for(const bank of [trees.primary,trees.changes]){
        for(const {arrays,offsets} of bank?.chunks??[]){
          const {points,triangles,times}=arrays;
          assert.equal(points.length,12);
          for(let i=3;i<triangles.length;i+=4){
            const code=triangles[i]>>>8;
            const k=2*(code-1-offsets.times/8);
            if(!code||(times[k]<=t&&t<times[k+1]))visible++;
          }
        }
      }
      assert.equal(visible,f.count);
    }
  }
});
