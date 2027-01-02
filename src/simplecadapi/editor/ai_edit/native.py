"""Read-only native views. No pickle, Python objects or model callbacks cross the worker boundary."""
from base64 import b64decode
from dataclasses import dataclass
from hashlib import sha256
import math

from simplecadapi.artifacts.brep import read_brep_solid
from simplecadapi.product.placement import Placement
from simplecadapi.scene.preview import (PreviewNode, PreviewScene, bind_scene, preview_solid,
                                        definition_binding_key, encode_preview)

SESSION = ('server_instance_id','activation_epoch','kernel_epoch')


@dataclass(frozen=True)
class Native:
    scene: PreviewScene
    wire: bytes
    digest: str
    revision: dict
    parameters: dict
    software: dict
    packet: dict

    def bind(self, token, identity):
        result = bind_scene(self.scene, token, {k:identity[k] for k in SESSION})
        if not result.ready or len(result.occurrences)!=len(self.scene.nodes):
            raise ValueError('绑定不完整，请重新构建')
        return result


def unpack(packet):
    if 'failure' in packet:
        raise ValueError(packet['failure'])
    if packet['revision']['status']!='verified' or not 0<len(packet['nodes'])<=64:
        raise ValueError('未验证或场景超限')
    scene = PreviewScene({}, [], {}, {})
    for record in packet['nodes']:
        row = dict(record)
        raw = b64decode(row.pop('brep'),validate=True)
        body = read_brep_solid(raw)
        origin,x,y,z = row.pop('frame')
        pose = Placement(tuple(origin), x_axis=tuple(x), y_axis=tuple(y))
        if math.dist(pose.z_axis,z)>1e-9:
            raise ValueError('装配坐标系不一致')
        if row['kind'] not in ('part-root','assembly-occurrence'):
            raise ValueError('仅支持实体零件')
        mesh = preview_solid(body)
        key = definition_binding_key(row['kind'],(row['definition_id'],),mesh.key)
        if row['part_key']!=mesh.key or row['definition_binding_key']!=key:
            raise ValueError(f"原生体回读后定义摘要不一致 {row['definition_binding_key']} {key}")
        node = PreviewNode(**row, placement=pose, body=body)
        scene.nodes.append(node)
        scene.parts[mesh.key] = mesh
        scene.solids[mesh.key] = body
        scene.definitions[mesh.key] = node.definition_id
    wire = encode_preview(scene)
    return Native(scene, wire, sha256(wire).hexdigest(), packet['revision'], packet['parameters'],packet['software'],packet)
