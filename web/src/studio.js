// Studio is a presentation pass over the viewer's geometry. It never edits
// a CAD surface, its face numbers, placements, colours, or picking state.
import * as THREE from "three";
import { lighting } from "./studio-light.js";
import { Reflections } from "./studio-trace.js";

const modelVertex = /* glsl */ `
varying vec3 localPoint;
varying vec3 worldPoint;
varying vec3 worldNormal;
void main() {
    vec4 p = vec4(position,1.);
    localPoint=position;
    vec3 n = normal;
    #ifdef USE_INSTANCING
        p=instanceMatrix*p;
        n=transpose(inverse(mat3(instanceMatrix)))*n;
    #endif
    vec4 w=modelMatrix*p;
    worldPoint=w.xyz;
    worldNormal=transpose(mat3(viewMatrix))*(normalMatrix*n);
    gl_Position=projectionMatrix*viewMatrix*w;
}`;

// A low-resolution depth and normal pass adds contact shadows at frame
// rate. Rotate the samples per pixel so thin edges leave no repeated outlines.
const normalFragment = /* glsl */ `
varying vec3 worldNormal;
varying vec3 worldPoint;
void main() {
    vec3 n=normalize(worldNormal);
    if(dot(n,cameraPosition-worldPoint)<0.)n=-n;
    gl_FragColor=vec4(.5+.5*n,1.);
}`;
const contactFragment = /* glsl */ `
varying vec2 vUV;
uniform vec4 frame;
uniform mat4 unproject;
uniform sampler2D normalMap;
uniform highp sampler2D studioDepth;
vec3 world(vec2 uv,float z) {
    vec4 w=unproject*vec4(uv*2.-1.,z*2.-1.,1.);
    return w.xyz/w.w;
}
void main(){
    float z=texture2D(studioDepth,vUV).x;
    if(z>=1.){gl_FragColor=vec4(1.);return;}
    vec3 p=world(vUV,z);
    vec3 n=normalize(texture2D(normalMap,vUV).xyz*2.-1.);
    vec2 size=vec2(textureSize(studioDepth,0));
    float a=6.283185*fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))));
    vec2 dir=vec2(cos(a),sin(a));
    float d=distance(cameraPosition,p);
    float occluded=0.;
    float reach=clamp(.045*frame.w/d,.009,.067);
    for (int i=0;i<24;i++) {
        dir=mat2(-.737369,.67549,-.67549,-.737369)*dir;
        float f=(float(i)+1.)/24.;
        vec2 c=(floor(gl_FragCoord.xy+dir*(1.+f*f*reach*size.y))+.5)/size;
        float depth=texture2D(studioDepth,c).x;
        if (depth>=1. || min(c.x,c.y)<0. || max(c.x,c.y)>1.) continue;
        vec3 delta=(world(c,depth)-p)/frame.w;
        float len=length(delta);
        float cosine=max(0.,dot(delta,n)/max(.000001,len)-.075);
        occluded+=cosine*(1.-smoothstep(.013,.098,len));
    }
    float depthCode=.5+.38*(d-distance(frame.xyz,cameraPosition))/frame.w;
    gl_FragColor=vec4(max(.28,1.-2.62*occluded/24.),depthCode,0.,1.);
}`;

const surface = /* glsl */ `
varying vec3 localPoint;
varying vec3 worldPoint;
varying vec3 worldNormal;
uniform vec4 frame;
uniform vec4 albedo;
uniform vec4 finish;
uniform vec3 grain;
uniform sampler2D occlusion[3];
uniform mat4 lightSpace[3];
uniform sampler2D visibilityMap;
uniform vec2 resolution;
${lighting}

// Soft visibility from three overhead directions. Mip levels contain the
// first two moments of blocker depth, so a surface crossing a texel only
// darkens the fraction it covers.
float shadow(vec2 moments,float z){
    float delta=max(0.,moments.x-z-.003);
    float variance=max(.000065,moments.y-moments.x*moments.x);
    return delta*delta/(variance+delta*delta);
}
float visibility(sampler2D map,mat4 m,vec3 n,inout float sum){
    vec3 q=(m*vec4(worldPoint,1.)).xyz*.5+.5;
    vec3 axis=normalize(-vec3(m[0].z,m[1].z,m[2].z));
    float weight=.07+sat(dot(n,axis));
    sum+=weight;
    float small=shadow(textureLod(map,q.xy,1.65).xy,1.-q.z);
    float large=shadow(textureLod(map,q.xy,3.5).xy,1.-q.z);
    return weight*(1.-.55*small-.45*large);
}

// Keep the local shadow on its surface as the camera moves. The second
// channel carries distance so a background pixel cannot pick up foreground AO.
float contactVisibility(){
    vec2 uv=gl_FragCoord.xy/resolution;
    vec2 stride=1./vec2(textureSize(visibilityMap,0));
    float z=.5+.38*(distance(worldPoint,cameraPosition)-distance(frame.xyz,cameraPosition))/frame.w;
    float weight=.005, sum=weight;
    for (int i=-1;i<=1;i++) for(int j=-1;j<=1;j++){
        vec2 v=texture2D(visibilityMap,uv+1.3*stride*vec2(i,j)).xy;
        float f=(1.-smoothstep(.006,.028,abs(v.y-z)))/(1.+float(i*i+j*j));
        weight+=f;
        sum+=v.x*f;
    }
    return sum/weight;
}

void main(){
    vec3 p=(worldPoint-frame.xyz)/frame.w;
    vec3 V=normalize(cameraPosition-worldPoint);
    vec3 n=normalize(worldNormal);
    if(dot(n,V)<0.)n=-n;
    vec3 R=reflect(-V,n);
    vec3 light=studioRadiance(p,R,finish.y);
    // Thin, two-sided sheets. The reflection grows towards grazing angles,
    // independent of the pane's absorption.
    if(albedo.a<.9999){
        float f=.041+.92*power5(1.-sat(dot(n,V)));
        float a=1.-(1.-.92*albedo.a)*(1.-f);
        vec3 tint=sqrt(albedo.rgb)*albedo.a*.41;
        vec3 spec=displayRGB(light*f)*(.21+.79*sqrt(f));
        gl_FragColor=vec4(clamp((tint+spec)/max(.00001,a),0.,1.),a);
    }else{
        float ao=.74+.26*smoothstep(-.8,.45,n.z);
        #ifdef STUDIO_SHADOWS
            float w=0.;
            float vis=visibility(occlusion[0],lightSpace[0],n,w);
            vis+=visibility(occlusion[1],lightSpace[1],n,w);
            vis+=visibility(occlusion[2],lightSpace[2],n,w);
            ao*=.19+.81*(vis/w);
            ao*=contactVisibility();
        #endif
        vec3 base=albedo.rgb;
        if (dot(grain,grain)>.5) base=timber(base,localPoint,grain,length(fwidth(localPoint)));
        vec3 c=finishSurface(p,n,V,base,finish,ao,light);
        gl_FragColor=vec4(displayRGB(c),1.);
    }
}`;

// The bottom depth map is also a multi-scale contact shadow. The closest
// surface above each point gives a narrow tyre contact, a broader shadow
// under the body and a diffuse penumbra at the boundary.
const foot = /* glsl */ `
varying vec3 worldPoint;
uniform vec4 frame;
void main(){
    float h=max(0.,(worldPoint.z-frame.z)/frame.w);
    gl_FragColor=vec4(exp(-vec3(105.,19.,3.7)*h),1.);
}`;
const moments = /* glsl */ `
void main() {
    float d=1.-gl_FragCoord.z;
    gl_FragColor=vec4(d,d*d,0.,1.);
}`;
const screen = /* glsl */ `
varying vec2 vUV;
void main(){vUV=uv;gl_Position=vec4(position.xy,0.,1.);}`;
const backdrop = /* glsl */ `
varying vec2 vUV;
uniform mat4 unproject;
uniform sampler2D contact;
uniform vec4 frame;
${lighting}
void main(){
    vec4 q=unproject*vec4(vUV*2.-1.,.5,1.);
    vec3 v=normalize(q.xyz/q.w-cameraPosition);
    vec3 eye=(cameraPosition-frame.xyz)/frame.w;
    float shade=0.;
    if(eye.z>0.&&v.z<-.0001){
        vec3 p=eye-v*(eye.z/v.z);
        vec2 uv=.5+vec2(-p.x,p.y)/1.55;
        float d=length(uv-.5);
        if(d<.64){
            float fine=textureLod(contact,uv,1.3).x;
            float mid=textureLod(contact,uv,4.4).y;
            float broad=0.;
            for(int i=0;i<8;++i){
                float a=float(i)*.7853982;
                broad+=textureLod(contact,uv+.024*vec2(cos(a),sin(a)),5.3).z*.125;
            }
            float wash=textureLod(contact,uv,6.55).z;
            shade=(.17*fine+.28*mid+.88*broad+.38*wash)*(1.-smoothstep(.45,.65,d));
            shade=1.-pow(max(.005,1.-.875*shade),1.35);
        }
    }
    gl_FragColor=vec4(paper(v,shade),1.);
}`;

const limited = (x, alt, max = 1) => (Number.isFinite(x) ? Math.min(max, Math.max(0, x)) : alt);

export class Studio {
  constructor(viewer) {
    this.viewer = viewer;
    this.frame = new THREE.Vector4();
    this.projection = new THREE.Matrix4();
    this.resolution = new THREE.Vector2();
    this.materials = new Map();
    this.shadowMap = new THREE.WebGLRenderTarget(1024, 1024, {
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
    });
    this.depth = new THREE.WebGLRenderTarget(1, 1, { depthTexture: new THREE.DepthTexture(1, 1) });
    this.depthMaterial = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      vertexShader: modelVertex,
      fragmentShader: normalFragment,
    });
    this.contacts = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
    this.contactPass = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        uniforms: {
          frame: { value: this.frame },
          unproject: { value: this.projection },
          normalMap: { value: this.depth.texture },
          studioDepth: { value: this.depth.depthTexture },
        },
        vertexShader: screen,
        fragmentShader: contactFragment,
        depthTest: false,
        depthWrite: false,
      })
    );
    this.contactPass.frustumCulled = false;
    this.frameUniform = { value: this.frame };
    this.shadowCam = new THREE.OrthographicCamera();
    this.shadow = new THREE.ShaderMaterial({
      uniforms: { frame: this.frameUniform },
      side: THREE.DoubleSide,
      vertexShader: modelVertex,
      fragmentShader: foot,
    });
    this.fill = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      vertexShader: modelVertex,
      fragmentShader: moments,
    });
    this.lights = [new THREE.Vector3(-0.73, 0.45, 1), new THREE.Vector3(0.06, -1.08, 0.89), new THREE.Vector3(0.91, 0.55, 0.68)].map((v) =>
      v.normalize()
    );
    this.transforms = this.lights.map(() => new THREE.Matrix4());
    this.occlusion = this.lights.map(
      () =>
        new THREE.WebGLRenderTarget(512, 512, {
          generateMipmaps: true,
          minFilter: THREE.LinearMipmapLinearFilter,
          type: viewer.renderer.extensions.has("EXT_color_buffer_float") ? THREE.HalfFloatType : THREE.UnsignedByteType,
        })
    );
    const backdropMat = new THREE.ShaderMaterial({
      uniforms: { frame: this.frameUniform, unproject: { value: this.projection }, contact: { value: this.shadowMap.texture } },
      vertexShader: screen,
      fragmentShader: backdrop,
      depthTest: false,
      depthWrite: false,
    });
    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), backdropMat);
    this.floor.frustumCulled = false;
    this.floor.renderOrder = -1;
    this.scene = new THREE.Scene();
    this.parts = new Map();
    this.version = -1;
    this.samples = 0;
    this.tracer = new Reflections(this);
  }

  material(part) {
    const { mesh } = part.userData;
    const base = part.children[0].material;
    const look = mesh.material ?? {};
    const coat = limited(look.coat, 0);
    const emission = limited(look.emission, 0, 5);
    const grain = new THREE.Vector3();
    if (Array.isArray(look.grain) && look.grain.length === 3 && look.grain.every(Number.isFinite)) grain.fromArray(look.grain).normalize();
    const key = [base.uuid, coat, emission, ...grain.toArray()].join("/");
    if (!this.materials.has(key)) {
      const glass = base.opacity < 1;
      const mat = new THREE.ShaderMaterial({
        defines: this.tracer.software ? {} : { STUDIO_SHADOWS: 1 },
        uniforms: {
          frame: this.frameUniform,
          lightSpace: { value: this.transforms },
          occlusion: { value: this.occlusion.map((s) => s.texture) },
          resolution: { value: this.resolution },
          visibilityMap: { value: this.contacts.texture },
          albedo: { value: new THREE.Vector4(...base.color.toArray(), base.opacity) },
          grain: { value: grain },
          finish: { value: new THREE.Vector4(base.metalness, Math.max(0.045, base.roughness), coat, emission) },
        },
        transparent: glass,
        depthWrite: !glass,
        side: THREE.DoubleSide,
        vertexShader: modelVertex,
        fragmentShader: surface,
      });
      this.materials.set(key, mat);
    }
    return this.materials.get(key);
  }

  sync() {
    const viewer = this.viewer;
    const box = viewer.bounds;
    const size = box.getSize(new THREE.Vector3());
    const c = box.getCenter(new THREE.Vector3());
    const s = Math.max(size.x, size.y, size.z, 1e-6);
    this.frame.set(c.x, c.y, box.min.z, s);
    const used = new Set();
    for (const part of viewer.group.children) {
      if (!part.visible) continue;
      const source = part.children[0];
      if (source.material.opacity <= 0) continue;
      const mat = this.material(part);
      let obj = this.parts.get(source);
      if (!obj) {
        if (source.isInstancedMesh) {
          obj = new THREE.InstancedMesh(source.geometry, mat, source.count);
          obj.instanceMatrix = source.instanceMatrix;
          obj.frustumCulled = false;
        } else obj = new THREE.Mesh(source.geometry, mat);
        obj.matrixAutoUpdate = false;
        this.parts.set(source, obj);
        this.scene.add(obj);
      }
      obj.material = mat;
      obj.matrix.copy(part.matrix);
      obj.matrixWorldNeedsUpdate = true;
      used.add(source);
    }
    for (const [source, obj] of this.parts) {
      if (used.has(source)) continue;
      this.scene.remove(obj);
      if (obj.isInstancedMesh) obj.dispose();
      this.parts.delete(source);
    }
    const cam = this.shadowCam;
    cam.left = cam.bottom = -s * 0.775;
    cam.right = cam.top = s * 0.775;
    cam.near = 0.05 * s;
    cam.far = 1.25 * s;
    cam.position.set(c.x, c.y, box.min.z - 0.1 * s);
    cam.lookAt(c);
    cam.updateProjectionMatrix();
    const r = viewer.renderer;
    const target = r.getRenderTarget();
    const clear = r.getClearColor(new THREE.Color()),
      alpha = r.getClearAlpha();
    this.floor.visible = false;
    for (const obj of this.parts.values()) obj.visible = !obj.material.transparent;
    this.scene.overrideMaterial = this.shadow;
    r.setRenderTarget(this.shadowMap);
    r.setClearColor(0, 0);
    try {
      r.render(this.scene, cam);
      if (!this.tracer.software) {
        this.scene.overrideMaterial = this.fill;
        cam.left = cam.bottom = -0.9 * s;
        cam.right = cam.top = 0.9 * s;
        cam.near = 0.1 * s;
        cam.far = 2.1 * s;
        cam.updateProjectionMatrix();
        for (const [i, dir] of this.lights.entries()) {
          cam.position.copy(c).addScaledVector(dir, 1.1 * s);
          cam.lookAt(c);
          cam.updateMatrixWorld();
          this.transforms[i].multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
          r.setRenderTarget(this.occlusion[i]);
          r.render(this.scene, cam);
        }
      }
    } finally {
      r.setRenderTarget(target);
      r.setClearColor(clear, alpha);
      this.scene.overrideMaterial = null;
      for (const obj of this.parts.values()) obj.visible = true;
      if (!this.floor.parent) this.scene.add(this.floor);
      this.floor.visible = true;
    }
    this.version = viewer.revision;
  }

  render() {
    const { camera, renderer } = this.viewer;
    camera.updateMatrixWorld();
    const projection = new THREE.Matrix4().multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    const resolution = renderer.getDrawingBufferSize(new THREE.Vector2());
    if (this.version !== this.viewer.revision) {
      this.tracer.release();
      this.sync();
    } else if (this.samples && this.projection.equals(projection) && this.resolution.equals(resolution)) {
      return this.tracer.present();
    }
    this.resolution.copy(resolution);
    this.projection.copy(projection);
    if (!this.tracer.software) {
      const target = renderer.getRenderTarget();
      const scale = Math.min(1, Math.sqrt(960000 / (resolution.x * resolution.y)));
      this.depth.setSize(Math.max(1, Math.floor(resolution.x * scale)), Math.max(1, Math.floor(resolution.y * scale)));
      this.contacts.setSize(this.depth.width, this.depth.height);
      this.floor.visible = false;
      for (const o of this.parts.values()) o.visible = !o.material.transparent;
      this.scene.overrideMaterial = this.depthMaterial;
      try {
        renderer.setRenderTarget(this.depth);
        renderer.render(this.scene, camera);
        renderer.setRenderTarget(this.contacts);
        renderer.render(this.contactPass, camera);
      } finally {
        renderer.setRenderTarget(target);
        this.scene.overrideMaterial = null;
        for (const o of this.parts.values()) o.visible = true;
        this.floor.visible = true;
      }
    }
    renderer.render(this.scene, camera);
    this.samples = 0;
    this.readyAt = performance.now() + 240;
  }

  settled() {
    return this.tracer.disabled || this.samples >= 32 || (this.tracer.version === this.version && !this.tracer.worker && !this.tracer.integrate);
  }

  refine(t) {
    if (t < this.readyAt || document.hidden || this.settled()) return;
    try {
      this.tracer.step();
    } catch (err) {
      console.warn("Studio preview retained", err);
      this.tracer.release();
      this.tracer.disabled = true;
      this.render();
    }
  }

  present() {
    if (this.samples) this.tracer.present();
    else this.render();
  }

  dispose() {
    this.tracer.release();
    for (const obj of this.parts.values()) if (obj.isInstancedMesh) obj.dispose();
    for (const m of this.materials.values()) m.dispose();
    this.floor.geometry.dispose();
    this.floor.material.dispose();
    this.shadowMap.dispose();
    this.contacts.dispose();
    this.contactPass.material.dispose();
    this.contactPass.geometry.dispose();
    this.depth.dispose();
    this.depthMaterial.dispose();
    for (const atlas of this.occlusion) atlas.dispose();
    this.fill.dispose();
    this.shadow.dispose();
    this.parts.clear();
    this.materials.clear();
    this.scene.clear();
  }
}
