import { spatialOrder } from "./radix-order.js";


// Build a compact binary bounding-volume hierarchy off the main thread.
// The inputs are copies. The original part indices remain available to CAD
// picking while the hierarchy is constructed. Point and normal buffers
// keep shared vertices, including separate normals on sharp edges.
const BINS = 8;
const LEAF = 6;
const DEPTH = 28;
// Shared vertices and split normals fit a single 16-byte storage element.
function octahedral(nx, ny, nz) {
  const inv = 1 / (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1);
  const u = nz < 0 ? (nx < 0 ? -1 : 1) * (1 - Math.abs(ny) * inv) : nx * inv;
  const v = nz < 0 ? (ny < 0 ? -1 : 1) * (1 - Math.abs(nx) * inv) : ny * inv;
  return (Math.round(u * 32767) & 65535) | (Math.round(v * 32767) << 16);
}

// A shared packed layout for the CAD and replay compute
// shader. The leaf ranges are offsets in the reordered triangle array.
function hierarchy(centre, low, high, order, faces, firstFace, firstNode) {
  const nf = order.length;
  const keys=nf>2_000_000?spatialOrder(centre,order):null;
  const bins = new Uint32Array(BINS);
  const lo = new Float32Array(BINS * 3),
    hi = new Float32Array(BINS * 3);
  const leftArea = new Float64Array(BINS);
  // A node pair occupies a single 64-byte span. The first node (the
  // root) becomes an instance record and is omitted from the GPU pairs.
  // A link names the first of two adjacent children, or a leaf encoded
  // as (count << 24) | firstTriangle. Both offsets are bounded by 24 bits.
  let nodes = new Float32Array(8 * Math.ceil(nf * 0.72 + 1024));
  let links=new Uint32Array(nodes.buffer);
  let next = 1,
    rootArea = 0,
    work = 0;
  function split(begin, end, depth, index) {
    if (8 * index >= nodes.length) {
      const a = new Float32Array(nodes.length * 2);
      a.set(nodes);
      nodes = a;
      links=new Uint32Array(nodes.buffer);
    }
    const offset = index * 8;
    let cost=Infinity, axis=0, mid=0;
    // Use a linear BVH for the largest meshes. Morton order gives each
    // subtree a contiguous range. Only leaves need to scan the geometry.
    const coarse = keys && end-begin > LEAF && depth<DEPTH;
    let pivot = begin;
    if (coarse) {
      // Adjacent points share high bits. Split on the first one that
      // differs and allocate their two boxes side by side.
      const bit=31-Math.clz32(keys[begin]^keys[end-1]);
      if(bit>=0){
        const mask=1<<bit;
        let right=end-1;
        while(pivot<right){
          const k=(pivot+right)>>>1;
          if(keys[k]&mask)right=k;
          else pivot=k+1;
        }
      }
    } else {
    let x = Infinity,
      y = x,
      z = x,
      X = -x,
      Y = -x,
      Z = -x;
    for (let j = begin; j < end; ++j) {
      const i = 3 * order[j];
      x = Math.min(x, low[i]);
      y = Math.min(y, low[i + 1]);
      z = Math.min(z, low[i + 2]);
      X = Math.max(X, high[i]);
      Y = Math.max(Y, high[i + 1]);
      Z = Math.max(Z, high[i + 2]);
    }
    const area = (X - x) * (Y - y) + (Y - y) * (Z - z) + (Z - z) * (X - x);
    if (!index) rootArea = area;
    work += area;
    nodes[offset] = x;
    nodes[offset + 1] = y;
    nodes[offset + 2] = z;
    nodes[offset + 4] = X;
    nodes[offset + 5] = Y;
    nodes[offset + 6] = Z;
    if (end - begin <= LEAF || depth >= DEPTH) {
      work += area * (end - begin);
      links[offset + 3]=((end-begin)<<24)|(firstFace+begin);
      return;
    }

    // Smaller trees can afford the binned surface-area heuristic.
    for (let d = 0; d < 3; ++d) {
      const origin = nodes[offset + d],
        span = nodes[offset + 4 + d] - origin;
      if (span < 1e-9) continue;
      const step = BINS / span;
      bins.fill(0);
      lo.fill(Infinity);
      hi.fill(-Infinity);
      // The sample only chooses the split. Bounds and membership still
      // use every face. Avoid three extra full scans at each large parent.
      const stride = Math.max(1, Math.floor((end - begin) / 384));
      for (let j = begin; j < end; j += stride) {
        const i = 3 * order[j];
        const b = Math.min(BINS - 1, Math.max(0, ((centre[i + d] - origin) * step) | 0));
        ++bins[b];
        for (let l = 0; l < 3; ++l) {
          lo[3 * b + l] = Math.min(lo[3 * b + l], low[i + l]);
          hi[3 * b + l] = Math.max(hi[3 * b + l], high[i + l]);
        }
      }
      for (let pass = 0; pass < 2; ++pass) {
        let minX = Infinity,
          minY = Infinity,
          minZ = Infinity;
        let maxX = -Infinity,
          maxY = -Infinity,
          maxZ = -Infinity,
          n = 0;
        for (let j = 0; j < BINS - 1; ++j) {
          const b = pass ? BINS - 1 - j : j,
            k = 3 * b;
          n += bins[b];
          minX = Math.min(minX, lo[k]);
          minY = Math.min(minY, lo[k + 1]);
          minZ = Math.min(minZ, lo[k + 2]);
          maxX = Math.max(maxX, hi[k]);
          maxY = Math.max(maxY, hi[k + 1]);
          maxZ = Math.max(maxZ, hi[k + 2]);
          const w = maxX - minX,
            h = maxY - minY,
            t = maxZ - minZ;
          const a = n ? n * (w * h + w * t + h * t) : Infinity;
          if (!pass) leftArea[b] = a;
          else if (a + leftArea[b - 1] < cost) {
            cost = a + leftArea[b - 1];
            axis = d;
            mid = origin + b / step;
          }
        }
      }
    }
    }
    if (Number.isFinite(cost)) {
      for (let j = begin; j < end; ++j) {
        const id = order[j];
        if (centre[3 * id + axis] < mid) {
          order[j] = order[pivot];
          order[pivot++] = id;
        }
      }
    }
    // Even a pathological, badly skewed split must fit the shader's stack
    // without dropping triangles from the last leaf.
    const capacity = LEAF * 2 ** (DEPTH - depth - 1);
    if (pivot === begin || pivot === end || Math.max(pivot - begin, end - pivot) > capacity) pivot = (begin + end) >>> 1;
    const left=next,right=next+1;
    next+=2;
    split(begin,pivot,depth+1,left);
    split(pivot,end,depth+1,right);
    links[offset+3]=firstNode+left-1;
    if(coarse) {
      for (let d=0; d<3; ++d) {
        nodes[offset+d]=Math.min(nodes[8*left+d],nodes[8*right+d]);
        nodes[offset+4+d]=Math.max(nodes[8*left+4+d],nodes[8*right+4+d]);
      }
      const w=nodes[offset+4]-nodes[offset], h=nodes[offset+5]-nodes[offset+1], z=nodes[offset+6]-nodes[offset+2];
      const area=w*h+h*z+z*w;
      if(!index)rootArea=area;
      work+=area;
    }
  }
  split(0, nf, 0, 0);
  // Thousands of superposed surfaces can make every ray visit the entire
  // hierarchy. Retain the ordinary viewer in that case, instead of submitting
  // a pathological shader workload or truncating the intersection search.
  if (!rootArea || work / rootArea > 800) return null;
  const root=links[3],box=nodes.slice(0,8);
  const bounds=nodes.slice(8,8*next);
  const triangles = new Uint32Array(nf * 4);
  for (let j = 0; j < nf; ++j) {
    const i = order[j] * 4;
    for (let k = 0; k < 4; ++k) triangles[4 * j + k] = faces[i + k];
  }
  return { triangles,bounds,root,box };
}

// Build each body's geometry in its own coordinates. A transform never
// invalidates these triangles. CAD arrays and decoded replay packets have
// different source formats but produce identical GPU records.
function meshTree(group, range, offsets, limit) {
  const [from,until]=range;
  let nf=0, nv=0, spans=0;
  // Omit faces that never exist during this range and discard time tests
  // for those active throughout. Bounds, time and poses are all inclusive
  // of the first frame and exclusive of the next window.
  for(const p of group.parts) {
    const n=p.indices.length/3;
    if(!Number.isInteger(n))throw new Error("Invalid Studio triangles");
    const count=p.vertices?p.vertices.byteLength/20:p.positions.length/3;
    if(!Number.isInteger(count)||(!p.vertices&&p.normals.length!==count*3))
      throw new Error("Invalid Studio vertices");
    nv+=count;
    if (p.life) {
      if(p.life.length!==2*n)throw new Error("Invalid face times");
      for(let i=0;i<2*n;i+=2) {
        if(p.life[i+1]<=from||p.life[i]>=until)continue;
        nf++;
        if(p.life[i]>from||p.life[i+1]<until)spans++;
      }
    } else if(p.first==null || (p.first<until && p.stop>from)) {
      nf+=n;
      if(p.first>from||p.stop<until)spans+=n;
    }
  }
  if(!nf)return null;
  const firstFace=offsets.triangles/16,firstVertex=offsets.points/16;
  if(firstFace+nf>10_000_000||(firstFace+nf)*16>limit||nv>32_000_000)
    throw new RangeError("Studio mesh budget exceeded");
  const points=new Float32Array(4*Math.min(nv,nf*3));
  const bits=new Uint32Array(points.buffer);
  const faces=new Uint32Array(4*nf), times=new Uint32Array(spans*2);
  const low=new Float32Array(nf*3),high=new Float32Array(nf*3);
  const centre=new Float32Array(nf*3),order=new Uint32Array(nf);
  let v=0,f=0,k=0;
  for(const part of group.parts){
    const {indices,life,vertices}=part;
    const xyz=vertices?new Float32Array(vertices.buffer,vertices.byteOffset,vertices.byteLength/4):part.positions;
    const ns=vertices?new Int16Array(vertices.buffer,vertices.byteOffset,vertices.byteLength/2):part.normals;
    const count=vertices?vertices.byteLength/20:xyz.length/3;
    const rows=new Uint32Array(count);
    for(let i=0;i<indices.length;i+=3){
      const first=life?life[i/3*2]:part.first??from;
      const stop=life?life[i/3*2+1]:part.stop??until;
      if(stop<=from||first>=until)continue;
      for(let a=0;a<3;++a){
        const id=indices[i+a];
        if(id>=count)throw new Error("Invalid Studio vertex index");
        if(!rows[id]){
          const j=vertices?id*5:id*3;
          const r=vertices?id*10+6:id*3;
          const x=xyz[j],y=xyz[j+1],z=xyz[j+2];
          const nx=ns[r],ny=ns[r+1],nz=ns[r+2];
          if(!Number.isFinite(x+y+z)||!Number.isFinite(nx+ny+nz))
            throw new Error("Invalid Studio vertex");
          points[4*v]=x; points[4*v+1]=y; points[4*v+2]=z;
          bits[4*v+3]=octahedral(nx,ny,nz);
          rows[id]=++v;
        }
        faces[4*f+a]=rows[id]-1+firstVertex;
      }
      // Low eight bits select the finish. Zero in the upper bits means
      // permanently visible. Other values index an exact lifetime pair.
      let tag=vertices?ns[indices[i]*10+9]:0;
      if(first>from||stop<until){
        times[2*k]=first; times[2*k+1]=stop;
        tag|=(offsets.times/8+(++k))<<8;
      }
      faces[4*f+3]=tag;
      order[f]=f;
      const ia=4*(faces[4*f]-firstVertex),ib=4*(faces[4*f+1]-firstVertex),ic=4*(faces[4*f+2]-firstVertex);
      for(let j=0;j<3;j++){
        const x=points[ia+j],y=points[ib+j],z=points[ic+j];
        low[3*f+j]=Math.min(x,y,z);
        high[3*f+j]=Math.max(x,y,z);
        centre[3*f+j]=(x+y+z)/3;
      }
      ++f;
    }
  }
  if(f!==nf||k!==spans)throw new Error("Inconsistent Studio geometry");
  const tree=hierarchy(centre,low,high,order,faces,firstFace,offsets.bounds/32);
  if(!tree)throw new RangeError("Overlapping Studio geometry");
  return {points:v*4===points.length?points:points.slice(0,4*v),times,...tree};
}

export function buildBank(plan, layout, limit) {
  const offsets={...layout};
  const roots=[];
  const chunks=[];
  for(const group of plan.groups){
    const value=meshTree(group,plan.range,offsets,limit);
    if(!value)continue;
    const {root,box,...arrays}=value;
    for(const body of group.instances??[group.body])roots.push({body,root,box});
    chunks.push({arrays,offsets:{...offsets}});
    for(const [name,view] of Object.entries(arrays)) {
      offsets[name]+=view.byteLength;
      if(offsets[name]>limit)throw new RangeError("Studio storage limit");
    }
  }
  return {offsets,roots,chunks};
}

export function buildIndex({base,tail,layout,limit}){
  const primary=base?buildBank(base,layout,limit):null;
  const changes=tail?buildBank(tail,primary?.offsets??layout,limit):null;
  return {primary,changes};
}

if(typeof WorkerGlobalScope!=="undefined"&&self instanceof WorkerGlobalScope) {
  const packets=[];
  self.onmessage=({data})=>{
    try{
      if(data.packet){packets.push(data.packet);return;}
      // During playback large banks arrive a packet at a time.
      if(packets.length)for(const plan of [data.base,data.tail]){
        for(const g of plan?.groups??[])g.parts=g.parts.map(i=>packets[i]);
      }
      const value=buildIndex(data);
      const buffers=[];
      for(const bank of Object.values(value)){
        if(bank)for(const {arrays} of bank.chunks)for(const a of Object.values(arrays))buffers.push(a.buffer);
      }
      self.postMessage({value},buffers);
    } catch(error){
      self.postMessage({error:error.message});
    }
  };
}
