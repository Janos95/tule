import * as THREE from "three";
import { ReplayLayer, singleMesh, rigidPlacement, floorBasis, replaySpace, replayMatrix, MotionScale } from "./replay-layer.js";
import { geometry, ground, blur, moving, present, accumulate } from "./replay-wgsl.js";
import { fixedPages, canRetain, uploadTrees } from "./replay-index.js";

import { StudioPath, studioDevice, sceneBuffers, shader as moduleOf, StudioFrame, STUDIO_DELAY } from "./studio-path.js";

const PREVIEW_SAMPLES = 6;

// A measured response for each finish. Other projects can tint the metal or
// use ordinary painted surfaces with the same lighting and shadow passes.
export function finishTable(meta) {
  const t = new Float32Array(meta.materials.length * 8);
  const samples = ["Aluminium","Fixture","Ground steel","Titanium nitride","Black oxide","Hardened steel"];
  meta.materials.forEach((m, i) => {
    const which = samples.indexOf(m.finish === undefined ? m.name : m.finish);
    const color = /^#[a-f0-9]{6}$/i.test(m.color) ? m.color : "#acb5be";
    const rgb = [1,3,5].map((j) => parseInt(color.slice(j,j+2),16) / 255);
    const ref = which >= 0 ? which : m.roughness < .25 ? 2 : 0;
    const shade = which >= 0 ? [1,1,1] : rgb.map((c) => c * (1 + m.metal * .245));
    t.set([...shade, 1, ref, which >= 0 ? 1 : m.metal, m.roughness, +(which === 0)], i * 8);
  });
  return t;
}

export async function studioAtlas(meta) {
  const url = new URL(meta.lighting==="soft" ? "./studio-soft.png" : "./studio-metals.png", import.meta.url);
  const r = await fetch(url);
  if (!r.ok) throw new Error("Studio lighting could not be loaded");
  return createImageBitmap(await r.blob(), { colorSpaceConversion: "none" });
}

const layout = {
  arrayStride: 20, stepMode: "vertex",
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "sint16x4" },
  ],
};

export class StudioGPU {
  static async create(canvas, meta, lost) {
    const device = await studioDevice();
    const result = new StudioGPU(device, canvas, meta);
    const fail = (e) => { if (!result.closed) lost(e.message || "WebGPU device lost"); };
    device.lost.then(fail);
    device.addEventListener("uncapturederror", (e) => fail(e.error));
    try {
      await result.init();
      return result;
    } catch (e) {
      result.dispose();
      throw e;
    }
  }

  constructor(device, canvas, meta) {
    this.device = device;
    this.canvas = canvas;
    this.meta = meta;
    this.kind = "WebGPU";
    this.studio = true;
    this.cache = new Map();
    this.textures = [];
    this.matrices = new Float32Array(meta.bodies.length * 24);
    this.values = new Float32Array(56);
    this.single = singleMesh(meta);
    this.rigid = false;
    const b = meta.bounds;
    this.scale = Math.max(.0001, b[3]-b[0], b[4]-b[1], b[5]-b[2]);
    this.aspect = 1;
    this.frame = -1;
    this.closed = false;
    this.samples = 0;
    this.inFlight = 0;
    this.layer = new ReplayLayer();
    this.motion = new MotionScale();
  }

  buffer(size, flags, data) {
    const b = this.device.createBuffer({ size, usage: flags | GPUBufferUsage.COPY_DST });
    if (data) this.device.queue.writeBuffer(b, 0, data);
    return b;
  }

  async init() {
    const d = this.device;
    const modules = await Promise.all([moduleOf(d, geometry, "Studio surface"), moduleOf(d, ground, "Studio floor"),
      moduleOf(d, moving, "Studio light"), moduleOf(d, present, "Studio output"), studioAtlas(this.meta),
      moduleOf(d,accumulate,"Studio accumulate"),moduleOf(d,blur,"Studio shadows")]);
    const [geo, floor, light, screen, image, post, filter] = modules;
    const format = navigator.gpu.getPreferredCanvasFormat();
    const faces = { layout:"auto", primitive:{topology:"triangle-list", cullMode:"none"},
      depthStencil:{format:"depth32float",depthWriteEnabled:true,depthCompare:"less"} };
    const max = {operation:"max",srcFactor:"one",dstFactor:"one"};
    const compute = (module, entryPoint) => d.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint}});
    [this.draw, this.shadow, this.floor, this.shade, this.present, this.post, this.preview, this.antialias, this.blurX, this.blurY] = await Promise.all([
      d.createRenderPipelineAsync({ ...faces, vertex:{module:geo,entryPoint:"draw",buffers:[layout]},
        fragment:{module:geo,entryPoint:"surface",targets:[{format:"rgba16float"},{format:"rgba16float"}]} }),
      d.createRenderPipelineAsync({ layout:"auto", vertex:{module:geo,entryPoint:"shadow",buffers:[layout]},
        fragment:{module:geo,entryPoint:"footprint",targets:[{format:"rg16float",blend:{color:max,alpha:max}}]} }),
      compute(floor, "project"), compute(light, "light"),
      d.createRenderPipelineAsync({ layout:"auto", vertex:{module:screen,entryPoint:"quad"},
        fragment:{module:screen,entryPoint:"show",targets:[{format}]} }),
      compute(post, "accumulate"), compute(light, "preview"),
      d.createRenderPipelineAsync({ layout:"auto", vertex:{module:screen,entryPoint:"quad"},
        fragment:{module:screen,entryPoint:"antialias",targets:[{format}]} }),
      compute(filter,"horizontal"), compute(filter,"vertical"),
    ]);
    this.sampler = d.createSampler({minFilter:"linear",magFilter:"linear"});
    const finishes = finishTable(this.meta);
    this.materials = this.buffer(finishes.byteLength, GPUBufferUsage.STORAGE, finishes);
    this.uniform = this.buffer(this.values.byteLength, GPUBufferUsage.UNIFORM);
    this.poses = this.buffer(this.matrices.byteLength, GPUBufferUsage.STORAGE);
    this.atlas = d.createTexture({ size:[image.width,image.height], format:"rgba8unorm",
      usage:GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    d.queue.copyExternalImageToTexture({source:image},{texture:this.atlas},[image.width,image.height]);
    image.close();
    this.geo = this.bind(this.draw,[{buffer:this.uniform},{buffer:this.poses}]);
    this.lightSpace = this.bind(this.shadow,[{buffer:this.uniform},{buffer:this.poses}]);
    this.ctx = this.canvas.getContext("webgpu");
    this.ctx.configure({ device:d, format, alphaMode:"opaque", usage:GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.path=new StudioPath(d,this.ctx);
    try { await this.path.init(); }
    catch (err) { this.noTrace(err); }
  }

  bind(pipeline, bindings) {
    return this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0), entries:bindings.map((resource,binding)=>({binding,resource}))});
  }

  texture(w, h, format, compute = false) {
    const texture = this.device.createTexture({ size:[w,h], format,
      usage:GPUTextureUsage.TEXTURE_BINDING | (compute ? GPUTextureUsage.STORAGE_BINDING :
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST) });
    this.textures.push(texture);
    const view=texture.createView();
    if (!compute) this.attachments.set(view,{ texture, size:[w,h] });
    return view;
  }

  // Copy the unlit surfaces and exact depth, then depth-test moving bodies
  // and edited triangles against them. No shading is taken from an old frame.
  layerTargets(encoder, draw, layer, pipeline, group, targets, depth) {
    if (!layer) return draw(pipeline,group,targets,depth);
    const source = (view) => {
      const a=this.attachments.get(view);
      if (!a.saved) {
        a.saved=this.device.createTexture({ size:a.size, format:a.texture.format,
          usage:GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        a.view=a.saved.createView();
        this.textures.push(a.saved);
      }
      return a.view;
    };
    if (layer.bake) draw(pipeline,group,targets.map(source),depth && source(depth),layer.bake);
    for(const view of depth ? [...targets,depth] : targets) {
      const {saved,texture,size}=this.attachments.get(view);
      encoder.copyTextureToTexture({texture:saved},{texture},size);
    }
    if (layer.live.length) draw(pipeline,group,targets,depth,layer.live,"load");
  }

  resize(w,h,orbitTime) {
    this.fullWidth=w;
    this.fullHeight=h;
    if(this.studio && orbitTime!=null){
      this.motion.frame(orbitTime);
      [w,h]=this.motion.size(w,h);
    }else this.motion.reset();
    if (this.width === w && this.height === h) return;
    for (const a of this.textures) a.destroy();
    this.textures = [];
    this.attachments = new Map();
    this.layer.clear();
    this.width = w; this.height = h;
    this.canvas.width = w; this.canvas.height = h;
    this.hit = this.texture(w,h,"rgba16float");
    this.position = this.texture(w,h,"rgba16float");
    this.depth = this.texture(w,h,"depth32float");
    this.map = this.texture(512,512,"rg16float");
    this.sw = Math.ceil(w/4); this.sh = Math.ceil(h/4);
    this.shadows = this.texture(this.sw,this.sh,"rgba8unorm",true);
    const intermediate=this.texture(this.sw,this.sh,"rgba8unorm",true);
    this.horizontal=this.bind(this.blurX,[this.shadows,intermediate]);
    this.vertical=this.bind(this.blurY,[intermediate,this.shadows]);
    this.color = this.texture(w,h,"rgba8unorm",true);
    this.indirect = this.texture(w,h,"rgba16float",true);
    this.previewLight = this.device.createBindGroup({layout:this.preview.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:this.uniform}}, {binding:1,resource:this.hit},
      {binding:3,resource:this.depth}, {binding:4,resource:this.atlas.createView()},
      {binding:5,resource:this.sampler}, {binding:6,resource:{buffer:this.materials}},
      {binding:10,resource:this.indirect},
    ]});
    this.project = this.bind(this.floor,[{buffer:this.uniform},this.map,this.shadows]);
    this.lighting = this.bind(this.shade,[{buffer:this.uniform},this.hit,this.position,this.depth,this.atlas.createView(),
      this.sampler,{buffer:this.materials},this.shadows,this.color,this.indirect]);
    this.view = this.bind(this.antialias,[this.color,this.sampler]);
    this.accumulation=null;
    this.samples=0;
    this.traced=false;
    this.shadowFrame = -1;
    this.shadowKey = null;
  }

  release(page) {
    const c = this.cache.get(page);
    if (c) {
      c.v.destroy(); c.i.destroy();
      this.cache.delete(page);
    }
  }

  upload(page) {
    let a = this.cache.get(page);
    if (!a) {
      a = { v:this.buffer(page.vertices.byteLength,GPUBufferUsage.VERTEX,page.vertices),
        i:this.buffer(page.live.byteLength,GPUBufferUsage.INDEX,page.live), version:page.version };
      this.cache.set(page,a);
    } else if (page.version !== a.version) {
      const whole = page.version !== a.version+1;
      const lo = whole ? 0 : page.lo * 3;
      const hi = whole ? page.count * 3 : Math.min(page.hi, page.count) * 3;
      if (hi > lo) this.device.queue.writeBuffer(a.i, lo*4, page.live, lo, hi-lo);
      a.version = page.version;
    }
    return a;
  }

  camera(view, poses) {
    const {target, right, up, eye, width} = view;
    const b = this.meta.bounds;
    const aspect = this.width/this.height, extent=this.scale;
    const u=this.values;
    u.set([...target,extent/350, ...right,2/width, ...up,2*aspect/width, ...eye,extent*12,
      this.width,this.height,width/this.width,+(this.meta.ground!=null),
      (b[0]+b[3])*.5,(b[1]+b[4])*.5,this.meta.ground??b[2],1/(extent*1.28),
      -.24,-.13,0,0, 0,0,+!this.studio,+(this.meta.lighting==="soft"),
      (b[0]+b[3])*.5,(b[1]+b[4])*.5,(b[2]+b[5])*.5,1/extent]);
    const m=new THREE.Matrix4(), n=new THREE.Matrix3();
    for (let i=0;i<poses.length;i++) {
      const p=poses[i];
      if (!p) continue;
      this.matrices.set(p,24*i);
      m.set(...p,0,0,0,1);
      n.getNormalMatrix(m);
      const e=n.elements;
      this.matrices.set([e[0],e[3],e[6],0,e[1],e[4],e[7],0,e[2],e[5],e[8],0],24*i+12);
    }
    this.basis = null;
    if (this.rigid) {
      u.set(this.matrices.subarray(0,12),36);
      this.basis = floorBasis(this.matrices,b,extent*1.28);
      if (this.basis) {
        u.set(this.basis.axes,48);
        u[20]=this.matrices[3]; u[21]=this.matrices[7];
      }
    }
    if (!this.basis) u.fill(0,48);
    if (!this.rigid) {
      if (this.space) u.set(this.space.matrix,36);
      else u.fill(0,36,48);
    }
    this.device.queue.writeBuffer(this.uniform,0,u);
    this.device.queue.writeBuffer(this.poses,0,this.matrices);
  }

  render(view, pages, poses, frame, pass=null, playing=false) {
    const d=this.device;
    const rigid = this.single && rigidPlacement(pages,poses[0],this.meta.frames);
    if (this.frame!==frame && !(this.rigid && rigid)) {
      this.dropScene(this.studio && this.kept && canRetain(this.kept.fixed,pages));
    }
    this.rigid = rigid;
    this.camera(view,poses);
    if(pass){
      const {index}=pass;
      const u=this.values;
      u[26]=(halton(index+1,2)*2-1)/this.width;
      u[27]=(halton(index+1,3)*2-1)/this.height;
      u[28]=index;
      d.queue.writeBuffer(this.uniform,0,u);
    }
    const active=[];
    let count=0;
    for (const page of pages) if (poses[page.body] && page.count) {
      const a=this.upload(page);
      active.push({a,page}); count+=page.count;
    }
    this.triangles=count;
    const enc=d.createCommandEncoder();
    const draw=(pipeline,group,targets,depth,items=active,loadOp="clear")=>{
      const pass=enc.beginRenderPass({
        colorAttachments:targets.map(view=>({view,loadOp,clearValue:[0,0,0,0],storeOp:"store"})),
        depthStencilAttachment:depth && {view:depth,depthLoadOp:loadOp,depthClearValue:1,depthStoreOp:"store"},
      });
      pass.setPipeline(pipeline);pass.setBindGroup(0,group);
      for(const {a,page} of items){
        pass.setVertexBuffer(0,a.v);pass.setIndexBuffer(a.i,"uint32");
        pass.drawIndexed(page.count*3,1,0,0,page.body);
      }
      pass.end();
    };
    let layer;
    if(playing && !this.rigid && this.studio && count>=this.layer.threshold){
      layer=this.layer.select(active,this.matrices,this.values,frame);
    } else this.layer.clear();
    this.layerTargets(enc,draw,layer,this.draw,this.geo,[this.hit,this.position],this.depth);
    const reuseMap = this.basis && this.shadowKey && this.shadowKey.every((q,i)=>q===this.basis.key[i]);
    if(this.studio && this.meta.ground!=null && !reuseMap && (this.shadowFrame!==frame || layer?.bake)){
      this.layerTargets(enc,draw,layer,this.shadow,this.lightSpace,[this.map]);
      this.shadowFrame=frame;
      this.shadowKey=this.basis?.key;
    }
    const compute=(pipeline,group,w,h)=>{
      const pass=enc.beginComputePass();
      pass.setPipeline(pipeline);pass.setBindGroup(0,group);
      pass.dispatchWorkgroups(Math.ceil(w/8),Math.ceil(h/8));pass.end();
    };
    if(this.studio && !pass?.index){
      compute(this.floor,this.project,this.sw,this.sh);
      compute(this.blurX,this.horizontal,this.sw,this.sh);
      compute(this.blurY,this.vertical,this.sw,this.sh);
    }
    if(this.studio)compute(this.preview,this.previewLight,this.width,this.height);
    compute(this.shade,this.lighting,this.width,this.height);
    if(pass){
      const dst=pass.index%2;
      compute(this.post,this.accumulation[dst].filter,this.width,this.height);
      this.submit(enc,this.accumulation[dst].display);
    }else this.submit(enc,this.view);
    this.frame=frame;
    this.samples=pass?pass.index+1:1;
    this.traced=false;
  }

  submit(enc,bindings) {
    this.display=bindings;
    const target=this.ctx.getCurrentTexture().createView();
    const pass=enc.beginRenderPass({colorAttachments:[{view:target,loadOp:"clear",clearValue:[1,1,1,1],storeOp:"store"}]});
    pass.setPipeline(bindings===this.view?this.antialias:this.present);pass.setBindGroup(0,bindings);pass.draw(3);pass.end();
    const q=this.device.queue;
    q.submit([enc.finish()]);
    this.inFlight++;
    q.onSubmittedWorkDone().then(()=>this.inFlight--,()=>this.inFlight--);
  }

  prepareSamples(){
    if(!this.accumulation){
      const image=()=>this.texture(this.width,this.height,"rgba16float",true);
      const pair=[image(),image()];
      this.accumulation=pair.map((target,i)=>({
        filter:this.bind(this.post,[{buffer:this.uniform},this.color,pair[1-i],target]),
        display:this.bind(this.present,[target,this.sampler]),
      }));
    }
  }

  buildScene(pages,poses,full=false) {
    if(this.scene||this.worker||this.tooLarge||!this.triangles)return;
    const limit=this.device.limits.maxStorageBufferBindingSize;
    if(this.triangles>10000000||this.triangles*16>limit){this.tooLarge=true;return;}
    const space=replaySpace(pages,poses);
    if(this.kept && (full || space?.body!==this.kept.fixed.body || !canRetain(this.kept.fixed,pages)))this.dropScene();
    this.space=space;
    if(this.space)this.values.set(this.space.matrix,36);
    const fixed=this.kept?.fixed ?? (!full && !this.rigid ? fixedPages(pages,space,this.triangles,this.meta) : null);
    const base=fixed && !this.kept ? [] : null;
    const replay=[];
    const transfer=[];
    for(const page of pages) if (poses[page.body] && page.count) {
      const stable=fixed?.entries.has(page);
      if(stable&&!base)continue;
      const matrix=replayMatrix(this.matrices,page.body,this.space);
      const vertices=page.vertices.slice();
      const indices=page.live.slice(0,page.count*3);
      (stable?base:replay).push({matrix,vertices,indices,body:page.body});
      transfer.push(vertices.buffer,indices.buffer);
    }
    const worker=this.worker=new Worker(new URL("./studio-worker.js",import.meta.url),{type:"module"});
    worker.onmessage=({data})=>{
      if(worker!==this.worker||this.closed)return;
      worker.terminate();
      this.worker=null;
      try {
        if(fixed) {
          const buffers=data && uploadTrees(this.device,data,this.kept?.buffers);
          if(!buffers){
            this.dropScene();
            this.buildScene(pages,poses,true);
            return;
          }
          this.kept={fixed,buffers,layout:data.layout};
          this.scene=buffers;
        } else if(data)this.scene=sceneBuffers(this.device,data);
        else this.tooLarge=true;
      } catch(err) { this.noTrace(err); }
      this.refining?.();
    };
    worker.onerror=e=>{
      if(worker!==this.worker)return;
      worker.terminate();this.worker=null;this.tooLarge=true;
      console.warn("Studio retained multisampling",e.message);
      this.refining?.();
    };
    worker.postMessage({replay,limit,fixed:base,layout:this.kept?.layout},transfer);
  }

  // A retained prefix is never renderable on its own. A new tail and
  // root must be uploaded for this exact frame before tracing can start.
  dropScene(keep=false){
    this.worker?.terminate();
    this.worker=null;
    this.tooLarge=false;
    this.traced=false;
    this.samples=0;
    if(!keep||!this.kept) {
      for(const b of Object.values(this.kept?.buffers??this.scene??{}))b.destroy();
      this.kept=null;
    }
    this.scene=this.space=null;
  }

  cancelRefinement(){
    clearTimeout(this.timer);this.timer=null;
    this.refining=this.fallback=null;
    this.pass=null;
    cancelAnimationFrame(this.raf);
  }

  settled(){
    return this.traced ? !!this.pass?.settled :
      (!this.triangles||!!this.tooLarge||!!this.unavailable) && this.samples>=PREVIEW_SAMPLES;
  }

  async finish() {
    const pass=this.pass;
    if (!pass) return false;
    try {
      return await pass.finish() && pass===this.pass && pass.current();
    } catch (err) {
      if (pass===this.pass) {
        this.noTrace(err);
        this.fallback?.();
      }
      return false;
    }
  }

  refine(view,pages,poses,frame) {
    this.cancelRefinement();
    const current=()=>!this.closed && this.refining===sample && this.frame===frame;
    const preview=()=>{
      if (!current()) return;
      // If tracing is unavailable, refine the existing raster preview.
      if (this.inFlight) { this.raf=requestAnimationFrame(preview); return; }
      if (index>=PREVIEW_SAMPLES) return;
      this.prepareSamples();
      this.render(view,pages,poses,frame,{index:index++});
      this.raf=requestAnimationFrame(preview);
    };
    let index=0, started=false;
    const sample=async()=>{
      if (!current() || started) return;
      if (this.tooLarge || !this.triangles || this.unavailable) {
        started=true;
        preview();
        return;
      }
      if (!this.scene) return;
      started=true;
      try {
        this.path.replay(this,view);
        const pass=this.pass=new StudioFrame(this.path,current,n=>{
          this.samples=n;
          this.traced=true;
        });
        await pass.render();
      } catch (err) {
        if (!current()) return;
        this.noTrace(err);
        preview();
      }
    };
    this.refining=sample;
    this.fallback=preview;
    this.timer=setTimeout(()=>{
      if (!current()) return;
      try {
        this.motion.reset();
        if(this.width!==this.fullWidth||this.height!==this.fullHeight){
          this.resize(this.fullWidth,this.fullHeight);
          this.render(view,pages,poses,frame);
        }
        if (!this.unavailable) this.buildScene(pages,poses);
      } catch (err) { this.noTrace(err); }
      sample();
    },STUDIO_DELAY);
  }

  noTrace(err) {
    this.unavailable=true;
    this.dropScene();
    this.path?.reset();
    console.warn("Studio retained multisampling",err);
  }

  presentAgain() {
    if (this.traced) this.path.draw(this.samples-1,true,false);
    else this.submit(this.device.createCommandEncoder(),this.display);
  }

  dispose() {
    if (this.closed) return;
    this.closed=true;
    this.cancelRefinement();
    this.dropScene();
    this.path?.dispose();
    this.ctx?.unconfigure();
    this.device.destroy();
    this.layer.clear();
    this.attachments?.clear();
    this.cache.clear();
  }
}

function halton(index,base) {
  let f=1/base, r=0;
  while(index){
    r+=f*(index%base);
    f/=base;
    index=Math.floor(index/base);
  }
  return r;
}
