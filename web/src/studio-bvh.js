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
export const hierarchy =
  /* wgsl */ `

struct Box { lo:vec4u,hi:vec4u }
struct Contact { t:f32, face:u32, bary:vec2f, body:u32 }
@group(0) @binding(12) var<storage,read> times:array<vec2u>;
@group(0) @binding(6) var<storage,read> points:array<vec4u>;
@group(0) @binding(7) var<storage,read> faces:array<vec4u>;
@group(0) @binding(8) var<storage,read> boxes:array<Box>;
` +
  normalDecode +
  /* wgsl */ `
// Keep the subtraction before scaling. Subtracting two large scaled
// distances loses the thin bounds of cuts close to a secondary origin.
fn walk(o:vec3f,dir:vec3f,near:f32,far:f32,root:u32,body:u32,best:Contact)->Contact {
  let inv=1./select(dir,vec3f(1.e-12),abs(dir)<vec3f(1.e-12));
  let ad=abs(dir);
  let kz=select(select(1u,0u,ad.x>ad.y),2u,ad.z>=max(ad.x,ad.y));
  let invZ=inv[kz];
  let shear=vec2f(dir[(kz+1u)%3u],dir[(kz+2u)%3u])*invZ;
  // Up to three deferred children at each of 14 four-way levels.
  var stack:array<u32,42>;
  var top=0u;
  var ix=root;
  var res=best;
  loop{
    if(ix<0x01000000u){
      // Two 32-byte records give the parent origin, extent, four
      // links and the outward-rounded bounds of four children.
      let box=boxes[ix];
      let low=boxes[ix+1u].lo;
      let high=boxes[ix+1u].hi;
      let link=vec4u(box.lo.w,box.hi.w,high.zw);
      let origin=(bitcast<vec3f>(box.lo.xyz)-o)*inv;
      let scale=bitcast<vec3f>(box.hi.xyz)*inv;
      let x0=fma(unpack4x8unorm(select(low.x,low.y,inv.x<0.)),vec4f(scale.x),vec4f(origin.x));
      let x1=fma(unpack4x8unorm(select(low.y,low.x,inv.x<0.)),vec4f(scale.x),vec4f(origin.x));
      let y0=fma(unpack4x8unorm(select(low.z,low.w,inv.y<0.)),vec4f(scale.y),vec4f(origin.y));
      let y1=fma(unpack4x8unorm(select(low.w,low.z,inv.y<0.)),vec4f(scale.y),vec4f(origin.y));
      let z0=fma(unpack4x8unorm(select(high.x,high.y,inv.z<0.)),vec4f(scale.z),vec4f(origin.z));
      let z1=fma(unpack4x8unorm(select(high.y,high.x,inv.z<0.)),vec4f(scale.z),vec4f(origin.z));
      let a=max(max(vec4f(near),x0),max(y0,z0));
      let b=min(min(vec4f(res.t),x1),min(y1,z1));
      let ok=(a<=b*1.000001)&(link!=vec4u(0xffffffffu));
      if(any(ok)){
        let n=dot(vec4u(ok),vec4u(1u));
        if(n==1u){
          ix=select(select(link.w,link.z,ok.z),select(link.y,link.x,ok.x),ok.x||ok.y);
          continue;
        }
        var dist=select(vec4f(1.e36),a,ok);
        var key=link;
        // Three stages of a sorting network, near children first.
        let p1=dist.xz>dist.yw;
        let m1=vec4<bool>(p1.xxyy);
        dist=select(dist,dist.yxwz,m1);key=select(key,key.yxwz,m1);
        let p2=dist.xy>dist.zw;
        let m2=vec4<bool>(p2.xyxy);
        dist=select(dist,dist.zwxy,m2);key=select(key,key.zwxy,m2);
        key=select(key,key.xzyw,dist.y>dist.z);
        if(n==4u){stack[top]=key.w;top++;}
        if(n>=3u){stack[top]=key.z;top++;}
        stack[top]=key.y;top++;
        ix=key.x;
        continue;
      }
    }else{
      let kx=(kz+1u)%3u;
      let ky=(kx+1u)%3u;
      let begin=ix&0xffffffu;
      let stop=begin+(ix>>24u);
      for(var j=begin;j<stop;j++){
        let face=faces[j];
        let code=face.w>>8u;
        if(!assembly&&code!=0u){
          let span=times[code-1u];
          let frame=u32(v.scene.x);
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
        if(min(edges.x,min(edges.y,edges.z))<0. && max(edges.x,max(edges.y,edges.z))>0.){continue;}
        let area=dot(edges,vec3f(1.));
        if(area==0.){continue;}
        let weights=edges/area;
        let axisDepth=vec3f(v0[kz],v1[kz],v2[kz]);
        var z=dot(weights,axisDepth)*invZ;
        if(min(axisDepth.x,min(axisDepth.y,axisDepth.z))<=0. &&
           max(axisDepth.x,max(axisDepth.y,axisDepth.z))>=0.){
          // A secondary origin between the vertices can lose the sign
          // of its distance on long, thin faces. Keep the edge tests but
          // compute signed depth directly with a short triangle edge.
          let a=bitcast<vec3f>(points[face.x].xyz);
          let b=bitcast<vec3f>(points[face.y].xyz);
          let c=bitcast<vec3f>(points[face.z].xyz);
          let ab=b-a;let bc=c-b;let ac=c-a;
          let n=cross(ab,select(ac,bc,dot(bc,bc)<dot(ac,ac)));
          let den=dot(dir,n);
          if(den==0.){continue;}
          z=dot(v0,n)/den;
        }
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
  let count=u32(v.scene.y);
  var result=Contact(far,0u,vec2f(0.),0u);
  var cursor=0u;
  while(cursor<count){
    let box=boxes[cursor];
    let a=(bitcast<vec3f>(box.lo.xyz)-origin)*inv;
    let b=(bitcast<vec3f>(box.hi.xyz)-origin)*inv;
    let l=min(a,b);let h=max(a,b);
    let leave=min(min(h.x,result.t),min(h.y,h.z));
    let visible=max(max(0.,l.x),max(l.y,l.z))<=leave*1.000001;
    if(box.lo.w<0x80000000u){
      cursor=select(box.lo.w,cursor+1u,visible);
      continue;
    }
    cursor++;
    if(!visible){continue;}
    let body=box.lo.w&0x7fffffffu;
    let obj=pose[body];
    let inverse=mat3x3f(obj.nx.xyz,obj.ny.xyz,obj.nz.xyz);
    let o=inverse*(origin-vec3f(obj.x.w,obj.y.w,obj.z.w));
    result=walk(o,inverse*direction,near,far,box.hi.w,body,result);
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
