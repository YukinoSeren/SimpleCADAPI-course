"""A preview of a product for a viewer that is being edited with.

A product package (:mod:`.product_scene`) is the durable, exchangeable form of
a product: definitions, BREP, feature graph, topology snapshot, hashed and
validated GLB assets and entity sidecars.  Making one takes seconds, nearly all
of it for what a viewer of a model under edit never reads.  This module makes the
other thing a viewer needs, straight from the solids in memory:

* the triangles of each part (positions, normals, indices), the line segments of
  its edges and the positions of its vertices, with the index range each face and
  edge occupies, so a viewer can highlight and pick them;
* the parts of an assembly, each once, and where each of its instances stands;
* :func:`entity_info`, the geometric properties of one picked face, edge, vertex
  or solid, worked out on demand (about 0.05 ms for a face).

The geometry of a part is derived data: it is kept per (BREP content, tolerance),
so a part that did not change costs nothing to preview again, even if its object
was rebuilt (a notebook cell ran again, a cache restored it).  Nothing here is
hashed canonically, validated or written as a document.

Coordinates are glTF's (metres, +Y up: CAD x, z, -y / 1000), as in the package's
GLB assets, so a viewer built for those uses the arrays as they are.
"""

from __future__ import annotations

import hashlib
import json
import struct
import threading
import urllib.parse
from collections import OrderedDict
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Collection, Literal, Mapping

import numpy as np

from .._internal.mesh import DEFAULT_ANGULAR_TOLERANCE, DEFAULT_LINEAR_TOLERANCE, cached_mesh
from simplecadapi._cpp import Assembly, Part, Solid
from ..product.bodies import body_display_color
from ..product.placement import Placement, identity_placement
from .compiler import (
    _curve_geometry,
    _edge_endpoints,
    _frame,
    _normalize,
    _center_of_mass,
    _face_orientation,
    _shape_bounds,
    _surface_geometry,
    _vec,
)
from .compiler import _bounds as _bounds_document
from .render_mesh import build_edge_mesh, solid_asset_bounds

PREVIEW_SCHEMA = "sca-preview-1"
MAGIC = b"SCAPREV1"
_CACHE_PARTS = 96


class PreviewError(ValueError):
    """The product cannot be previewed (it has no solid to draw)."""


@dataclass(frozen=True)
class PartPreview:
    """Everything a viewer draws of one solid; immutable and independent of its object."""

    key: str
    positions: np.ndarray  # (n, 3) float32, glTF metres
    normals: np.ndarray  # (n, 3) float32
    indices: np.ndarray  # (3 * triangles,) uint32
    face_groups: tuple[tuple[str, int, int], ...]  # (face topo id, first index, index count)
    edge_positions: np.ndarray  # (k, 3) float32
    edge_indices: np.ndarray  # (2 * segments,) uint32
    edge_groups: tuple[tuple[str, int, int], ...]
    vertex_positions: np.ndarray  # (v, 3) float32
    vertex_ids: tuple[str, ...]
    solid_topo_id: str
    triangle_count: int


OccurrenceKind = Literal["assembly-occurrence", "part-root", "open-body", "loose-surface"]
"""The kind of a node: an instance in an assembly, the root of a part product, an open solid of a notebook (no product
yet), a surface value of the notebook."""


def _segment(text: str) -> str:
    """One percent-encoded key segment: ``/``, ``%`` and every other reserved character are encoded."""
    return urllib.parse.quote(str(text), safe="")


def occurrence_key(kind: OccurrenceKind, path: Collection[str]) -> str:
    """The instance key of a node: ``occ/<root>/<component>...``, ``part/<id>``, ``body/<part>/<name>`` or
    ``surface/<name>``, each segment percent-encoded, so a surface ``foo`` and a component ``foo`` never meet."""
    prefix = {"assembly-occurrence": "occ", "part-root": "part", "open-body": "body", "loose-surface": "surface"}[kind]
    return "/".join([prefix, *(_segment(segment) for segment in path)])


def definition_binding_key(kind: OccurrenceKind, definition: Collection[str], part_key: str) -> str:
    """The key of one definition and its raw body in a binding: ``def/<definition id>@<geometry>`` (an open solid:
    ``body/<part>/<name>@<geometry>``, a surface: ``surface/<name>@<geometry>``).

    The geometry is the part key (content and tolerance), so two definitions with the same shape (cubeA, cubeB) get two keys although
    they share one mesh, and two instances of one definition share one key.
    """
    prefix = {"assembly-occurrence": "def", "part-root": "def", "open-body": "body", "loose-surface": "surface"}[kind]
    geometry = part_key.split("/", 1)[0]
    return "/".join([prefix, *(_segment(segment) for segment in definition)]) + "@" + geometry


@dataclass(frozen=True)
class PreviewNode:
    node_id: str
    part_key: str
    definition_id: str
    display_name: str
    placement: Placement  # CAD space, millimetres, relative to the product
    color: tuple[float, float, float] | None = None
    """The display colour (RGB in [0, 1]): the body's colour, else the material's; ``None`` is the viewer's default."""
    opacity: float | None = None
    """The body's display opacity in [0, 1]; ``None`` is opaque."""
    kind: OccurrenceKind | None = None
    """What the node is (see :data:`OccurrenceKind`); ``None`` for a node made by hand, which no binding resolves."""
    occurrence_key: str | None = None
    """The node's instance identity in a binding (see :func:`occurrence_key`)."""
    definition_binding_key: str | None = None
    """The definition and raw body the node draws, as a binding names them (see :func:`definition_binding_key`)."""
    body: Any = field(default=None, compare=False, repr=False)
    """The node's own raw solid (or surface), definition-local: what a binding resolves its tokens on.  Two definitions
    with the same geometry share one part key (and one mesh) but never one body."""


@dataclass
class PreviewScene:
    parts: dict[str, PartPreview]
    nodes: list[PreviewNode]
    solids: dict[str, Solid]
    """The solid behind each part key, for :func:`entity_info` (not serialized)."""
    definitions: dict[str, str]
    """The definition id each part key belongs to."""
    bodies: dict[str, str] = field(default_factory=dict)
    """The name of each part key that draws one open solid of the notebook (:func:`compile_open_bodies`); the parts of a
    product are not listed."""


# -- the per-part cache --------------------------------------------------------------

_parts: OrderedDict[str, PartPreview] = OrderedDict()
_parts_lock = threading.Lock()


def _remember(preview: PartPreview) -> PartPreview:
    with _parts_lock:
        _parts[preview.key] = preview
        _parts.move_to_end(preview.key)
        while len(_parts) > _CACHE_PARTS:
            _parts.popitem(last=False)
    return preview


def _recall(key: str) -> PartPreview | None:
    with _parts_lock:
        preview = _parts.get(key)
        if preview is not None:
            _parts.move_to_end(key)
        return preview


def clear_preview_cache() -> None:
    with _parts_lock:
        _parts.clear()


def _brep_bytes(solid: Solid) -> bytes:
    """The BRep content of *solid* (the key of its cached mesh)."""

    return solid.to_brep()


def part_key(solid: Solid, linear_tolerance: float, angular_tolerance: float) -> str:
    """A key for the geometry of *solid* at a tolerance: its BREP content, not its identity.

    Remembered on the solid, so asking again about the same object is free.
    """
    tolerance = f"{float(linear_tolerance).hex()}:{float(angular_tolerance).hex()}"
    remembered = solid._get_runtime("preview.key", None)
    if isinstance(remembered, (tuple, list)) and remembered[0] == tolerance:
        return remembered[1]
    digest = hashlib.sha256(_brep_bytes(solid)).hexdigest()[:24]
    key = f"{digest}-{hashlib.sha256(tolerance.encode()).hexdigest()[:6]}"
    solid._set_runtime("preview.key", (tolerance, key))
    return key


# -- one solid -----------------------------------------------------------------------


def preview_solid(
    solid: Solid,
    *,
    linear_tolerance: float = DEFAULT_LINEAR_TOLERANCE,
    angular_tolerance: float = DEFAULT_ANGULAR_TOLERANCE,
) -> PartPreview:
    """The preview geometry of *solid*, from the cache if its content was seen at this tolerance."""

    key = part_key(solid, linear_tolerance, angular_tolerance)
    known = _recall(key)
    if known is not None:
        return known
    mesh = cached_mesh(solid, linear_tolerance=linear_tolerance, angular_tolerance=angular_tolerance)
    if mesh is None:
        raise PreviewError("the solid has no mesh")
    triangles = np.asarray(mesh.triangles, dtype=np.int64)
    corner_normals = np.asarray(mesh.corner_normals, dtype=np.float64)
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    positions, normals, indices = _vertex_buffers(vertices, triangles, corner_normals)
    face_groups = tuple(
        (str(item.source_topo_id), item.start * 3, item.count * 3)
        for item in mesh.face_triangle_ranges
        if item.count > 0
    )

    edges = solid._iter_edges()
    edge_mesh = build_edge_mesh(
        solid,
        edge_entity_ids=[edge.topo_id for edge in edges],
        linear_tolerance=linear_tolerance,
        angular_tolerance=angular_tolerance,
    )
    edge_positions = np.asarray(edge_mesh.positions, dtype=np.float32).reshape((-1, 3))
    edge_indices = np.asarray(edge_mesh.indices, dtype=np.uint32)
    edge_groups = tuple((group.entity_id, group.first_index, group.index_count) for group in edge_mesh.groups)

    unique: dict[str, Any] = {}
    for edge in edges:
        for vertex in edge._iter_vertices():
            unique.setdefault(vertex.topo_id, vertex)
    vertex_ids = tuple(unique)
    vertex_positions = _gltf(np.asarray([list(_vec(unique[i].get_coordinates())) for i in vertex_ids], dtype=np.float64).reshape((-1, 3)))

    return _remember(
        PartPreview(
            key=key,
            positions=positions,
            normals=normals,
            indices=indices,
            face_groups=face_groups,
            edge_positions=edge_positions,
            edge_indices=edge_indices,
            edge_groups=edge_groups,
            vertex_positions=vertex_positions.astype(np.float32),
            vertex_ids=vertex_ids,
            solid_topo_id=str(solid.topo_id),
            triangle_count=int(len(triangles)),
        )
    )


def _gltf(points: np.ndarray) -> np.ndarray:
    """CAD millimetres (x, y, z) to glTF metres (x, z, -y)."""
    return np.stack([points[:, 0], points[:, 2], -points[:, 1]], axis=1) / 1000.0


def _gltf_direction(vectors: np.ndarray) -> np.ndarray:
    return np.stack([vectors[:, 0], vectors[:, 2], -vectors[:, 1]], axis=1)


def _vertex_buffers(
    vertices: np.ndarray, triangles: np.ndarray, corner_normals: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per-vertex position and normal buffers and the index buffer.

    The mesh keeps a normal for each triangle corner.  Where every corner that
    uses a vertex agrees on it (the usual case: a face's vertices are its own)
    the vertex keeps that normal; otherwise vertices are split by (position,
    normal).
    """
    if len(triangles) == 0:
        empty = np.zeros((0, 3), dtype=np.float32)
        return empty, empty, np.zeros(0, dtype=np.uint32)
    flat = triangles.reshape(-1)
    corners = corner_normals.reshape(-1, 3)
    per_vertex = np.zeros((len(vertices), 3), dtype=np.float64)
    per_vertex[flat] = corners
    if np.abs(per_vertex[flat] - corners).max() <= 1e-9:
        return (
            _gltf(vertices).astype(np.float32),
            _gltf_direction(per_vertex).astype(np.float32),
            flat.astype(np.uint32),
        )
    combined = np.concatenate([vertices[flat], corners], axis=1)
    unique, inverse = np.unique(combined, axis=0, return_inverse=True)
    return (
        _gltf(unique[:, :3]).astype(np.float32),
        _gltf_direction(unique[:, 3:]).astype(np.float32),
        inverse.reshape(-1).astype(np.uint32),
    )


# -- a product -----------------------------------------------------------------------


def compile_preview(
    product: Part | Assembly,
    *,
    linear_tolerance: float = DEFAULT_LINEAR_TOLERANCE,
    angular_tolerance: float = DEFAULT_ANGULAR_TOLERANCE,
) -> PreviewScene:
    """Preview *product*: every part once, every instance with its placement."""

    parts: dict[str, PartPreview] = {}
    solids: dict[str, Solid] = {}
    definitions: dict[str, str] = {}
    nodes: list[PreviewNode] = []

    def add(part: Part, path: tuple[str, ...], placement: Placement, name: str) -> None:
        body = part.body
        if not isinstance(body, Solid):
            raise PreviewError(f"part {part.part_id!r} has no solid body")
        preview = preview_solid(body, linear_tolerance=linear_tolerance, angular_tolerance=angular_tolerance)
        parts[preview.key] = preview
        solids.setdefault(preview.key, body)
        definitions.setdefault(preview.key, part.part_id)
        only = part.bodies[0]
        kind: OccurrenceKind = "part-root" if len(path) == 1 else "assembly-occurrence"
        nodes.append(
            PreviewNode(
                node_id="node/" + "/".join(path),
                part_key=preview.key,
                definition_id=part.part_id,
                display_name=name,
                placement=placement,
                color=body_display_color(part, only),
                opacity=only.opacity,
                kind=kind,
                occurrence_key=occurrence_key(kind, path),
                definition_binding_key=definition_binding_key(kind, (part.part_id,), preview.key),
                body=body,
            )
        )

    def visit(item: Part | Assembly, path: tuple[str, ...], placement: Placement, name: str) -> None:
        if isinstance(item, Part):
            add(item, path, placement, name)
            return
        for component in item.components:
            visit(
                component.item,
                path + (component.component_id,),
                placement.compose(component.placement),
                component.name or component.component_id,
            )

    root_id = product.part_id if isinstance(product, Part) else product.assembly_id
    visit(product, (root_id,), identity_placement(), root_id)
    if not nodes:
        raise PreviewError("the product has nothing to draw")
    return PreviewScene(parts=parts, nodes=nodes, solids=solids, definitions=definitions)


def compile_open_bodies(
    part_id: str,
    bodies: Mapping[str, Solid],
    *,
    linear_tolerance: float = DEFAULT_LINEAR_TOLERANCE,
    angular_tolerance: float = DEFAULT_ANGULAR_TOLERANCE,
) -> PreviewScene:
    """Preview solids that exist side by side and are not a product: the open solids of a notebook (a tool and the
    body it will cut), by name.

    Each is a node ``node/<part_id>/body:<name>`` in world position, with its own entity namespace
    (``entity/<part_id>/body:<name>/...``, so two solids of the same shape stay two) and the viewer's default colour.
    They are loose values: nothing places, mates or exports them, and a Part holds exactly one solid.
    """

    parts: dict[str, PartPreview] = {}
    solids: dict[str, Solid] = {}
    definitions: dict[str, str] = {}
    names: dict[str, str] = {}
    nodes: list[PreviewNode] = []
    for name, solid in bodies.items():
        preview = preview_solid(solid, linear_tolerance=linear_tolerance, angular_tolerance=angular_tolerance)
        key = f"{preview.key}/body:{name}"
        parts[key] = preview
        solids[key] = solid
        definitions[key] = part_id
        names[key] = name
        nodes.append(
            PreviewNode(
                node_id=f"node/{part_id}/body:{name}",
                part_key=key,
                definition_id=part_id,
                display_name=name,
                placement=identity_placement(),
                kind="open-body",
                occurrence_key=occurrence_key("open-body", (part_id, name)),
                definition_binding_key=definition_binding_key("open-body", (part_id, name), preview.key),
                body=solid,
            )
        )
    if not nodes:
        raise PreviewError("there is no solid to draw")
    return PreviewScene(parts=parts, nodes=nodes, solids=solids, definitions=definitions, bodies=names)


SURFACE_COLOR = (0.55, 0.78, 0.95)
"""How a surface is drawn: a light blue, apart from the bodies' grey."""

SURFACE_NODE_PREFIX = "node/surface/"
"""The node id of a surface value of the notebook: ``node/surface/<name>`` (a viewer draws it from both sides)."""


def add_surfaces(
    scene: PreviewScene,
    surfaces: dict[str, Any],
    *,
    linear_tolerance: float = DEFAULT_LINEAR_TOLERANCE,
    angular_tolerance: float = DEFAULT_ANGULAR_TOLERANCE,
) -> PreviewScene:
    """*scene* with the faces and shells of *surfaces* (``{name: Face | Shell}``: values of the notebook that are not
    part of the product) as nodes of their own, so a viewer shows and picks them; a surface that does not mesh is left
    out."""

    for name, shape in surfaces.items():
        try:
            preview = preview_solid(shape, linear_tolerance=linear_tolerance, angular_tolerance=angular_tolerance)
        except Exception:  # noqa: BLE001 - a surface the mesher refuses is not drawn
            continue
        key = f"{preview.key}/surface:{name}"
        scene.parts[key] = preview
        scene.solids[key] = shape
        scene.definitions[key] = name
        scene.nodes.append(
            PreviewNode(
                node_id=SURFACE_NODE_PREFIX + name,
                part_key=key,
                definition_id=name,
                display_name=name,
                placement=identity_placement(),
                color=SURFACE_COLOR,
                kind="loose-surface",
                occurrence_key=occurrence_key("loose-surface", (name,)),
                definition_binding_key=definition_binding_key("loose-surface", (name,), preview.key),
                body=shape,
            )
        )
    return scene


# -- the wire format -----------------------------------------------------------------


def encode_preview(scene: PreviewScene, omit: Collection[str] = ()) -> bytes:
    """Serialize *scene*: ``SCAPREV1``, a header length, a JSON header, then the arrays.

    The header lists the parts (each array as an ``offset`` and ``count`` into the
    data that follows), the face and edge groups, and the nodes.  Arrays are
    little-endian ``float32`` (positions, normals) and ``uint32`` (indices).

    The parts whose key is in *omit* are left out: a reader that already holds them (a page, the editor's part store)
    looks them up by key.  Every node still names its part, so the header alone says which parts the scene needs.
    """
    chunks: list[bytes] = []
    cursor = 0

    def array(values: np.ndarray, dtype: str) -> dict[str, int]:
        nonlocal cursor
        data = np.ascontiguousarray(values, dtype=dtype).tobytes()
        entry = {"offset": cursor, "count": int(values.size)}
        chunks.append(data)
        cursor += len(data)
        return entry

    parts: list[dict[str, Any]] = []
    for key, part in scene.parts.items():
        if key in omit:
            continue
        definition = scene.definitions[key]
        body_id = scene.bodies.get(key)
        # entity/<part>/<kind>/<topo>; an open solid of a notebook (compile_open_bodies):
        # entity/<notebook id>/body:<name>/<kind>/<topo>
        prefix = f"entity/{definition}/" if body_id is None else f"entity/{definition}/body:{body_id}/"
        parts.append(
            {
                "key": key,
                "definition_id": definition,
                **({"body_id": body_id} if body_id is not None else {}),
                "positions": array(part.positions, "<f4"),
                "normals": array(part.normals, "<f4"),
                "indices": array(part.indices, "<u4"),
                "edge_positions": array(part.edge_positions, "<f4"),
                "edge_indices": array(part.edge_indices, "<u4"),
                "vertex_positions": array(part.vertex_positions, "<f4"),
                "vertex_ids": [f"{prefix}vertex/{topo}" for topo in part.vertex_ids],
                "face_groups": [
                    {"entity_id": f"{prefix}face/{topo}", "first_index": first, "index_count": count}
                    for topo, first, count in part.face_groups
                ],
                "edge_groups": [
                    {"entity_id": f"{prefix}edge/{topo}", "first_index": first, "index_count": count}
                    for topo, first, count in part.edge_groups
                ],
                "solid_entity_id": f"{prefix}solid/{part.solid_topo_id}",
                "triangles": part.triangle_count,
            }
        )
    header = {
        "schema": PREVIEW_SCHEMA,
        "parts": parts,
        "nodes": [
            {
                "node_id": node.node_id,
                "part": node.part_key,
                "definition_id": node.definition_id,
                "display_name": node.display_name,
                "transform": {
                    "origin": list(node.placement.origin),
                    "x_axis": list(node.placement.x_axis),
                    "y_axis": list(node.placement.y_axis),
                    "z_axis": list(node.placement.z_axis),
                },
                # the display colour and opacity, only when known (a viewer draws its default otherwise)
                **({"color": [float(c) for c in node.color]} if node.color is not None else {}),
                **({"opacity": float(node.opacity)} if node.opacity is not None else {}),
                # the instance identity a binding resolves (E-02c): a page sends these back with an entity's token
                **(
                    {
                        "kind": node.kind,
                        "occurrence_key": node.occurrence_key,
                        "definition_binding_key": node.definition_binding_key,
                    }
                    if node.occurrence_key is not None
                    else {}
                ),
            }
            for node in scene.nodes
        ],
    }
    encoded = json.dumps(header, separators=(",", ":")).encode("utf-8")
    encoded += b" " * (-len(encoded) % 8)
    return MAGIC + struct.pack("<I", len(encoded)) + b"\0\0\0\0" + encoded + b"".join(chunks)


def refine_preview(
    scene: PreviewScene, keys: Collection[str], *, linear_tolerance: float, angular_tolerance: float
) -> bytes:
    """The parts *keys* of *scene* tessellated again at a finer tolerance, encoded as a preview with no nodes.

    A viewer that sees a part up close asks for it (level of detail): the parts keep their keys and their entities
    (the topology is the same; only the triangles and edge polylines are denser), so what it picked and highlighted
    stays named.  Keys the scene does not have are left out.
    """
    if not linear_tolerance > 0 or not angular_tolerance > 0:
        raise PreviewError("a tolerance must be positive")
    parts = {
        key: preview_solid(scene.solids[key], linear_tolerance=linear_tolerance, angular_tolerance=angular_tolerance)
        for key in keys
        if key in scene.solids
    }
    refined = PreviewScene(
        parts=parts,
        nodes=[],
        solids={key: scene.solids[key] for key in parts},
        definitions={key: scene.definitions[key] for key in parts},
        bodies={key: scene.bodies[key] for key in parts if key in scene.bodies},
    )
    return encode_preview(refined)


def decode_preview_header(data: bytes) -> dict[str, Any]:
    """The header of an encoded preview (the arrays follow it)."""
    if not data.startswith(MAGIC):
        raise PreviewError("not a preview")
    (length,) = struct.unpack_from("<I", data, len(MAGIC))
    start = len(MAGIC) + 8
    return json.loads(data[start : start + length])


# -- one picked entity ---------------------------------------------------------------


def entity_info(scene: PreviewScene, entity_id: str) -> dict[str, Any] | None:
    """The geometric properties of the entity *entity_id* of a part of *scene*.

    ``entity/<definition>/<kind>/<topo id>`` (``entity/<notebook id>/body:<name>/...`` for an open solid of a
    notebook); returns what the package's entity
    sidecar holds for it (``properties``, ``geometry``, ``tags``) except the
    ``source`` links into the feature graph, or ``None`` if there is no such entity.
    """
    _, _, rest = entity_id.partition("entity/")
    definition, _, tail = rest.partition("/")
    body_id = ""
    if tail.startswith("body:"):  # an open solid of a notebook
        segment, _, tail = tail.partition("/")
        body_id = segment[len("body:") :]
    kind, _, topo_id = tail.partition("/")
    key = next(
        (k for k, d in scene.definitions.items() if d == definition and scene.bodies.get(k, "") == body_id),
        None,
    )
    if key is None:
        return None
    solid = scene.solids[key]
    if kind == "solid":
        return {
            "entity_id": entity_id,
            "kind": "solid",
            "topo_id": solid.topo_id,
            "geometry": {"type": "brep_solid"},
            "properties": {
                "bounds": _bounds_document(solid_asset_bounds(solid)),
                "volume": solid.get_volume(),
                "surface_area": sum(face.get_area() for face in solid._iter_faces()),
                "centroid": list(_vec(_center_of_mass(solid))),
            },
            "tags": sorted(solid._list_tags()),
        }
    if kind == "face":
        face = next((f for f in solid._iter_faces() if f.topo_id == topo_id), None)
        if face is None:
            return None
        center = _vec(face.get_center())
        return {
            "entity_id": entity_id,
            "kind": "face",
            "topo_id": topo_id,
            "geometry": _surface_geometry(face),
            "properties": {
                "bounds": _bounds_document(_shape_bounds(face)),
                "area": face.get_area(),
                "centroid": list(center),
                "orientation": _face_orientation(face),
                "connector_frame": _frame(center, _vec(face.get_normal_at())),
            },
            "tags": sorted(face._list_tags()),
        }
    if kind == "edge":
        edge = next((e for e in solid._iter_edges() if e.topo_id == topo_id), None)
        if edge is None:
            return None
        start, end = _edge_endpoints(edge)
        frame = None
        if start is not None and end is not None and start != end:
            direction = _normalize(tuple(end[i] - start[i] for i in range(3)))
            frame = _frame(_vec(edge.get_center()), direction)
        return {
            "entity_id": entity_id,
            "kind": "edge",
            "topo_id": topo_id,
            "geometry": _curve_geometry(edge),
            "properties": {
                "bounds": _bounds_document(_shape_bounds(edge)),
                "length": edge.get_length(),
                "centroid": list(_vec(edge.get_center())),
                "connector_frame": frame,
            },
            "tags": sorted(edge._list_tags()),
        }
    if kind == "vertex":
        for edge in solid._iter_edges():
            for vertex in edge._iter_vertices():
                if vertex.topo_id == topo_id:
                    point = list(_vec(vertex.get_coordinates()))
                    return {
                        "entity_id": entity_id,
                        "kind": "vertex",
                        "topo_id": topo_id,
                        "geometry": {"type": "point", "position": point},
                        "properties": {"bounds": {"min": point, "max": point}, "position": point},
                        "tags": sorted(vertex._list_tags()),
                    }
        return None
    return None


# -- the binding of a published scene (E-02c) -----------------------------------------
#
# A binding is what the kernel holds for one accepted complete publish: for each instance (occurrence key) its own raw
# body, the body's native shape, its assembly placement A_i and the definition binding it belongs to, and for each
# definition binding the tokens of its faces, edges and vertices.  It is immutable: a later publish makes a new one, and
# whoever holds the old one (a query in flight) keeps reading what it was made from.

EntityKind = Literal["face", "edge", "vertex"]
ENTITY_KINDS: tuple[EntityKind, ...] = ("face", "edge", "vertex")

BindingErrorCode = Literal["invalid_request", "invalid_selection", "stale_model", "target_missing", "target_ambiguous", "binding_mismatch"]

_VERTEX_TOLERANCE_M = 1e-6
"""How far (glTF metres) a published vertex may sit from the body's own vertex: float32 roundoff, not a misplaced slot."""


class BindingError(ValueError):
    """A request a binding refuses, with the inspection contract's ``error_code`` (``inspection-http-1``)."""

    def __init__(self, code: BindingErrorCode, message: str) -> None:
        super().__init__(message)
        self.code: BindingErrorCode = code
        self.message = message

    def to_dict(self) -> dict[str, str]:
        return {"error_code": self.code, "message": self.message}


@dataclass(frozen=True)
class BoundDefinition:
    """One definition and its raw body in a binding: the token of each of its faces, edges and vertices."""

    definition_binding_key: str
    definition_id: str
    part_key: str
    body: Any
    """The raw body every token was taken from (the first instance's; another instance's own body is used for it)."""
    tokens: Mapping[EntityKind, tuple[str, ...]]
    """The tokens of each kind, in the body's traversal order."""


@dataclass(frozen=True)
class BoundOccurrence:
    """One instance of a binding: its own raw body, the body's native shape and where the instance stands."""

    occurrence_key: str
    node_id: str
    kind: OccurrenceKind
    definition_binding_key: str
    definition_id: str
    body: Any
    """The instance's own raw solid (or surface), definition-local."""
    placement: Placement
    """A_i: the instance in the product, CAD millimetres (the published node transform)."""

    @property
    def shape(self) -> Any:
        """The native ``TopoDS_Shape`` of the raw body (definition-local: A_i is not applied)."""
        return self.body._native_wrapped

    @property
    def transform(self) -> dict[str, list[float]]:
        """A_i as the rigid transform a measurement takes (``origin``, ``x_axis``, ``y_axis``, ``z_axis``; mm)."""
        p = self.placement
        return {
            "origin": [float(v) for v in p.origin],
            "x_axis": [float(v) for v in p.x_axis],
            "y_axis": [float(v) for v in p.y_axis],
            "z_axis": [float(v) for v in p.z_axis],
        }

    @property
    def matrix(self) -> list[list[float]]:
        """A_i as a row-major 4x4 matrix (axes as columns, origin in millimetres)."""
        t = self.transform
        return [[t["x_axis"][r], t["y_axis"][r], t["z_axis"][r], t["origin"][r]] for r in range(3)] + [[0.0, 0.0, 0.0, 1.0]]


@dataclass(frozen=True)
class BoundEntity:
    """A face, edge or vertex of one instance, resolved from its token."""

    occurrence: BoundOccurrence
    kind: EntityKind
    topology_token: str
    entity: Any
    """The SDK's face, edge or vertex of the instance's own body."""

    @property
    def shape(self) -> Any:
        """The native sub-shape, definition-local (A_i is :attr:`BoundOccurrence.placement`)."""
        return self.entity._native_wrapped

    def measurement_entity(self) -> Any:
        """What M-01's :func:`~simplecadapi.scene.measure.measure_entities` takes for this entity."""
        from .measure import MeasurementEntity

        return MeasurementEntity(self.occurrence.occurrence_key, self.topology_token, self.shape, self.occurrence.transform)

    def local_point_mm(self) -> list[float]:
        """A point of the entity in the definition's own CAD millimetres (a vertex's position, else its centre)."""
        if self.kind == "vertex":
            return [float(v) for v in _vec(self.entity.get_coordinates())]
        return [float(v) for v in _vec(self.entity.get_center())]

    def describe(self) -> dict[str, Any]:
        """JSON for a reply: who it is and where (the native shape stays in the kernel)."""
        occurrence = self.occurrence
        local = self.local_point_mm()
        return {
            "occurrence_key": occurrence.occurrence_key,
            "definition_binding_key": occurrence.definition_binding_key,
            "kind": self.kind,
            "topology_token": self.topology_token,
            "node_id": occurrence.node_id,
            "definition_id": occurrence.definition_id,
            "shape_type": _shape_type(self.shape),
            "local_point_mm": local,
            "assembly_point_mm": [float(v) for v in _vec(occurrence.placement.transform_point(tuple(local)))],
            "placement_mm": occurrence.transform,
        }


def _shape_type(shape: Any) -> str:
    name = str(shape.ShapeType())
    return name.rsplit("TopAbs_", 1)[-1].lower()


def _body_tokens(body: Any) -> dict[EntityKind, dict[str, Any]]:
    """Every face, edge and vertex of *body* by token, in the order its own traversal gives them."""
    iter_faces = getattr(body, "_iter_faces", None)
    faces = {str(face.topo_id): face for face in (iter_faces() if iter_faces is not None else [body])}  # a face is its own
    edges = {str(edge.topo_id): edge for edge in body._iter_edges()}
    vertices: dict[str, Any] = {}
    for edge in edges.values():
        for vertex in edge._iter_vertices():
            vertices.setdefault(str(vertex.topo_id), vertex)
    return {"face": faces, "edge": edges, "vertex": vertices}


def _mesh_problem(body: Any, tokens: Mapping[EntityKind, Mapping[str, Any]], part: PartPreview) -> str | None:
    """Why the published mesh of *part* cannot stand for *body*'s tokens (``None``: it can).

    The mesh may come from the cache, made from another object with the same content: its face and edge slots and its
    vertex order are trusted only when they are this body's own tokens and its vertices sit where this body's are.
    """
    faces = {topo for topo, _, _ in part.face_groups}
    if not faces <= tokens["face"].keys():
        return "its face slots name faces the body does not have"
    edges = {topo for topo, _, _ in part.edge_groups}
    if not edges <= tokens["edge"].keys():
        return "its edge slots name edges the body does not have"
    if tuple(part.vertex_ids) != tuple(tokens["vertex"]):
        return "its vertices are not the body's vertices in the body's order"
    if str(part.solid_topo_id) != str(body.topo_id):
        return "its solid is not the body"
    if part.vertex_ids:
        own = _gltf(np.asarray([list(_vec(v.get_coordinates())) for v in tokens["vertex"].values()], dtype=np.float64).reshape((-1, 3)))
        if float(np.abs(own - part.vertex_positions.astype(np.float64)).max()) > _VERTEX_TOLERANCE_M:
            return "its vertices are not where the body's vertices are"
    return None


@dataclass(frozen=True)
class SceneBinding:
    """The immutable resolver of one accepted complete publish (see :func:`bind_scene`)."""

    binding_id: str
    identity: Mapping[str, Any]
    """The session the binding belongs to: ``server_instance_id``, ``activation_epoch``, ``kernel_epoch``."""
    occurrences: Mapping[str, BoundOccurrence]
    definitions: Mapping[str, BoundDefinition]
    ambiguous: frozenset[str] = frozenset()
    """Occurrence keys more than one node claimed: refused, never guessed."""
    problems: tuple[str, ...] = ()
    """Why some definitions cannot be resolved (a published mesh that does not match its body, a key claimed twice).
    A binding with problems is reported and revoked, not confirmed."""
    _tokens: Mapping[int, Mapping[EntityKind, Mapping[str, Any]]] = field(default_factory=dict, repr=False, compare=False)

    @property
    def ready(self) -> bool:
        return not self.problems

    def summary(self) -> dict[str, Any]:
        """JSON the kernel reports for the binding (what the server confirms or revokes on)."""
        return {
            "binding_id": self.binding_id,
            "ok": self.ready,
            "occurrences": len(self.occurrences),
            "definitions": len(self.definitions),
            "problems": list(self.problems),
        }

    def occurrence(self, key: str) -> BoundOccurrence:
        """The instance *key*; :class:`BindingError` ``target_ambiguous`` or ``target_missing``."""
        if not isinstance(key, str) or not key:
            raise BindingError("invalid_request", "an occurrence key is required")
        if key in self.ambiguous:
            raise BindingError("target_ambiguous", f"{key}: more than one instance has this key; choose again")
        found = self.occurrences.get(key)
        if found is None:
            raise BindingError("target_missing", f"{key}: there is no such instance in this model")
        return found

    def entity(self, occurrence_key: str, definition_binding_key: str, kind: str, token: str) -> BoundEntity:
        """The entity *token* of kind *kind* of the instance *occurrence_key*, which must be of *definition_binding_key*.

        Refused (:class:`BindingError`): an instance of another definition (``binding_mismatch``), a kind that is not a
        face, edge or vertex or a token of another kind (``invalid_selection``), a token the body does not have
        (``target_missing``).  Nothing is guessed from the string.
        """
        occurrence = self.occurrence(occurrence_key)
        if definition_binding_key != occurrence.definition_binding_key:
            raise BindingError(
                "binding_mismatch",
                f"{occurrence_key} is an instance of {occurrence.definition_binding_key}, not of {definition_binding_key}",
            )
        if kind not in ENTITY_KINDS:
            raise BindingError("invalid_selection", f"{kind!r} is not a face, edge or vertex")
        if not isinstance(token, str) or not token:
            raise BindingError("invalid_request", "a topology token is required")
        tokens = self._tokens.get(id(occurrence.body))
        if tokens is None:  # (never: every occurrence's body is mapped when the binding is made)
            raise BindingError("target_missing", f"{occurrence_key}: its body is not bound")
        entity = tokens[kind].get(token)  # type: ignore[index]
        if entity is None:
            other = next((k for k in ENTITY_KINDS if k != kind and token in tokens[k]), None)
            if other is not None:
                raise BindingError("invalid_selection", f"{token} is a {other} of {definition_binding_key}, not a {kind}")
            raise BindingError("target_missing", f"{definition_binding_key} has no {kind} {token}")
        return BoundEntity(occurrence, kind, token, entity)  # type: ignore[arg-type]


def bind_scene(scene: PreviewScene, binding_id: str, identity: Mapping[str, Any] | None = None) -> SceneBinding:
    """The resolver of *scene*, the scene accepted as binding *binding_id*.

    Every node with an occurrence key becomes an instance resolving on its own body.  Each definition binding's tokens
    come from the body's own traversal, and the published mesh of its part must match them (a cached mesh never grants a
    binding).  A key two nodes claim, or two bodies under one definition binding key that do not agree, is recorded as a
    problem; the binding is still made so the problem can be reported with it.
    """
    if not isinstance(binding_id, str) or not binding_id:
        raise ValueError("a binding needs an id")
    occurrences: dict[str, BoundOccurrence] = {}
    definitions: dict[str, BoundDefinition] = {}
    tokens: dict[int, dict[EntityKind, dict[str, Any]]] = {}
    ambiguous: set[str] = set()
    problems: list[str] = []
    checked: dict[tuple[int, str], str | None] = {}
    for node in scene.nodes:
        if node.occurrence_key is None or node.definition_binding_key is None or node.kind is None or node.body is None:
            continue
        key = node.occurrence_key
        if key in occurrences or key in ambiguous:
            occurrences.pop(key, None)
            if key not in ambiguous:
                problems.append(f"{key}: more than one node has this occurrence key")
            ambiguous.add(key)
            continue
        body = node.body
        own = tokens.get(id(body))
        if own is None:
            own = tokens[id(body)] = _body_tokens(body)
        mesh = (id(body), node.part_key)
        if mesh not in checked:
            part = scene.parts.get(node.part_key)
            checked[mesh] = "its part is missing" if part is None else _mesh_problem(body, own, part)
            if checked[mesh] is not None:
                problems.append(f"{node.definition_binding_key}: the published mesh does not match the body ({checked[mesh]})")
        known = definitions.get(node.definition_binding_key)
        shape = {kind: tuple(own[kind]) for kind in ENTITY_KINDS}
        if known is None:
            definitions[node.definition_binding_key] = BoundDefinition(
                node.definition_binding_key, node.definition_id, node.part_key, body, MappingProxyType(shape)
            )
        elif known.definition_id != node.definition_id or dict(known.tokens) != shape:
            problems.append(f"{node.definition_binding_key}: two bodies with this key do not have the same entities")
        occurrences[key] = BoundOccurrence(
            occurrence_key=key,
            node_id=node.node_id,
            kind=node.kind,
            definition_binding_key=node.definition_binding_key,
            definition_id=node.definition_id,
            body=body,
            placement=node.placement,
        )
    return SceneBinding(
        binding_id=binding_id,
        identity=MappingProxyType(dict(identity or {})),
        occurrences=MappingProxyType(occurrences),
        definitions=MappingProxyType(definitions),
        ambiguous=frozenset(ambiguous),
        problems=tuple(problems),
        _tokens=MappingProxyType({k: MappingProxyType({kind: MappingProxyType(v) for kind, v in t.items()}) for k, t in tokens.items()}),
    )


__all__ = [
    "ENTITY_KINDS",
    "MAGIC",
    "PREVIEW_SCHEMA",
    "BindingError",
    "BoundDefinition",
    "BoundEntity",
    "BoundOccurrence",
    "OccurrenceKind",
    "PartPreview",
    "PreviewError",
    "PreviewNode",
    "PreviewScene",
    "SceneBinding",
    "bind_scene",
    "clear_preview_cache",
    "compile_preview",
    "decode_preview_header",
    "definition_binding_key",
    "encode_preview",
    "entity_info",
    "occurrence_key",
    "part_key",
    "preview_solid",
    "refine_preview",
]
