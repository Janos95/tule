import assert from "node:assert/strict";
import test from "node:test";
import { Faces } from "../src/replay-codec.js";
import { canRetain, fixedPages, joinTrees, uploadTrees } from "../src/replay-index.js";
import { buildReplayScene } from "../src/studio-worker.js";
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

const meta={fps:60,window:240,frames:1000};
const space={body:4};
const limit=2<<20;

test("retained packets match identities, lifetime cursors and active counts",()=>{
  const fixed=new Faces({first:0,stop:1000,body:4,indices:new Uint32Array(27)});
  const edits=new Faces({first:0,stop:1000,body:4,indices:new Uint32Array([0,1,2,3,4,5]),
    life:new Uint32Array([0,450,450,1000]),events:new Uint32Array([0,1,2,3])});
  const tool={body:2,count:2};
  const pages=[fixed,edits,tool];
  const seek=t=>{fixed.seek(t);edits.seek(t)};
  seek(250);
  assert.equal(fixedPages(pages,space,12,meta),null);
  assert.equal(fixedPages(pages,null,12,meta,1),null);
  assert.equal(fixedPages(pages,space,30,meta,1),null);
  const keep=fixedPages(pages,space,12,meta,1);
  assert.equal(keep.triangles,10);
  seek(300);
  assert(canRetain(keep,[edits,fixed]));
  assert(!canRetain(keep,[fixed,{...edits},tool]));
  seek(405);
  const near=fixedPages(pages,space,12,meta,1);
  assert.equal(near.triangles,9);
  seek(450);
  assert.equal(edits.count,1);
  assert(!canRetain(keep,pages));
  assert(canRetain(near,pages));
  seek(300);
  assert(canRetain(keep,pages));
  seek(1000);
  assert(!canRetain(keep,pages));
});

function mesh(body,count,x){
  const vertices=new Uint8Array(count*3*20);
  const points=new Float32Array(vertices.buffer), packed=new Int16Array(vertices.buffer);
  const indices=Uint32Array.from({length:count*3},(_,i)=>i);
  for(let i=0;i<indices.length;i++){
    points.set([(i/3|0)*2+(i%3===1?1:0),i%3===2?1:0,body],5*i);
    packed[10*i+8]=32767;
    packed[10*i+9]=body%3;
  }
  const sign=body===3?-1:1;
  return {vertices,indices,body,matrix:[sign,0,0,x,0,1,0,0,0,0,1,0,sign,0,0,0,0,1,0,0,0,0,1,0]};
}

// Traverse exactly the child, leaf and vertex offsets used by WGSL. Check
// that every live triangle, including its material and vertex normals, is
// reachable once, with the entire triangle inside all its ancestors.
function reachable({points,triangles,bounds}){
  const vertices=new Uint32Array(points.buffer);
  const result=[],visited=new Set();
  function visit(i,parent){
    assert(!visited.has(i));
    visited.add(i);
    const node=bounds.subarray(i*8,i*8+8);
    assert.equal(node.length,8);
    if(parent)for(let j=0;j<3;j++){
      assert(node[j]>=parent[j] && node[j+4]<=parent[j+4]);
    }
    if(node[3]>=0){
      visit(i+1,node);visit(node[7],node);return;
    }
    for(let j=0;j<node[7];j++){
      const k=4*(-1-node[3]+j),row=[triangles[k+3]];
      for(let m=0;m<3;m++){
        const v=4*triangles[k+m];
        for(let d=0;d<3;d++)assert(node[d]<=points[v+d] && points[v+d]<=node[4+d]);
        row.push(...vertices.subarray(v,v+4));
      }
      result.push(row.join(","));
    }
  }
  visit(0);
  return result.sort();
}

test("partial uploads match fresh builds across forward, empty, reversed and oversize changes", t=>{
  const usage=globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage={STORAGE:1,COPY_DST:2};
  t.after(()=>{ if(usage)globalThis.GPUBufferUsage=usage;else delete globalThis.GPUBufferUsage; });
  const writes=[];
  const device={limits:{maxStorageBufferBindingSize:limit},
    createBuffer:({size})=>({size,data:new Uint8Array(size)}),
    queue:{writeBuffer:(buffer,start,a)=>{
      writes.push([buffer,start,a.byteLength]);
      buffer.data.set(new Uint8Array(a.buffer,a.byteOffset,a.byteLength),start);
    }}};
  const stock=[mesh(4,76,5),mesh(4,32,-32)];
  const tool=mesh(3,12,32);
  let buffers,layout;
  for(const edit of [[tool],[mesh(1,29,20),mesh(4,13,-50)],[],[mesh(4,1,0)],[tool]]){
    const data=joinTrees(layout?null:buildReplayScene(stock,limit),edit.length?buildReplayScene(edit,limit):null,layout);
    writes.length=0;
    const out=uploadTrees(device,data,buffers);
    if(layout){
      assert.equal(out,buffers);
      for(const [buffer,start,bytes] of writes){
        const key=Object.keys(out).find(k=>out[k]===buffer);
        assert(start>=layout[key] || (key==="bounds"&&start===0&&bytes===32));
      }
    }
    buffers=out;layout=data.layout;
    const uploaded={points:new Float32Array(out.points.data.buffer),triangles:new Uint32Array(out.triangles.data.buffer),bounds:new Float32Array(out.bounds.data.buffer)};
    assert.deepEqual(reachable(uploaded),reachable(buildReplayScene([...stock,...edit],limit)));
  }
  const large=joinTrees(null,buildReplayScene([tool],limit),layout);
  large.tail.bounds=new Float32Array(limit/4);
  writes.length=0;
  assert.equal(uploadTrees(device,large,buffers),null);
  assert.equal(writes.length,0);
});
