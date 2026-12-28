"""Renders the stones (public/scenes/stones*.webp, docs/brand/assets/banner-*.jpg).

    pip install bpy==5.3.1          # Python 3.13, about 250 MB
    python river-scene.py river-looks.json

Skies: Poly Haven (CC0), saved as sky/<name>.hdr next to this file:
kloppenheim_06_puresky (8k, named kloppenheim_06_puresky_8k.hdr) and
qwantani_moonrise_puresky (4k). stones.ts holds the logo's six outlines.
"""
import bpy, sys, re, json, math, numpy as np
from mathutils import Vector
import os; S=os.path.dirname(os.path.abspath(__file__))+"/"
cfg=dict(out="t.png",w=720,h=960,spp=64,sky="evening_road_01_puresky",face=0,wet=.3,ev=0,elev=48,dist=17,lens=50,tx=0,ty=0,tz=0,f=0,depth=1.6,bed=(.32,.36,.36),absorb=(.35,.80,.95),dens=.5,wave=1.0,ring=1,world=1.0,sun=0,sunrot=(50,0,-60),suncol=(1,.8,.6),ringh=.010,secs=10,frames=0,spec=.32,drym=2.1,soft=3,focus=1.,vein=1,sat=1.0,sky_tint=(1,1,1),rw=.34,rd=.62,pit=.35,fine=.93,amp=.0030,bump=.05,look="AgX - Medium High Contrast",dry=1,az=0,seed=3)
def go(over):
  C=type('C',(),{**cfg,**over}); exec(BODY,{**globals(),'C':C})
BODY=r'''bpy.ops.wm.read_factory_settings(use_empty=True); sc=bpy.context.scene; rng=np.random.default_rng(C.seed)
# --- stones from the logo's outlines
def outline(d,n=220):
    k=[float(v) for v in re.findall(r'-?\d+\.?\d*',d)]; P=np.array(k).reshape(-1,2); pts=[]; p0=P[0]; i=1
    while i+2<len(P)+0:
        a,b,c=P[i],P[i+1],P[i+2]
        for t in np.linspace(0,1,8,endpoint=False): pts.append((1-t)**3*p0+3*(1-t)**2*t*a+3*(1-t)*t*t*b+t**3*c)
        p0=c; i+=3
    q=np.array(pts); q=np.vstack([q,q[:1]]); s=np.r_[0,np.cumsum(np.hypot(*np.diff(q,axis=0).T))]
    u=np.linspace(0,s[-1],n,endpoint=False); return np.c_[np.interp(u,s,q[:,0]),np.interp(u,s,q[:,1])]
OUT=[]
for d in re.findall(r'"(M[^"]+)"',open(S+"stones.ts").read()):
    o=outline(d); o=np.c_[(o[:,0]-369.5)/100,-(o[:,1]-386.5)/100]; OUT.append(o)
def noise3(p,seed,f):
    r=np.random.default_rng(seed); v=0
    for _ in range(9):
        k=r.normal(size=3); k*=f/np.linalg.norm(k)*r.uniform(.6,1.4); v=v+np.sin(p@k+r.uniform(0,6.28))
    return v/9
stone_objs=[]
for si,o in enumerate(OUT):
    c=o.mean(0); H=[.80,.72,.84,.74,.78,.70][si]; lean=rng.normal(size=2)*.05; V=[];F=[]; n=len(o); R=70
    ph=np.linspace(-math.pi/2,math.pi/2,R)
    for a in ph:
        s=max(math.cos(a),0)**.80; z=H*math.copysign(abs(math.sin(a))**.92,math.sin(a))
        q=(o-c)*s; V.append(np.c_[q+c, np.full(n,z)+q@lean])
    V=np.vstack(V); L=V-np.r_[c,0]
    nn=L/np.maximum(np.linalg.norm(L,axis=1,keepdims=True),1e-6)
    V=V+nn*(noise3(L,si*7+1,1.5)*.085+noise3(L,si*7+2,3.6)*.022)[:,None]*np.clip(np.abs(L[:,2:3])/H*1.4,.12,1)
    for r in range(R-1):
        for j in range(n): F.append((r*n+j,r*n+(j+1)%n,(r+1)*n+(j+1)%n,(r+1)*n+j))
    me=bpy.data.meshes.new(f"st{si}"); me.from_pydata(V.tolist(),[],F); me.polygons.foreach_set("use_smooth",[True]*len(F)); me.update()
    ob=bpy.data.objects.new(f"st{si}",me); sc.collection.objects.link(ob); stone_objs.append(ob)
# --- node helpers
def mat(name):
    m=bpy.data.materials.new(name); m.use_nodes=True; m.node_tree.nodes.clear(); return m,m.node_tree
def N(t,ty,**kw):
    n=t.nodes.new(ty)
    for k,v in kw.items():
        if k in n.inputs: n.inputs[k].default_value=v
        else: setattr(n,k,v)
    return n
def ramp(t,fac,stops):
    r=t.nodes.new("ShaderNodeValToRGB"); e=r.color_ramp.elements
    while len(e)<len(stops): e.new(.5)
    for x,(p,c) in zip(e,stops): x.position=p; x.color=(*c,1) if len(c)==3 else c
    t.links.new(fac,r.inputs[0]); return r
WL=-.12
for si,ob in enumerate(stone_objs):
    m,t=mat(f"stone{si}"); L=t.links.new
    tc=N(t,"ShaderNodeTexCoord"); mp=N(t,"ShaderNodeMapping"); mp.inputs["Location"].default_value=(si*13.1,si*5.7,si*3.3); L(tc.outputs["Object"],mp.inputs[0])
    big=N(t,"ShaderNodeTexNoise",Scale=.9,Detail=6.,Roughness=.6); L(mp.outputs[0],big.inputs["Vector"])
    grain=N(t,"ShaderNodeTexNoise",Scale=34.,Detail=8.,Roughness=.72); L(mp.outputs[0],grain.inputs["Vector"])
    speck=N(t,"ShaderNodeTexVoronoi",Scale=46.); L(mp.outputs[0],speck.inputs["Vector"])
    tone=[(.010,.011,.013),(.016,.016,.017),(.008,.009,.011),(.020,.019,.018),(.012,.013,.015),(.014,.014,.016)][si]
    hi=tuple(v*2.2 for v in tone)
    base=ramp(t,big.outputs[0],[(.32,tone),(.70,hi)])
    g=ramp(t,grain.outputs[0],[(.30,(.45,)*3),(.72,(1.7,)*3)])
    mx=N(t,"ShaderNodeMix",data_type="RGBA",blend_type="MULTIPLY"); mx.inputs[0].default_value=1; L(base.outputs[0],mx.inputs[6]); L(g.outputs[0],mx.inputs[7])
    sp=ramp(t,speck.outputs["Distance"],[(.0,(1,1,1)),(.10,(0,0,0))]); sgate=N(t,"ShaderNodeTexNoise",Scale=9.); L(mp.outputs[0],sgate.inputs["Vector"])
    sg=ramp(t,sgate.outputs[0],[(.56,(0,0,0)),(.66,(.6,.6,.6))]); sm=N(t,"ShaderNodeMath",operation="MULTIPLY"); L(sp.outputs[0],sm.inputs[0]); L(sg.outputs[0],sm.inputs[1])
    col=N(t,"ShaderNodeMix",data_type="RGBA"); L(sm.outputs[0],col.inputs[0]); L(mx.outputs[2],col.inputs[6]); col.inputs[7].default_value=(.16,.165,.17,1)
    if si==C.vein:
        oc=N(t,"ShaderNodeSeparateXYZ"); L(tc.outputs["Object"],oc.inputs[0]); cx,cy_=OUT[si].mean(0)
        wob=N(t,"ShaderNodeTexNoise",Scale=1.3,Detail=7.,Roughness=.55); L(tc.outputs["Object"],wob.inputs["Vector"])
        e1=N(t,"ShaderNodeMath",operation="MULTIPLY_ADD"); L(oc.outputs[0],e1.inputs[0]); e1.inputs[1].default_value=.55; e1.inputs[2].default_value=-.55*cx+.83*cy_-.28
        e2=N(t,"ShaderNodeMath",operation="MULTIPLY_ADD"); L(oc.outputs[1],e2.inputs[0]); e2.inputs[1].default_value=-.83; L(e1.outputs[0],e2.inputs[2])
        e3=N(t,"ShaderNodeMath",operation="MULTIPLY_ADD"); L(wob.outputs[0],e3.inputs[0]); e3.inputs[1].default_value=.9; L(e2.outputs[0],e3.inputs[2]); e5=N(t,"ShaderNodeMath",operation="SUBTRACT"); L(e3.outputs[0],e5.inputs[0]); e5.inputs[1].default_value=.45
        e4=N(t,"ShaderNodeMath",operation="ABSOLUTE"); L(e5.outputs[0],e4.inputs[0])
        vr=ramp(t,e4.outputs[0],[(.0,(.6,)*3),(.012,(.35,)*3),(.03,(0,0,0))]); br=N(t,"ShaderNodeTexNoise",Scale=5.,Detail=4.); L(tc.outputs["Object"],br.inputs["Vector"]); brr=ramp(t,br.outputs[0],[(.40,(.1,)*3),(.58,(1,1,1))]); vm=N(t,"ShaderNodeMath",operation="MULTIPLY"); L(vr.outputs[0],vm.inputs[0]); L(brr.outputs[0],vm.inputs[1])
        cv=N(t,"ShaderNodeMix",data_type="RGBA"); L(vm.outputs[0],cv.inputs[0]); L(col.outputs[2],cv.inputs[6]); cv.inputs[7].default_value=(.17,.17,.165,1); col=cv
    # wet up to a ragged line above the water, drier on top
    geo=N(t,"ShaderNodeNewGeometry"); xyz=N(t,"ShaderNodeSeparateXYZ"); L(geo.outputs["Position"],xyz.inputs[0])
    wn=N(t,"ShaderNodeTexNoise",Scale=2.2,Detail=5.); L(mp.outputs[0],wn.inputs["Vector"])
    a=N(t,"ShaderNodeMath",operation="MULTIPLY_ADD"); L(wn.outputs[0],a.inputs[0]); a.inputs[1].default_value=.5; a.inputs[2].default_value=-.25
    b0=N(t,"ShaderNodeMath",operation="ADD"); L(xyz.outputs[2],b0.inputs[0]); L(a.outputs[0],b0.inputs[1]); b=N(t,"ShaderNodeMath",operation="SUBTRACT"); L(b0.outputs[0],b.inputs[0]); b.inputs[1].default_value=C.wet-.3
    dry=ramp(t,b.outputs[0],[(max(.0,.16),(0,0,0)),(.34,(C.dry,)*3)])
    wetc=N(t,"ShaderNodeMix",data_type="RGBA"); L(dry.outputs[0],wetc.inputs[0]); L(col.outputs[2],wetc.inputs[6])
    dc=N(t,"ShaderNodeMix",data_type="RGBA",blend_type="MULTIPLY"); dc.inputs[0].default_value=1; L(col.outputs[2],dc.inputs[6]); dc.inputs[7].default_value=(C.drym,C.drym*.98,C.drym*.96,1); L(dc.outputs[2],wetc.inputs[7])
    ro=N(t,"ShaderNodeMapRange"); L(dry.outputs[0],ro.inputs[0]); ro.inputs[3].default_value=C.rw; ro.inputs[4].default_value=C.rd
    pit=N(t,"ShaderNodeTexNoise",Scale=7.,Detail=9.,Roughness=.62); L(mp.outputs[0],pit.inputs["Vector"]); b1=N(t,"ShaderNodeBump",Strength=C.pit,Distance=.05); L(pit.outputs[0],b1.inputs["Height"])
    bp=N(t,"ShaderNodeBump",Strength=.30,Distance=.012); L(grain.outputs[0],bp.inputs["Height"]); L(b1.outputs[0],bp.inputs["Normal"])
    pr=N(t,"ShaderNodeBsdfPrincipled"); L(wetc.outputs[2],pr.inputs["Base Color"]); L(ro.outputs[0],pr.inputs["Roughness"]); L(bp.outputs[0],pr.inputs["Normal"])
    inv=N(t,"ShaderNodeMath",operation="SUBTRACT"); inv.inputs[0].default_value=1; L(dry.outputs[0],inv.inputs[1]); L(inv.outputs[0],pr.inputs["Coat Weight"]); pr.inputs["Coat Roughness"].default_value=.04; pr.inputs["Coat IOR"].default_value=1.33; L(b1.outputs[0],pr.inputs["Coat Normal"]); pr.inputs["Specular IOR Level"].default_value=C.spec
    o=N(t,"ShaderNodeOutputMaterial"); L(pr.outputs[0],o.inputs[0]); ob.data.materials.append(m)
# --- water: real geometry near the stones, stretched to the horizon
G=1300; u=np.linspace(-1,1,G); ax=9*u+ 400*np.sign(u)*np.abs(u)**9
X,Y=np.meshgrid(ax,ax,indexing="xy"); RR=np.hypot(X,Y)
def dist_to(o):
    near=(np.abs(X-o[:,0].mean())<7)&(np.abs(Y-o[:,1].mean())<7); D=np.full(X.shape,99.); p=np.c_[X[near],Y[near]]; m=np.full(len(p),99.)
    for a in range(0,len(o),2):
        q0=o[a]; e=o[(a+2)%len(o)]-q0; u=np.clip(((p-q0)@e)/(e@e),0,1); m=np.minimum(m,np.hypot(p[:,0]-q0[0]-u*e[0],p[:,1]-q0[1]-u*e[1]))
    D[near]=m; return D
DS=[dist_to(o) for o in OUT]; TAU=2*math.pi
def water_z(tm):
    r=np.random.default_rng(C.seed+5); Z=np.zeros_like(X)
    for i in range(46):
        lam=3.4*C.fine**i*r.uniform(.8,1.2)+.10; th=math.radians(68)+r.normal()*.75; k=TAU/lam; n=max(1,round(math.sqrt(98*k)*.13*C.secs/TAU))
        Z+=C.amp*lam**1.15*np.sin(k*(X*math.cos(th)+Y*math.sin(th))+r.uniform(0,6.28)-TAU*n*tm+.5*np.sin(.5*X+r.uniform(0,6)))
    Z*=C.wave*(.35+.65/(1+(RR/30)**2))*np.where(RR>60,.6,1)
    for si,o in enumerate(OUT):
        D=DS[si]; Z+=.030*np.exp(-(D/.075)**1.5)
        if si==5 and C.ring: Z+=C.ringh*np.sin(TAU*(D-.2)/(.40+.05*D)-TAU*4*tm)*np.exp(-((D-1.3)/.8)**2)*(.75+.25*np.sin(np.arctan2(Y-o[:,1].mean(),X-o[:,0].mean())*2+1))
        else: Z+=.0018*np.sin(TAU*D/.30+si-TAU*3*tm)*np.exp(-D/.45)
    return Z
Z=water_z(0)
me=bpy.data.meshes.new("water"); idx=np.arange(G*G).reshape(G,G)
F=np.stack([idx[:-1,:-1],idx[:-1,1:],idx[1:,1:],idx[1:,:-1]],-1).reshape(-1,4)
me.vertices.add(G*G); me.vertices.foreach_set("co",np.stack([X,Y,Z+WL],-1).astype("f4").ravel())
me.loops.add(F.size); me.loops.foreach_set("vertex_index",F.ravel().astype("i4")); me.polygons.add(len(F)); me.polygons.foreach_set("loop_start",np.arange(0,F.size,4,dtype="i4")); me.polygons.foreach_set("use_smooth",np.ones(len(F),bool)); me.update(calc_edges=True); me.validate()
w=bpy.data.objects.new("water",me); sc.collection.objects.link(w)
m,t=mat("water"); L=t.links.new; gl=N(t,"ShaderNodeBsdfGlass",IOR=1.333,Roughness=0.0); tr=N(t,"ShaderNodeBsdfTransparent"); lp=N(t,"ShaderNodeLightPath"); mi=N(t,"ShaderNodeMixShader")
nz=N(t,"ShaderNodeTexNoise",Scale=3.2,Detail=3.); tc=N(t,"ShaderNodeTexCoord"); L(tc.outputs["Object"],nz.inputs["Vector"]); bp=N(t,"ShaderNodeBump",Strength=C.bump,Distance=.04); L(nz.outputs[0],bp.inputs["Height"]); L(bp.outputs[0],gl.inputs["Normal"])
L(lp.outputs["Is Shadow Ray"],mi.inputs[0]); L(gl.outputs[0],mi.inputs[1]); L(tr.outputs[0],mi.inputs[2]); o=N(t,"ShaderNodeOutputMaterial"); L(mi.outputs[0],o.inputs[0])
va=N(t,"ShaderNodeVolumeAbsorption",Density=C.dens); va.inputs["Color"].default_value=(*C.absorb,1); L(va.outputs[0],o.inputs["Volume"]); w.data.materials.append(m)
# --- bed
gy=np.gradient(ax); lap=np.gradient(np.gradient(Z,axis=1)/gy[None,:],axis=1)/gy[None,:]+np.gradient(np.gradient(Z,axis=0)/gy[:,None],axis=0)/gy[:,None]
def blur(a,k):
    for _ in range(k): a=(a+np.roll(a,1,0)+np.roll(a,-1,0)+np.roll(a,1,1)+np.roll(a,-1,1))/5
    return a
lap=blur(lap,C.soft); foc=1/np.clip(1+C.focus*C.depth*.25*lap,.32,4); foc=blur(foc,2); foc[np.hypot(X,Y)>25]=1
bme=bpy.data.meshes.new("bed"); bme.vertices.add(G*G); bme.vertices.foreach_set("co",np.stack([X,Y,np.full_like(X,WL-C.depth)],-1).astype("f4").ravel())
bme.loops.add(F.size); bme.loops.foreach_set("vertex_index",F.ravel().astype("i4")); bme.polygons.add(len(F)); bme.polygons.foreach_set("loop_start",np.arange(0,F.size,4,dtype="i4")); bme.update(calc_edges=True)
at=bme.attributes.new("ca","FLOAT","POINT"); at.data.foreach_set("value",foc.astype("f4").ravel()); bed=bpy.data.objects.new("bed",bme); sc.collection.objects.link(bed)
m,t=mat("bed"); L=t.links.new; tc=N(t,"ShaderNodeTexCoord"); n1=N(t,"ShaderNodeTexNoise",Scale=.35,Detail=8.); L(tc.outputs["Object"],n1.inputs["Vector"])
rr=ramp(t,n1.outputs[0],[(.3,tuple(v*.72 for v in C.bed)),(.7,tuple(min(1,v*1.2) for v in C.bed))]); pr=N(t,"ShaderNodeBsdfPrincipled",Roughness=.9); ca=N(t,"ShaderNodeAttribute"); ca.attribute_name="ca"; cm=N(t,"ShaderNodeVectorMath",operation="SCALE"); L(rr.outputs[0],cm.inputs[0]); L(ca.outputs["Fac"],cm.inputs["Scale"]); L(cm.outputs[0],pr.inputs["Base Color"]); o=N(t,"ShaderNodeOutputMaterial"); L(pr.outputs[0],o.inputs[0]); bed.data.materials.append(m)
# --- light
wd=bpy.data.worlds.new("w"); sc.world=wd; wd.use_nodes=True; t=wd.node_tree; t.nodes.clear(); L=t.links.new
tc=N(t,"ShaderNodeTexCoord"); mp=N(t,"ShaderNodeMapping"); IM=bpy.data.images.load(S+"sky/"+C.sky+".hdr"); px=np.empty(IM.size[0]*IM.size[1]*4,"f4"); IM.pixels.foreach_get(px); lum=px.reshape(IM.size[1],IM.size[0],4)[...,:3].mean(-1); iy,ix=np.unravel_index(lum.argmax(),lum.shape); th=(ix/IM.size[0]-.5)*360; print("LIGHT elev",round(iy/IM.size[1]*180-90,1)); mp.inputs["Rotation"].default_value=(0,0,math.radians(270-th-C.face)); L(tc.outputs["Generated"],mp.inputs[0])
en=N(t,"ShaderNodeTexEnvironment"); en.image=bpy.data.images.load(S+"sky/"+C.sky+".hdr"); L(mp.outputs[0],en.inputs[0]); bg=N(t,"ShaderNodeBackground",Strength=C.world); hs=N(t,"ShaderNodeHueSaturation"); hs.inputs["Saturation"].default_value=C.sat; L(en.outputs[0],hs.inputs["Color"]); ti=N(t,"ShaderNodeMix",data_type="RGBA",blend_type="MULTIPLY"); ti.inputs[0].default_value=1; ti.inputs[7].default_value=(*C.sky_tint,1); L(hs.outputs[0],ti.inputs[6]); L(ti.outputs[2],bg.inputs[0]); o=N(t,"ShaderNodeOutputWorld"); L(bg.outputs[0],o.inputs[0])
if C.sun:
    l=bpy.data.lights.new("sun","SUN"); l.energy=C.sun; l.angle=math.radians(3); l.color=C.suncol; lo=bpy.data.objects.new("sun",l); lo.rotation_euler=[math.radians(a) for a in C.sunrot]; sc.collection.objects.link(lo)
# --- camera
e,a=math.radians(C.elev),math.radians(C.az); T=Vector((C.tx,C.ty,C.tz)); cam=bpy.data.cameras.new("c"); cam.lens=C.lens; cam.sensor_fit="HORIZONTAL" if C.w>=C.h else "VERTICAL"; cam.clip_end=5000
co=bpy.data.objects.new("c",cam); co.location=T+Vector((math.sin(a)*math.cos(e),-math.cos(a)*math.cos(e),math.sin(e)))*C.dist; co.rotation_euler=(T-co.location).to_track_quat("-Z","Y").to_euler(); sc.collection.objects.link(co); sc.camera=co
if C.f: cam.dof.use_dof=True; cam.dof.aperture_fstop=C.f; cam.dof.focus_distance=(co.location-Vector((0,-1.2,.4))).length
# --- render
p=bpy.context.preferences.addons["cycles"].preferences; p.compute_device_type="METAL"; p.get_devices()
for d in p.devices: d.use=d.type=="METAL"
sc.render.engine="CYCLES"; cy=sc.cycles; cy.device="GPU"; cy.samples=C.spp; cy.use_adaptive_sampling=True; cy.adaptive_threshold=.015; cy.use_denoising=True; cy.max_bounces=10; cy.transmission_bounces=8; cy.sample_clamp_indirect=6; cy.caustics_refractive=False; cy.caustics_reflective=False
sc.render.resolution_x,sc.render.resolution_y=C.w,C.h; sc.view_settings.view_transform="AgX"; sc.view_settings.look=C.look; sc.view_settings.exposure=C.ev; sc.render.filepath=S+C.out; sc.render.image_settings.file_format="PNG"; 
if not C.frames: bpy.ops.render.render(write_still=True)
else:
    import os; os.makedirs(S+C.out,exist_ok=True); sc.render.use_persistent_data=True; co3=np.stack([X,Y,Z+WL],-1).astype("f4")
    for fr in range(C.frames):
        fp=f"{S}{C.out}/{fr:04d}.png"
        if os.path.exists(fp): continue
        co3[...,2]=water_z(fr/C.frames)+WL; me.vertices.foreach_set("co",co3.ravel()); me.update(); sc.render.filepath=fp; bpy.ops.render.render(write_still=True)
        if fr%20==0: print("FRAME",fr,round(time.time()-a,1),flush=True)

'''
for o in json.loads(open(sys.argv[-1]).read()): 
  import time; a=time.time(); go(o); print('DONE',o['out'],round(time.time()-a,1),flush=True)
