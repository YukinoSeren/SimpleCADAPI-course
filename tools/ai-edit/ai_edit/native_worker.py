"""Fresh AppContainer. Never import the model or receive file names for host writes."""
from pathlib import Path


def admitted(packet):
    from base64 import b64decode
    from simplecadapi.artifacts.brep import write_brep_bytes
    from simplecadapi.editor.ai_edit.native import unpack
    model = unpack(packet)
    for obj, record in zip(model.scene.nodes,packet['nodes'],strict=True):
        if write_brep_bytes(obj.body) != b64decode(record['brep'],validate=True):
            raise ValueError('非规范原生实体')
    return model


def main(request):
    import os, tempfile
    scratch = Path.cwd()/'tmp'
    for key in ('TEMP','TMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA','APPDATA'):
        os.environ[key] = str(scratch)
    tempfile.tempdir = str(scratch)
    try:
        from base64 import b64encode
        from simplecadapi.editor.ai_edit import acceptance
        from simplecadapi.editor.ai_edit.contract import digest
        result = {'inputDigest':digest(request)}
        model = admitted(request['packet'])
        result['sceneDigest'] = model.digest
        comparison = request['comparison']
        if not comparison:
            return result
        live = comparison['identity']
        pick = comparison['pick']
        base = admitted(comparison['before']).bind(pick['bindingId'],live)
        if comparison['kind']=='equivalent':
            result['report'] = acceptance.verify_equivalent(base,model.bind('equivalent',live))
            return result
        if comparison['kind']=='batch':
            from simplecadapi.editor.ai_edit import batch_native
            report = batch_native.inspect(base, model, comparison, scratch)
            check = batch_native.require_complete
        elif comparison['kind']=='candidate':
            from simplecadapi.editor.ai_edit.plate import freeze
            frozen = freeze(base,pick,comparison['diameter'],model_version=comparison['version'],
                            depth_mm=comparison.get('depthMm'), thickness_mm=comparison.get('thicknessMm'),
                            offset_mm=comparison.get('offsetMm'), new_bore=comparison.get('newBore'),
                            slot_width=comparison.get('slotWidthMm'), rib_width=comparison.get('ribWidthMm'),
                            fillet=comparison.get('fillet'))
            if digest(frozen.describe())!=comparison['contractDigest']:
                raise ValueError('独立重算合同与冻结条件不符')
            report = acceptance.verify(frozen,model.bind('candidate-'+model.digest,live),step_dir=scratch,timings=result.setdefault('timings',{}))
            check = acceptance.require_complete
        else:
            raise ValueError('未知验收阶段')
        result['report'] = report
        if report['ok']:
            check(report,step_dir=scratch)
            directory = Path(report['step'].pop('directory'))
            result['steps'] = {name:b64encode((directory/name).read_bytes()).decode('ascii')
                               for name in report['step']['files']}
        return result
    except MemoryError:
        raise
    except Exception as exc:
        return {'failure':type(exc).__name__+' '+str(exc)[:180]}
