export const normalDecode = /* wgsl */ `
fn octa(k:u32)->vec3f {
  let p=unpack2x16snorm(k);
  let n=vec3f(p,1.-abs(p.x)-abs(p.y));
  return normalize(vec3f(n.xy-select(vec2f(-1.),vec2f(1.),p>=vec2f(0.))*max(-n.z,0.),n.z));
}
`;

// Shared triangle layout and traversal for camera, reflection and shadow rays.
// The worker limits the tree to 28 levels. An unchanged rigid mesh can
// keep its tree in object space and transform the ray instead.
export const hierarchy = /* wgsl */ `
struct Point { pos:vec3f, oct:u32 }
struct Box { lo:vec4f, hi:vec4f }
struct Contact { t:f32, face:u32, bary:vec2f }
@group(0) @binding(6) var<storage,read> points:array<Point>;
@group(0) @binding(7) var<storage,read> faces:array<vec4u>;
@group(0) @binding(8) var<storage,read> boxes:array<Box>;
` + normalDecode + /* wgsl */ `
fn localHierarchy()->bool {
  return dot(v.modelX.xyz,v.modelX.xyz)>.5;
}
fn contact(origin:vec3f,direction:vec3f,near:f32,far:f32)->Contact {
  var o=origin; var dir=direction;
  if(localHierarchy()){
    let inverse=mat3x3f(v.modelX.xyz,v.modelY.xyz,v.modelZ.xyz);
    o=inverse*(origin-vec3f(v.modelX.w,v.modelY.w,v.modelZ.w));
    dir=inverse*direction;
  }
  let inv=1./select(dir,vec3f(1.e-12),abs(dir)<vec3f(1.e-12));
  let ad=abs(dir);
  let kz=select(select(1u,0u,ad.x>ad.y),2u,ad.z>=max(ad.x,ad.y));
  let kx=(kz+1u)%3u;
  let ky=(kx+1u)%3u;
  let shear=vec2f(dir[kx],dir[ky])*inv[kz];
  var stack:array<u32,32>;
  var top=0u;var ix=0u;
  var res=Contact(far,0u,vec2f(0.));
  loop {
    let box=boxes[ix];
    let a=(box.lo.xyz-o)*inv;
    let b=(box.hi.xyz-o)*inv;
    let l=min(a,b); let h=max(a,b);
    // Round the far end of the slab interval outwards. A zero-width
    // bound should survive independent f32 roundoff on its three axes.
    let leave=min(min(h.x,res.t),min(h.y,h.z));
    if(max(max(0.,l.x),max(l.y,l.z))<=leave*1.000001){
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
        // Project onto the plane perpendicular to the ray. Using the same
        // arithmetic on a shared edge from both triangles also protects very
        // thin boolean fragments from losing their depth to cancellation.
        let v0=points[face.x].pos-o;
        let v1=points[face.y].pos-o;
        let v2=points[face.z].pos-o;
        let a0=vec2f(v0[kx],v0[ky])-v0[kz]*shear;
        let a1=vec2f(v1[kx],v1[ky])-v1[kz]*shear;
        let a2=vec2f(v2[kx],v2[ky])-v2[kz]*shear;
        // With contracted multiply-adds a collapsed projected triangle can
        // have three identical, nonzero edge functions. Reject it whenever
        // the ray lies outside the projected bounds, regardless of winding.
        if(any(min(a0,min(a1,a2))>vec2f(0.)) || any(max(a0,max(a1,a2))<vec2f(0.))){continue;}
        let x=vec3f(a0.x,a1.x,a2.x);
        let y=vec3f(a0.y,a1.y,a2.y);
        let edges=x.yzx*y.zxy-y.yzx*x.zxy;
        if(any(edges<vec3f(0.))&&any(edges>vec3f(0.))){continue;}
        let area=dot(edges,vec3f(1.));
        if(area==0.){continue;}
        let weights=edges/area;
        let z=dot(weights,vec3f(v0[kz],v1[kz],v2[kz]))*inv[kz];
        if(z>near && z<=res.t){
          if(z==res.t){
            if(z==far){continue;}
            // Prefer a hit inside the face over one grazing its edge. A
            // shared edge may be visited in either order after a mesh edit.
            let t=res.bary;
            let interior=min(t.x,min(t.y,1.-t.x-t.y));
            let candidate=min(weights.y,min(weights.z,1.-weights.y-weights.z));
            if(candidate<interior){continue;}
            if(candidate==interior){
              let other=faces[res.face];
              if(points[face.x].oct>=points[other.x].oct){continue;}
            }
          }
          res=Contact(z,j,weights.yz);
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
fn hitNormal(hit:Contact)->vec3f {
  let tri=faces[hit.face];
  let t=hit.bary;
  var n=normalize(octa(points[tri.x].oct)*(1.-t.x-t.y)+octa(points[tri.y].oct)*t.x+octa(points[tri.z].oct)*t.y);
  if(localHierarchy()){
    n=vec3f(dot(n,v.modelX.xyz),dot(n,v.modelY.xyz),dot(n,v.modelZ.xyz));
  }
  return n;
}
`;
