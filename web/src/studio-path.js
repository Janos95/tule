import { pathShaders } from "./path-wgsl.js";

// Limit submitted work so a new frame can replace a view in progress.
// Every invalidation starts again at index zero. The display filter never
// writes to the sum used by subsequent samples or a raw PNG capture.
export const STUDIO_SAMPLES=32;
export const STUDIO_DELAY=105;

// A complete denoising pass can cost almost as much as a short path.
// Keep the queue shallow for interaction, independently of how frequently
// we repaint. The accumulated samples are identical at every presentation.
export function showSample(end,goal,sinceDisplay){
  return end<=2 || end===goal || sinceDisplay>=90;
}

// Estimate a time budget after four and eight samples. Finish each
// quadrant of the subpixel pattern. The short probes include presentation
// and filtering, and exclude waiting for the scene and shaders.
export function autoSamples(count, elapsed, limit=STUDIO_SAMPLES) {
  const estimate=850*count/Math.max(1,elapsed);
  return Math.max(count,Math.min(limit,4*Math.round(estimate/4)));
}

export async function traceFrame(path, current, onProgress, target=STUDIO_SAMPLES, start=0) {
  let goal=target||STUDIO_SAMPLES, i=start, chunk=1, displayed=-Infinity, elapsed=0;
  while(current()&&i<goal){
    const t=performance.now();
    const checkpoint=!target && i<8 ? Math.min(goal,i<4 ? 4:8) : goal;
    const end=Math.min(i+chunk,checkpoint);
    const show=showSample(end,checkpoint,t-displayed);
    for(let j=i;j<end;++j)path.draw(j,show&&j===end-1);
    await path.device.queue.onSubmittedWorkDone();
    if(!current())return;
    const done=performance.now(), dt=done-t;
    elapsed+=dt;
    if(!target && (end===4||end===8))goal=autoSamples(end,elapsed);
    if(show){
      displayed=done;
      onProgress(end);
    }
    chunk=end<4?1:Math.max(1,Math.min(6,Math.round(54*(end-i)/Math.max(1,dt))));
    i=end;
  }
}

// One frame belongs to one camera and one set of body transforms. A
// request for an export can extend a settled frame. Concurrent callers
// share the continuation, and the first camera change cancels both.
export class StudioFrame {
  constructor(path,current,progress) {
    this.path=path;
    this.current=current;
    this.progress=progress;
    this.samples=0;
    this.settled=false;
  }

  async render(target=0) {
    if (!this.current()) return false;
    this.settled=false;
    await traceFrame(this.path,this.current,n=>{
      this.samples=n;
      this.progress(n);
    },target,this.samples);
    return this.settled=this.current();
  }

  finish() {
    if (this.final) return this.final;
    if (!this.settled || !this.current()) return Promise.resolve(false);
    return this.final=this.render(STUDIO_SAMPLES);
  }
}

export async function studioDevice() {
  const adapter=await navigator.gpu?.requestAdapter();
  if (!adapter || adapter.info?.isFallbackAdapter) throw new Error("No accelerated WebGPU device");
  const size=Math.min(256<<20,adapter.limits.maxStorageBufferBindingSize,adapter.limits.maxBufferSize);
  return adapter.requestDevice({requiredLimits:{maxStorageBufferBindingSize:size}});
}

export function sceneBuffers(device, data) {
  const scene={};
  try {
    for (const [k,a] of Object.entries(data)) {
      if (a.byteLength>device.limits.maxStorageBufferBindingSize) throw new Error("Studio storage limit");
      const b=scene[k]=device.createBuffer({size:a.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
      device.queue.writeBuffer(b,0,a);
    }
    return scene;
  } catch(e) {
    for(const b of Object.values(scene)) b.destroy();
    throw e;
  }
}

export async function shader(device,code,label) {
  const m=device.createShaderModule({code,label});
  const errors=(await m.getCompilationInfo()).messages.filter(q=>q.type==="error");
  if(errors.length)throw new Error(label+" "+errors.map(q=>q.lineNum+" "+q.message).join("\n"));
  return m;
}
function group(d,p,resources) {
  const entries=Object.entries(resources).map(([k,resource])=>({binding:+k,resource}));
  return d.createBindGroup({layout:p.getBindGroupLayout(0),entries});
}

// The first four rays cover all four quadrants. The first eight each get
// their own row and column. Four small shifts stratify the 32-ray set.
const OFFSETS=[.5,-.5,-.5,1.5,-1.5,-1.5,1.5,.5];
const SUBPIXELS=[1,-3,-5,5,5,1,-3,-5,-1,3,7,-7,-7,-1,3,7];

export class StudioPath {
  constructor(device,context){
    this.device=device;
    this.ctx=context;
    this.params=new Float32Array(44);
    this.uniform=device.createBuffer({size:this.params.byteLength,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    this.denoise=true;
    this.bounces=5;
  }

  async init(assembly=false) {
    const d=this.device;
    const {trace,resolve}=pathShaders(assembly);
    const [r,f]=await Promise.all([shader(d,trace,"Studio paths"),shader(d,resolve,"Studio denoiser")]);
    const format=navigator.gpu.getPreferredCanvasFormat();
    [this.trace,this.floor,this.filter,this.spread,this.finish,this.expand,this.display]=await Promise.all([
      d.createComputePipelineAsync({layout:"auto",compute:{module:r,entryPoint:"integrate"}}),
      d.createComputePipelineAsync({layout:"auto",compute:{module:r,entryPoint:"floorLight"}}),
      d.createComputePipelineAsync({layout:"auto",compute:{module:f,entryPoint:"clean"}}),
      d.createComputePipelineAsync({layout:"auto",compute:{module:f,entryPoint:"spread"}}),
      d.createComputePipelineAsync({layout:"auto",compute:{module:f,entryPoint:"finish"}}),
      d.createComputePipelineAsync({layout:"auto",compute:{module:f,entryPoint:"expand"}}),
      d.createRenderPipelineAsync({layout:"auto",vertex:{module:f,entryPoint:"triangle"},
        fragment:{module:f,entryPoint:"show",targets:[{format}]}}),
    ]);
    return this;
  }

  reset() {
    this.set=this.floorSet=this.shared=this.filterSet=this.spreadSet=this.finishSet=this.expandSet=this.displaySet=null;
    this.radiance?.destroy();
    this.guide?.destroy();
    this.shadows?.destroy();
    this.light?.destroy();
    this.empty?.destroy();
    this.scene=null;
    this.width=0;
  }

  size(width,height) {
    if(width===this.width&&height===this.height)return;
    this.reset();
    const d=this.device;
    this.width=width;
    this.height=height;
    const pixels=()=>d.createBuffer({size:width*height*16,usage:GPUBufferUsage.STORAGE});
    this.radiance=pixels();
    this.guide=pixels();
    const texture=()=>d.createTexture({size:[width,height],format:"rgba16float",
      usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING});
    this.light=texture();
    this.empty=texture();
    this.shared={0:{buffer:this.uniform},4:{buffer:this.radiance},5:{buffer:this.guide}};
    this.filterSet=group(d,this.filter,{...this.shared,6:this.light.createView(),7:this.empty.createView()});
    this.spreadSet=group(d,this.spread,{...this.shared,6:this.empty.createView(),7:this.light.createView()});
    this.finishSet=group(d,this.finish,{...this.shared,6:this.light.createView(),7:this.empty.createView()});
    this.expandSet=group(d,this.expand,{...this.shared,6:this.empty.createView(),7:this.light.createView()});
    this.shadows=d.createBuffer({size:Math.ceil(width/4)*Math.ceil(height/4)*4,usage:GPUBufferUsage.STORAGE});
    this.displaySet=group(d,this.display,{...this.shared,7:this.empty.createView(),8:{buffer:this.shadows}});
  }

  replay(renderer,view) {
    const {values:u,width,height,scene,materials,atlas,sampler}=renderer;
    this.size(width,height);
    if(this.scene!==scene){
      this.scene=scene;
      const {points,triangles:faces,bounds:boxes}=scene;
      this.floorSet=group(this.device,this.floor,{0:{buffer:this.uniform},6:{buffer:points},7:{buffer:faces},8:{buffer:boxes},9:{buffer:this.shadows}});
      this.set=group(this.device,this.trace,{...this.shared,1:{buffer:materials},11:{buffer:renderer.poses},2:atlas.createView(),3:sampler,
        6:{buffer:points},7:{buffer:faces},8:{buffer:boxes}});
    }
    const v=this.params;
    v.set(u.subarray(0,20));
    const distance=.5*u[15];
    for(let i=0;i<3;i++)v[i]=view.target[i]+view.eye[i]*distance;
    v[19]=0;
    v[22]=u[22];
    v[23]=u[19];
    v[27]=u[31];
    v.set(u.subarray(32,48),28);
  }

  assembly(scene,matrix,frame,fov,width,height,projection) {
    this.size(width,height);
    if(this.scene!==scene){
      this.scene=scene;
      const {points,triangles:faces,bounds:boxes}=scene;
      this.floorSet=group(this.device,this.floor,{0:{buffer:this.uniform},6:{buffer:points},7:{buffer:faces},8:{buffer:boxes},9:{buffer:this.shadows}});
      this.set=group(this.device,this.trace,{...this.shared,1:{buffer:scene.materials},
        6:{buffer:points},7:{buffer:faces},8:{buffer:boxes}});
    }
    const p=this.params;
    p.fill(0);
    for(let i=0;i<3;++i)p[i]=(matrix[12+i]-frame[i])/frame[3];
    p[3]=1/350;
    p.set(matrix.slice(0,12),4);
    p[15]=Math.max(4,Math.hypot(p[0],p[1],p[2])+3);
    p[16]=width;p[17]=height;p[18]=2*Math.tan(Math.PI*fov/360)/height;p[19]=1;
    // A docked sidebar can shift the projection away from canvas centre.
    if (projection) {
      p[18]=2/(height*projection[5]);
      p[35]=width*.5*projection[8];
      p[39]=-height*.5*projection[9];
    }
    p[23]=1;
    p[31]=frame[3];
  }

  draw(index,show=true,trace=true) {
    // A capture can land between submission and the progress callback.
    // Redisplay the most recent sum, including samples already in the queue.
    if (trace) this.submitted=index;
    else index=this.submitted;
    const p=this.params;
    p[20]=this.bounces;p[21]=+this.denoise;
    p[24]=index;
    const j=2*(index%8),k=2*(Math.floor(index/8)%4),block=Math.floor(index/32);
    p[25]=(SUBPIXELS[j]/16+OFFSETS[k]/32+block*.754877666+.5)%1-.5;
    p[26]=(SUBPIXELS[j+1]/16+OFFSETS[k+1]/32+block*.569840296+.5)%1-.5;
    const d=this.device;
    d.queue.writeBuffer(this.uniform,0,p);
    const enc=d.createCommandEncoder();
    const dispatch=(pipeline,set,tile=8)=>{
      const pass=enc.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,set);
      pass.dispatchWorkgroups(Math.ceil(this.width/tile),Math.ceil(this.height/tile));
      pass.end();
    };
    if(trace){dispatch(this.trace,this.set);dispatch(this.floor,this.floorSet,32);}
    if(show){
      if(this.denoise){dispatch(this.filter,this.filterSet);dispatch(this.spread,this.spreadSet);dispatch(this.finish,this.finishSet);dispatch(this.expand,this.expandSet);}
      const view=this.ctx.getCurrentTexture().createView();
      const pass=enc.beginRenderPass({colorAttachments:[{view,loadOp:"clear",storeOp:"store"}]});
      pass.setPipeline(this.display);
      pass.setBindGroup(0,this.displaySet);
      pass.draw(3);pass.end();
    }
    d.queue.submit([enc.finish()]);
  }

  dispose() {
    this.reset();
    this.uniform.destroy();
  }
}
