import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "./trace-layout.js";
import { replayPlan } from "../src/replay-index.js";
import { SceneIndex, layoutFor } from "../src/studio-index.js";
import { buildIndex } from "../src/studio-worker.js";
import { radixOrder, spatialOrder } from "../src/radix-order.js";

test("radix sorting is stable across full unsigned values",()=>{
  const keys=Uint32Array.of(0xffffffff,80,0,103,0xffffffff,0x80000000,80,0);
  const ids=Uint32Array.of(7,5,6,3,4,2,1,0);
  const expected=ids.slice().sort((a,b)=>keys[a]-keys[b]);
  for(const bits of [10,12]){
    const out=radixOrder(keys,ids.slice(),0xffffffff,bits);
    assert.deepEqual(out,expected);
  }
});

test("Morton codes retain coincident points and handle zero extent",()=>{
  const rows=[[17,49,66],[17,19,-5],[-2,49,-5],[-2,19,-5],[-2,19,66],[17,49,66]];
  const original=Float32Array.from(rows.flat());
  const ids=Uint32Array.of(0,1,2,3,4,5);
  const keys=spatialOrder(original,ids);
  assert.deepEqual([...ids],[3,1,2,4,0,5]);
  assert.deepEqual([...keys],[0,0x09249249,0x12492492,0x24924924,0x3fffffff,0x3fffffff]);
  const flat=spatialOrder(original.fill(1),ids);
  assert.deepEqual([...flat],[0,0,0,0,0,0]);
  assert.deepEqual([...ids],[3,1,2,4,0,5]);
});

const meta={fps:60,window:10,frames:450};
const limit=4<<20;
function mesh(body,count,first=0,stop=meta.frames){
  const vertices=new Uint8Array(count*3*20);
  const points=new Float32Array(vertices.buffer), packed=new Int16Array(vertices.buffer);
  const indices=Uint32Array.from({length:count*3},(_,i)=>i);
  for(let i=0;i<indices.length;i++){
    points.set([(i/3|0)*2+(i%3===1?1:0),i%3===2?1:0,body],5*i);
    packed[10*i+8]=32767;
    packed[10*i+9]=body%3;
  }
  return {vertices,indices,body,first,stop};
}

test("replay reuse requires identical packet objects and a valid time interval",()=>{
  const fixed=mesh(0,10),plate=mesh(1,6,0,400),cut=mesh(1,3,10,14);
  const first=replayPlan(meta,[fixed,plate,cut],1);
  assert.equal(first.key.pages.size,2);
  assert.equal(first.base.groups.length,2);
  assert.deepEqual(first.base.range,[0,160]);
  assert.deepEqual(first.tail.range,[10,20]);
  const next=replayPlan(meta,[plate,fixed],2,first.key);
  assert.equal(first.key,next.key);
  assert.equal(next.base,null);
  assert.equal(next.tail,null);
  assert(replayPlan(meta,[{...fixed},plate],2,first.key).base);
  assert(replayPlan(meta,[fixed],2,first.key).base);
  const future=replayPlan(meta,[fixed,plate],16,next.key);
  assert(future.base);
  assert(replayPlan(meta,[fixed,plate],15,future.key).base);
  const last=replayPlan(meta,[fixed],44);
  assert.deepEqual(last.base.range,[320,450]);
  assert.equal(replayPlan(meta,[fixed],0,last.key).base,null);
});

function mockDevice(t){
  const usage=globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage={STORAGE:1,COPY_DST:2,COPY_SRC:4};
  t.after(()=>{ if(usage)globalThis.GPUBufferUsage=usage;else delete globalThis.GPUBufferUsage; });
  const writes=[],copies=[];
  return {limits:{maxStorageBufferBindingSize:limit},writes,copies,
    createBuffer:({size})=>({size,data:new Uint8Array(size),destroy(){this.destroyed=true;}}),
    createCommandEncoder:()=>({
      copyBufferToBuffer(src,i,dst,j,n){
        copies.push([src,dst,n]);
        assert(!src.destroyed&&!dst.destroyed);
        dst.data.set(src.data.subarray(i,i+n),j);
      },
      finish(){}
    }),
    queue:{submit(){},writeBuffer:(buffer,start,a,begin=0,len=a.length)=>{
      writes.push([buffer,start,len*a.BYTES_PER_ELEMENT]);
      const chunk=a.subarray(begin,begin+len);
      buffer.data.set(new Uint8Array(a.buffer,chunk.byteOffset,chunk.byteLength),start);
    }}};
}
function contents(index){
  const out=index.scene;
  const uploaded={points:new Float32Array(out.points.data.buffer),triangles:new Uint32Array(out.triangles.data.buffer),bounds:new Float32Array(out.bounds.data.buffer)};
  return inspect(uploaded,index.active.roots);
}

test("partial uploads agree with fresh builds through forward, empty, reversed and growing windows",t=>{
  const device=mockDevice(t);
  const index=new SceneIndex(device,5);
  const stock=[mesh(4,76),mesh(4,32)], tool=mesh(3,12,10,20);
  let key;
  for(const edit of [[tool],[mesh(1,29,10,20),mesh(4,13,10,20)],[],[mesh(4,1,10,20)],[mesh(3,23500,10,20)],[tool]]){
    const pages=[...stock,...edit];
    const plan=replayPlan(meta,pages,1,key);
    const layout=key?index.active.base.offsets:index.layout;
    const result=buildIndex({...plan,layout,limit});
    device.writes.length=0;
    index.activate(result);
    if(key){
      for(const [buffer,start] of device.writes){
        const name=Object.keys(index.scene).find(k=>index.scene[k]===buffer);
        assert(start>=layout[name]);
      }
    }
    key=plan.key;
    const fresh=new SceneIndex(device,5);
    fresh.activate(buildIndex({...replayPlan(meta,pages,1),layout:layoutFor(5),limit}));
    assert.deepEqual(contents(index),contents(fresh));
    fresh.dispose();
  }
  assert(device.copies.length>=1);
  for(const [src,dst] of device.copies){assert(src.destroyed);assert(!dst.destroyed);}
  const before=contents(index);
  const offsets={...index.active.base.offsets,points:limit+16};
  assert.throws(()=>index.activate({changes:{offsets}}),/storage limit/);
  assert.deepEqual(contents(index),before);
  index.dispose();
  assert(index.poses.destroyed);
});

test("invisible instances and an empty window produce no stale instance hits",t=>{
  const device=mockDevice(t);
  const index=new SceneIndex(device,2);
  const plans=replayPlan(meta,[mesh(0,7),mesh(1,2,0,10)],0);
  index.activate(buildIndex({...plans,layout:index.layout,limit}));
  const m=[1,0,0,0,0,1,0,0,0,0,1,0];
  assert.equal(index.update([m,m]),3);
  assert.equal(index.update([null,m]),1);
  assert.equal(new Uint32Array(index.world.buffer)[3],0x80000001);
  assert.equal(index.update([null,null]),0);
  assert.throws(()=>index.update([m]),/count/);
  index.activate(buildIndex({...replayPlan(meta,[],1),layout:index.layout,limit}));
  assert.equal(index.update([m,m]),0);
  index.dispose();
});
