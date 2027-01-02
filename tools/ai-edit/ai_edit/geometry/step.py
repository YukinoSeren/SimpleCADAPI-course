"""Read back each local STEP and the actual placed solids in the assembly STEP."""
from __future__ import annotations

from dataclasses import replace
import hashlib
import math
from uuid import uuid4

from simplecadapi._cpp import _occt as occ
from simplecadapi.inspect.brep.diagnostics import _mapped_shapes
from simplecadapi.inspect.brep.io import load_step_rshape
from simplecadapi.kernel.ocp_export import export_step_shapes

from . import material as m
from .holes import inspect_shape
from .validation import compare_dimensions, compare_material, compare_parts


def _read(path, shapes, files):
    export_step_shapes(shapes, str(path))
    shape = load_step_rshape(path)
    solids = _mapped_shapes(shape, occ.TopAbs_SOLID)
    if len(solids) != len(shapes):
        raise ValueError('step_solid_count')
    m.describe(shape)
    files[path.name] = dict(sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                            bytes=path.stat().st_size, solids=len(solids))
    return solids


def _matches(shape, loaded):
    volume, center = m.mass(shape)
    actual, point = m.mass(loaded)
    return abs(volume-actual) <= 1e-7 * volume and math.dist(center, point) <= 1e-6


def _check_part(original, restored, report, name):
    volume, center = m.mass(original)
    actual, point = m.mass(restored)
    check = report['serialization'][name] = dict(volumeDeltaMm3=actual-volume,
                                                 centroidErrorMm=math.dist(center, point))
    if not _matches(original, restored):
        raise ValueError('step_position_or_volume:' + name)
    compare_dimensions(inspect_shape(original), inspect_shape(restored), None, None,
                       report['errors'], name)
    # Compare readbacks to source individually too, so a shared translation or shared defect fails.
    compare_material(original, restored, None, check, report['errors'], name)


def _side(parts, path, prefix, report):
    local = {}
    for i, (key, part) in enumerate(parts.items()):
        filename = f'{prefix}-part-{i+1}.step'
        shape, = _read(path / filename, [part.shape], report['files'])
        report['files'][filename]['occurrenceKey'] = key
        _check_part(part.shape, shape, report, prefix + '/local/' + key)
        local[key] = replace(part, shape=shape)

    assembly = _read(path / f'{prefix}-assembly.step', [p.world for p in parts.values()], report['files'])
    placed = {}
    for key, part in parts.items():
        # Never use STEP entity order to identify an instance.
        matching = [i for i, solid in enumerate(assembly) if _matches(part.world, solid)]
        if len(matching) != 1:
            raise ValueError('step_placement_ambiguous:' + key)
        placed[key] = assembly.pop(matching[0])
        _check_part(part.world, placed[key], report, prefix + '/assembly/' + key)
    return local, placed


def roundtrip(before, after, contract, directory, report):
    directory.mkdir(parents=True, exist_ok=True)
    # Inherit the private AppContainer scratch ACL. On Windows mkdtemp's
    # explicit owner-only ACL can be denied and retried until the CPU limit.
    path = directory / ('step-' + uuid4().hex)
    path.mkdir(exist_ok=False)
    report.update(files={}, serialization={}, directory=str(path), volumeRelativeLimit=1e-7,
                  centroidLimitMm=1e-6)
    a, wa = _side(before, path, 'before', report)
    b, wb = _side(after, path, 'after', report)
    compare_parts(a, b, contract, report, world_shapes=(wa, wb))
