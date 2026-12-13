// A common light rig for the fast orbital view and the stationary image.
// Inputs are linear. The workplane is Z-up. Coordinates are relative to
// the centre of the model and scaled by its longest dimension.
export const lighting = /* glsl */ `
float sat(float x) { return clamp(x, 0., 1.); }
float power5(float x) { float q=x*x; return q*q*x; }

// Lengths are in the part's own millimetres. The bands travel with a
// moving board and continue across seams between its triangulated faces.
float knot(vec2 p) {
    vec3 v=fract(p.xyx*vec3(.1031,.1030,.0973));
    v+=dot(v,v.yzx+33.33);
    return fract((v.x+v.y)*v.z);
}
float noise2d(vec2 p) {
    vec2 i=floor(p), f=fract(p);
    f=f*f*(3.-2.*f);
    return mix(mix(knot(i),knot(i+vec2(1.,0.)),f.x),
               mix(knot(i+vec2(0.,1.)),knot(i+1.),f.x),f.y);
}
vec3 timber(vec3 base, vec3 p, vec3 axis, float pixel) {
    vec3 across=normalize(cross(axis,abs(axis.z)<.88?vec3(0.,0.,1.):vec3(1.,0.,0.)));
    float along=dot(p,axis);
    vec2 section=vec2(dot(p,across),dot(p,cross(axis,across)));
    float radius=length(section+vec2(415.,288.));
    float warp=6.5*noise2d(vec2(along*.004,radius*.013))+.6*noise2d(vec2(along*.021,radius*.072));
    vec2 q=vec2(along,radius+warp);
    float broad=noise2d(q*vec2(.007,.105));
    float bands=sin(.84*q.y+2.*broad)*.5+.5;
    float fibres=noise2d(q*vec2(.055,1.7));
    float weight=.15*(broad-.5)+.12*(.31-bands*bands*bands)*(1.-smoothstep(.7,4.,pixel))
                 +.15*(fibres-.5)*(1.-smoothstep(.25,1.8,pixel));
    return base*(1.+vec3(.80,1.04,1.28)*weight);
}

// The rolloff preserves saturation in the midtones, then approaches the
// colour of the softbox over highly reflective metal and paint.
vec3 displayRGB(vec3 x) {
    x = max(x, vec3(0.));
    x *= .86 + .17*smoothstep(vec3(.02),vec3(.49),x);
    float high = max(x.r, max(x.g, x.b));
    float bend = max(high-.60,0.);
    x *= (.60 + .40*bend/(bend+.40))/max(.60,high);
    x = mix(x,vec3(max(x.r,max(x.g,x.b))),.39*bend/(bend+2.25));
    return mix(12.92*x,1.055*pow(x,vec3(1./2.4))-.055,step(vec3(.0031308),x));
}

vec3 paper(vec3 ray, float shade) {
    float v=smoothstep(-.31,.105,ray.z);
    vec3 base=mix(vec3(.91,.901,.888),vec3(.686,.70,.718),v);
    return base*sqrt(1.-min(.965,shade));
}

// The finite distance of each diffusion panel matters on a continuous
// curved surface. The reflection moves across the panel as the view turns.
float boxLight(vec3 p, vec3 v, vec3 centre, vec2 extent, float width) {
    vec3 z=normalize(centre);
    float h=dot(v,z);
    if (h<=.05) return 0.;
    vec3 x=normalize(cross(vec3(0.,0.,1.),z)), y=cross(z,x);
    vec3 q=p+v*(dot(centre-p,z)/h)-centre;
    vec2 d=abs(vec2(dot(q,x),dot(q,y)));
    vec2 blur=width*vec2(1.0,1.1);
    vec2 mask=1.-smoothstep(extent-blur,extent+blur,d);
    return mask.x*mask.y*max(.18,1.-.38*abs(dot(q,y))/extent.y);
}

vec3 studioRadiance(vec3 p,vec3 v,float r) {
    float b=.034+3.1*r*r;
    // A black flag along the horizon separates the floor from the key.
    vec3 c=mix(vec3(.94,.925,.91),vec3(.055,.065,.068),smoothstep(-.325-b*.25,-.025+b*.14,v.z));
    c=mix(c,vec3(.49,.515,.556),smoothstep(.075-b*.18,.65+b*.15,v.z));
    float w=1./(1.+r*r*10.);
    c+=w*(
        vec3(5.5,5.39,5.25)*boxLight(p,v,vec3(-.68,-.08,1.35),vec2(1.51,.518),b)
       +vec3(4.45,4.68,4.79)*boxLight(p,v,vec3(1.4,.26,1.28),vec2(1.9,.14),b)
       +vec3(4.25,4.38,4.42)*boxLight(p,v,vec3(-1.45,.01,1.11),vec2(1.65,.105),b)
       +vec3(5.3,5.08,4.93)*boxLight(p,v,vec3(.0,-1.66,1.08),vec2(1.25,.20),b)
       +vec3(6.55,6.5,6.4)*boxLight(p,v,vec3(1.16,-.64,1.155),vec2(.545,.181),b)
       +vec3(4.73,4.8,5.)*boxLight(p,v,vec3(.12,1.78,.27),vec2(.23,1.16),b)
       +vec3(1.5,1.49,1.45)*boxLight(p,v,vec3(-1.26,-1.24,-.32),vec2(.31,1.06),b));
    return c;
}

vec3 irradiance(vec3 n) {
    vec3 a=normalize(vec3(-.63,.51,1.));
    vec3 b=normalize(vec3(.31,-.91,.77));
    vec3 c=normalize(vec3(.63,.92,.39));
    return mix(vec3(.59,.548,.514),vec3(.693,.72,.75),sat(.5+n.z))+
       vec3(1.32,1.19,1.11)*sat(dot(n,a))+
       vec3(.94,.95,.96)*sat(dot(n,b))+
       vec3(.62,.59,.56)*sat(dot(n,c));
}

vec3 finishSurface(vec3 p,vec3 n,vec3 V,vec3 base,vec4 mat,float ao,vec3 reflection) {
    float metal=mat.x,r=mat.y,coat=mat.z,emission=mat.w;
    float nov=sat(dot(n,V));
    vec3 tint=mix(vec3(.029),base,metal);
    float grazing=power5(1.-nov);
    vec3 spec=tint+(max(vec3(1.-r),tint)-tint)*grazing;
    vec3 c=irradiance(n)*base*(1.-metal)*(1.-.55*grazing)*ao;
    c+=spec*reflection*(1.-.54*r)*mix(.28,1.,ao);
    if (coat>0.) {
        float f=coat*(.042+.78*grazing);
        c=c*(1.-f)+studioRadiance(p,reflect(-V,n),.144)*f*mix(.28,1.,ao);
    }
    return c+base*emission;
}
`;
