export const normalDecode = /* wgsl */ `
fn octa(k:u32)->vec3f {
  let p=unpack2x16snorm(k);
  let n=vec3f(p,1.-abs(p.x)-abs(p.y));
  return normalize(vec3f(n.xy-select(vec2f(-1.),vec2f(1.),p>=vec2f(0.))*max(-n.z,0.),n.z));
}
`;

// Shared triangle layout and traversal for camera, reflection and shadow rays.
// Body-space trees use bounded stacks. A short stackless traversal selects
// instances in world space. Transform both the origin and the direction.
export const hierarchy = /* wgsl */ `

struct Box { lo:vec3f, link:u32, hi:vec3f, root:u32 }
struct Contact { t:f32, face:u32, bary:vec2f, body:u32 }
@group(0) @binding(12) var<storage,read> times:array<vec2u>;
@group(0) @binding(6) var<storage,read> points:array<vec4u>;
@group(0) @binding(7) var<storage,read> faces:array<vec4u>;
@group(0) @binding(8) var<storage,read> boxes:array<Box>;
` + normalDecode + /* wgsl */ `
// Keep the subtraction before scaling. Subtracting two large scaled
// distances loses the thin bounds of cuts close to a secondary origin.
fn enter(box:Box,o:vec3f,inv:vec3f,near:f32,far:f32)->f32 {
  let a=(box.lo-o)*inv;
  let b=(box.hi-o)*inv;
  let l=min(a,b); let h=max(a,b);
  let leave=min(min(h.x,far),min(h.y,h.z));
  let start=max(max(near,l.x),max(l.y,l.z));
  return select(1.e36,start,start<=leave*1.000001);
}
fn walk(o:vec3f,dir:vec3f,near:f32,far:f32,root:u32,body:u32,best:Contact)->Contact {
  let inv=1./select(dir,vec3f(1.e-12),abs(dir)<vec3f(1.e-12));
  let ad=abs(dir);
  let kz=select(select(1u,0u,ad.x>ad.y),2u,ad.z>=max(ad.x,ad.y));
  let kx=(kz+1u)%3u;
  let ky=(kx+1u)%3u;
  let shear=vec2f(dir[kx],dir[ky])*inv[kz];
  // One deferred child per level, bounded by DEPTH in studio-worker.js.
  var stack:array<u32,28>;
  var top=0u;
  var ix=root;
  var res=best;

  loop {
    if(ix<0x01000000u){
      let first=ix;
      let last=ix+1u;
      let left=boxes[first];let right=boxes[last];
      let a=enter(left,o,inv,near,res.t);
      let b=enter(right,o,inv,near,res.t);
      if(min(a,b)<1.e35){
        let front=a<=b;
        if(max(a,b)<1.e35){
          let other=select(left.link,right.link,front);
          stack[top]=other;top++;
        }
        ix=select(right.link,left.link,front);
        continue;
      }
    }else{
      let begin=ix&0xffffffu;
      let stop=begin+(ix>>24u);
      for(var j=begin;j<stop;j++){
        let face=faces[j];
        let code=face.w>>8u;
        if(code!=0u){
          let span=times[code-1u];
          let frame=u32(v.modelZ.x);
          if(frame<span.x||frame>=span.y){continue;}
        }
        // Project onto the plane perpendicular to the ray. Using the same
        // arithmetic on a shared edge from both triangles also protects very
        // thin boolean fragments from losing their depth to cancellation.
        let v0=bitcast<vec3f>(points[face.x].xyz)-o;
        let v1=bitcast<vec3f>(points[face.y].xyz)-o;
        let v2=bitcast<vec3f>(points[face.z].xyz)-o;
        let a0=vec2f(v0[kx],v0[ky])-v0[kz]*shear;
        let a1=vec2f(v1[kx],v1[ky])-v1[kz]*shear;
        let a2=vec2f(v2[kx],v2[ky])-v2[kz]*shear;
        let x=vec3f(a0.x,a1.x,a2.x);
        let y=vec3f(a0.y,a1.y,a2.y);
        let edges=x.yzx*y.zxy-y.yzx*x.zxy;
        if(any(edges<vec3f(0.))&&any(edges>vec3f(0.))){continue;}
        let area=dot(edges,vec3f(1.));
        if(area==0.){continue;}
        let weights=edges/area;
        let z=dot(weights,vec3f(v0[kz],v1[kz],v2[kz]))*inv[kz];
        if(z>near && z<=res.t){
          // With contracted multiply-adds a collapsed projected triangle can
          // have three identical, nonzero edge functions. Reject it whenever
          // the ray lies outside the projected bounds, regardless of winding.
          if(any(min(a0,min(a1,a2))>vec2f(0.)) || any(max(a0,max(a1,a2))<vec2f(0.))){continue;}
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
              if(points[face.x].w>=points[other.x].w){continue;}
            }
          }
          res=Contact(z,j,weights.yz,body);
        }
      }
    }
    if(top==0u){break;}
    top--;ix=stack[top];
  }
  return res;
}
fn contact(origin:vec3f,direction:vec3f,near:f32,far:f32)->Contact {
  let inv=1./select(direction,vec3f(1.e-12),abs(direction)<vec3f(1.e-12));
  let count=u32(v.modelZ.y);
  var result=Contact(far,0u,vec2f(0.),0u);
  var cursor=0u;
  while(cursor<count){
    let box=boxes[cursor];
    let a=(box.lo-origin)*inv;
    let b=(box.hi-origin)*inv;
    let l=min(a,b);let h=max(a,b);
    let leave=min(min(h.x,result.t),min(h.y,h.z));
    let visible=max(max(0.,l.x),max(l.y,l.z))<=leave*1.000001;
    if(box.link<0x80000000u){
      cursor=select(box.link,cursor+1u,visible);
      continue;
    }
    cursor++;
    if(!visible){continue;}
    let body=box.link&0x7fffffffu;
    let obj=pose[body];
    let inverse=mat3x3f(obj.nx.xyz,obj.ny.xyz,obj.nz.xyz);
    let o=inverse*(origin-vec3f(obj.x.w,obj.y.w,obj.z.w));
    result=walk(o,inverse*direction,near,far,box.root,body,result);
  }
  return result;
}
fn hemi(n:vec3f,angle:f32,x:f32)->vec3f {
  let a=normalize(cross(select(vec3f(0.,0.,1.),vec3f(0.,1.,0.),abs(n.z)>.93),n));
  let b=cross(n,a);
  return n*sqrt(1.-x)+sqrt(x)*(cos(angle)*a+sin(angle)*b);
}
fn hitNormal(hit:Contact)->vec3f {
  let tri=faces[hit.face];
  let t=hit.bary;
  let n=normalize(octa(points[tri.x].w)*(1.-t.x-t.y)+octa(points[tri.y].w)*t.x+octa(points[tri.z].w)*t.y);
  let m=pose[hit.body];
  return normalize(vec3f(dot(n,m.nx.xyz),dot(n,m.ny.xyz),dot(n,m.nz.xyz)));
}
`;
