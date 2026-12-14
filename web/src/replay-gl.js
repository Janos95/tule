// Ordinary replay rendering for Studio off and devices without WebGPU.
import * as THREE from "three";
import { finishTable } from "./studio-gpu.js";

function sweep(soft) {
  const material=new THREE.ShaderMaterial({
    depthWrite:false,depthTest:false,
    uniforms:{soft:{value:soft}},
    vertexShader:`varying vec2 screen;
      void main(){screen=uv;gl_Position=vec4(position.xy,0.,1.);}`,
    fragmentShader:`varying vec2 screen;
      uniform bool soft;
      void main(){
        vec3 c=soft?mix(vec3(.96,.962,.966),vec3(.868,.875,.881),pow(screen.y,2.95)):
          mix(vec3(.99,.99,.994),vec3(.946,.954,.965),smoothstep(-.5,.85,screen.y-.3*screen.x));
        gl_FragColor=vec4(c,1.);
      }`,
  });
  const mesh=new THREE.Mesh(new THREE.PlaneGeometry(2,2),material);
  mesh.frustumCulled=false;
  mesh.renderOrder=-1;
  return mesh;
}


const vertex = /* glsl */ `
attribute float layer;
varying vec3 N;
flat varying float id;
void main() {
  N=normalMatrix*normal;
  id=layer;
  gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
}`;
const fragment = /* glsl */ `
uniform highp sampler2D table;
varying vec3 N;
flat varying float id;
void main() {
  vec3 tint=texelFetch(table,ivec2(0,int(id+.5)),0).rgb;
  vec3 n=normalize(N);
  if(n.z<0.)n=normalize(vec3(n.xy,-.1*n.z));
  float diffuse=.54+.40*max(0.,dot(n,normalize(vec3(-.38,.55,.77))))+.06*max(0.,n.y);
  gl_FragColor=vec4(mix(tint,vec3(.83,.86,.89),.3)*diffuse,1.);
}`;

export class ReplayGL {
  constructor(canvas,meta){
    this.canvas=canvas;
    this.r=new THREE.WebGLRenderer({canvas,antialias:true});
    this.kind="WebGL 2"; this.inFlight=0; this.samples=1; this.traced=false;
    this.scene=new THREE.Scene();
    this.backdrop=sweep(meta.lighting==="soft");
    this.scene.add(this.backdrop);
    this.cache=new Map();
    this.camera=new THREE.OrthographicCamera();
    const table=new THREE.DataTexture(finishTable(meta),2,meta.materials.length,THREE.RGBAFormat,THREE.FloatType);
    table.needsUpdate=true;
    this.uniforms={table:{value:table}};
    this.mat=new THREE.ShaderMaterial({vertexShader:vertex,fragmentShader:fragment,uniforms:this.uniforms,side:THREE.DoubleSide});
    const b=meta.bounds;
    this.radius=Math.max(.0001,b[3]-b[0],b[4]-b[1],b[5]-b[2]);
  }

  resize(w,h) {
    if (w===this.width&&h===this.height) return;
    this.r.setSize(w,h,false);
    this.width=w;this.height=h;
  }

  release(page) {
    const mesh=this.cache.get(page);
    if(mesh){
      this.scene.remove(mesh);
      mesh.geometry.dispose();
      this.cache.delete(page);
    }
  }

  mesh(page){
    let obj=this.cache.get(page);
    if(!obj){
      const a=page.vertices.buffer;
      const g=new THREE.BufferGeometry();
      const attr=(array,stride,length,offset=0,normalize=false)=>
        new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(array,stride),length,offset,normalize);
      g.setAttribute("position",attr(new Float32Array(a),5,3));
      g.setAttribute("normal",attr(new Int16Array(a),10,3,6,true));
      const ids=new Uint8Array(page.vertices.length/20);
      const words=new Uint16Array(a);
      for(let i=0;i<ids.length;i++)ids[i]=words[i*10+9];
      g.setAttribute("layer",new THREE.BufferAttribute(ids,1));
      g.setIndex(new THREE.BufferAttribute(page.live,1).setUsage(THREE.DynamicDrawUsage));
      obj=new THREE.Mesh(g,this.mat);
      obj.frustumCulled=false; obj.matrixAutoUpdate=false;
      obj.userData.version=page.version;
      this.cache.set(page,obj);
      this.scene.add(obj);
    }
    if(obj.userData.version!==page.version){
      const index=obj.geometry.index,whole=page.version!==obj.userData.version+1;
      const lo=whole?0:page.lo*3, hi=(whole?page.count:Math.min(page.hi,page.count))*3;
      if(hi>lo){
        index.clearUpdateRanges();
        index.addUpdateRange(lo,hi-lo);
        index.needsUpdate=true;
      }
      obj.userData.version=page.version;
    }
    obj.geometry.setDrawRange(0,page.count*3);
    return obj;
  }

  render(view,pages,poses,frame) {
    const {width,target,up,eye}=view;
    const c=this.camera,h=width*this.height/this.width;
    c.up.fromArray(up); c.position.fromArray(target).addScaledVector(new THREE.Vector3(...eye),this.radius*6);
    c.lookAt(...target);
    Object.assign(c,{left:-width*.5,right:width*.5,top:h*.5,bottom:-h*.5,near:0,far:this.radius*12});
    c.updateProjectionMatrix();
    let total=0;
    for(const m of this.cache.values())m.visible=false;
    for(const p of pages){
      if(!poses[p.body])continue;
      p.seek(frame);
      if(!p.count)continue;
      const m=this.mesh(p);
      m.matrix.set(...poses[p.body],0,0,0,1);
      m.matrixWorldNeedsUpdate=true;m.visible=true;
      total+=p.count;
    }
    this.triangles=total;
    this.r.render(this.scene,c);
  }

  presentAgain(){
    this.r.render(this.scene,this.camera);
  }

  dispose(){
    for(const p of this.cache.keys())this.release(p);
    this.mat.dispose();
    this.uniforms.table.value.dispose();
    this.backdrop.geometry.dispose();this.backdrop.material.dispose();
    this.r.dispose();
  }
}
