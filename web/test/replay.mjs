import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { indexOfReplay, decodePacket, placements, Faces } from "../src/replay-codec.js";
import { buildReplayScene } from "../src/studio-worker.js";
import { ReplayLayer, singleMesh, rigidPlacement, floorBasis } from "../src/replay-layer.js";
import { readPacket } from "../src/replay-stream.js";
import { Replay } from "../src/replay.js";
import { StudioGPU } from "../src/studio-gpu.js";

test("waiting for a still distinguishes previews, completed rays and a budget fallback",()=>{
  const renderer=Object.assign(Object.create(StudioGPU.prototype),{triangles:1000,samples:6,traced:false});
  const replay=Object.assign(Object.create(Replay.prototype),{renderer,studio:true,presented:true,frame:4,wanted:4});
  assert.equal(replay.settled(),false);
  renderer.tooLarge=true;
  assert.equal(replay.settled(),true);
  renderer.tooLarge=false;
  renderer.traced=true;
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

test("a pending PNG does not capture a different seek or a later output",async(t)=>{
  let finish,ready=false;
  const old=globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame=callback=>{finish=callback;};
  t.after(()=>{if(old)globalThis.requestAnimationFrame=old;else delete globalThis.requestAnimationFrame;});
  const canvas={};
  const renderer={settled:()=>ready};
  const replay=Object.assign(Object.create(Replay.prototype),{renderer,canvas,studio:true,presented:true,frame:0,wanted:0});
  assert.equal(await replay.image(false),canvas);
  const waiting=replay.image(true);
  ready=true;
  replay.frame=replay.wanted=1;
  finish();
  assert.equal(await waiting,null);
  assert.equal(await replay.image(true),canvas);
  ready=false;
  const closing=replay.image(true);
  replay.closed=true;
  finish();
  assert.equal(await closing,null);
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
test("only invariant geometry and rigid poses qualify for an object-space hierarchy",()=>{
  const blocks=[[0,2],[0,2]];
  assert.equal(singleMesh({blocks,bodies:[{}]}),true);
  assert.equal(singleMesh({blocks,bodies:[{},{}]}),false);
  assert.equal(singleMesh({blocks:[[0,2],[0,3]],bodies:[{}]}),false);
  const pages=[{first:0,stop:10},{first:0,stop:10}];
  const m=Float32Array.from([0,-1,0,8, 1,0,0,2, 0,0,1,4]);
  assert.equal(rigidPlacement(pages,m,10),true);
  assert.equal(rigidPlacement(pages,null,10),false);
  assert.equal(rigidPlacement(pages,m,15),false);
  for(const change of [{events:new Uint32Array([0,1])},{first:1},{stop:8}]) {
    assert.equal(rigidPlacement([pages[0],{...pages[1],...change}],m,10),false);
  }
  for(const x of [-1,.95,1.0001]){
    const p=m.slice(); p[10]=x;
    assert.equal(rigidPlacement(pages,p,10),false);
  }
});

test("turntable floor coordinates follow translation and spin, a tilt or lift invalidates the height map",()=>{
  const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-5, [a,b].join(" != "));
  const bounds=[-100,-100,0,100,100,200];
  let key=null;
  // Inclined load with the contact plane fixed throughout the rotation.
  for(let j=0;j<120;j++){
    const theta=j*.15,c=Math.cos(theta),s=Math.sin(theta);
    const m=new Float32Array([c,-.8*s,.6*s,11*c, s,.8*c,-.6*c,11*s, 0,.6,.8,5]);
    const {key:k,axes}=floorBasis(m,bounds,256);
    if(!key)key=k;
    assert.deepEqual(k,key);
    const u=axes[3],v=axes[7];
    for(const [x,y,z] of [[5,10,15],[-16,-12,-20],[.42,.25,1.1]]){
      const dx=m[0]*x+m[1]*y+m[2]*z;
      const dy=m[4]*x+m[5]*y+m[6]*z;
      near(u*dx+v*dy,axes[0]*x+axes[1]*y+axes[2]*z);
      near(u*dy-v*dx,axes[4]*x+axes[5]*y+axes[6]*z);
    }
  }
  const m=Float32Array.from([1,0,0,0,0,1,0,0,0,0,1,5]);
  const flat=floorBasis(m,bounds,256).key;
  assert.notDeepEqual(key,flat);
  m[11]++;
  assert.notDeepEqual(floorBasis(m,bounds,256).key,flat);
  m[3]=2000;
  assert.equal(floorBasis(m,bounds,256),null);
});
test("cached surfaces require identical visible faces, model pose and camera",()=>{
  const cache = new ReplayLayer(4);
  const stock={page:{version:0,body:0,count:7,stop:500}};
  const cut={page:{version:1,body:0,count:5,events:[0],life:[12],cursor:0}};
  const tool={page:{version:0,body:1,count:2,stop:500}};
  const active=[stock,cut,tool], poses=new Float32Array(48), camera=new Float32Array(32);
  const run=(frame,list=active)=>cache.select(list,poses,camera,frame);
  assert.equal(run(1),null);
  poses[27]++;
  assert.deepEqual(run(2),{bake:[stock],live:[cut,tool]});
  poses[27]++; cut.page.version++; tool.page.count++;
  assert.deepEqual(run(3),{live:[cut,tool]});
  stock.page.count--;
  assert.ok(run(4).bake.includes(stock));
  stock.page.version++;
  assert.ok(run(5).bake.includes(stock));
  assert.equal(run(6,[cut,tool]),null);
  assert.ok(run(7).bake.includes(stock));
  poses[3]=1e-7;
  assert.equal(run(8),null);
  assert.ok(run(9).bake.includes(stock));
  camera[0]=.01;
  assert.equal(run(10),null);
  assert.ok(run(11).bake.includes(stock));
  cache.clear();
  assert.equal(run(12),null);
});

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
  }
});

test("lifetimes are half open with simultaneous births and deaths, including backwards seeks",async()=>{
  const f=new Faces(await decodePacket(packet(),limits));
  for(const t of [0,1,9,10,11,12,11,10,9,15,19,20,0,489,11,499]){
    f.seek(t);
    const expected=[];
    for(let i=0;i<f.life.length;i+=2)if(f.life[i]<=t&&t<f.life[i+1])expected.push(i/2);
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
  const gpu=new Uint32Array(f.live.length);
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

test("the Studio ray hierarchy contains only live triangles in world coordinates",async()=>{
  const f=new Faces(await decodePacket(packet(),limits));
  f.seek(11);
  const matrix=new Float32Array([1,0,0,19,0,1,0,2,0,0,1,-8,1,0,0,0,0,1,0,0,0,0,1,0]);
  const live=()=>[{matrix,vertices:f.vertices,indices:f.live.subarray(0,f.count*3)}];
  const tree=buildReplayScene(live(),1<<20);
  assert.deepEqual([...tree.bounds.slice(0,8)],[19,2,-8,-1,20,3,-8,3]);
  assert.equal(tree.points.length,12);
  assert.equal(buildReplayScene(live(),10),null);
  f.seek(20);
  assert.equal(buildReplayScene(live(),1<<20),null);
})
