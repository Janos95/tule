// Thin-glass primary rays, diffuse visibility, and one glossy bounce.
// Texture positions and the near offset use the normalised model frame.
import { lighting } from "./studio-light.js";

export const quad = /* glsl */ `
in vec2 uv;
in vec3 position;
out vec2 vUV;
void main(){vUV=uv;gl_Position=vec4(position.xy,0.,1.);}
`;

const intersection = /* glsl */ `
uniform highp sampler2D points, normals, bounds, materials;
uniform highp usampler2D triangles;

ivec2 at(int j) {return ivec2(j&2047,j>>11);}
vec3 point(uint j){return texelFetch(points,at(int(j)),0).xyz;}
vec3 normalAt(uint j){return texelFetch(normals,at(int(j)),0).xyz;}
vec4 paint(uint j){return texelFetch(materials,at(6*int(j)),0);}
vec4 properties(uint j){return texelFetch(materials,at(6*int(j)+1),0);}
vec3 diffuse(uint j,vec3 p,float pixel) {
    vec3 base=paint(j).rgb;
    int start=6*int(j);
    vec3 grain=texelFetch(materials,at(start+2),0).rgb;
    if (dot(grain,grain)<.5) return base;
    vec4 w=vec4(p,1.);
    vec3 local=vec3(dot(w,texelFetch(materials,at(start+3),0)),
                    dot(w,texelFetch(materials,at(start+4),0)),
                    dot(w,texelFetch(materials,at(start+5),0)));
    return timber(base,local,grain,pixel);
}

struct Hit { float t; uvec4 face; vec2 bary; vec3 geometric; };
const float EPS=3.e-6;
const float FAR=1.e7;
Hit hitScene(vec3 o, vec3 d) {
    Hit hit;
    hit.t=FAR;
    vec3 invD = 1./mix(d,vec3(1.e-12),lessThan(abs(d),vec3(1.e-12)));
    int stack[32];
    int top=1;
    stack[0]=0;
    while(top>0) {
        int node=stack[--top];
        vec4 ln=texelFetch(bounds,at(2*node),0);
        vec4 hn=texelFetch(bounds,at(2*node+1),0);
        vec3 a=(ln.xyz-o)*invD,b=(hn.xyz-o)*invD;
        vec3 low=min(a,b), high=max(a,b);
        if(max(max(low.x,low.y),max(low.z,EPS))>min(min(high.x,high.y),min(high.z,hit.t))) continue;
        if(ln.w>=0.) {
            bool reverse=d[int(ln.w)]<0.;
            stack[top++]=reverse?node+1:int(hn.w);
            stack[top++]=reverse?int(hn.w):node+1;
            continue;
        }
        int start=int(-ln.w)-1;
        for(int j=start;j<start+int(hn.w);++j) {
            uvec4 tri=texelFetch(triangles,at(j),0);
            vec3 p=point(tri.x), e1=point(tri.y)-p, e2=point(tri.z)-p;
            vec3 h=cross(d,e2);
            float det=dot(e1,h);
            if(abs(det)<1.e-18)continue;
            vec3 s=o-p;
            float u=dot(h,s)/det;
            if(u<-.000001||u>1.000001)continue;
            vec3 q=cross(s,e1);
            float v=dot(d,q)/det;
            if(v<-.000001||u+v>1.000001)continue;
            float t=dot(e2,q)/det;
            if(t<=EPS||t>=hit.t)continue;
            hit.t=t; hit.face=tri; hit.bary=vec2(u,v);
            hit.geometric=cross(e1,e2);
        }
    }
    return hit;
}

vec3 hitNormal(Hit h,vec3 ray){
    vec3 n=normalAt(h.face.x)*(1.-h.bary.x-h.bary.y)+
           normalAt(h.face.y)*h.bary.x+normalAt(h.face.z)*h.bary.y;
    if(dot(n,n)<1.e-9)n=h.geometric;
    return normalize(dot(ray,n)>0.?-n:n);
}
`;

export const sampleFragment = /* glsl */ `
precision highp float;
precision highp int;
in vec2 vUV;
layout(location=0) out vec4 image;
layout(location=1) out vec4 guide;
uniform mat4 unproject;
uniform vec3 cameraPosition;
uniform vec4 frame;
uniform int iteration;
uniform vec2 jitter;
uniform float pixelAngle;
uniform sampler2D prior, priorGuide, contact;
${lighting}
${intersection}

float hash(vec2 p) {
    uvec2 q=uvec2(p);
    uint h=(q.x*1103515245u+q.y*2246822519u+7u);
    h^=h>>16;h*=0x7feb352du;
    h^=h>>15;h*=0x846ca68bu;
    return float(h^(h>>16))*(1./4294967296.);
}

vec3 cosineLobe(vec3 n,vec2 u){
    vec3 x=normalize(cross(n,abs(n.z)<.9?vec3(0.,0.,1.):vec3(1.,0.,0.)));
    vec3 y=cross(n,x);
    float a=u.x*6.2831853;
    return sqrt(u.y)*(cos(a)*x+sin(a)*y)+sqrt(1.-u.y)*n;
}

void main() {
    vec4 q=unproject*vec4((vUV+jitter)*2.-1.,.5,1.);
    vec3 d=normalize(q.xyz/q.w-cameraPosition);
    vec3 eye=(cameraPosition-frame.xyz)/frame.w;
    vec3 o=eye;
    float tEye=0.;
    vec3 T=vec3(1.), reflected=vec3(0.);
    vec2 seed=vec2(hash(gl_FragCoord.xy),hash(gl_FragCoord.yx+149.));
    vec2 u=fract(seed+float(iteration)*vec2(.7548776662,.569840291));
    Hit hit;
    // A second pane is visible through the first. Resolve thin sheets by
    // distance, so the order of subassemblies has no effect on transmission.
    for(int layer=0;layer<9;++layer) {
        hit=hitScene(o,d);
        if(hit.t==FAR)break;
        vec4 albedo=paint(hit.face.w);
        if(albedo.a>=.9999||layer==8)break;
        vec3 n=hitNormal(hit,d);
        vec3 p=o+d*hit.t;
        float mu=sat(-dot(n,d));
        float fresnel=.041+.92*power5(1.-mu);
        vec3 ray=reflect(d,n);
        vec3 light=studioRadiance(p,ray,properties(hit.face.w).y);
        // The far side of a cabin reflects its interior. Do not let the
        // same light panel shine straight through the roof or a pillar.
        Hit reflectedHit=hitScene(p+n*EPS,ray);
        if(reflectedHit.t!=FAR) {
            vec4 other=paint(reflectedHit.face.w);
            vec3 bounced=other.rgb*irradiance(hitNormal(reflectedHit,ray));
            light=mix(light,bounced,other.a);
        }
        vec3 tint=mix(vec3(1.),sqrt(albedo.rgb),sat(albedo.a*1.28));
        float intensity=max(albedo.r,max(albedo.g,albedo.b));
        tint*=mix(vec3(1.),(albedo.rgb+.025)/(intensity+.025),sat(.75*albedo.a)*(1.-smoothstep(.45,1.,intensity)));
        tint=pow(max(tint,.00001),vec3(inversesqrt(1.-(1.-mu*mu)/2.25)));
        reflected+=T*(fresnel*light*mix(.64,1.,fresnel)+albedo.rgb*albedo.a*.048);
        T*=tint*(1.-fresnel);
        o=p+d*EPS;
        tEye+=hit.t+EPS;
    }
    vec3 base,rgb;
    float z=0.;
    if(hit.t==FAR) {
        float blocked=0.,soft=0.;
        if(eye.z>0. && d.z<-.0001){
            vec3 p=eye-d*(eye.z/d.z);
            float fade=1.-smoothstep(.64,1.23,length(p.xy));
            if(fade>0.){
                vec2 uv=.5+vec2(-p.x,p.y)/1.55;
                float narrow=textureLod(contact,uv,1.3).x;
                float mid=textureLod(contact,uv,4.25).y;
                float broad=textureLod(contact,uv,6.).z;
                soft=fade*(narrow*.39+mid*.48+broad*.74);
                vec3 ray=normalize(cosineLobe(vec3(0.,0.,1.),u)+vec3(-.13,.12,.85));
                Hit block=hitScene(p,ray);
                blocked=block.t==FAR?0.:fade*paint(block.face.w).a*(1.-smoothstep(.10,.99,block.t));
            }
        }
        base=paper(d,soft*.25);
        rgb=paper(d,.192*soft+.84*blocked);
        base=sqrt(T*base*base+reflected);
        rgb=sqrt(T*rgb*rgb+reflected);
    } else {
        vec3 p=o+d*hit.t;
        vec3 n=hitNormal(hit,d);
        vec3 ng=normalize(hit.geometric);
        if(dot(ng,d)>0.)ng=-ng;
        vec3 src=p+ng*EPS;
        vec3 b=diffuse(hit.face.w,p,(tEye+hit.t)*frame.w*pixelAngle);
        vec4 mat=properties(hit.face.w);
        vec3 R=reflect(d,n);
        vec3 light=studioRadiance(p,R,mat.y);
        vec3 primary=finishSurface(p,n,-d,b,mat,1.,light);
        z=tEye+hit.t;
        Hit shadow=hitScene(src,cosineLobe(n,u));
        float occ=0.;
        vec3 indirect=vec3(0.);
        if(shadow.t!=FAR){
            vec4 ob=paint(shadow.face.w);
            occ=ob.a*(.96-.39*smoothstep(.035,.77,shadow.t));
            indirect=.23*ob.rgb*occ*b*(1.-mat.x);
        }
        float floorTerm=(1.-sat(.5+.5*n.z))*.26*(1.-smoothstep(-.015,.43,p.z));
        float ao=(1.-occ)*(1.-floorTerm);
        // Sample the reflection within the surface lobe. When the ray
        // leaves the scene, evaluate the prefiltered panel response.
        if(mat.x>.08||mat.y<.52||mat.z>0.) {
            vec3 ray=normalize(R+cosineLobe(R,fract(u.yx+.417))*mat.y*mat.y*1.55);
            if(dot(ray,ng)>.001) {
                Hit other=hitScene(src,ray);
                if(other.t!=FAR) {
                    vec4 oc=paint(other.face.w);
                    vec3 on=hitNormal(other,ray);
                    vec4 coating=properties(other.face.w);
                    vec3 bounce=oc.rgb*(.55*irradiance(on)+coating.w);
                    light=mix(light,bounce,oc.a*(1.-.29*mat.y));
                }
            }
        }
        vec3 col=finishSurface(p,n,-d,b,mat,ao,light)+indirect;
        base=displayRGB(T*primary+reflected);
        rgb=displayRGB(T*col+reflected);
    }
    rgb=clamp(rgb,0.,1.);
    base=clamp(base,0.,1.);
    guide=vec4(base,z);
    image=vec4(rgb,1.);
    if(iteration>0) {
        ivec2 xy=ivec2(gl_FragCoord.xy);
        float w=1./float(iteration+1);
        guide=mix(texelFetch(priorGuide,xy,0),guide,w);
        image=mix(texelFetch(prior,xy,0),image,w);
    }
}
`;

// Smooth only the sampled lighting residual. The actual material edges,
// panel boundaries and highlights remain at the primary-ray resolution.
export const displayFragment = /* glsl */ `
precision highp float;
precision highp int;
in vec2 vUV;
out vec4 color;
uniform sampler2D baseGuide, radiance;
uniform float samples;
void main(){
    ivec2 size=textureSize(baseGuide,0);
    ivec2 xy=ivec2(vUV*vec2(size));
    vec4 g=texelFetch(baseGuide,xy,0);
    vec3 c=texelFetch(radiance,xy,0).rgb;
    float total=1.;
    vec3 residual=c-g.rgb;
    vec2 dir=vec2(1.,0.);
    float rad=g.w<.00001?9.8:4.9;
    rad*=mix(1.24,.58,min(1.,samples/38.));
    for(int k=0;k<28;k++) {
        dir=mat2(-.737369,.67549,-.67549,-.737369)*dir;
        float x=float(k+1)/28.;
        ivec2 delta=ivec2(round(dir*sqrt(x)*rad));
        ivec2 j=clamp(xy+delta,ivec2(0),size-1);
        vec4 n=texelFetch(baseGuide,j,0);
        vec3 dc=n.rgb-g.rgb;
        float w=exp2(-42.*dot(dc,dc)-126.*abs(g.w-n.w)-2.1*x);
        residual+=w*(texelFetch(radiance,j,0).rgb-n.rgb);
        total+=w;
    }
    color=vec4(texture(baseGuide,vUV).rgb+residual/total,1.);
}
`;
