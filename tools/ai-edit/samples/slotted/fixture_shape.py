"""独立的定位孔和紧固孔，全部尺寸为毫米，底面固定在 Z=0。"""
import simplecadapi as scad


def make_stock():
    thickness = 14.0
    pin_diameter = 6.0
    screw_diameter = 6.0
    pin_depth = 7.0
    screw_depth = 7.0
    pin_x = -16.0
    screw_x = 16.0
    stock = scad.make_box_rsolid(width=62, height=34, depth=thickness,
                                 bottom_face_center=(0, 0, 0))
    pilot = scad.make_cylinder_rsolid(
        radius=pin_diameter / 2, height=pin_depth + 1,
        bottom_face_center=(pin_x, 0, thickness - pin_depth), axis=(0, 0, 1))
    fastener = scad.make_cylinder_rsolid(
        radius=screw_diameter / 2, height=screw_depth + 1,
        bottom_face_center=(screw_x, 0, thickness - screw_depth), axis=(0, 0, 1))
    slot_width = 4.0
    drill = scad.make_cylinder_rsolid(radius=2, height=thickness + 2,
                                      bottom_face_center=(0, -9, -1), axis=(0, 0, 1))
    slot = scad.make_box_rsolid(width=10, height=slot_width, depth=thickness + 2,
                                bottom_face_center=(0, 8, -1))
    return scad.cut_rsolid(stock, [pilot, drill, fastener, slot], skip_non_intersecting=False)
