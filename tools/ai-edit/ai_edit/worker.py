"""Entry point inside the restricted process. Input paths are supplied only by the broker."""
from base64 import b64encode
from pathlib import Path


def snapshot(entry):
    from simplecadapi.runtime.runner import run_notebook
    from simplecadapi.runtime.provenance import model_digest, model_revision
    from simplecadapi.scene.preview import compile_preview, bind_scene
    revision = model_revision(entry, root=entry.parent)
    if revision.status != 'verified':
        raise ValueError('版本无法核实 ' + str(revision.problems)[:300])
    run = run_notebook(entry, cache=False, saved=True)
    if revision.payload['model'] != model_digest(run.product):
        raise ValueError('两次冷重建的实体或装配关系不一致')
    scene = compile_preview(run.product)
    if not bind_scene(scene, 'rebuild').ready:
        raise ValueError('实体与网格无法绑定')
    from simplecadapi.artifacts.brep import write_brep_bytes, read_brep_solid
    from simplecadapi.scene.preview import preview_solid, definition_binding_key
    nodes = []
    for n in scene.nodes:
        row = {k: getattr(n,k) for k in ('node_id','part_key','definition_id','display_name',
                                          'color','opacity','kind','occurrence_key','definition_binding_key')}
        row['frame'] = [list(getattr(n.placement,k)) for k in ('origin','x_axis','y_axis','z_axis')]
        # Mesh keys are runtime-local. Issue identities for the transported, canonical body.
        data = write_brep_bytes(n.body)
        canonical = read_brep_solid(data)
        if write_brep_bytes(canonical) != data:
            raise ValueError('实体往返校验失败')
        row['part_key'] = preview_solid(canonical).key
        row['definition_binding_key'] = definition_binding_key(n.kind,(n.definition_id,),row['part_key'])
        row['brep'] = b64encode(data).decode('ascii')
        nodes.append(row)
    return {'nodes':nodes,'revision':revision.to_wire(),'parameters':revision.payload['parameters'],
            'software':revision.payload['software'],'model':revision.payload['model']}


def main(request):
    import os, tempfile
    scratch = str(Path.cwd() / 'tmp')
    for name in ('TEMP','TMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA','APPDATA'):
        os.environ[name] = scratch
    import sys
    # Marimo mirrors the absolute input path under this prefix. Use extended
    # Windows paths for the mirror, keeping every cache inside private scratch.
    sys.pycache_prefix = ("\\\\?\\" + scratch
                          if os.name == 'nt' and not scratch.startswith("\\\\") else scratch)
    tempfile.tempdir = scratch
    entry = Path.cwd() / 'inputs' / request['entry']
    try:
        from simplecadapi.editor.ai_edit.saved_input import bind_worker
        check_arguments=bind_worker(entry)
        if request['op']=='saved-plan':
            from simplecadapi.editor.ai_edit.provenance.trace import proof, rebuild
            _,binding=proof(rebuild(entry),request['target'])
            return dict(binding=binding,childRun=check_arguments())
        if request['op']=='snapshot':
            import time
            start=time.monotonic()
            packet=snapshot(entry)
            check_arguments()
            packet['rebuildSeconds']=time.monotonic()-start
            return packet
        if request['op']=='plan-batch':
            from simplecadapi.editor.ai_edit.provenance.trace import rebuild
            from simplecadapi.editor.ai_edit.plate import plan
            run = rebuild(entry)
            return {'plans': [plan(entry,c['target'],c['diameterMm'],traced_run=run) for c in request['edits']]}
        if request['op']=='plan':
            from simplecadapi.editor.ai_edit.plate import plan
            return plan(entry,request['target'],request['diameterMm'],depth_mm=request.get('depthMm'),
                        thickness_mm=request.get('thicknessMm'), offset_mm=request.get('offsetMm'),
                        new_bore=request.get('newBore'), slot_width=request.get('slotWidthMm'),
                        slot_before=request.get('slotBefore'), rib_width=request.get('ribWidthMm'),
                        rib_before=request.get('ribBefore'), fillet=request.get('fillet'))
        raise ValueError('无此重建操作')
    except MemoryError:
        raise
    except Exception as exc:
        return {'failure':type(exc).__name__ + ' ' + str(exc)[:450]}
