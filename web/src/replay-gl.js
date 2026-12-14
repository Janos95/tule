// The portable Studio preview uses the same indexed geometry, split
// normals, local coordinates, metal responses and camera as WebGPU.
import * as THREE from "three";
import { finishTable, studioAtlas } from "./studio-gpu.js";

// Draw the studio sweep on the canvas so direct PNG captures include the
// same backdrop and cast shadows that appear in the viewer.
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
varying vec3 N, pos;
varying float cap;
flat varying float id;
void main() {
  N=normalMatrix*normal;
  pos=position;
  id=layer;
  cap=smoothstep(.958,.999,abs(normal.z));
  gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
}`;
const fragment = /* glsl */ `
uniform sampler2D atlas;
uniform highp sampler2D table;
uniform bool studio;
varying vec3 N, pos;
varying float cap;
flat varying float id;
void main() {
  vec4 k=texelFetch(table,ivec2(0,int(id+.5)),0);
  vec4 s=texelFetch(table,ivec2(1,int(id+.5)),0);
  vec3 n=normalize(N);
  if(n.z<0.)n=normalize(vec3(n.xy,-.1*n.z));
  vec2 tile=vec2(mod(s.x,3.),floor(s.x/3.));
  vec2 uv=(tile+.5+vec2(n.x,-n.y)*.48539)/vec2(3.,2.);
  float diffuse=.54+.40*max(0.,dot(n,normalize(vec3(-.38,.55,.77))))+.06*max(0.,n.y);
  vec3 base=mix(k.rgb*diffuse,texture2D(atlas,uv).rgb*k.rgb,s.y);
  if (s.w>.5) {
    vec2 rd=normalize(pos.xy+vec2(.00001));
    float sheen=.925+.086*pow(abs(dot(rd,normalize(vec2(.71,.83)))),6.)-.047*rd.y;
    base*=mix(1.,sheen,cap);
  }
  base+=vec3(.031,.037,.044)*pow(1.-clamp(n.z,0.,1.),4.);
  if (!studio) base=mix(k.rgb,vec3(.83,.86,.89),.3)*diffuse;
  gl_FragColor=vec4(base,1.);
}`;

export class ReplayGL {
  static async create(canvas,meta) {
    const bitmap=await studioAtlas(meta);
    try { return new ReplayGL(canvas,meta,bitmap); }
    catch(e){bitmap.close();throw e;}
  }

  constructor(canvas,meta,bitmap){
    this.canvas=canvas;
    this.r=new THREE.WebGLRenderer({canvas,antialias:true});
    this.kind="WebGL 2"; this.inFlight=0; this.samples=1; this.studio=true;
    this.scene=new THREE.Scene();
    this.backdrop=sweep(meta.lighting==="soft");
    this.scene.add(this.backdrop);
    this.cache=new Map();
    this.camera=new THREE.OrthographicCamera();
    const atlas=new THREE.Texture(bitmap);
    atlas.flipY=false; atlas.generateMipmaps=false;
    atlas.minFilter=atlas.magFilter=THREE.LinearFilter; atlas.needsUpdate=true;
    const table=new THREE.DataTexture(finishTable(meta),2,meta.materials.length,THREE.RGBAFormat,THREE.FloatType);
    table.needsUpdate=true;
    this.uniforms={table:{value:table},atlas:{value:atlas},studio:{value:true}};
    this.mat=new THREE.ShaderMaterial({vertexShader:vertex,fragmentShader:fragment,uniforms:this.uniforms,side:THREE.DoubleSide});
    this.depth=new THREE.MeshDepthMaterial({depthPacking:THREE.RGBADepthPacking,side:THREE.DoubleSide});
    const b=meta.bounds;
    const r=this.radius=Math.max(.0001,b[3]-b[0],b[4]-b[1],b[5]-b[2]);
    if(meta.ground!=null){
      const light=this.light=new THREE.DirectionalLight(0xffffff,2);
      const x=(b[0]+b[3])*.5, y=(b[1]+b[4])*.5;
      light.position.set(x-.48*r,y-.26*r,meta.ground+2*r);
      light.target.position.set(x,y,meta.ground);
      this.scene.add(light,light.target);
      this.r.shadowMap.enabled=true;
      this.r.shadowMap.type=THREE.PCFShadowMap;
      this.r.shadowMap.autoUpdate=false;
      light.castShadow=true;
      light.shadow.mapSize.set(512,512);
      Object.assign(light.shadow.camera,{left:-r,right:r,bottom:-r,top:r,near:r*.01,far:r*3});
      light.shadow.camera.updateProjectionMatrix();
      light.shadow.bias=-.0006;
      light.shadow.radius=12;
      const floor=this.floor=new THREE.Mesh(new THREE.PlaneGeometry(9*r,9*r),
        new THREE.ShadowMaterial({color:0x202830,opacity:.18,transparent:true}));
      floor.position.set(x,y,meta.ground);
      floor.receiveShadow=true;
      this.scene.add(floor);
    }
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
      obj.customDepthMaterial=this.depth;obj.castShadow=true;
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
    this.uniforms.studio.value=this.studio;
    let total=0;
    for(const m of this.cache.values())m.visible=false;
    for(const p of pages) if(poses[p.body]&&p.count){
      const m=this.mesh(p);
      m.matrix.set(...poses[p.body],0,0,0,1);
      m.matrixWorldNeedsUpdate=true;m.visible=true;
      total+=p.count;
    }
    if(this.floor) {
      this.floor.visible=this.studio&&eye[2]>0;
      if(this.floor.visible&&this.frame!==frame){
        this.r.shadowMap.needsUpdate=true;this.frame=frame;
      }
    }
    this.triangles=total;
    this.r.render(this.scene,c);
  }

  presentAgain(){
    this.r.render(this.scene,this.camera);
  }

  dispose(){
    for(const p of this.cache.keys())this.release(p);
    this.mat.dispose();this.depth.dispose();
    this.uniforms.table.value.dispose();
    this.uniforms.atlas.value.image.close();
    this.uniforms.atlas.value.dispose();
    this.backdrop.geometry.dispose();this.backdrop.material.dispose();
    this.floor?.geometry.dispose();this.floor?.material.dispose();this.light?.dispose();
    this.r.dispose();
  }
}
