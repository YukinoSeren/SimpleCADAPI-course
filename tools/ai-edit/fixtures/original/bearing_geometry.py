"""B60 · 带润滑接口的立式轴承安装座。单位 mm，底面中心为原点。
几何演示样件，螺孔为光孔简化，不指定配合或承载能力。
"""
import math
import simplecadapi as scad

BOLTS = ((24, 0), (0, 24), (-24, 0), (0, -24))

def cylinder(r, z0, z1, x=0, y=0):
    return scad.make_cylinder_rsolid(radius=r, height=z1-z0,
                                    bottom_face_center=(x, y, z0), axis=(0, 0, 1))

def rounded(x, y, length, width, r, z0, z1):
    """圆角板或腰形槽刀具，直线及圆弧保持为精确几何。"""
    a, b = length/2 - r, width/2 - r
    edges = []
    for i, (cx, cy) in enumerate(((a,b),(-a,b),(-a,-b),(a,-b))):
        def point(t):
            return (x+cx+r*math.cos(t),y+cy+r*math.sin(t),z0)
        t = i*math.pi/2
        p, m, q = point(t),point(t+math.pi/4),point(t+math.pi/2)
        if i and math.dist(end,p)>1e-6:
            edges.append(scad.make_segment_redge(start=end, end=p))
        if not i:
            start=p
        edges.append(scad.make_three_point_arc_redge(start=p,middle=m,end=q))
        end=q
    if math.dist(end,start)>1e-6:
        edges.append(scad.make_segment_redge(start=end,end=start))
    wire=scad.make_wire_from_edges_rwire(edges=edges)
    face=scad.make_face_from_wire_rface(wire=wire)
    return scad.extrude_rsolid(profile=face,direction=(0,0,1),distance=z1-z0)

def gusset(sign, y):
    profile = [(sign*x, y-3, z) for x,z in ((22,9),(55,9),(55,12),(30,30),(22,30))]
    if sign > 0:
        profile.reverse()
    w = scad.make_polyline_rwire(profile,closed=True)
    f = scad.make_face_from_wire_rface(w, normal=(0,1,0))
    return scad.extrude_rsolid(profile=f,direction=(0,1,0),distance=6)

def radial(r, front, back):
    return scad.make_cylinder_rsolid(radius=r,height=back-front,
                bottom_face_center=(0,front,21),axis=(0,1,0))

def housing():
    base = rounded(0,0,132,88,10,0,10)
    # 过渡肩、轴承套筒、四道斜筋和前端凸出的加油口。
    stock = scad.union_rsolid([base,cylinder(34,9,14),cylinder(30,13,40),
             radial(6,-38,-24)] + [gusset(s,y) for s in (-1,1) for y in (-11,11)],
             clean=True,glue=False)
    through = [cylinder(13,-1,41),cylinder(19,31,41),radial(3,-39,0)]
    slots = [rounded(x,y,22,10,5,-1,11) for x in (-46,46) for y in (-28,28)]
    blind = [cylinder(2.5,28,41,x,y) for x,y in BOLTS]
    return scad.cut_rsolid(stock,through+slots+blind,skip_non_intersecting=False)

def lid():
    ring=scad.union_rsolid([cylinder(30,0,6),cylinder(18,5,8)],clean=True,glue=False)
    cuts=[cylinder(14,-1,9)]
    for x,y in BOLTS:
        cuts.extend((cylinder(2.75,-1,7,x,y), cylinder(4.5,2.5,7,x,y)))
    # 四处扳手让位缺口与螺孔错开 45°。
    cuts.extend(cylinder(4,-1,7,x,y) for x in (-22,22) for y in (-22,22))
    return scad.cut_rsolid(ring,cuts,skip_non_intersecting=False)
