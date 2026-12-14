// No GPU or network required. Walk the same packed node/face layout as the
// WebGPU shader and check the full set of triangles, even coincident ones.
import assert from "node:assert/strict";
import test from "node:test";
import { buildBank } from "../src/studio-worker.js";
import { instanceTree, layoutFor, writePose } from "../src/studio-index.js";
import { inspect } from "./trace-layout.js";
import { assemblyPose } from "../src/studio.js";

const empty={points:0,triangles:0,bounds:0,times:0};
function build(parts,limit=1<<24) {
  const {roots,chunks}=buildBank({range:[0,1],groups:[{body:0,parts}]},empty,limit);
  return {roots,...chunks[0].arrays};
}

function part(n, shift = 0, spacing = (k) => k) {
  const positions = new Float32Array(9 * n);
  const normals = new Float32Array(positions.length);
  const indices = Uint32Array.from({ length: 3 * n }, (_, i) => i);
  for (let i = 0; i < n; i++) {
    const x = spacing(i);
    positions.set([x, 0, 0, x + 1, 0, 0, x, 0, 1], i * 9);
    normals.set([0, -1, 0, 0, -1, 0, 0, -1, 0], i * 9);
  }
  // A quarter turn around Z, then a translation.
  return {
    positions,
    normals,
    indices,
    transform: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, shift, 0, 0, 1],
  };
}

test("CAD copies share a local hierarchy while their world bounds move independently",()=>{
  const a=part(1,3),b=part(1,5);
  const frame=[1,0,-1,8];
  const input={range:[0,1],groups:[{instances:[0,1],parts:[a]}]};
  const {chunks,roots}=buildBank(input,layoutFor(2),1<<20);
  assert.equal(chunks.length,1);
  const {points,triangles}=chunks[0].arrays;
  assert.deepEqual([...points.slice(0,3)],[0,0,0]);
  assert.equal(new Uint32Array(points.buffer)[3],(-32767<<16)>>>0);
  assert.deepEqual([...triangles],[0,1,2,0]);
  assert.deepEqual([...a.indices],[0,1,2]);
  const poses=new Float32Array(48),world=new Float32Array(64);
  writePose(poses,0,assemblyPose(a.transform,frame));
  writePose(poses,1,assemblyPose(b.transform,frame));
  assert.equal(instanceTree(roots,poses,[1,1],world),3);
  const links=new Uint32Array(world.buffer);
  assert.equal(links[3],3);
  assert.equal(links[11],0x80000000);
  assert.equal(links[19],0x80000001);
  assert.equal(links[15],links[23]);
  assert(Math.abs(world[0]-.25)<1e-5&&Math.abs(world[4]-.5)<1e-5);
  assert(Math.abs(world[2]-.125)<1e-5&&Math.abs(world[6]-.25)<1e-5);
  poses[27]=-2;
  assert.equal(instanceTree(roots,poses,[0,1],world),1);
  assert.equal(links[3],0x80000001);
  assert(Math.abs(world[0]+2)<1e-5);
  assert.equal(instanceTree(roots,poses,[0,0],world),0);
});

test("unit and skewed instance bounds have valid stackless escape offsets",()=>{
  const count=500;
  const {roots}=buildBank({range:[0,1],groups:[{instances:Array.from({length:count},(_,i)=>i),parts:[part(1)]}]},layoutFor(count),1<<20);
  const poses=new Float32Array(24*count),world=new Float32Array(32*count),visible=roots.map(r=>r.body%5!==4);
  for(let i=0;i<count;i++)writePose(poses,i,[1,0,0,i%2?1.04**i:0, 0,1,0,0, 0,0,1,0]);
  const end=instanceTree(roots,poses,visible,world),seen=[];
  function check(i,parent){
    const box=world.slice(8*i,8*i+8);
    if(parent)for(let d=0;d<3;d++){
      assert(parent[d]<=box[d]&&box[4+d]<=parent[4+d]);
    }
    const link=new Uint32Array(box.buffer)[3];
    if(link>=0x80000000){seen.push(link&0x7fffffff);return i+1;}
    const stop=check(check(i+1,box),box);
    assert.equal(stop,link);
    return stop;
  }
  assert.equal(check(0),end);
  assert.deepEqual(seen.sort((a,b)=>a-b),roots.filter(r=>visible[r.body]).map(r=>r.body));
});

test("packed BVH preserves every triangle with shared, coincident and highly skewed bounds", () => {
  const parts = [part(8193, 0, () => 0), part(2109, -2, (k) => k * k), part(2201, 2, (k) => 1.01 ** k)];
  const expected = parts.reduce((s, p) => s + p.indices.length / 3, 0);
  const data=build(parts);
  const { points, bounds, triangles } = data;
  assert.equal(points.length,expected*3*4);
  assert.equal(triangles.length,expected*4);
  assert.equal(data.times.length,0);
  assert.equal(bounds.length%8,0);
  assert.equal(inspect(data,data.roots).length,expected);
  const first=new Set();
  for(let i=0;i<triangles.length;i+=4)first.add(triangles[i]);
  assert.equal(first.size,expected);
});

test("bad geometry and over-budget inputs never reach a GPU buffer", () => {
  const invalid=part(1);
  invalid.indices[2]=3;
  assert.throws(()=>build([invalid]),/vertex index/);
  invalid.indices[2]=2;
  invalid.positions[1]=Infinity;
  assert.throws(()=>build([invalid]),/vertex/);
  assert.throws(()=>build([part(1000)],4096),/budget/);
  assert.throws(()=>build([part(4096,0,()=>1)]),/Overlapping/);
  for(const n of [0,8001,-1,NaN,1.5])assert.throws(()=>layoutFor(n),/body count/);
});
