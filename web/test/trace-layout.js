import assert from "node:assert/strict";

// Follow the same packed links as WGSL, checking every child pair,
// triangle range and vertex. Include the root even for a single leaf.
export function inspect({points,triangles,bounds},roots){
  const vb=new Uint32Array(points.buffer,points.byteOffset,points.length);
  const links=new Uint32Array(bounds.buffer,bounds.byteOffset,bounds.length);
  const result=[],nodes=new Set(),seen=new Set();
  function walk(box,link,depth){
    assert(depth<=28);
    const count=link>>>24;
    if(!count) {
      assert.equal(link&1,0);
      for(let child=link;child<link+2;child++){
        assert(!nodes.has(child));
        nodes.add(child);
        const b=bounds.subarray(8*child,8*child+8);
        assert.equal(b.length,8);
        for(let j=0;j<3;j++)assert(b[j]>=box[j]&&b[j+4]<=box[j+4]);
        walk(b,links[8*child+3],depth+1);
      }
      return;
    }
    assert(count<=6);
    const start=link&0xffffff;
    for(let i=start;i<start+count;i++){
      assert(!seen.has(i));
      seen.add(i);
      const k=4*i,row=[triangles[k+3]];
      for(let m=0;m<3;m++){
        const v=4*triangles[k+m];
        for(let d=0;d<3;d++)assert(box[d]<=points[v+d]&&points[v+d]<=box[d+4]);
        row.push(...vb.subarray(v,v+4));
      }
      result.push(row.join(","));
    }
  }
  for(const r of roots)walk(r.box,r.root,0);
  return result.sort();
}
