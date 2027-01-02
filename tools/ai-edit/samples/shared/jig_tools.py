"""双孔共用初始半径。板面为 Z=16，成品孔深为 9 毫米。"""
import simplecadapi as scad

POINTS = ((15, -3), (-15, 3))


def bore(radius, x, y):
    return scad.make_cylinder_rsolid(radius=radius, height=10,
                                    bottom_face_center=(x, y, 7), axis=(0, 0, 1))


def make_stock():
    stock = scad.make_box_rsolid(width=66, height=36, depth=16,
                                 bottom_face_center=(0, 0, 0))
    radius = 3.0
    tools = [bore(radius, x, y) for x, y in POINTS]
    return scad.cut_rsolid(stock, tools, skip_non_intersecting=False)
