// Orthographic Studio rendering. World and tooling are in the model's units.
// The geometry pass writes a normal, original surface position and depth.
// Visibility of the primary hit comes from rasterization, so unchanged
// geometry stays resident even while the cutting edge is moving.
export const shared = /* wgsl */ `
struct View {
  center: vec4f, right: vec4f, up: vec4f, eye: vec4f,
  screen: vec4f, floor: vec4f, light: vec4f, sample: vec4f,
}
struct Pose { x:vec4f, y:vec4f, z:vec4f, nx:vec4f, ny:vec4f, nz:vec4f }
struct Finish { color:vec4f, surface:vec4f }
@group(0) @binding(0) var<uniform> v: View;

fn noise(p:vec2f) -> f32 {
  return fract(52.982 * fract(dot(p,vec2f(.06711056,.00583715))));
}
fn spin(d:vec2f) -> vec2f {
  return vec2f(-.73736888*d.x-.67549029*d.y,.67549029*d.x-.73736888*d.y);
}
fn view(q:vec3f) -> vec3f {
  return vec3f(dot(q,v.right.xyz),dot(q,v.up.xyz),dot(q,v.eye.xyz));
}
fn plane(p:vec2f) -> vec3f {
  let off=(p-.5*v.screen.xy)*v.screen.z;
  return v.center.xyz + off.x*v.right.xyz - off.y*v.up.xyz;
}
fn sky(uv:vec2f) -> vec3f {
  return mix(vec3f(.99,.99,.994),vec3f(.946,.954,.965),smoothstep(-.5,.85,1.-uv.y-.3*uv.x));
}
fn toward(q:vec3f) -> vec3f {
  return normalize(q-min(0.,dot(q,v.eye.xyz))*1.1*v.eye.xyz);
}
`;

export const geometry = shared + /* wgsl */ `
@group(0) @binding(1) var<storage, read> poses: array<Pose>;
struct Hit {
  @builtin(position) clip:vec4f,
  @location(0) local:vec3f,
  @location(1) normal:vec3f,
  @location(2) @interpolate(flat) id:u32,
  @location(3) cap:f32,
  @location(4) world:vec3f,
}
@vertex fn draw(@location(0) p:vec3f,@location(1) attr:vec4i,@builtin(instance_index) k:u32) -> Hit {
  let m=poses[k]; let q=vec4f(p,1.);
  let w=vec3f(dot(q,m.x),dot(q,m.y),dot(q,m.z));
  let n=vec3f(attr.xyz)/32767.;
  let wn=vec3f(dot(n,m.nx.xyz),dot(n,m.ny.xyz),dot(n,m.nz.xyz));
  let s=view(w-v.center.xyz);
  var o:Hit;
  o.clip=vec4f(s.x*v.right.w+v.light.z,s.y*v.up.w+v.light.w,.5-s.z/v.eye.w,1.);
  o.local=p; o.world=w; o.normal=wn; o.id=u32(attr.w); o.cap=smoothstep(.958,.999,abs(n.z));
  return o;
}
struct Surface { @location(0) normal:vec4f, @location(1) local:vec4f }
@fragment fn surface(h:Hit) -> Surface {
  var n=h.normal;
  let flatNormal=cross(dpdy(h.world),dpdx(h.world));
  if(dot(n,n)<1.e-18) { n=flatNormal; }
  if(dot(n,n)<1.e-18){ n=v.eye.xyz; }
  return Surface(vec4f(toward(normalize(n)),f32(h.id)+1.),vec4f(h.local,h.cap));
}
@vertex fn shadow(@location(0) p:vec3f,@builtin(instance_index) k:u32) -> @builtin(position) vec4f {
  let m=poses[k]; let q=vec4f(p,1.);
  let w=vec3f(dot(q,m.x),dot(q,m.y),dot(q,m.z));
  let h=max(0.,w.z-v.floor.z);
  let uv=(w.xy-h*v.light.xy-v.floor.xy)*v.floor.w;
  return vec4f(uv.x,uv.y,h*v.floor.w*.5,1.);
}
`;

export const ground = shared + /* wgsl */ `
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var out:texture_storage_2d<rgba8unorm,write>;
fn elevation(xy:vec2f) -> f32 {
  let q=vec2f(xy.x,-xy.y)*.5+.5;
  if(any(abs(xy)>=vec2f(1.))){return 2.;}
  return textureLoad(depth,vec2i(q*vec2f(textureDimensions(depth))),0)*2.;
}
@compute @workgroup_size(8,8) fn project(@builtin(global_invocation_id) id:vec3u) {
  let dims=textureDimensions(out);
  if(any(id.xy>=dims)){return;}
  let xy=vec2i(id.xy);
  if(v.screen.w<.5 || v.eye.z<.01){textureStore(out,xy,vec4f(0));return;}
  let p=(vec2f(xy)+.5)*v.screen.xy/vec2f(dims);
  let w=plane(p);
  let pos=(w.xy+v.eye.xy*((v.floor.z-w.z)/v.eye.z)-v.floor.xy)*v.floor.w;
  if(any(abs(pos)>vec2f(1.4))){textureStore(out,xy,vec4f(0));return;}
  var sum=vec2f(0.);
  let a=noise(p)*6.2831853;
  var q=vec2f(cos(a),sin(a));
  for(var i=0;i<32;i++){
    q=spin(q);
    let r=sqrt((f32(i)+.43)/32.);
    let d=elevation(pos+q*r*.278);
    let h=elevation(pos+q*r*.032);
    sum+=vec2f(1.-smoothstep(.41,1.18,d),exp(-h*19.));
  }
  let c=vec2f(.305,.377)*sum/32.;
  textureStore(out,xy,vec4f(c*smoothstep(.01,.22,v.eye.z),0.,1.));
}
`;

export const lookup = /* wgsl */ `
fn metal(n:vec3f, mat:u32) -> vec3f {
  let m=materials[mat]; let s=m.surface;
  let which=u32(s.x);
  let tile=vec2f(f32(which%3u),f32(which/3u));
  let coord=(tile + .5 + vec2f(n.x,-n.y)*.48539)/vec2f(3.,2.);
  let reflected=textureSampleLevel(atlas,linear,coord,0.).rgb*m.color.rgb;
  let lit=.54+.40*max(0.,dot(n,normalize(vec3f(-.38,.55,.77))))+.06*max(0.,n.y);
  let matte=m.color.rgb*lit;
  return mix(matte,reflected,s.y);
}
fn shade(n:vec3f, mat:u32, pos:vec4f, uv:vec2f, occ:f32, bounce:vec4f) -> vec3f {
  let N=view(n); let m=materials[mat];
  var base=metal(N,mat);
  let w=select(.28,.42,m.surface.w>.5);
  base=base*(1.-w*bounce.w)+w*bounce.xyz;
  if(m.surface.w>.5) {
    let rd=normalize(pos.xy+vec2f(.00001)); let rho=length(pos.xy);
    let band=pow(abs(dot(rd,normalize(vec2f(.71,.83)))),6.);
    let sheen=.925+.086*band-.047*rd.y;
    base*=mix(1.,sheen,pos.w);
    base*=.973+.038*max(0.,dot(n,normalize(vec3f(-3,-3,5))));
    let u=mix(-pos.z,rho,pos.w);
    base+=vec3f((noise(vec2f(floor(u*5.43),13.))-.5)*.009*smoothstep(0.,6.,1./v.screen.z));
  }
  base*=1.-.46*clamp(occ,0.,.98)*(1.+.24*smoothstep(.32,.82,occ));
  base*=.944+.075*(1.25-uv.y);
  base+=vec3f(.031,.037,.044)*pow(1.-clamp(N.z,0.,1.),4.);
  return clamp(base,vec3f(0.),vec3f(1.));
}
`;

// Moving view. Integrate the visible surface's near-field occlusion and
// march a reflected ray through linear depth. The still view can refine
// using the independent triangle hierarchy, including off-screen hits.
export const moving = shared + /* wgsl */ `
@group(0) @binding(1) var hits:texture_2d<f32>;
@group(0) @binding(2) var coords:texture_2d<f32>;
@group(0) @binding(3) var depth:texture_depth_2d;
@group(0) @binding(4) var atlas:texture_2d<f32>;
@group(0) @binding(5) var linear:sampler;
@group(0) @binding(6) var<storage,read> materials:array<Finish>;
@group(0) @binding(7) var shadows:texture_2d<f32>;
@group(0) @binding(8) var out:texture_storage_2d<rgba8unorm,write>;
` + lookup + /* wgsl */ `
fn shadowAt(uv:vec2f) -> f32 {
  let dx=1./v.screen.xy;
  var value=vec2f(0.);
  for(var i=-1;i<=1;i++){ for(var j=-1;j<=1;j++){
    value+=textureSampleLevel(shadows,linear,uv+dx*vec2f(f32(i),f32(j))*6.,0.).xy;
  }}
  return .111111*value.x+textureSampleLevel(shadows,linear,uv,0.).y;
}
fn trace(p:vec2f,z:f32,n:vec3f) -> vec4f {
  let d=reflect(vec3f(0.,0.,-1.),n);
  let u=vec2f(d.x,-d.y)/v.screen.z;
  let span=v.center.w;
  var last=0.;
  for(var j=0;j<14;j++) {
    let t=(.6+.41*f32(j*j)+.73*f32(j))*span;
    let q=p+u*t;
    if(any(q<vec2f(0.))||any(q>=v.screen.xy)){break;}
    var cell=vec2i(q);
    let h=(z-textureLoad(depth,cell,0))*v.eye.w-d.z*t;
    if(h>.02*span && last<.02*span && h<(.85+1.09*f32(j))*span) {
      var hi=t; var lo=(.6+.41*f32((j-1)*(j-1))+.73*f32(j-1))*span;
      for(var step=0;step<4;step++){
        let mid=.5*(lo+hi); let probe=vec2i(p+u*mid);
        if((z-textureLoad(depth,probe,0))*v.eye.w-d.z*mid>0.){hi=mid;}else{lo=mid;}
      }
      cell=vec2i(p+u*hi);
      let hit=textureLoad(hits,cell,0);
      let hn=view(hit.xyz);
      let cosI=dot(hn,-d);
      if(hit.w>0. && cosI>0.) {
        let m=u32(hit.w-.5);
        let c=metal(normalize(hn+vec3f(0.,0.,max(0.,cosI-hn.z))),m);
        let weight=.43*smoothstep(.01,.4,cosI)*(1.-smoothstep(34.,94.,t/span));
        return weight*vec4f(c*.88,1.);
      }
    }
    last=h;
  }
  return vec4f(0.);
}
@compute @workgroup_size(8,8) fn light(@builtin(global_invocation_id) id:vec3u){
  let pix=vec2i(id.xy); let xy=vec2f(pix)+.5;
  if(any(xy>=v.screen.xy)){return;}
  let uv=xy/v.screen.xy;
  let hit=textureLoad(hits,pix,0);
  if(hit.w<.5){
    let shadow=select(shadowAt(uv),0.,v.sample.z>.5);
    textureStore(out,pix,vec4f(sky(uv)*(1.-shadow),1.));return;
  }
  if(v.sample.y>.5){return;}
  let norm=normalize(hit.xyz); let n=view(norm); let m=u32(hit.w-.5);
  if(v.sample.z>.5) {
    let paint=mix(materials[m].color.rgb,vec3f(.83,.86,.89),.3);
    let lit=.54+.4*max(0.,dot(n,normalize(vec3f(-.38,.55,.77))))+.06*max(0.,n.y);
    textureStore(out,pix,vec4f(paint*lit,1.));return;
  }
  let local=textureLoad(coords,pix,0);
  let z=textureLoad(depth,pix,0);
  var occ=0.;
  let a=noise(xy)*6.283;
  var rot=vec2f(cos(a),sin(a));
  for(var i=0;i<18;i++){
    rot=spin(rot);
    let d=(.47+f32(i*i)*.064)*v.center.w/v.screen.z;
    let delta=round(rot*max(d,1.));
    let q=pix+vec2i(delta);
    if(any(q<vec2i(0))||any(q>=vec2i(v.screen.xy))){continue;}
    let e=(z-textureLoad(depth,q,0))*v.eye.w;
    let u=vec3f(vec2f(delta.x,-delta.y)*v.screen.z,e);
    let len2=dot(u,u);
    let cosI=(dot(u,n)-.075*v.center.w)*inverseSqrt(len2+.0001);
    occ+=max(0.,cosI)/(1.+len2*.0012/(v.center.w*v.center.w));
  }
  occ=clamp(occ*.105,0.,.94);
  let bounce=trace(xy,z,n);
  let c=shade(norm,m,local,uv,occ,bounce);
  textureStore(out,pix,vec4f(c,1.));
}
`;

export const present = /* wgsl */ `
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var linear:sampler;
struct Vertex { @builtin(position) p:vec4f, @location(0) uv:vec2f }
@vertex fn quad(@builtin(vertex_index) id:u32)->Vertex {
  let uv=vec2f(f32((id<<1u)&2u),f32(id&2u));
  return Vertex(vec4f(2.*uv.x-1.,1.-2.*uv.y,0.,1.),uv);
}
@fragment fn show(v:Vertex) -> @location(0) vec4f {
  return textureSampleLevel(source,linear,v.uv,0.);
}
`;

// Paused mode. Ray/triangle tests use a world-space hierarchy of the exact
// live draw list. Off-screen surfaces and the backs of the visible features
// contribute to reflections and visibility.
export const indirect = shared + /* wgsl */ `
@group(0) @binding(1) var hits:texture_2d<f32>;
@group(0) @binding(2) var depth:texture_depth_2d;
@group(0) @binding(3) var atlas:texture_2d<f32>;
@group(0) @binding(4) var linear:sampler;
@group(0) @binding(5) var<storage,read> materials:array<Finish>;
struct Point { pos:vec3f, oct:u32 }
struct Box { lo:vec4f, hi:vec4f }
struct Contact { t:f32, face:u32, bary:vec2f }
@group(0) @binding(6) var<storage,read> points:array<Point>;
@group(0) @binding(7) var<storage,read> faces:array<vec4u>;
@group(0) @binding(8) var<storage,read> boxes:array<Box>;
@group(0) @binding(9) var out:texture_storage_2d<rgba16float,write>;
` + lookup + /* wgsl */ `
fn octa(k:u32)->vec3f {
  let p=unpack2x16snorm(k);
  let n=vec3f(p,1.-abs(p.x)-abs(p.y));
  return normalize(vec3f(n.xy-select(vec2f(-1.),vec2f(1.),p>=vec2f(0.))*max(-n.z,0.),n.z));
}
fn nearest(o:vec3f,dir:vec3f,far:f32)->Contact {
  let inv=1./select(dir,vec3f(1.e-12),abs(dir)<vec3f(1.e-12));
  var stack:array<u32,32>;
  var top=0u;var ix=0u;
  var res=Contact(far,0u,vec2f(0.));
  loop {
    let box=boxes[ix];
    let a=(box.lo.xyz-o)*inv;
    let b=(box.hi.xyz-o)*inv;
    let l=min(a,b); let h=max(a,b);
    if(max(max(0.,l.x),max(l.y,l.z))<=min(min(h.x,res.t),min(h.y,h.z))){
      if(box.lo.w>=0.) {
        let first=ix+1u;let last=u32(box.hi.w);
        let left=dir[u32(box.lo.w)]>=0.;
        ix=select(last,first,left);
        stack[top]=select(first,last,left);
        top++;
        continue;
      }
      let begin=u32(-1.-box.lo.w);
      let stop=begin+u32(box.hi.w);
      for(var j=begin;j<stop;j++){
        let face=faces[j];
        let p=points[face.x].pos;
        let e=points[face.y].pos-p;
        let f=points[face.z].pos-p;
        let q=cross(dir,f);
        let det=dot(e,q);
        if(abs(det)<1.e-15){continue;}
        let t=o-p;
        let r=cross(t,e);
        let bary=vec2f(dot(t,q),dot(dir,r))/det;
        let z=dot(f,r)/det;
        if(bary.x>=0. && bary.y>=0. && bary.x+bary.y<=1. && z>v.center.w*.021 && z<res.t) {
          res=Contact(z,j,bary);
        }
      }
    }
    if(top==0u){break;}
    top--; ix=stack[top];
  }
  return res;
}
fn hemi(n:vec3f,angle:f32,x:f32)->vec3f {
  let a=normalize(cross(select(vec3f(0.,0.,1.),vec3f(0.,1.,0.),abs(n.z)>.93),n));
  let b=cross(n,a);
  return n*sqrt(1.-x)+sqrt(x)*(cos(angle)*a+sin(angle)*b);
}
fn bounce(src:vec3f,d:vec3f,base:vec3f)->vec3f {
  let far=160.*v.center.w;
  let hit=nearest(src,d,far);
  if(hit.t>=far){return vec3f(0.);}
  let tri=faces[hit.face];
  let t=hit.bary;
  let n=normalize(octa(points[tri.x].oct)*(1.-t.x-t.y)+octa(points[tri.y].oct)*t.x+octa(points[tri.z].oct)*t.y);
  let cosI=dot(n,-d);
  if(cosI<=0.){return vec3f(0.);}
  let q=normalize(n+v.eye.xyz*max(0.,cosI-dot(v.eye.xyz,n)));
  let c=metal(view(q),tri.w);
  let w=(1.-smoothstep(.35,1.,hit.t/far))*smoothstep(.01,.35,cosI);
  return w*(c*select(.85,.90,materials[tri.w].surface.w>.5)-base);
}
@compute @workgroup_size(8,8) fn sampleRays(@builtin(global_invocation_id) id:vec3u){
  let pix=vec2i(id.xy);
  let xy=vec2f(pix)+.5;
  if(any(xy>=v.screen.xy)){return;}
  let hit=textureLoad(hits,pix,0);
  if(hit.w<.5){ textureStore(out,pix,vec4f(0.));return; }
  let z=(.5-textureLoad(depth,pix,0))*v.eye.w;
  let n=normalize(hit.xyz);
  let mat=u32(hit.w-.5);
  let p=plane(xy-vec2f(1.,-1.)*v.light.zw*v.screen.xy*.5)+z*v.eye.xyz;
  let src=p+n*(.028*v.center.w);
  let a=6.283185*fract(noise(xy)+v.sample.x*.618034);
  let phase=fract(noise(xy.yx+vec2f(321.,97.))+v.sample.x*.414214);
  let r=hemi(n,a,phase);
  let h=nearest(src,r,v.center.w*105.).t/v.center.w;
  let occ=select(smoothstep(-.03,.22,dot(r,n))/(1.+h*h*.0012),0.,h>=104.999);
  let rr=reflect(-v.eye.xyz,n);
  let s=materials[mat].surface;
  let spread=clamp(s.z*s.z*.48,.0002,.5);
  let d=hemi(rr,a+3.,spread*fract(phase*2.+.36));
  var c=vec3f(0.);
  if(s.y>0. && dot(n,d)>0.) {
    c=bounce(src,d,metal(view(n),mat))*smoothstep(-.01,.22,dot(d,n))*s.y;
  }
  textureStore(out,pix,vec4f(c,occ));
}
@compute @workgroup_size(8,8) fn floorRays(@builtin(global_invocation_id) id:vec3u){
  let dims=textureDimensions(out);
  if(any(id.xy>=dims)){return;}
  let xy=vec2i(id.xy);
  let px=vec2f(xy)*4.+2.;
  let o=plane(px);
  if(v.screen.w<.5 || v.eye.z<.01){textureStore(out,xy,vec4f(0.));return;}
  let w=o+v.eye.xyz*((v.floor.z-o.z)/v.eye.z);
  var sum=vec2f(0.);
  let phase=noise(vec2f(xy)+vec2f(43.,515.));
  for(var i=0;i<2;i++){
    let j=2.*v.sample.x+f32(i);
    let a=6.283185*fract(noise(vec2f(xy))+j*.381966);
    let q=vec2f(cos(a),sin(a))*sqrt(fract(phase+j*.414214));
    let d=normalize(vec3f(.97*q+v.light.xy,1.));
    let h=nearest(w,d,660.*v.center.w).t/v.center.w;
    sum+=vec2f(1.-smoothstep(220.,565.,h),exp(-.044*h));
  }
  textureStore(out,xy,vec4f(.5*sum*smoothstep(.01,.22,v.eye.z),0.,1.));
}
`;

// Average only the Monte Carlo contribution over compatible neighbours.
// Primary normals, crisp features and highlights stay at pixel resolution.
export const resolve = shared + /* wgsl */ `
@group(0) @binding(1) var hits:texture_2d<f32>;
@group(0) @binding(2) var coords:texture_2d<f32>;
@group(0) @binding(3) var depth:texture_depth_2d;
@group(0) @binding(4) var atlas:texture_2d<f32>;
@group(0) @binding(5) var linear:sampler;
@group(0) @binding(6) var<storage,read> materials:array<Finish>;
@group(0) @binding(7) var indirectLight:texture_2d<f32>;
@group(0) @binding(8) var backdrop:texture_2d<f32>;
@group(0) @binding(9) var previous:texture_2d<f32>;
@group(0) @binding(10) var out:texture_storage_2d<rgba16float,write>;
@group(0) @binding(11) var floorLight:texture_2d<f32>;
` + lookup + /* wgsl */ `
@compute @workgroup_size(8,8) fn filterRays(@builtin(global_invocation_id) id:vec3u){
  let pix=vec2i(id.xy); let xy=vec2f(pix)+.5;
  if(any(xy>=v.screen.xy)){return;}
  let hit=textureLoad(hits,pix,0);
  var c=textureLoad(backdrop,pix,0).xyz;
  if(hit.w<.5 && v.sample.y>.5){
    var sum=vec2f(0.);
    var wt=vec2f(0.);
    let q=xy*.25-.5;
    let center=vec2i(round(q));
    for(var i=-3;i<=3;i++){ for(var j=-3;j<=3;j++){
      let p=clamp(center+vec2i(i,j),vec2i(0),vec2i(textureDimensions(floorLight))-1);
      let u=vec2f(p)-q;
      let w=exp2(-dot(u,u)*vec2f(.21,.81));
      wt+=w;
      sum+=textureLoad(floorLight,p,0).xy*w;
    }}
    c=sky(xy/v.screen.xy)*(1.-dot(vec2f(.56,.235),sum/wt));
  }
  if(hit.w>.5 && v.sample.y>.5){
    let n=normalize(hit.xyz);
    let z=textureLoad(depth,pix,0);
    let radius=clamp(1.22*v.center.w/v.screen.z,2.,5.);
    let alpha=6.283185*(noise(xy)+v.sample.x*.263);
    var rot=vec2f(cos(alpha),sin(alpha));
    var sum=textureLoad(indirectLight,pix,0);var total=1.;
    for(var j=0;j<16;j++){
      rot=spin(rot);
      let step=round(rot*sqrt((f32(j)+1.)/16.)*radius);
      let q=pix+vec2i(step);
      if(any(q<vec2i(0))||any(q>=vec2i(v.screen.xy))){continue;}
      let other=textureLoad(hits,q,0);
      if(other.w!=hit.w){continue;}
      let dz=(z-textureLoad(depth,q,0))*v.eye.w;
      let dp=(v.screen.z*(v.right.xyz*step.x-v.up.xyz*step.y)+v.eye.xyz*dz)/v.center.w;
      let w=smoothstep(.915,.987,dot(n,other.xyz))*exp2(-.045*dot(dp,dp)-3.9*abs(dot(dp,n))-.112*f32(j));
      sum+=textureLoad(indirectLight,q,0)*w;total+=w;
    }
    sum/=total;
    c=shade(n,u32(hit.w-.5),textureLoad(coords,pix,0),xy/v.screen.xy,sum.w,vec4f(sum.xyz,0.));
  }
  let old=textureLoad(previous,pix,0).rgb;
  let next=mix(old,c,1./(v.sample.x+1.));
  textureStore(out,pix,vec4f(next,1.));
}
`;
