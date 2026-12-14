import { hierarchy, normalDecode } from "./studio-bvh.js";

// Distances are in world units. The CAD camera is perspective. Mesh
// replays use a parallel projection so a zoom never changes perspective.
const frame = /* wgsl */ `
struct Camera {
  center:vec4f, right:vec4f, up:vec4f, eye:vec4f,
  screen:vec4f, floor:vec4f, sample:vec4f, rig:vec4f,
  // shift.xy is the lens offset. reuse.xy is (valid through, has edits).
  // scene holds the zero-based frame, instance node count, motion and
  // whether the previous frame belongs to the same view and geometry.
  shift:vec4f, reuse:vec4f, scene:vec4f,
  lx:vec4f, ly:vec4f, lz:vec4f, hx:vec4f, hy:vec4f, hz:vec4f,
}
@group(0) @binding(0) var<uniform> v: Camera;
// Use the first few path samples to establish a smooth floor. A ground
// ray is cheap compared with a complete path. Stop when we are ahead
// and resume at two rays per sample once the object catches up.
fn floorSamples(count:u32)->u32 {
  if(inMotion()){return 4u*count;}
  return max(2u*count,min(32u,8u*count));
}
fn inMotion()->bool{return v.scene.z>.5;}
fn principal()->vec2f {
  return v.shift.xy;
}
fn view(q:vec3f)->vec3f {
  return vec3f(dot(q,v.right.xyz),dot(q,v.up.xyz),dot(q,v.eye.xyz));
}
fn luma(rgb:vec3f)->f32 { return dot(rgb,vec3f(.2126,.7152,.0722)); }
fn pow5(x:f32)->f32 { let q=x*x; return q*q*x; }
fn sky(uv:vec2f)->vec3f {
  if(v.sample.w>.5){
    let t=pow(clamp(1.-uv.y,0.,1.),2.95);
    return mix(vec3f(.96,.962,.966),vec3f(.868,.875,.881),t);
  }
  return mix(vec3f(.99,.99,.994),vec3f(.946,.954,.965),smoothstep(-.5,.85,1.-uv.y-.3*uv.x));
}
`;

const directions = /* wgsl */ `
// Pixel-specific permutations avoid coherent bands and keep separate
// integration dimensions for subpixel coverage and each scattering event.
fn hash32(x:u32)->u32 {
  var h=(x^(x>>16u))*0x7feb352du;
  h=(h^(h>>15u))*0x846ca68bu;
  return h^(h>>16u);
}
fn unpackRandom(h:u32)->vec2f {
  return (vec2f(f32(h&65535u),f32(h>>16u))+.5)*(1./65536.);
}
// A scrambled Sobol pair. Reversing at the end lets multiplication
// scramble low-significance digits without changing the prefix strata.
fn owen(bits:u32,key:u32)->f32 {
  var x=bits+key;
  x^=x*0x3d20adeau;
  x^=x*0x05526c56u;
  x^=x*0x53a22864u;
  return f32(reverseBits(x)>>8u)*(1./16777216.);
}
fn sequence(p:u32,i:u32,b:u32)->vec2f {
  let seed=hash32(p+(b+1u)*0x7f4a7c15u);
  if(b>1u){return unpackRandom(hash32(seed+i*0x3c6ef375u));}
  var y=i;
  y^=(y>>1u)&0x55555555u;
  y^=(y>>2u)&0x33333333u;
  y^=(y>>4u)&0x0f0f0f0fu;
  y^=(y>>8u)&0x00ff00ffu;
  return vec2f(owen(i,seed),owen(y,hash32(seed)));
}
// A two-dimensional lattice distributes the first ray directions and
// lobe choices over neighbouring pixels. The small independent offset
// breaks up repeating patterns. Stills use per-pixel Owen sequences.
fn screenPoint(q:vec2u,step:u32)->vec2f {
  let p=vec2f(q);
  let a=vec2f(dot(p,vec2f(-.282515,.282713)),dot(p,vec2f(.286694,.432357)));
  let b=vec2f(dot(p,vec2f(-.413426,.125744)),dot(p,vec2f(.010903,-.376742)));
  let c=vec2f(dot(p,vec2f(.346899,.050716)),dot(p,vec2f(.463353,.265944)));
  let d=vec2f(dot(p,vec2f(-.136125,.432802)),dot(p,vec2f(.180675,.307258)));
  return select(select(a,b,(step&1u)>0u),select(c,d,(step&1u)>0u),step>=2u);
}
fn basis(n:vec3f)->mat3x3f {
  let a=normalize(cross(select(vec3f(0.,0.,1.),vec3f(0.,1.,0.),abs(n.z)>.93),n));
  return mat3x3f(a,cross(n,a),n);
}
// Sample the visible GGX microfacet normal in stretched tangent space.
fn glossy(V:vec3f,n:vec3f,alpha:vec2f,u:vec2f,tangent:vec3f)->vec3f {
  var frame=basis(n);
  let t0=cross(n,tangent);
  if(dot(t0,t0)>1.e-8){
    let b=normalize(t0);
    frame=mat3x3f(cross(b,n),b,n);
  }
  let v0=transpose(frame)*V;
  let vh=normalize(vec3f(alpha*v0.xy,max(.000001,v0.z)));
  let lensq=dot(vh.xy,vh.xy);
  let t=select(vec3f(1.,0.,0.),vec3f(-vh.y,vh.x,0.)*inverseSqrt(max(1.e-14,lensq)),lensq>1.e-12);
  let phi=6.283185*u.x;
  let a=sqrt(u.y)*cos(phi);
  let b=mix(sqrt(max(0.,1.-a*a)),sqrt(u.y)*sin(phi),.5+.5*vh.z);
  let h=t*a+cross(vh,t)*b+vh*sqrt(max(0.,1.-a*a-b*b));
  return frame*normalize(vec3f(h.xy*alpha,max(.00001,h.z)));
}
fn masking(c:f32,alpha:f32)->f32 {
  let a2=alpha*alpha;
  return (2.*c)/max(1.e-7,c+sqrt(a2+(1.-a2)*c*c));
}
`;

const metals = /* wgsl */ `
struct Finish { color:vec4f, surface:vec4f }
@group(0) @binding(1) var<storage,read> materials:array<Finish>;
@group(0) @binding(2) var atlas:texture_2d<f32>;
@group(0) @binding(3) var linear:sampler;
fn materialOf(k:u32,body:u32)->u32 {return k&255u;}
fn tooling(u:f32)->f32{
  let q=fract(u);
  let i=floor(u);
  let t=fract(vec2f(i,i+1.)*.618034);
  let y=fract((t+39.28)*t*(t+2.74));
  return mix(y.x,y.y,q*q*(3.-2.*q))-.5;
}
fn metalColor(m:Finish)->vec3f {
  let colors=array<vec3f,6>(vec3f(.535,.56,.59),vec3f(.113,.134,.16),vec3f(.54,.563,.591),vec3f(.92,.525,.135),vec3f(.113,.132,.155),vec3f(.27,.302,.334));
  let base=colors[u32(m.surface.x)];
  // The neutral probes encode a prelit finish. Keep a separate
  // reflectance for each additional bounce in linear light.
  let alloy=select(min(vec3f(.96),pow(base,vec3f(.675))),base,v.sample.w>.5);
  return mix(m.color.rgb*m.color.rgb,alloy*m.color.rgb,m.surface.y);
}
fn modelSurface(k:u32,p:vec3f,n:vec3f,instance:u32)->Material {
  let m=materials[k];
  // The neutral probes already contain a distribution of microfacet
  // slopes. Sample the residual lobe here. Softboxes are explicit lights.
  let cut=m.surface.w>.5;
  let soft=v.sample.w>.5;
  let rough=m.surface.z*select(mix(1.,.55,m.surface.y),1.,soft);
  var color=metalColor(m);
  var axis=vec3f(0.);
  var finish=rough;
  if(cut) {
    let b=pose[instance];
    let local=modelPoint(p,b);
    let dir=vec3f(-local.y,local.x,0.);
    axis=vec3f(dot(dir,b.x.xyz),dot(dir,b.y.xyz),dot(dir,b.z.xyz));
    let radial=local.xy/max(.00001,length(local.xy));
    let end=smoothstep(.72,.97,abs(dot(n,normalize(vec3f(b.x.z,b.y.z,b.z.z)))));
    let coord=mix(-local.z,length(local.xy),end);
    let detail=1.-smoothstep(.05,.47,v.screen.z);
    let grain=.019*tooling(coord*1.78)+detail*(.023*tooling(coord*5.43)+.016*tooling(coord*16.11));
    if(soft){
      finish+=grain*.53;
    }else{
      let band=pow(abs(dot(radial,normalize(vec2f(.71,.83)))),6.);
      let sheen=.925+.086*band-.047*radial.y;
      color*=max(.5,mix(1.,sheen*sheen,end)*(.953+.067*max(0.,dot(n,normalize(vec3f(-3,-3,5)))))+grain);
    }
  }
  return Material(color,m.surface.y*select(1.,.964,cut),finish,0.,0.,1.,axis);
}
fn printMetal(color:vec3f)->vec3f {
  let x=pow(max(vec3f(.0001),color-.00486),vec3f(1.0997));
  return clamp(1.0126*x/(x+.25423),vec3f(0.),vec3f(1.));
}
fn display(x:vec3f)->vec3f {
  if(v.sample.w>.5){return printMetal(x*vec3f(1.045,1.03,1.02)+vec3f(.009,.01,.011));}
  let p=max(x,vec3f(0.));
  return pow(p/(1.+.63*p),vec3f(1./2.2));
}
fn background(d:vec3f,uv:vec2f,w:f32)->vec3f {
  let c=sky(uv)*(1.-w);
  if(v.sample.w>.5){return .00486+pow(.25423*c/(1.0126-c),vec3f(.90934));}
  let f=pow(c,vec3f(2.2));
  return f/(1.-.63*f);
}

// A set of rectangular diffusers, strips and reflection cards. Coordinates
// are relative to the scene extent, in the same basis as the metal probes.
fn onSet(w:vec3f)->vec3f {
  return mat3x3f(vec3f(.97437,.22495,0.),vec3f(-.07509,.32525,.94264),
                 vec3f(.21204,-.91848,.33381))*view(w);
}
fn card(p:vec3f,d:vec3f,center:vec3f,halfSize:vec2f,spread:f32)->f32{
  let n=normalize(center);
  let face=dot(d,n);
  if(face<=0.){return 0.;}
  let u=normalize(vec3f(-n.y,n.x,0.));
  let w=cross(n,u);
  let inv=face/max(.001,dot(center-p,n));
  let delta=d+(p-center)*inv;
  let offset=vec2f(dot(u,delta),dot(w,delta));
  let s=vec2f(dot(u,d),dot(w,d));
  let w2=spread*spread*(vec2f(1.)-s.yx*s.yx)/(face*face+.0001);
  let lo=offset-halfSize*inv;
  let hi=offset+halfSize*inv;
  let cdf=.5*(hi*inverseSqrt(w2+hi*hi)-lo*inverseSqrt(w2+lo*lo));
  return cdf.x*cdf.y;
}
fn panels(point:vec3f,dir:vec3f,rough:f32)->vec3f {
  let p=onSet(point-v.rig.xyz)*(2.69*v.rig.w)+vec3f(0.,0.,.17);
  let d=onSet(dir);
  let s=max(.016,rough*rough*1.66);
  var light=vec3f(.12,.14,.17);
  light+=vec3f(1.,.967,.925)*12.3*card(p,d,vec3f(-4,-3,7),vec2f(3,2.5),s);
  light+=vec3f(.89,.94,1.)*13.05*card(p,d,vec3f(1,4,3),vec2f(3,.435),s);
  light+=vec3f(.91,.95,1.)*21.2*card(p,d,vec3f(4.7,-1.1,1.24),vec2f(.465,2.7),s);
  light+=vec3f(1,.965,.91)*31.55*card(p,d,vec3f(-4.8,.58,.42),vec2f(.225,2.),s);
  light+=vec3f(1,.97,.93)*12.17*card(p,d,vec3f(-1.8,-4.2,1),vec2f(.5,2.1),s);
  light+=vec3f(.84,.82,.79)*card(p,d,vec3f(.2,-3.8,-2.6),vec2f(3.1,.85),s);
  light-=vec3f(.104,.124,.154)*card(p,d,vec3f(2,-4,.3),vec2f(.46,2.4),s);
  light+=vec3f(.56,.54,.51)*card(p,d,vec3f(-4,-1,-1.8),vec2f(2.,1.),s);
  light-=vec3f(.098,.118,.148)*card(p,d,vec3f(-4.2,-1.7,1.3),vec2f(.55,2.5),s);
  light+=vec3f(.41,.39,.36)*card(p,d,vec3f(4,1.2,-2.4),vec2f(3.,.775),s);
  return max(light,vec3f(.016));
}

// The neutral rig uses the same studio probe as the live machining view.
// Convert reflection directions back to directions on the mirrored sphere.
fn radiance(p:vec3f,d:vec3f,id:u32,diffuse:bool)->vec3f {
  if(v.sample.w>.5){
    var energy=panels(p,d,.08);
    if(diffuse){
      let q=onSet(p-v.rig.xyz)*(2.69*v.rig.w)+vec3f(0.,0.,.17);
      let dir=onSet(d);
      energy+=vec3f(.95,.975,1.)*4.84*card(q,dir,vec3f(0,1,9),vec2f(6,6),.016);
      energy=mix(energy,vec3f(2.27,2.31,2.35),smoothstep(0.,.33,-dir.z));
    }
    return energy;
  }
  let D=view(d)+vec3f(0.,0.,1.);
  let h=D*inverseSqrt(max(1.e-10,dot(D,D)));
  let res=materials[id];
  let k=select(0u,u32(res.surface.x),res.surface.y>=.999);
  let tile=vec2f(f32(k%3u),f32(k/3u));
  let uv=(tile+.5+vec2f(h.x,-h.y)*.48539)/vec2f(3.,2.);
  let c=textureSampleLevel(atlas,linear,uv,0.).rgb;
  let weighted=pow(vec3f(.535,.56,.59),vec3f(.675));
  let f=select(weighted,metalColor(Finish(vec4f(1.),res.surface)),res.surface.y>=.999);
  let L=pow(c,vec3f(2.2));
  return L/((1.-.63*L)*max(f,vec3f(.06)));
}
`;

const cad = /* wgsl */ `
struct Finish {
  color:vec4f, surface:vec4f, grain:vec4f,
}
@group(0) @binding(1) var<storage,read> materials:array<Finish>;

fn knot(p:vec2f)->f32 {
  var q=fract(p.xyx*vec3f(.1031,.1030,.0973));
  q+=dot(q,q.yzx+33.33);
  return fract((q.x+q.y)*q.z);
}
fn noise2d(p:vec2f)->f32 {
  let i=floor(p);
  let f=smoothstep(vec2f(0.),vec2f(1.),fract(p));
  return mix(mix(knot(i),knot(i+vec2f(1.,0.)),f.x),
             mix(knot(i+vec2f(0.,1.)),knot(i+1.),f.x),f.y);
}
fn timber(base:vec3f,p:vec3f,axis:vec3f,pixel:f32)->vec3f {
  let across=normalize(cross(axis,select(vec3f(1.,0.,0.),vec3f(0.,0.,1.),abs(axis.z)<.88)));
  let along=dot(p,axis);
  let section=vec2f(dot(p,across),dot(p,cross(axis,across)));
  let radius=length(section+vec2f(415.,288.));
  let warp=6.5*noise2d(vec2f(along*.004,radius*.013))+.6*noise2d(vec2f(along*.021,radius*.072));
  let q=vec2f(along,radius+warp);
  let broad=noise2d(q*vec2f(.007,.105));
  let bands=sin(.84*q.y+2.*broad)*.5+.5;
  let fibres=noise2d(q*vec2f(.055,1.7));
  let weight=.15*(broad-.5)+.12*(.31-bands*bands*bands)*(1.-smoothstep(.7,4.,pixel))
               +.15*(fibres-.5)*(1.-smoothstep(.25,1.8,pixel));
  return base*(1.+vec3f(.80,1.04,1.28)*weight);
}
fn materialOf(k:u32,body:u32)->u32 {return select(body,k-1u,k!=0u);}
fn modelSurface(k:u32,p:vec3f,n:vec3f,instance:u32)->Material {
  let m=materials[k];
  var color=m.color.rgb;
  if(dot(m.grain.xyz,m.grain.xyz)>.5) {
    let local=modelPoint(p,pose[instance]);
    color=timber(color,local,m.grain.xyz,v.rig.w*v.screen.z*length(p-v.center.xyz));
  }
  return Material(color,m.surface.x,m.surface.y,m.surface.z,m.surface.w,m.color.w,vec3f(0.));
}
fn display(x0:vec3f)->vec3f {
  var x=max(vec3f(0.),x0);
  x*=.86+.17*smoothstep(vec3f(.02),vec3f(.49),x);
  let high=max(x.r,max(x.g,x.b));
  let bend=max(high-.60,0.);
  x*=(.60+.40*bend/(bend+.40))/max(.60,high);
  x=mix(x,vec3f(max(x.r,max(x.g,x.b))),.39*bend/(bend+2.25));
  return mix(12.92*x,1.055*pow(x,vec3f(1./2.4))-.055,step(vec3f(.0031308),x));
}
fn background(d:vec3f,uv:vec2f,w:f32)->vec3f {
  let c=mix(vec3f(.91,.901,.888),vec3f(.686,.70,.718),smoothstep(-.31,.105,d.z));
  return pow(c,vec3f(2.25))*max(.016,1.-w);
}
fn panel(p:vec3f,d:vec3f,center:vec3f,halfSize:vec2f)->f32 {
  let z=normalize(center);
  let h=dot(d,z);
  if(h<=.05){return 0.;}
  let x=normalize(cross(vec3f(0.,0.,1.),z));
  let y=cross(z,x);
  let q=p+d*(dot(center-p,z)/h)-center;
  let edge=abs(vec2f(dot(q,x),dot(q,y)));
  let mask=1.-smoothstep(halfSize-.034,halfSize+.034,edge);
  return mask.x*mask.y*max(.18,1.-.38*edge.y/halfSize.y);
}
fn radiance(p:vec3f,d:vec3f,id:u32,diffuse:bool)->vec3f {
  var c=mix(vec3f(.94,.925,.91),vec3f(.055,.065,.068),smoothstep(-.325,-.025,d.z));
  c=mix(c,vec3f(.49,.515,.556),smoothstep(.075,.65,d.z));
  c+=vec3f(5.5,5.39,5.25)*panel(p,d,vec3f(-.68,-.08,1.35),vec2f(1.51,.518));
  c+=vec3f(4.45,4.68,4.79)*panel(p,d,vec3f(1.4,.26,1.28),vec2f(1.9,.14));
  c+=vec3f(4.25,4.38,4.42)*panel(p,d,vec3f(-1.45,.01,1.11),vec2f(1.65,.105));
  c+=vec3f(5.3,5.08,4.93)*panel(p,d,vec3f(.0,-1.66,1.08),vec2f(1.25,.20));
  c+=vec3f(6.55,6.5,6.4)*panel(p,d,vec3f(1.16,-.64,1.155),vec2f(.545,.181));
  c+=vec3f(4.73,4.8,5.)*panel(p,d,vec3f(.12,1.78,.27),vec2f(.23,1.16));
  c+=vec3f(1.5,1.49,1.45)*panel(p,d,vec3f(-1.26,-1.24,-.32),vec2f(.31,1.06));
  return c*.92;
}
`;

const surface = /* wgsl */ `
struct Pose { x:vec4f, y:vec4f, z:vec4f, nx:vec4f, ny:vec4f, nz:vec4f }
@group(0) @binding(11) var<storage,read> pose:array<Pose>;
fn modelPoint(p:vec3f,b:Pose)->vec3f {
  return mat3x3f(b.nx.xyz,b.ny.xyz,b.nz.xyz)*(p-vec3f(b.x.w,b.y.w,b.z.w));
}
struct Material {
  color:vec3f, metal:f32, rough:f32, coat:f32, emission:f32, opacity:f32, tangent:vec3f,
}
struct Pixel { normal:u32, depth:f32, coverage:u32, shade:u32 }
fn pack(n:vec3f)->u32 {
  let m=n/(abs(n.x)+abs(n.y)+abs(n.z));
  let reflected=select(vec2f(-1.),vec2f(1.),m.xy>=vec2f(0.))*(1.-abs(m.yx));
  return pack2x16snorm(select(m.xy,reflected,m.z<0.));
}
`;

const integrator = /* wgsl */ `
@group(0) @binding(4) var<storage,read_write> sums:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> pixels:array<Pixel>;

// A fixed ray keeps its exact result until an edit can reach it. The
// bounds cover additions and removals all the way to the last hit,
// including misses and the four independent ground-light samples.
fn expiry(q:vec2u,frame:u32)->u32 {
  if(assembly || !inMotion()){return 0u;}
  let end=u32(v.reuse.x);
  if(v.reuse.y<.5){return end;}
  // Stagger renewals so a single full redraw never renews all at once.
  let phase=((q.x>>4u)+7u*(q.y>>4u))%17u;
  return min(end,frame+(phase+17u-frame%17u)%17u);
}
fn validThrough(valid:u32,o:vec3f,d:vec3f,limit:f32)->u32 {
  if(assembly || valid==0u || v.reuse.y<.5){return valid;}
  let inv=1./select(d,vec3f(1.e-12),abs(d)<vec3f(1.e-12));
  let x0=(v.lx-o.x)*inv.x;
  let x1=(v.hx-o.x)*inv.x;
  let y0=(v.ly-o.y)*inv.y;
  let y1=(v.hy-o.y)*inv.y;
  let z0=(v.lz-o.z)*inv.z;
  let z1=(v.hz-o.z)*inv.z;
  let stop=min(min(max(x0,x1),vec4f(limit)),min(max(y0,y1),max(z0,z1)));
  let start=max(max(min(x0,x1),vec4f(0.)),max(min(y0,y1),min(z0,z1)));
  return select(valid,0u,any(start<=stop*1.000002));
}

// A matte shadow catcher is visible only to primary rays. The area of
// the light and the apparent distance of the hit control the penumbra.
fn shadow(o:vec3f,d:vec3f,u:vec2f,valid:ptr<function,u32>)->f32 {
  if(v.floor.w<.5 || d.z>=-.001){return 0.;}
  let t=(v.floor.z-o.z)/d.z;
  if(t<0.){return 0.;}
  let ground=o+t*d;
  if(any(abs(ground.xy-v.rig.xy)/(v.center.w*350.)>vec2f(1.4))){return 0.;}
  let a=u.x*6.283185;
  let s=.97*sqrt(u.y)*vec2f(cos(a),sin(a));
  if(v.screen.w>0.){
    let ray=normalize(vec3f(s+vec2f(-.13,.12),.85+sqrt(1.-u.y)));
    let limit=1./350.;
    let hit=contact(ground,ray,.001*limit,1.);
    let fade=1.-smoothstep(.64,1.23,length(ground.xy));
    return fade*(.765*(1.-smoothstep(.095,.84,hit.t))+.222*exp(-hit.t*59.));
  }
  let ray=normalize(vec3f(s+vec2f(-.24,-.13),1.));
  let dist=contact(ground,ray,.008*v.center.w,660.*v.center.w).t;
  *valid=validThrough(*valid,ground,ray,dist+.008*v.center.w);
  let h=dist/v.center.w;
  let direct=.56*(1.-smoothstep(220.,565.,h))+.235*exp(-.044*h);
  let soft=.103*(1.-smoothstep(55.,335.,h))+.60*exp(-.038*h);
  return select(direct,soft,v.sample.w>.5)*smoothstep(.01,.22,-d.z);
}

// A soft ground shadow is band-limited. Trace the ground separately
// at quarter size and reconstruct it behind the full-resolution silhouette.
@group(0) @binding(9) var<storage,read_write> shadows:array<f32>;
@compute @workgroup_size(8,8) fn floorLight(@builtin(global_invocation_id) gid:vec3u){
  let dims=(vec2u(v.screen.xy)+3u)/4u;
  if(any(gid.xy>=dims)){return;}
  let idx=gid.y*dims.x+gid.x;
  // The final quarter-size plane stores the expiry of the entire sum.
  // Replay frames are bounded by 10 million, exactly representable here.
  let slot=(dims.x+u32(v.screen.x))*dims.y+idx;
  let cache=!assembly && inMotion();
  let frame=u32(v.scene.x);
  if(cache && v.scene.w>.5 && shadows[slot]>=v.scene.x){return;}
  var valid=expiry(gid.xy,frame);
  let xy=vec2f(gid.xy)*4.+2.;
  let off=(xy-v.screen.xy*.5+principal())*v.screen.z;
  let dp=v.right.xyz*off.x-v.up.xyz*off.y;
  var o=v.center.xyz;
  var d=-v.eye.xyz;
  if(v.screen.w>0.){d=normalize(dp+d*v.screen.w);}else{o+=dp;}
  let sample=u32(v.sample.x);
  var seed=gid.x+gid.y*65537u;
  let start=floorSamples(sample);
  let end=floorSamples(sample+1u);
  if(start==end){return;}
  var sum=select(shadows[idx],0.,sample==0u);
  for(var i=start;i<end;i++){
    var j=i;
    if(inMotion()){
      seed=(gid.x>>2u)+(gid.y>>2u)*65537u;
      let cell=(gid.x&1u)+2u*(gid.y&1u)+4u*((gid.x>>1u)&1u)+8u*((gid.y>>1u)&1u);
      j+=cell*4u;
    }
    sum+=shadow(o,d,sequence(seed,j,0u),&valid);
  }
  shadows[idx]=sum;
  if(cache){shadows[slot]=f32(valid);}
}


// Resolve the horizontal half of the separable ground filter once per
// shadow row. The prefix remains the unfiltered sum for later samples.
@compute @workgroup_size(8,8) fn blurFloor(@builtin(global_invocation_id) gid:vec3u) {
  let size=(vec2i(v.screen.xy)+3)/4;
  let q=vec2i(gid.xy);
  let width=i32(v.screen.x);
  if(q.x>=width || q.y>=size.y){return;}
  let x=(f32(q.x)+.5)*.25-.5;
  let mid=i32(round(x));
  let radius=select(3,5,inMotion());
  let sigma=select(.37,.09,inMotion());
  var sum=0.;var den=0.;
  for(var i=-radius;i<=radius;i++){
    let p=clamp(mid+i,0,size.x-1);
    let dx=f32(p)-x;
    let k=exp2(-sigma*dx*dx);
    sum+=shadows[q.y*size.x+p]*k;
    den+=k;
  }
  shadows[size.x*size.y+q.y*width+q.x]=sum/den;
}

// Accumulate a guide behind a transmitting surface even if a fine feature
// covers only a fraction of a pixel. Reflecting paths do not vote on the
// albedo behind the glass. Two halves hold a sum and its sample count.
fn behindGlass(prev:u32,color:vec3f)->u32 {
  return pack2x16float(unpack2x16float(prev)+vec2f(clamp(luma(color),0.,4.)+.012,1.));
}

@compute @workgroup_size(8,8) fn integrate(@builtin(global_invocation_id) gid:vec3u){
  if(any(gid.xy>=vec2u(v.screen.xy))){return;}
  let idx=gid.x+gid.y*u32(v.screen.x);
  // In opaque replays the glass guide is free. Store the inclusive
  // frame through which every segment of this sample misses all edits.
  let cache=!assembly && inMotion();
  let frame=u32(v.scene.x);
  if(cache && v.scene.w>.5 && pixels[idx].shade>=frame){return;}
  var valid=expiry(gid.xy,frame);
  let sample=u32(v.sample.x);
  let eps=.0018*v.center.w;
  let far=v.eye.w;
  let xy=vec2f(gid.xy)+.5+v.sample.yz;
  let off=(xy-v.screen.xy*.5+principal())*v.screen.z;
  let dp=v.right.xyz*off.x-v.up.xyz*off.y;
  var o=v.center.xyz;
  var d=-v.eye.xyz;
  if(v.screen.w>0.){d=normalize(dp+d*v.screen.w);}else{o+=dp;}
  var pi=Pixel(0u,0.,0u,0u);
  var sum=vec4f(0.);
  if(sample>0u){pi=pixels[idx];sum=sums[idx];}
  let p=gid.x+gid.y*65537u;
  var throughput=vec3f(1.);
  var light=vec3f(0.);
  var depth=0u;
  var straight=true;
  var lastSurface=0u;
  var diffuse=false;
  for(var step=0u;step<12u;step++){
    let hit=contact(o,d,eps,far);
    if(cache){
      valid=validThrough(valid,o,d,hit.t+eps);
      pi.shade=valid;
    }
    if(hit.t>=far){
      if(step==0u){
        pixels[idx]=pi;
        sums[idx]=sum;
        return;
      }
      if(straight){
        let through=throughput*background(d,xy/v.screen.xy,shadow(o,d,sequence(p,sample,step),&valid));
        pi.shade=behindGlass(pi.shade,through);
        light+=through;
      }else{
        light+=throughput*radiance(o,d,lastSurface,diffuse);
      }
      break;
    }
    let tag=faces[hit.face].w;
    let surface=materialOf(tag,hit.body);
    lastSurface=surface;
    let g=hitNormal(hit);
    let n=select(g,-g,dot(g,d)>0.);
    let point=o+hit.t*d;
    let m=modelSurface(surface,point,n,hit.body);
    if(step==0u){
      if((pi.coverage&65535u)==0u){
        pi.normal=pack(n);
        pi.depth=hit.t*abs(dot(d,v.eye.xyz));
        pi.coverage=(surface+1u)<<16u;
      }
      pi.coverage++;
    }
    if(step>0u&&straight&&m.opacity>=.999){
      pi.shade=behindGlass(pi.shade,throughput*(m.color+.016));
    }
    var rnd=sequence(p,sample,step);
    var toss=fract(unpackRandom(hash32(p+step*0x68bc21ebu))+f32(sample)*vec2f(.61803399,.41421356));
    if(inMotion()&&step<2u){
      let local=screenPoint(gid.xy,step);
      rnd=fract(local+vec2f(.331,.796)+0.068*(unpackRandom(hash32(p+step*0xa46398b7u))-.5));
      toss=fract(screenPoint(gid.xy,2u+step)+vec2f(.316,.119));
    }
    let nov=clamp(-dot(n,d),.00001,1.);
    let edge=pow5(1.-nov);
    if(m.opacity<.999){
      let F=.045+.955*edge;
      if(toss.x<F){
        straight=false;
        d=reflect(d,n);
        o=point+n*(2.*eps);
      }else{
        let tint=mix(vec3f(1.),sqrt(m.color),min(1.,m.opacity*1.28));
        let density=inverseSqrt(1.-(1.-nov*nov)/2.25);
        let peak=max(m.color.x,max(m.color.y,m.color.z));
        let dye=mix(vec3f(1.),(m.color+.025)/(peak+.025),.75*m.opacity*(1.-smoothstep(.45,1.,peak)));
        throughput*=pow(max(vec3f(.00001),tint*dye),vec3f(density));
        o=point+d*(2.*eps);
      }
      continue;
    }
    straight=false;
    let albedo=m.color;
    light+=throughput*m.emission*albedo;

    let coat=m.coat*(.042+.85*edge);
    let tint=mix(vec3f(.038),albedo,m.metal);
    let fs=mix(tint,vec3f(1.),edge);
    let spec=mix(fs,vec3f(1.),coat);
    let diff=albedo*(1.-m.metal)*(1.-coat)*(.962*(1.-edge));
    if(depth+1u>=u32(v.floor.x)){break;}
    let s=luma(spec);
    let ratio=select(1.,4.,m.metal>.8 && v.screen.w==0.);
    let prob=clamp(s/(s+ratio*luma(diff)+1.e-8),.025,1.);
    diffuse=toss.x>=prob;
    if(!diffuse){
      let isCoat=toss.y*s<coat;
      let rough=select(m.rough,.135,isCoat);

      let alpha=clamp(rough*rough,.002,1.);
      let scale=select(vec2f(1.),vec2f(1.0985,.9103),dot(m.tangent,m.tangent)>.0);
      let h=glossy(-d,n,scale*alpha,rnd,m.tangent);
      let f=mix(tint,vec3f(1.),pow5(1.-clamp(dot(h,-d),0.,1.)));
      d=reflect(d,h);
      let cosOut=dot(d,n);
      if(cosOut<=0.){break;}
      let response=select(f*((1.-coat)*s/max(1.e-6,s-coat)),vec3f(s),isCoat);
      throughput*=response*(masking(cosOut,alpha)/prob);
    }else{
      d=hemi(n,6.283185*rnd.x,rnd.y);
      throughput*=diff/(1.-prob);
    }
    o=point+n*(2.*eps);
    depth++;
    if(depth>=3u){
      let keep=clamp(max(throughput.r,max(throughput.g,throughput.b)),0.52,.95);
      if(unpackRandom(hash32(p^0x7fe97213u^sample^(step<<16u))).x>=keep){break;}
      throughput/=keep;
    }
  }
  let y=luma(light);
  let limit=select(13.,3.2,depth>1u);
  light*=min(1.,limit/max(.000001,y));
  let v0=luma(light);
  sums[idx]=sum+vec4f(light,v0*v0);
  pixels[idx]=pi;
}
`;

// The raw radiance, sample variance, centre-hit normal, depth and
// coverage stay resident. Filtering never feeds back into accumulation.
const resolve = /* wgsl */ `
@group(0) @binding(4) var<storage,read> sums:array<vec4f>;
@group(0) @binding(5) var<storage,read> pixels:array<Pixel>;
@group(0) @binding(6) var intermediate:texture_storage_2d<rgba16float,write>;
@group(0) @binding(7) var source:texture_2d<f32>;

fn coverage(g:Pixel)->f32 {return f32(g.coverage&65535u);}
fn albedo(g:Pixel)->f32 {
  let t=unpack2x16float(g.shade);
  return max(.012,t.x/max(1.,t.y));
}
fn usable(q:vec2i)->bool {return all(q>=vec2i(0))&&all(q<vec2i(v.screen.xy));}
fn indexOf(q:vec2i)->u32 {return u32(q.y)*u32(v.screen.x)+u32(q.x);}
@group(0) @binding(8) var<storage,read> shadows:array<f32>;
fn floorAt(xy:vec2f)->f32 {
  let size=(vec2i(v.screen.xy)+3)/4;
  let uv=xy*.25-.5;
  let mid=vec2i(round(uv));
  let samples=f32(floorSamples(u32(v.sample.x)+1u));
  if(v.floor.y<.5){return shadows[mid.y*size.x+mid.x]/samples;}
  let radius=select(3,5,inMotion());
  let sigma=select(.37,.09,inMotion());
  var sum=0.;var den=0.;
  for(var j=-radius;j<=radius;j++){
    let p=clamp(mid.y+j,0,size.y-1);
    let dy=f32(p)-uv.y;
    let k=exp2(-sigma*dy*dy);
    sum+=shadows[size.x*size.y+p*i32(v.screen.x)+i32(xy.x)]*k;
    den+=k;
  }
  return sum/(den*samples);
}
fn first(idx:u32,pix:vec2i,stride:i32,level:u32)->vec4f {
  let g=pixels[idx];
  let count=v.sample.x+1.;
  let samples=coverage(g);
  if(samples==0.){return vec4f(0.);}
  let center=select(sums[idx]/max(1.,samples),textureLoad(source,pix,0),level>0u);
  let normal=octa(g.normal);
  let n=view(normal);
  let pixelWidth=v.screen.z*select(1.,g.depth/max(.00001,v.screen.w),v.screen.w>0.);
  let tangent=(vec2f(pix)+.5-.5*v.screen.xy+principal())*vec2f(1.,-1.)*v.screen.z;
  let incidence=n.z-select(0.,dot(n.xy,tangent),v.screen.w>0.);
  let footprint=pixelWidth/max(.15,incidence);
  var color=center.rgb;
  var ws=1.;

  let y=luma(center.rgb);
  let al=albedo(g);
  let y0=luma(sums[idx].rgb)/max(1.,samples);
  let variance=max(.0001,sums[idx].w/max(1.,samples)-y0*y0);
  for(var j=-2;j<=2;j++){
    for(var i=-2;i<=2;i++){
      let r2=i*i+j*j;
      if(r2==0||r2>select(8,2,level==4u||(inMotion()&&level>=2u))){continue;}
      let delta=vec2i(i,j)*stride;
      let cell=pix+delta;
      if(!usable(cell)){continue;}
      let other=indexOf(cell);
      let h=pixels[other];
      let k=coverage(h);
      let w=exp2(-.34*f32(r2));
      if(g.coverage>>16u!=h.coverage>>16u){continue;}
      let cosine=dot(normal,octa(h.normal));
      if(cosine<.94){continue;}
      let inPlane=dot(vec2f(delta)*vec2f(n.x,-n.y),vec2f(pixelWidth))+(g.depth-h.depth)*incidence;
      let err=abs(inPlane)/max(footprint,v.center.w*.001);
      var cw=w*exp2(-.88*err*err-(180.+125.*f32(level))*max(0.,1.-cosine));
      var val=sums[other]/max(1.,k);
      if(level>0u){val=textureLoad(source,cell,0);}
      if(assembly && g.shade!=0u && h.shade!=0u){
        let ratio=al/albedo(h);
        let diff=log2(ratio);
        cw*=exp2(-4.*diff*diff);
        val=vec4f(val.rgb*clamp(ratio,.5,2.),val.a);
      }
      let dy=luma(val.rgb)-y;
      // Avoid treating a partial silhouette as a reliable colour guide.
      let coverageGap=abs(k-samples)/count;
      cw*=1.-.9*coverageGap;
      let strength=select(6.,select(.48,select(.063,.018,level>=3u),level>=2u),level>0u);
      let rawY=luma(sums[other].rgb)/max(1.,k);
      let noise=select((variance+max(0.,sums[other].w/max(1.,k)-rawY*rawY))/max(1.,samples),1.5+.3*(y+rawY)*(y+rawY),samples<1.5);
      cw*=1./(1.+dy*dy/(.0005+.12/max(1.,samples*samples)+noise*strength+.005*y*y));
      color+=cw*val.rgb;
      ws+=cw;
    }
  }
  return vec4f(color/ws,1.);
}
@compute @workgroup_size(8,8) fn clean(@builtin(global_invocation_id) gid:vec3u){
  if(any(gid.xy>=vec2u(v.screen.xy))){return;}
  let pix=vec2i(gid.xy);
  textureStore(intermediate,pix,first(indexOf(pix),pix,1,0u));
}
@compute @workgroup_size(8,8) fn spread(@builtin(global_invocation_id) gid:vec3u){
  if(any(gid.xy>=vec2u(v.screen.xy))){return;}
  let pix=vec2i(gid.xy);
  textureStore(intermediate,pix,first(indexOf(pix),pix,2,1u));
}
@compute @workgroup_size(8,8) fn finish(@builtin(global_invocation_id) gid:vec3u){
  if(any(gid.xy>=vec2u(v.screen.xy))){return;}
  let pix=vec2i(gid.xy);
  textureStore(intermediate,pix,first(indexOf(pix),pix,4,2u));
}
@compute @workgroup_size(8,8) fn expand(@builtin(global_invocation_id) gid:vec3u){
  if(any(gid.xy>=vec2u(v.screen.xy))){return;}
  let pix=vec2i(gid.xy);
  textureStore(intermediate,pix,first(indexOf(pix),pix,8,3u));
}
@vertex fn triangle(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
  return vec4f(f32(i&1u)*4.-1.,f32(i&2u)*2.-1.,0.,1.);
}
@fragment fn show(@builtin(position) p:vec4f)->@location(0) vec4f {
  let pix=vec2i(p.xy);
  let idx=indexOf(pix);
  let g=pixels[idx];
  let count=v.sample.x+1.;
  let k=coverage(g);
  var val=vec4f(sums[idx].rgb/max(1.,k),0.);
  if(v.floor.y>.5){
    val=first(idx,pix,1,4u);
  }
  let uv=p.xy/v.screen.xy;
  let off=p.xy-.5*v.screen.xy+principal();
  let ray=normalize(-v.eye.xyz+select(0.,v.screen.z/max(.0001,v.screen.w),v.screen.w>0.)*
    (v.right.xyz*off.x-v.up.xyz*off.y));
  var bg=vec3f(0.);
  if(k<count){bg=background(ray,uv,floorAt(p.xy));}
  return vec4f(mix(display(bg),display(val.rgb),k/count),1.);
}
// The single moving ray cannot cover a subpixel edge. Resolve high-contrast
// borders along the local edge direction, leaving the stationary sum alone.
@group(0) @binding(10) var screen:texture_2d<f32>;
@group(0) @binding(13) var smoothSampler:sampler;
fn readColor(uv:vec2f)->vec3f {return textureSampleLevel(screen,smoothSampler,uv,0.).rgb;}
@fragment fn smoothEdges(@builtin(position) p:vec4f)->@location(0) vec4f {
  let px=1./vec2f(textureDimensions(screen));
  let uv=p.xy*px;
  let m=readColor(uv);
  let d=px*0.500;
  let ul=luma(readColor(uv-d));
  let ur=luma(readColor(uv+vec2f(d.x,-d.y)));
  let ll=luma(readColor(uv+vec2f(-d.x,d.y)));
  let lr=luma(readColor(uv+d));
  let lo=min(luma(m),min(min(ul,ur),min(ll,lr)));
  let hi=max(luma(m),max(max(ul,ur),max(ll,lr)));
  if(hi-lo<max(.025,.08*hi)){return vec4f(m,1.);}
  let dir=vec2f((ll+lr)-(ul+ur),(ul+ll)-(ur+lr));
  let span=max(.01,(ll+lr+ul+ur)*.03125)+min(abs(dir.x),abs(dir.y));
  let step=px*clamp(dir/span,vec2f(-8.),vec2f(8.));
  let a=.5*(readColor(uv+step/6.)+readColor(uv-step/6.));
  let b=.5*a+.25*(readColor(uv+step*.5)+readColor(uv-step*.5));
  let val=select(b,a,luma(b)<lo||luma(b)>hi);
  let sharp=mix(m,val,0.950);
  let mean=.25*(ll+lr+ul+ur);
  let thin=clamp(abs(mean-luma(m))/(hi-lo),0.,1.);
  let soft=.25*(readColor(uv+vec2f(px.x,0.))+readColor(uv-vec2f(px.x,0.))+readColor(uv+vec2f(0.,px.y))+readColor(uv-vec2f(0.,px.y)));
  return vec4f(mix(sharp,soft,0.750*thin*thin),1.);
}
`;

export function pathShaders(assembly = false) {
  const studio = `const assembly=${!!assembly};\n` + frame + surface + (assembly ? cad : metals);
  return {
    trace: studio + hierarchy + directions + integrator,
    resolve: studio + normalDecode + resolve,
  };
}
