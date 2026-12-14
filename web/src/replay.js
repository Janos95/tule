import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { indexOfReplay, placements, upperBound } from "./replay-codec.js";
import { PacketStream } from "./replay-stream.js";
import { StudioGPU } from "./studio-gpu.js";

// All mesh and placement changes for a time are committed in a single
// render call. A late packet pauses the clock with the previous frame intact.
const cap = (n,lo,hi) => Math.min(hi,Math.max(lo,n));
const degrees = 180/Math.PI;
const time = (frame,fps) => {
  const seconds=Math.floor(frame/fps);
  const digits=n=>String(n).padStart(2,"0");
  return (seconds>=3600?Math.floor(seconds/3600)+":":"")+digits(Math.floor(seconds/60)%60)+":"+digits(seconds%60);
};
const icon = path => '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="'+path+'"/></svg>';
const playIcon=icon("M6 3.8 16 10 6 16.2Z"), pauseIcon=icon("M7 4v12M13 4v12");
const template = `
  <div class="rp-scene">
    <div class="rp-view" tabindex="0" role="group" aria-label="3D replay. Drag to orbit, scroll to zoom, right drag to pan."></div>
    <div class="rp-toolbar">
      <button class="rp-studio" aria-pressed="true" title="Toggle Studio lighting">${icon("M8 2Q8 9 1.5 9 8 9 8 16 8 9 14.5 9 8 9 8 2ZM15 12v6m-3-3h6")}Studio</button>
      <button class="rp-fit" title="Reset camera (F)" aria-label="Reset camera">${icon("M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5M8 8h4v4H8z")}</button>
      <button class="rp-image" title="Save frame as PNG" aria-label="Save frame as PNG" disabled>${icon("M2.5 6h4l1.5-2.5h4L13.5 6h4v10.5h-15ZM13.2 11.1a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 1 1 6.4 0")}</button>
      <button class="rp-link" title="Copy link to this frame and camera" aria-label="Copy view link">${icon("m8 12 4-4m-1-2 2-2a3.5 3.5 0 0 1 5 5l-2 2M9 14l-2 2a3.5 3.5 0 0 1-5-5l2-2")}</button>
      <button class="rp-full" title="Full screen" aria-label="Full screen">${icon("M2.5 8V2.5H8M12 2.5h5.5V8m0 4v5.5H12m-4 0H2.5V12")}</button>
    </div>
    <div class="rp-notice" role="status"><span class="rp-message">Loading geometry…</span><button type="button" class="rp-retry" hidden>Retry</button></div>
  </div>
  <div class="rp-transport">
    <div class="rp-line">
      <input class="rp-track" type="range" aria-label="Replay position" min="1" value="1" step="1">
      <div class="rp-marks"></div>
    </div>
    <div class="rp-row">
      <button class="rp-play" title="Play or pause (Space)" aria-label="Play">${playIcon}</button>
      <button class="rp-back" title="Previous frame (Left)" aria-label="Previous frame">${icon("M5 4v12m10-12-8 6 8 6Z")}</button>
      <button class="rp-forward" title="Next frame (Right)" aria-label="Next frame">${icon("M15 4v12M5 4l8 6-8 6Z")}</button>
      <span class="rp-time"></span>
      <select class="rp-chapter" title="Jump to chapter" aria-label="Chapter"></select>
      <span class="rp-label"></span>
      <label class="rp-frame">Frame <input class="rp-number" type="text" value="1" inputmode="numeric" aria-label="Go to frame"></label>
      <select class="rp-speed" title="Playback speed" aria-label="Speed"></select>
    </div>
  </div>`;

class Orbit {
  constructor(node,m) {
    this.camera=new THREE.OrthographicCamera(-1,1,1,-1,.01,1000);
    this.camera.up.set(0,0,1);
    const b=m.bounds, d=[b[3]-b[0],b[4]-b[1],b[5]-b[2]];
    this.extent=Math.max(.0001,...d);
    this.controls=new OrbitControls(this.camera,node);
    this.controls.enableDamping=false;
    this.controls.zoomToCursor=true;
    this.controls.minZoom=.03;this.controls.maxZoom=2500;
    this.home=m.camera??{target:b.slice(0,3).map((a,i)=>a+d[i]/2),width:this.extent*1.98,azimuth:-60,elevation:29};
    this.width=1;
    this.aspect=1;
  }
  set(opts={}) {
    const o={...this.home,...opts};
    if(![o.azimuth,o.elevation,o.width].every(Number.isFinite)||o.width<=0||
       !Array.isArray(o.target)||o.target.length!==3||!o.target.every(Number.isFinite))throw new Error("invalid replay camera");
    const a=o.azimuth/degrees, e=cap(o.elevation,-89.999,89.999)/degrees;
    this.controls.target.fromArray(o.target);
    const r=this.extent*6;
    const c=this.camera;
    c.position.set(r*Math.cos(e)*Math.cos(a),r*Math.cos(e)*Math.sin(a),r*Math.sin(e));
    c.position.add(this.controls.target);
    c.near=this.extent*.001;c.far=r*2;c.zoom=1;
    this.width=o.width;
    this.resize(this.aspect);
    this.controls.update();
  }
  resize(aspect) {
    const framing=aspect<1.5?Math.max(.69,aspect/1.5):Math.max(1,aspect/1.78);
    const w=this.width*.5*framing;
    Object.assign(this.camera,{left:-w,right:w,bottom:-w/aspect,top:w/aspect});
    this.camera.updateProjectionMatrix();
    this.aspect=aspect;
  }
  view() {
    this.camera.updateMatrixWorld();
    const m=this.camera.matrixWorld.elements;
    return {target:this.controls.target.toArray(),width:2*this.camera.right/this.camera.zoom,
      right:m.slice(0,3),up:m.slice(4,7),eye:m.slice(8,11)};
  }
  options() {
    const {eye,target}=this.view();
    return {azimuth:Math.atan2(eye[1],eye[0])*degrees,elevation:Math.asin(cap(eye[2],-1,1))*degrees,
      target,width:this.width/this.camera.zoom};
  }
}

export class Replay {
  constructor(root,options) {
    this.root=root;
    this.options=options;
    this.studio=options.studio;
    this.closed=false;
    this.frame=-1;
    this.draws=0;
    this.wanted=0; this.speed=1; this.playing=false;
    this.ui={};
    root.className="replay";
    root.innerHTML=template;
    for(const el of root.querySelectorAll('[class^="rp-"]'))this.ui[el.className.slice(3)]=el;
    this.canvas=document.createElement("canvas");
    this.ui.view.append(this.canvas);
    this.signal=new AbortController();
    this.ready=this.init().catch(e=>this.error(e));
  }
  on(node,key,fn) { node.addEventListener(key,fn,{signal:this.signal.signal}); }

  async init() {
    const m=this.m=await indexOfReplay(await this.options.index());
    if(this.closed)return;
    const {ui,options}=this;
    this.stream=new PacketStream(m,options.read,p=>this.renderer?.release?.(p));
    this.poses=[];
    this.orbit=new Orbit(ui.view,m);
    this.orbit.set(options.camera || this.orbit.home);
    this.orbit.controls.addEventListener("change",()=>this.invalidate());
    ui.track.max=m.frames;
    ui.number.size=String(m.frames).length+1;
    ui.full.hidden=!this.root.requestFullscreen;
    ui.chapter.hidden=!m.chapters.length;
    if(m.chapters[0]?.[0]>0) ui.chapter.add(new Option("Start","0"));
    // Keep the select responsive if an author marks each sample as a chapter.
    this.chapterStep=Math.max(1,Math.ceil(m.chapters.length/2000));
    for(let i=0;i<m.chapters.length;i+=this.chapterStep){
      const [f,title]=m.chapters[i];
      ui.chapter.add(new Option(title,String(f)));
      if(f&&m.chapters.length<100){
        const tick=document.createElement("i");
        tick.style.left=100*f/(m.frames-1)+"%";
        ui.marks.append(tick);
      }
    }
    for(const r of [.1,.25,.5,1,2,4,8,16,32])ui.speed.add(new Option(r+"×",String(r)));
    ui.speed.value="1";
    this.wanted=cap(options.frame,0,m.frames-1);
    this.update(this.wanted);
    this.bind();
    this.opening=this.open();
    const start=this.request(Math.floor(this.wanted/m.window));
    this.resizeObserver=new ResizeObserver(()=>this.invalidate());
    this.resizeObserver.observe(ui.view);
    await this.opening;
    await start;
    if(!this.closed)this.invalidate();
  }

  // The regular viewer also handles unsupported devices. Never change
  // renderers just because a cursor, camera or body starts moving.
  async open() {
    const ticket=this.openTicket={};
    const current=()=>!this.closed&&ticket===this.openTicket;
    this.switching=true;
    this.ui.image.disabled=true;
    // Retain a completed frame while the other device starts and builds
    // its index. Release the old geometry immediately, even on large jobs.
    if(this.presented&&this.renderer){
      const still=document.createElement("canvas");
      still.width=this.canvas.width;
      still.height=this.canvas.height;
      try {
        this.renderer.presentAgain?.();
        still.getContext("2d").drawImage(this.canvas,0,0);
        this.ui.view.replaceChildren(still);
      } catch { /* A lost device may no longer have a frame to copy. */ }
    }
    this.renderer?.dispose();
    this.renderer=null;
    this.active=null;
    this.next=null;
    this.presented=false;
    this.ui.studio.setAttribute("aria-pressed",String(this.studio));
    let r, canvas=document.createElement("canvas");
    try{
      if(this.studio&&!this.noGPU){
        try{
          r=await StudioGPU.create(canvas,this.m,e=>{if(current())this.fallback(e);});
        }catch(e){
          if(!current())return;
          this.noGPU=true;
          console.info("Using the regular viewer",e.message);
          canvas=document.createElement("canvas");
        }
      }
      if(!r){
        const {ReplayGL}=await import("./replay-gl.js");
        if(!current())return;
        r=new ReplayGL(canvas,this.m);
      }
      if(!current()){r.dispose();return;}
      this.canvas=canvas;
      this.renderer=r;
      this.ui.studio.title=this.studio&&this.noGPU?"Studio unavailable · Regular view":"Studio lighting · "+r.kind;
    }finally{
      if(current()){this.switching=false;this.invalidate();}
    }
  }

  fallback(reason) {
    if(this.closed||this.noGPU)return;
    console.info("Using the regular viewer",reason?.message||reason);
    this.noGPU=true;
    this.opening=this.open().catch(e=>this.error(e));
  }

  notice(text) {
    this.ui.message.textContent=text;
    this.ui.notice.hidden=!text;
  }
  error(e) {
    if(this.closed||e?.name==="AbortError")return;
    clearTimeout(this.spinner);
    this.waiting=false;
    this.failure=e.message||String(e);
    this.resumeOnRetry=this.playing;
    this.play(false);
    this.ui.retry.hidden=!e.retryable;
    this.notice(e.retryable?this.failure:"Couldn’t load this replay. "+this.failure);
    this.ui.notice.classList.add("error");
    this.options.failed(this.failure);
  }
  retry(){
    if(this.closed||this.ui.retry.hidden)return;
    this.next=null;
    this.failure=null;
    this.presented=false;
    this.ui.retry.hidden=true;
    this.ui.notice.classList.remove("error");
    this.notice("Loading geometry…");
    if(this.resumeOnRetry && this.wanted<this.m.frames-1)this.play(true);
    this.invalidate();
  }
  setStudio(on) {
    if(this.studio===!!on)return;
    this.studio=!!on;
    this.opening=this.open().catch(e=>this.error(e));
  }
  invalidate() {
    this.dirty=true;
    this.renderer?.cancelRefinement?.();
    this.kick();
  }
  kick(){
    if(!this.closed&&!this.scheduled)this.scheduled=requestAnimationFrame(t=>{this.scheduled=null;try{this.draw(t);}catch(e){this.error(e);}});
  }

  request(w) {
    if(this.next?.w===w)return this.next.promise;
    const ticket=this.next={w};
    ticket.promise=this.stream.request(w,(n,total)=>{
      if(!this.closed&&ticket===this.next&&Math.floor(this.wanted/this.m.window)===w&&this.waiting){
        this.notice("Loading geometry · "+Math.floor(100*n/Math.max(total,1))+"%");
      }
    }).then(async block=>{
      await this.opening;
      if(this.closed||ticket!==this.next||!this.renderer)return;
      if(this.renderer.prepare){
        if(this.waiting)this.notice("Indexing geometry…");
        try{
          ticket.index=await this.renderer.prepare(block,this.playing&&!this.waiting);
        }catch(e){
          if(!this.closed&&ticket===this.next&&e.name!=="AbortError")this.fallback(e);
          return;
        }
      }
      if(!this.closed&&ticket===this.next){ticket.block=block;this.kick();}
    }).catch(e=>{
      if(this.closed||ticket!==this.next)return;
      ticket.failed=e;
      if(this.waiting)this.error(e);
    });
    return ticket.promise;
  }

  seek(frame) {
    if(!Number.isFinite(frame)||this.closed)return;
    this.play(false);
    this.wanted=cap(Math.round(frame),0,this.m.frames-1);
    this.update(this.wanted);
    this.invalidate();
    return new Promise((resolve,reject)=>{
      const wait=()=>{
        if(this.closed||(this.presented&&!this.dirty&&this.frame===this.wanted))return resolve(this.frame+1);
        if(this.failure)return reject(new Error(this.failure));
        requestAnimationFrame(wait);
      };
      wait();
    });
  }

  resetClock() {
    // A queued animation frame can predate the input that started playback.
    // Keep the same time origin as requestAnimationFrame, even on a busy tab.
    this.requestedAt=performance.now();
    this.t0=0;
  }

  play(value) {
    if(this.closed)return;
    if(value&&this.wanted>=this.m.frames-1)this.wanted=0;
    this.playing=!!value;
    this.resetClock();
    this.ui.play.innerHTML=value?pauseIcon:playIcon;
    this.ui.play.setAttribute("aria-label",value?"Pause":"Play");
    if(value){
      this.renderer?.cancelRefinement?.();
      this.dirty=true;
    }
    else if(this.frame>=0)this.options.change(this.frame,this.studio);
    this.kick();
  }

  update(t) {
    const {ui,m}=this;
    ui.track.value=t+1;
    ui.line.style.setProperty("--progress",100*t/Math.max(1,m.frames-1)+"%");
    ui.time.textContent=time(t,m.fps)+" / "+time(m.frames,m.fps);
    if(document.activeElement!==ui.number)ui.number.value=t+1;
    const chIndex=upperBound(m.chapters,t)-1;
    const ch=m.chapters[chIndex];
    if(m.chapters.length)ui.chapter.value=String(ch&&m.chapters[chIndex-chIndex%this.chapterStep][0]||0);
    const cue=m.cues[upperBound(m.cues,t)-1];
    const text=cue&&cue[0]>=(ch?.[0]??0)?cue[1]:"";
    if(ui.label.textContent!==text)ui.label.textContent=text;
  }

  resize() {
    const {ui,renderer:r,orbit}=this;
    const w=Math.max(1,ui.view.clientWidth),h=Math.max(1,ui.view.clientHeight);
    const dpr=cap(devicePixelRatio,1,2);
    const max=r.kind==="WebGPU"?3200000:2100000;
    const k=Math.min(dpr,4096/Math.max(w,h),Math.sqrt(max/(w*h)));
    orbit.resize(w/h);
    r.resize(Math.max(1,Math.round(k*w)),Math.max(1,Math.round(k*h)));
  }

  draw(now) {
    const {m,renderer:r}=this;
    if(this.closed||this.failure||!r||!m||this.switching)return;
    // The first GPU submission can still be compiling or uploading.
    // Start the playback clock after that frame, so an immediate Play
    // does not consume the opening samples while the GPU is occupied.
    const starting=this.playing&&!this.t0;
    // During uninterrupted playback a rotation can take two refreshes.
    // Let one more frame of that known sequence queue behind it. Orbit,
    // seek, pause and resize still have the interactive two-frame cap.
    const limit=this.playing&&!this.dirty?3:2;
    if(r.inFlight>=limit||(starting&&(r.inFlight||now<this.requestedAt))){this.kick();return;}
    if(this.playing&&!this.waiting){
      if(!this.t0){this.t0=now;this.start=this.wanted;this.roundBias=0;}
      // A 16.666 ms clock slowly crosses the half-frame mark at 60 fps.
      // Rounding its 0.1 ms timestamps directly can alternate a repeated
      // frame with a jump of two. Break close ties on the same side until
      // the clock moves clear, within half a millisecond or 5% of a frame.
      // Always measure from Play so this adjustment cannot accumulate.
      const rate=m.fps*this.speed/1000;
      const exact=(now-this.t0)*rate;
      const step=Math.round(exact+this.roundBias);
      const margin=Math.min(.05,rate*.5);
      if(Math.abs(step-exact)>.5-2*margin)this.roundBias=Math.sign(step-exact)*margin;
      this.wanted=Math.min(m.frames-1,this.start+step);
    }
    const w=Math.floor(this.wanted/m.window);
    if(this.active?.w!==w){
      if(this.next?.w!==w||!this.next?.block){
        if(!this.waiting){
          this.waiting=true;
          clearTimeout(this.spinner);
          this.spinner=setTimeout(()=>{if(this.waiting)this.notice("Loading geometry…");},180);
        }
        if(this.next?.w===w&&this.next.failed)return this.error(this.next.failed);
        this.request(w);
        return;
      }
      if(r.activate){
        try{r.activate(this.next.index);}catch(e){this.fallback(e);return;}
      }
      this.active=this.next.block;
      this.next=null;
      this.stream.use(w);
      this.dirty=true;
    }
    if(this.waiting){
      this.waiting=false;clearTimeout(this.spinner);this.t0=now;this.start=this.wanted;this.roundBias=0;
    }
    if(this.playing&&w+1<m.blocks.length&&this.next?.w!==w+1)this.request(w+1);
    const t=this.wanted;
    if(this.dirty||t!==this.frame){
      r.cancelRefinement?.();
      if(this.dirty)this.resize();
      const {pages,motion}=this.active;
      placements(m,motion,t,this.poses);
      r.render(this.orbit.view(),pages,this.poses,t);
      this.draws++;
      this.frame=t;
      this.dirty=false;
      this.update(t);
      this.notice("");
      if(!this.presented){
        this.ui.view.replaceChildren(this.canvas);
        this.presented=true;
        this.ui.image.disabled=false;
        this.options.present();
      }
      if(!this.playing)this.options.change(t,this.studio);
      if(t===m.frames-1&&this.playing)this.play(false);
    }
    if(this.playing)this.kick();
    else if(this.studio)r.refine?.(this.orbit.view());
  }

  bind(){
    const {ui,m}=this;
    this.on(ui.retry,"click",()=>this.retry());
    this.on(ui.play,"click",()=>this.play(!this.playing));
    this.on(ui.back,"click",()=>this.seek(this.wanted-1)?.catch(()=>{}));
    this.on(ui.forward,"click",()=>this.seek(this.wanted+1)?.catch(()=>{}));
    this.on(ui.studio,"click",()=>this.setStudio(!this.studio));
    this.on(ui.image,"click",async()=>{
      if(this.failure||this.waiting)return;
      const frame=(this.playing?this.frame:this.wanted)+1;
      ui.image.disabled=true;
      if(!this.playing&&(!this.settled()||this.renderer?.traced))this.notice("Refining image…");
      try {
        const image=await this.image(true);
        image?.toBlob(blob=>{
          if(blob)this.options.save(blob,this.options.name.split("/").pop()+"-"+frame+".png");
        });
      } finally {
        ui.image.disabled=false;
        if(!this.failure&&!this.waiting)this.notice("");
      }
    });
    this.on(ui.fit,"click",()=>{this.orbit.set();this.invalidate();});
    this.on(ui.full,"click",()=>document.fullscreenElement?document.exitFullscreen():this.root.requestFullscreen());
    this.on(ui.speed,"change",()=>{this.speed=Number(ui.speed.value);this.resetClock();});
    this.on(ui.chapter,"change",()=>this.seek(Number(ui.chapter.value))?.catch(()=>{}));
    this.on(ui.track,"input",()=>{
      this.play(false);
      this.wanted=Number(ui.track.value)-1;
      this.update(this.wanted);
      clearTimeout(this.scrub);
      // Avoid issuing cold fetches for every intermediate window in a drag.
      if(this.active?.w===Math.floor(this.wanted/m.window))this.invalidate();
      else this.scrub=setTimeout(()=>this.invalidate(),95);
    });
    this.on(ui.track,"change",()=>{clearTimeout(this.scrub);this.invalidate();});
    this.on(ui.number,"focus",()=>ui.number.select());
    this.on(ui.number,"change",()=>{
      if(/^\d+$/.test(ui.number.value))this.seek(Number(ui.number.value)-1)?.catch(()=>{});
      ui.number.value=this.wanted+1;
    });
    this.on(ui.number,"keydown",e=>{if(e.key==="Enter")ui.number.blur();});
    this.on(ui.link,"click",async()=>{
      const url=this.viewLink();
      try {await navigator.clipboard.writeText(url);this.notice("View link copied");}
      catch {window.prompt("Link to this frame and camera",url);}
      clearTimeout(this.linkTimer);
      this.linkTimer=setTimeout(()=>{if(!this.failure&&!this.waiting)this.notice("");},1500);
    });
    this.on(document,"visibilitychange",()=>{if(document.hidden)this.play(false);});
    this.on(document,"keydown",e=>{
      if(e.metaKey||e.ctrlKey||e.altKey||e.target.closest?.("textarea,select,input:not([type=range]),[contenteditable]"))return;
      if(e.code==="Space"&&!e.target.closest?.("button"))this.play(!this.playing);
      else if(e.key==="ArrowLeft"||e.key==="ArrowRight")
        this.seek(this.wanted+(e.key==="ArrowLeft"?-1:1)*(e.shiftKey?Math.round(m.fps):1))?.catch(()=>{});
      else if(e.key==="Home"||e.key==="End")this.seek(e.key==="Home"?0:m.frames-1)?.catch(()=>{});
      else if(e.key.toLowerCase()==="f"){this.orbit.set();this.invalidate();}
      else return;
      e.preventDefault();
    });
  }

  settled(){
    if(!this.presented||this.failure||this.frame!==this.wanted||this.waiting||this.dirty||
        this.playing||this.switching||this.closed||!this.renderer)return false;
    return !this.studio||(this.renderer.settled?.()??true);
  }
  picture(){
    if(!this.renderer||!this.presented||this.closed)return null;
    this.renderer.presentAgain?.();
    return this.canvas;
  }
  capture(){
    return this.picture()?.toDataURL("image/png")??null;
  }
  async image(refine){
    // A caller can request the image in the same turn as a camera edit
    // or a renderer switch. Wait for a frame from the requested view.
    const opening=this.openTicket,target=this.wanted;
    const still=refine&&!this.playing;
    const stale=()=>this.closed||this.failure||opening!==this.openTicket||
      (still&&(this.playing||target!==this.wanted));
    while(!stale()&&(this.switching||!this.presented||(!this.playing&&this.dirty)||
          (still&&!this.settled()))){
      await new Promise(requestAnimationFrame);
    }
    if(stale())return null;
    if(still&&this.studio&&this.renderer.traced){
      if(!await this.renderer.finish()||stale()||this.dirty||this.frame!==target)return null;
    }
    return this.picture();
  }
  viewLink(){
    const u=new URL(location.href),c=this.orbit.options();
    u.searchParams.set("o",this.options.name);
    u.searchParams.set("frame",String(Math.max(0,this.frame)+1));
    u.searchParams.set("studio",this.studio?"1":"0");
    u.searchParams.set("orbit",[c.azimuth,c.elevation,c.width,...c.target].map(x=>+x.toPrecision(8)).join(","));
    return u.toString().replace(/%2C/g,",").replace(/%2F/g,"/");
  }
  state(){
    const r=this.renderer;
    return {frame:this.frame+1,frames:this.m?.frames,playing:this.playing,waiting:!!this.waiting,studio:this.studio,
      speed:this.speed,kind:r?.kind,samples:r?.samples,traced:r?.traced,settled:this.settled(),triangles:r?.triangles,draws:this.draws,
      width:r?.width,height:r?.height,packets:this.stream?.packets.size,bytes:this.stream?.bytes,error:this.failure};
  }
  close(){
    this.closed=true;
    cancelAnimationFrame(this.scheduled);
    clearTimeout(this.spinner);clearTimeout(this.scrub);clearTimeout(this.linkTimer);
    this.signal.abort();
    this.resizeObserver?.disconnect();
    this.orbit?.controls.dispose();
    this.stream?.close();
    this.renderer?.dispose();
  }
}
