// Renderer contracts that do not require WebGPU or a browser.
import assert from "node:assert/strict";
import test from "node:test";
import { Matrix4, PerspectiveCamera, Vector3 } from "three";
import { replaySpace, replayMatrix, MotionScale } from "../src/replay-layer.js";
import { StudioPath, StudioFrame, autoSamples, traceFrame, STUDIO_SAMPLES } from "../src/studio-path.js";

const base = [0,-1,0,10, 1,0,0,-3, 0,0,1,2];
const I = [1,0,0,0, 0,1,0,0, 0,0,1,0];
const pages = [{body:0,count:4},{body:1,count:3},{body:2,count:30},{body:1,count:2}];

test("motion resolution responds to sustained slow frames and always returns to full size",()=>{
  const r = new MotionScale();
  for(let i=0;i<36;i++)r.frame(i*16);
  assert.deepEqual(r.size(1920,1080),[1920,1080]);
  r.frame(603);
  assert.equal(r.scale,1);
  for(let i=0;i<22;i++)r.frame(637+i*34);
  assert.equal(r.scale,.5);
  assert.deepEqual(r.size(320,240),[320,240]);
  assert.deepEqual(r.size(2560,1440),[1280,720]);
  r.reset();
  assert.deepEqual(r.size(2560,1440),[2560,1440]);
});

test("hierarchy placement uses the largest visible rigid body, summing all of its pages", () => {
  assert.equal(replaySpace(pages,[I,base,null]).body, 1);
  assert.equal(replaySpace([], [base]), null);
  assert.equal(replaySpace(pages, [null,null,null]), null);
  for (const transform of [[2,...I.slice(1)],[-1,...I.slice(1)],[1,.001,...I.slice(2)],[1,0,0,Infinity,...I.slice(4)]]) {
    assert.equal(replaySpace(pages,[I,transform,null]),null);
  }
});

test("transformed points and normals still reach the original world coordinates", () => {
  const scaled = [2,0,0,12, 0,.5,0,1, 0,0,-1,4];
  const normal = [.5,0,0,0, 0,2,0,0, 0,0,-1,0];
  const poses = [scaled,base,null];
  const space = replaySpace(pages,poses);
  const packed = Float32Array.from([...scaled,...normal,...base,0,-1,0,0,1,0,0,0,0,0,1,0]);
  const before = packed.slice();
  const xform = (m,p,w) => [0,4,8].map(i=>m[i]*p[0]+m[i+1]*p[1]+m[i+2]*p[2]+m[i+3]*w);
  for (let body=0;body<=1;body++) {
    const local = replayMatrix(packed,body,space);
    const world = replayMatrix(packed,body,null);
    if (body===1) assert.deepEqual([...local],[...I,...I]);
    for (const w of [1,0]) {
      const start = w?0:12;
      const p = [-2,3.5,7];
      const target = xform(world.slice(start),p,w);
      assert.deepEqual(xform(base,xform(local.slice(start),p,w),w),target);
    }
  }
  assert.deepEqual(before,packed);
});

test("CAD rays agree with Three.js for asymmetric viewports and scaled drawing buffers", () => {
  // Supply an existing scene to isolate camera packing from GPU allocations.
  const scene = {};
  const path = {size(){},scene,params:new Float32Array(44)};
  const cam = new PerspectiveCamera(32,16/9,.1,10000);
  cam.position.set(-100,-114,50);
  cam.up.set(0,0,1);
  cam.lookAt(10,12,3);
  cam.updateMatrixWorld();
  const w=1280,h=720;
  for (const [x,y] of [[-131,50],[0,0],[130,-12]]) {
    cam.setViewOffset(1920,1080,x,y,1920,1080);
    StudioPath.prototype.assembly.call(path,scene,cam.matrixWorld.elements,[10,12,0,100],
      cam.fov,w,h,cam.projectionMatrix.elements);
    const p = path.params;
    assert.deepEqual([...p.slice(32,35)],[0,0,0]);
    for (const [u,v] of [[.5,.5],[w-1,h-1],[w/2,h/2]]) {
      const dir = new Vector3((u-w/2+p[35])*p[18],-(v-h/2+p[39])*p[18],-1)
        .transformDirection(new Matrix4().fromArray(cam.matrixWorld.elements));
      const ref = new Vector3(2*u/w-1,1-2*v/h,.5).unproject(cam).sub(cam.position).normalize();
      assert(dir.distanceTo(ref)<1e-6);
    }
  }
});

test("progress only counts completed GPU work and a cancelled frame cannot report another sample", async () => {
  const submitted=[], progress=[];
  let valid=true, finished=0;
  const path = {
    draw(i,show){submitted.push([i,show]);},
    device:{queue:{async onSubmittedWorkDone(){if(++finished===2)valid=false;}}},
  };
  await traceFrame(path,()=>valid,n=>progress.push(n));
  assert.deepEqual(submitted,[[0,true],[1,true]]);
  assert.deepEqual(progress,[1]);
  submitted.length=progress.length=0;
  await traceFrame(path,()=>true,n=>progress.push(n));
  assert.deepEqual(submitted.map(([i])=>i),Array.from({length:STUDIO_SAMPLES},(_,i)=>i));
  assert.deepEqual(progress,submitted.filter(([,show])=>show).map(([i])=>i+1));
  assert.equal(progress.at(-1),STUDIO_SAMPLES);
});

test("the automatic sample budget stays stratified and includes work already finished",()=>{
  assert.equal(autoSamples(4,1),32);
  assert.equal(autoSamples(4,165),20);
  assert.equal(autoSamples(4,775),4);
  assert.equal(autoSamples(8,1180),8);
  assert.equal(autoSamples(8,421),16);
  for(let t=0;t<=1750;++t){
    for(const n of [4,8]){
      const goal=autoSamples(n,t);
      assert(goal>=n && goal<=STUDIO_SAMPLES && goal%4===0);
    }
  }
});

test("an export continues exactly once from the last settled ray and cancels on a new camera",async()=>{
  const submitted=[],progress=[];
  let valid=true;
  const path={
    draw(index){submitted.push(index)},
    device:{queue:{async onSubmittedWorkDone(){}}},
  };
  const make=()=>new StudioFrame(path,()=>valid,n=>progress.push(n));
  const first=make();
  await first.render(8);
  assert(first.settled);
  assert.deepEqual(await Promise.all([first.finish(),first.finish()]),[true,true]);
  assert(first.settled);
  assert.equal(progress.at(-1),32);
  assert.deepEqual(submitted,Array.from({length:32},(_,i)=>i));
  const next=make();
  await next.render(4);
  const stop=next.finish();
  valid=false;
  assert(!await stop);
  assert.equal(progress.at(-1),4);
  assert(!next.settled);
});
